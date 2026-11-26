/**
 * MetaConsole Switch — the one setup step that connects a website to ONDC without changing its code
 * or tables. Shared by both setup wizards.
 *
 *   analyse(opts)          read the site in depth and say what the Switch will do:
 *                            structure  can the plugin read the tables as they are, or does it need a
 *                                       data mapping? (MetaConsole AI drafts one when it does)
 *                            data       which products are held back from ONDC, and the fixes
 *                                       MetaConsole AI proposes (ONDC category, box size, weight)
 *                          returns the plan, with every draft the connect step will apply
 *   connect(step, body)    run one part of the plan, so the wizard can show real progress:
 *                            mapping  save the drafted mapping (validated again)
 *                            catalog  save the accepted product-data fixes (checked again)
 *                            verify   re-check structure and catalogue after connecting
 *                          (creating the plugin's own tables is done by the caller, which owns migrations)
 *
 * MetaConsole AI is optional: without a key the analysis still reports structure and gaps, and says
 * which parts need the AI. It sees table/column names and catalogue text — never customers, orders
 * or prices.
 */
const fs = require('fs');
const catalog = require('../catalog');
const connectorIndex = require('../connector');
const { create } = require('../connector/mapping');
const { checkSchema } = require('./checks');
const { TABLES } = require('./schemaSpec');
const mappingSvc = require('./mapping');
const catalogFix = require('./catalogFix');
const metaconsole = require('./metaconsole');

const ENTITY_LABEL = {
  products: 'Products', variants: 'Variants', images: 'Images', categories: 'Categories',
  orders: 'Orders', orderLines: 'Order lines', statusHistory: 'Status history', shipments: 'Shipments'
};

/** Which of the site's tables the Switch will read, for the plan. */
const tablesOf = (kind, mapping) => {
  if (kind === 'native') return TABLES.filter((t) => !t.optional).map((t) => ({ entity: t.name, table: t.name }));
  if (!mapping) return [];
  const out = [];
  for (const [key, label] of Object.entries(ENTITY_LABEL)) {
    const section = mapping[key];
    if (section && section.table) out.push({ entity: label, table: section.table });
  }
  if (mapping.variants && !mapping.variants.table) out.push({ entity: 'Variants', table: `${mapping.products?.table} (one per product)` });
  return out;
};

/** Enabled products, and how many could be published, through `connector` (default: the running one). */
const readiness = async (connector) => {
  const products = await catalog.loadCatalogProducts(connector ? { connector } : {});
  let publishable = 0;
  for (const p of products) if (!catalog.productIssues(p, false).issues.length) publishable += 1;
  return { offered: products.length, publishable, held: products.length - publishable };
};

const readSavedMapping = () => {
  try {
    return fs.existsSync(connectorIndex.MAPPING_FILE) ? JSON.parse(fs.readFileSync(connectorIndex.MAPPING_FILE, 'utf8')) : null;
  } catch {
    return null;
  }
};

const analyse = async ({ provider, apiKey, model } = {}) => {
  const cfg = metaconsole.getAiConfig({ provider, apiKey, model });
  const ai = { available: Boolean(cfg.apiKey && cfg.apiKey.length >= 10), provider: cfg.provider, used: [] };
  const schema = await checkSchema();

  // 1 · structure: how the Switch will read this website
  let connection;
  if (schema.connector === 'mapping') {
    connection = { kind: 'mapping', saved: true, ready: schema.mapping.ok, mapping: readSavedMapping(), errors: schema.mapping.errors };
  } else if (schema.connector === 'native' && schema.totals.blocking === 0) {
    connection = { kind: 'native', saved: true, ready: true };
  } else if (ai.available) {
    const d = await mappingSvc.draft({ provider, apiKey, model });
    ai.used.push('mapping');
    connection = {
      kind: 'mapping', saved: false, ready: d.validation.ok, mapping: d.mapping, summary: d.summary,
      confidence: d.confidence, errors: d.validation.errors, warnings: d.validation.warnings, manual_steps: d.manual_steps
    };
  } else {
    connection = { kind: 'unknown', saved: false, ready: false, needsKey: true, blocking: schema.totals.blocking };
  }
  connection.tables = tablesOf(connection.kind, connection.mapping);

  // 2 · data: what holds products back, through that connection
  let catalogPart = null;
  if (connection.ready) {
    const connector = connection.kind === 'mapping' && !connection.saved ? create(connection.mapping) : undefined;
    const before = await readiness(connector);
    const held = await catalogFix.gaps(connector);
    const needs = {
      category: held.filter((g) => g.need.category).length,
      dims: held.filter((g) => g.need.dims).length,
      weight: held.filter((g) => g.need.weight).length
    };
    let fixes = null;
    let after = before.publishable;
    if (held.length && ai.available) {
      fixes = await catalogFix.draft({ provider, apiKey, model, connector });
      ai.used.push('catalogue');
      // projected: products whose every gap has a valid suggestion
      const catOk = new Set(fixes.categories.filter((c) => c.suggestion).map((c) => c.key));
      const sizeById = new Map(fixes.products.map((p) => [String(p.product_id), p]));
      const covered = held.filter((g) => {
        const key = `${g.domain}|${g.product.category_name || '(no category)'}`;
        const s = sizeById.get(String(g.product.id));
        return (!g.need.category || catOk.has(key))
          && (!g.need.dims || (s && s.length_cm !== null))
          && (!g.need.weight || (s && s.weight_g !== null));
      }).length;
      after = before.publishable + covered;
    }
    catalogPart = { ...before, needs, fixes, after, needsKey: Boolean(held.length && !ai.available) };
  }

  // 3 · the plan, in the order connect runs it
  const plan = [{ id: 'tables', title: "Prepare the Switch's own tables", detail: 'ONDC orders, logs, complaints and settings — next to yours, never inside them' }];
  if (connection.kind === 'native') {
    plan.push({ id: 'connect', title: 'Read your website directly', detail: `Your ${connection.tables.length} tables already fit — nothing to map or convert` });
  } else if (connection.kind === 'mapping') {
    plan.push({
      id: 'mapping',
      title: connection.saved ? 'Use your saved data mapping' : `Map ${connection.tables.length} of your tables to ONDC`,
      detail: connection.tables.map((t) => `${t.entity} ← ${t.table}`).join(' · '),
      blocked: !connection.ready
    });
  } else {
    plan.push({ id: 'mapping', title: 'Map your tables to ONDC', detail: `${connection.blocking} table(s) differ from the standard layout — add a MetaConsole AI key to map them`, blocked: true });
  }
  if (catalogPart && catalogPart.fixes) {
    const cats = catalogPart.fixes.categories.filter((c) => c.suggestion);
    const sized = catalogPart.fixes.products.filter((p) => p.length_cm !== null);
    if (cats.length) {
      const shown = cats.slice(0, 6).map((c) => `${c.category_name || '(no category)'} → ${c.suggestion}`).join(' · ');
      plan.push({ id: 'categories', title: `Give ${cats.reduce((n, c) => n + c.count, 0)} product(s) an ONDC category`, detail: `${shown}${cats.length > 6 ? ` · +${cats.length - 6} more shop categories` : ''}` });
    }
    if (sized.length) plan.push({ id: 'sizes', title: `Add box size and weight to ${sized.length} product(s)`, detail: 'Estimated from each product; your own values always win' });
  } else if (catalogPart && catalogPart.needsKey) {
    plan.push({ id: 'categories', title: `${catalogPart.held} product(s) are missing ONDC data`, detail: 'Add a MetaConsole AI key to fill their category, box size and weight', blocked: true });
  }
  plan.push({ id: 'verify', title: 'Verify the connection', detail: 'Re-check your tables and catalogue through the Switch' });

  return { ai, connection, catalog: catalogPart, plan, ready: connection.ready };
};

/** One part of the plan. `by` is the admin's user id (audit), when known. */
const connect = async (step, body = {}, by = null) => {
  if (step === 'mapping') {
    if (!body.mapping) return { skipped: true };
    const r = await mappingSvc.save(body.mapping);
    if (!r.saved) throw Object.assign(new Error(`The mapping still has ${r.validation.errors.length} error(s): ${r.validation.errors.slice(0, 2).map((e) => e.message).join('; ')}`), { status: 422 });
    return { saved: true, active: r.active };
  }
  if (step === 'catalog') {
    if (!(body.categories || []).length && !(body.products || []).length) return { skipped: true };
    return { saved: await catalogFix.apply({ categories: body.categories || [], products: body.products || [] }, by) };
  }
  if (step === 'verify') {
    connectorIndex.resetConnector();
    const schema = await checkSchema();
    const after = schema.ready ? await readiness() : null;
    return { ready: schema.ready, connector: schema.connector, catalog: after };
  }
  throw Object.assign(new Error(`Unknown step ${step}`), { status: 400 });
};

module.exports = { analyse, connect };
