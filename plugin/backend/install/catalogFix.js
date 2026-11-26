/**
 * MetaConsole AI for product DATA: the gaps that hold products back from ONDC (no ONDC category,
 * no package size, no weight). The AI drafts, every value is checked here, the admin reviews and
 * applies. Fixes are saved as ONDC overrides in the plugin's own storage (products.ondc_metadata on
 * the standard layout, ondcp_product_settings on a mapped site) — the site's product data is never
 * changed, and the site's own values always win over an override.
 *
 *   draft({ provider, apiKey, model })  what is missing + the AI's checked suggestions
 *   apply({ categories, products }, by) save the accepted ones, re-checked
 *
 * What the AI sees: product titles, shop category names, variant names, material. Never customers,
 * orders or prices.
 */
const catalog = require('../catalog');
const { getConnector } = require('../connector');
const { json } = require('../db');
const { defaultDomain } = require('../config');
const { getState, setState } = require('./state');

const NEEDS = {
  category: 'ONDC category missing',
  dims: 'Package dimensions missing',
  weight: 'Weight missing'
};
const LIMITS = { cm: [1, 250], g: [5, 50000] };
const inRange = (v, [lo, hi]) => Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi;
const round = (v) => Math.round(Number(v) * 10) / 10;

/** Enabled products that are held back, with which of the three gaps each one has. */
/** `connector` lets the Switch analyse a mapping before it is saved; default is the running one. */
const gaps = async (connector) => {
  const products = await catalog.loadCatalogProducts(connector ? { connector } : {});
  const out = [];
  for (const p of products) {
    const { issues } = catalog.productIssues(p, false);
    const has = (text) => issues.some((i) => i.startsWith(text));
    const need = { category: has(NEEDS.category), dims: has(NEEDS.dims), weight: has(NEEDS.weight) };
    if (need.category || need.dims || need.weight) out.push({ product: p, need, domain: p.ondc_domain || defaultDomain() });
  }
  return out;
};

const groupKey = (domain, categoryName) => `${domain}|${categoryName || '(no category)'}`;

const draft = async ({ provider, apiKey, model, connector } = {}) => {
  const held = await gaps(connector);
  const groups = new Map();
  for (const g of held.filter((x) => x.need.category)) {
    const key = groupKey(g.domain, g.product.category_name);
    if (!groups.has(key)) groups.set(key, { key, domain: g.domain, category_name: g.product.category_name || null, product_ids: [], samples: [] });
    const grp = groups.get(key);
    grp.product_ids.push(String(g.product.id));
    if (grp.samples.length < 4) grp.samples.push(g.product.title);
  }
  const sizes = held.filter((x) => x.need.dims || x.need.weight);
  if (!groups.size && !sizes.length) return { nothing: true, categories: [], products: [], allowed: {} };

  const domains = [...new Set([...groups.values()].map((g) => g.domain))];
  const allowed = Object.fromEntries(domains.map((d) => [d, catalog.categoryLabels(d)]));
  // eslint-disable-next-line global-require
  const metaconsole = require('./metaconsole');
  const answer = await metaconsole.draftCatalogFix({
    provider, apiKey, model,
    groups: [...groups.values()].map((g) => ({ key: g.key, domain: g.domain, shop_category: g.category_name, sample_products: g.samples, allowed: allowed[g.domain] })),
    products: sizes.map((s) => ({
      product_id: String(s.product.id),
      title: s.product.title,
      category: s.product.category_name || null,
      variants: (s.product.variants || []).map((v) => v.variant_name || v.size).filter(Boolean).slice(0, 6),
      material: s.product.material || s.product.fabric || null
    }))
  });

  const byKey = new Map(answer.categories.map((c) => [String(c.key), c]));
  const categories = [...groups.values()].map((g) => {
    const a = byKey.get(g.key) || {};
    const label = a.ondc_category ? catalog.resolveCategory(a.ondc_category, g.domain) : '';
    return {
      key: g.key, domain: g.domain, category_name: g.category_name, count: g.product_ids.length, samples: g.samples,
      suggestion: label || null,
      level: label ? (['high', 'medium', 'low'].includes(a.level) ? a.level : 'medium') : 'low',
      reason: label ? String(a.reason || '') : (a.ondc_category ? `"${a.ondc_category}" is not an ONDC category for ${g.domain}; pick one` : 'No suggestion; pick one')
    };
  });
  const byId = new Map(answer.products.map((p) => [String(p.product_id), p]));
  const products = sizes.map((s) => {
    const a = byId.get(String(s.product.id)) || {};
    const dims = [a.length_cm, a.width_cm, a.height_cm];
    const dimsOk = dims.every((v) => inRange(v, LIMITS.cm));
    const weightOk = inRange(a.weight_g, LIMITS.g);
    return {
      product_id: String(s.product.id), title: s.product.title, category: s.product.category_name || null,
      needs_dims: s.need.dims, needs_weight: s.need.weight,
      length_cm: dimsOk ? round(dims[0]) : null, width_cm: dimsOk ? round(dims[1]) : null, height_cm: dimsOk ? round(dims[2]) : null,
      weight_g: weightOk ? Math.round(Number(a.weight_g)) : null,
      level: dimsOk && weightOk ? (['high', 'medium', 'low'].includes(a.level) ? a.level : 'medium') : 'low',
      reason: dimsOk && weightOk ? String(a.reason || '') : 'No usable estimate; fill it in'
    };
  });
  return { summary: answer.summary, categories, products, allowed, limits: LIMITS };
};

/**
 * Save accepted fixes. Category fixes go to every product of that group that STILL lacks one;
 * sizes and weight only fill what is still missing. Everything is re-checked.
 */
const apply = async ({ categories = [], products = [] } = {}, by = null) => {
  const held = await gaps();
  const connector = getConnector();
  const saved = { categories: 0, products_categorised: 0, sized: 0, weighed: 0, skipped: [] };

  for (const c of categories) {
    const members = held.filter((g) => g.need.category && groupKey(g.domain, g.product.category_name) === String(c.key));
    if (!members.length) continue;
    const label = catalog.resolveCategory(c.ondc_category, members[0].domain);
    if (!label) { saved.skipped.push(`${c.key}: "${c.ondc_category}" is not an ONDC category`); continue; }
    for (const m of members) {
      // eslint-disable-next-line no-await-in-loop
      if (await connector.setProductOndcMetadata(m.product.id, { ondcSubCategory: label })) saved.products_categorised += 1;
    }
    saved.categories += 1;
  }

  const heldById = new Map(held.map((g) => [String(g.product.id), g]));
  for (const p of products) {
    const g = heldById.get(String(p.product_id));
    if (!g) continue;
    const patch = {};
    const dims = [p.length_cm, p.width_cm, p.height_cm];
    if (g.need.dims) {
      if (dims.every((v) => inRange(v, LIMITS.cm))) patch.package_dimensions_cm = dims.map(round);
      else saved.skipped.push(`${g.product.title}: size outside ${LIMITS.cm[0]}–${LIMITS.cm[1]} cm`);
    }
    if (g.need.weight) {
      if (inRange(p.weight_g, LIMITS.g)) patch.package_weight_g = Math.round(Number(p.weight_g));
      else saved.skipped.push(`${g.product.title}: weight outside ${LIMITS.g[0]}–${LIMITS.g[1]} g`);
    }
    if (!Object.keys(patch).length) continue;
    // eslint-disable-next-line no-await-in-loop
    await connector.setProductOndcMetadata(g.product.id, patch);
    if (patch.package_dimensions_cm) saved.sized += 1;
    if (patch.package_weight_g) saved.weighed += 1;
  }

  // audit trail (last 100) in the plugin's state table
  try {
    const log = json(await getState('catalog_fixes'), []) || [];
    log.push({ at: new Date().toISOString(), by, ...saved, skipped: saved.skipped.length });
    await setState('catalog_fixes', JSON.stringify(log.slice(-100)));
  } catch (err) {
    console.warn(`[ondc.catalogFix] could not record the audit entry: ${err.message}`);
  }
  return saved;
};

module.exports = { draft, apply, gaps };
