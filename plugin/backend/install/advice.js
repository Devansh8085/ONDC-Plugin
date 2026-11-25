/**
 * Mapping improvements — what this site's tables offer that ondc.mapping.json does not use yet, and values in it
 * that its columns cannot hold. Found from the table structure alone; an admin picks what to apply.
 *   GET  /api/ondc-admin/mapping-advice            → { items: [{ id, title, detail, fix }] }
 *   POST /api/ondc-admin/mapping-advice { ids }    → applied to the mapping (the old file is kept as .bak), then the new list
 * Nothing on the site's tables is written.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const host = require('../host');
const { pool } = require('../db');
const connectorIndex = require('../connector');
const { loadSchema, variantsOf } = require('../connector/mapping');
const { ident, plainColumn } = require('../connector/dsl');
const { validate } = require('../connector/validate');
const { enumValues, invalidate, suggest } = require('../providers');

const fail = (status, message) => Object.assign(new Error(message), { status });
const norm = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, '');

/** What a status word means, as a site may write it; first match wins. */
const STATUS_WORDS = {
  pending: ['pending', 'created', 'placed', 'new'],
  confirmed: ['confirmed', 'accepted', 'paid', 'processing'],
  processing_at_workshop: ['processing', 'inprogress', 'confirmed', 'accepted'],
  packed: ['packed', 'readytoship', 'processing', 'confirmed'],
  shipped: ['shipped', 'dispatched', 'intransit'],
  out_for_delivery: ['outfordelivery', 'shipped', 'dispatched'],
  delivered: ['delivered', 'completed'],
  cancelled: ['cancelled', 'canceled'],
  returned: ['returned', 'refunded', 'cancelled', 'canceled'],
};

const enumOf = (cols, name) => (cols && cols.has(name) ? enumValues(cols.get(name).columnType) : null);
const inEnum = (allowed, v) => allowed.some((a) => a.toLowerCase() === String(v).toLowerCase());
/** The allowed value that means the same word: PUBLISHED → publish. */
const nearest = (allowed, v) => {
  const w = norm(v);
  return allowed.find((a) => norm(a) === w) || allowed.find((a) => norm(a).length > 3 && (w.startsWith(norm(a)) || norm(a).startsWith(w))) || null;
};
const find = (cols, ...res) => { for (const re of res) { const hit = [...cols.keys()].find((c) => re.test(c)); if (hit) return hit; } return null; };

/** [{ id, title, detail, apply(mapping) }] */
const advise = async (m) => {
  const s = await loadSchema(pool);
  const out = [];
  const add = (id, title, detail, apply) => out.push({ id, title, detail, apply });
  const P = m.products;
  const pCols = s.get(P.table);
  if (!pCols) return out;
  const V = variantsOf(m);
  const vCols = s.get(V.table);
  const ownVariants = m.variants && m.variants.table && m.variants.table !== P.table;
  const productWord = P.table.replace(/^tbl_/, '').replace(/s$/, '');
  const productLink = (cols) => find(cols, new RegExp(`^${productWord}_id$`, 'i'), /^product_id$/i);
  const variantLink = (cols) => find(cols, /^(product_)?variant_id$/i, /^sku_id$/i);
  const others = [...s].filter(([t]) => !/^(ondc_plugin_|plugin_|ondc_(orders|messages|transactions|issues|order_links|product_settings))/.test(t));

  // values the columns cannot hold
  for (const [i, f] of (P.filter || []).entries()) {
    const allowed = enumOf(pCols, f.column);
    if (!allowed || !('equals' in f) || inEnum(allowed, f.equals)) continue;
    const to = nearest(allowed, f.equals);
    if (to) add(`filter_${f.column}`, 'Product filter matches nothing', `${f.column} never holds "${f.equals}", so the ONDC catalogue is empty. Use "${to}".`, (x) => { x.products.filter[i].equals = to; });
  }
  const O = m.orders;
  const oCols = O && s.get(O.table);
  if (oCols) {
    const allowed = enumOf(oCols, plainColumn((O.columns || {}).status));
    const bad = allowed ? Object.entries(O.statusMap || {}).filter(([, v]) => !inEnum(allowed, v)) : [];
    const fixes = bad.map(([k]) => [k, (STATUS_WORDS[k] || []).map((w) => allowed.find((a) => norm(a) === w)).find(Boolean)]).filter(([, v]) => v);
    if (fixes.length) add('order_status', 'Order statuses that cannot be saved', fixes.map(([k, v]) => `${k} → ${v}`).join(', '), (x) => { for (const [k, v] of fixes) x.orders.statusMap[k] = v; });
    const refs = {};
    for (const [name, re] of Object.entries({ channel_order_id: /^ondc_order_id$/i, transaction_id: /^ondc_transaction_id$/i, bap_id: /^ondc_bap_id$/i, provider_id: /^ondc_provider_id$/i, provider_key: /^ondc_seller_id$/i })) {
      const c = !(O.columns || {})[name] && find(oCols, re);
      if (c && (!['provider_id', 'provider_key'].includes(name) || m.providers)) refs[name] = c;
    }
    if (Object.keys(refs).length) add('order_refs', 'Save ONDC details on store orders', `Fills ${Object.values(refs).join(', ')}.`, (x) => { x.orders.columns = { ...x.orders.columns, ...refs }; });
  }
  const L = m.orderLines;
  const lCols = L && s.get(L.table);
  if (lCols) {
    const refs = {};
    for (const [name, re] of Object.entries({ item_id: /^ondc_item_id$/i, channel_order_id: /^ondc_order_id$/i })) {
      const c = !(L.columns || {})[name] && find(lCols, re);
      if (c) refs[name] = c;
    }
    if (Object.keys(refs).length) add('line_refs', 'Save ONDC item ids on order lines', `Fills ${Object.values(refs).join(', ')}.`, (x) => { x.orderLines.columns = { ...x.orderLines.columns, ...refs }; });
  }

  // sellers
  if (!m.providers && pCols) {
    const section = suggest(m, s);
    if (section) add('providers', 'Offer every seller separately', `Sellers come from ${section.table}. All start off; turn them on from the Providers page.`, (x) => { x.providers = section; });
  } else if (m.providers) {
    const fresh = suggest(m, s);
    const extra = ['description', 'opens', 'closes'];
    const has = (f) => (m.providers.fields || {})[f] || (m.providers.joins || []).some((j) => (j.fields || {})[f]);
    const own = {};
    const joined = [];
    for (const f of fresh && fresh.table === m.providers.table ? extra : []) {
      if (has(f)) continue;
      if (fresh.fields[f]) own[f] = fresh.fields[f];
      for (const j of fresh.joins) {
        const at = (m.providers.joins || []).findIndex((k) => k.table === j.table && k.column === j.column);
        if (!own[f] && at >= 0 && j.fields[f]) joined.push([at, f, j.fields[f]]);
      }
    }
    if (Object.keys(own).length || joined.length) {
      add('seller_details', 'Seller description and hours', `Adds ${[...Object.keys(own), ...joined.map(([, f]) => f)].join(', ')} to each seller.`, (x) => {
        Object.assign(x.providers.fields, own);
        for (const [at, f, c] of joined) x.providers.joins[at].fields = { ...x.providers.joins[at].fields, [f]: c };
      });
    }
  }

  // products
  const fieldsAt = P.fields || {};
  const joined = (f) => (P.joins || []).some((j) => (j.fields || {})[f]);
  const category = !fieldsAt.ondc_category && !joined('ondc_category') && find(pCols, /^ondc_?(sub_?)?categor(y|ies)(_(name|slug|code))?$/i);
  if (category) add('ondc_category', 'ONDC category of each product', `Read from ${P.table}.${category}.`, (x) => { x.products.fields.ondc_category = category; });
  if (!fieldsAt.ondc_domain && !joined('ondc_domain')) {
    const own = find(pCols, /^ondc_domain$/i);
    const C = m.categories && s.get(m.categories.table);
    const onCategory = C && find(C, /^ondc_domain$/i, /^domain$/i);
    const parent = plainColumn(fieldsAt.category_id);
    if (own) add('ondc_domain', 'ONDC domain of each product', `Read from ${P.table}.${own}.`, (x) => { x.products.fields.ondc_domain = own; });
    else if (onCategory && parent) {
      const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ident(m.categories.table)} WHERE ${ident(onCategory)} LIKE 'ONDC:%'`);
      if (Number(row.n)) add('ondc_domain', 'ONDC domain of each product', `Read from its category (${m.categories.table}.${onCategory}).`, (x) => { x.products.joins = [...(x.products.joins || []), { table: m.categories.table, column: m.categories.key, parent, required: false, fields: { ondc_domain: onCategory } }]; });
    }
  }
  const force = !fieldsAt.force_out_of_stock && find(pCols, /^force_out_of_stock$/i);
  if (force) add('force_out_of_stock', 'Out-of-stock switch', `A product with ${force} on is offered with 0 stock.`, (x) => { x.products.fields.force_out_of_stock = force; });

  const approval = others.find(([t, c]) => /(verification|approval|moderation|review_status)/i.test(t) && t !== P.table && productLink(c) && find(c, /^(approval_|verification_)?status$/i));
  if (approval && !(P.joins || []).some((j) => j.table === approval[0])) {
    const [t, c] = approval;
    const status = find(c, /^(approval_|verification_)status$/i, /^status$/i);
    let value = (enumOf(c, status) || []).find((v) => /^(approved|verified)$/i.test(v));
    if (!value && !enumOf(c, status)) {
      const [rows] = await pool.query(`SELECT DISTINCT ${ident(status)} AS v FROM ${ident(t)} LIMIT 50`);
      value = rows.map((r) => r.v).find((v) => /^(approved|verified)$/i.test(String(v)));
    }
    if (value) add('approval', 'Only approved products', `Products without a "${value}" row in ${t} are not offered.`, (x) => { x.products.joins = [...(x.products.joins || []), { table: t, column: productLink(c), parent: x.products.key, filter: [{ column: status, equals: value }], required: true, fields: {} }]; });
  }

  if (!m.attributes) {
    // a table kept for ONDC before a general one
    const hit = [...others].sort(([a], [b]) => /ondc/i.test(b) - /ondc/i.test(a)).find(([t, c]) => /attribute/i.test(t) && /product|variant/i.test(t) && productLink(c) && find(c, /^attribute_(key|name|code)$/i) && find(c, /^attribute_value$/i, /^value$/i));
    if (hit) {
      const [t, c] = hit;
      const section = { table: t, productKey: productLink(c), ...(variantLink(c) ? { variantKey: variantLink(c) } : {}), name: find(c, /^attribute_(key|name|code)$/i), value: find(c, /^attribute_value$/i, /^value$/i) };
      add('attributes', 'Brand, colour, size, fabric of each product', `Read from ${t}.`, (x) => { x.attributes = section; });
    }
  }

  if (!P.serviceable) {
    const mode = find(pCols, /^(availability|serviceability)_mode$/i);
    const modes = (mode && enumOf(pCols, mode)) || [];
    const lists = [];
    for (const [kind, word] of [['pincode', /pincode/i], ['city', /cit(y|ies)/i]]) {
      const value = modes.find((v) => word.test(v));
      const hit = value && others.find(([t, c]) => word.test(t) && /serviceable|delivery/i.test(t) && productLink(c) && find(c, word));
      if (hit) lists.push({ mode: value, kind, table: hit[0], productKey: productLink(hit[1]), column: find(hit[1], word) });
    }
    if (lists.length) add('serviceable', 'Delivery area of each product', `Follows ${P.table}.${mode}: ${lists.map((l) => l.table).join(', ')}.`, (x) => { x.products.serviceable = { column: mode, lists }; });
  }

  // variants
  if (ownVariants && vCols) {
    const parent = !V.parentKey && find(vCols, /^parent_(variant_)?id$/i);
    if (parent) add('parent_variant', 'Sell only the last level of variants', `A variant that has its own sub-variants (${parent}) is not offered itself.`, (x) => { x.variants.parentKey = parent; });
    if (!V.images) {
      const hit = others.find(([t, c]) => /variant.*(image|photo|media)/i.test(t) && variantLink(c) && find(c, /^(image_)?url$/i, /^image(_path)?$/i));
      if (hit) add('variant_images', 'Pictures of each variant', `Read from ${hit[0]}, shown before the product's own.`, (x) => { x.variants.images = { table: hit[0], variantKey: variantLink(hit[1]), url: find(hit[1], /^(image_)?url$/i, /^image(_path)?$/i), ...(find(hit[1], /^sort_order$/i, /^position$/i) ? { orderBy: find(hit[1], /^sort_order$/i, /^position$/i) } : {}) }; });
    }
    const sku = plainColumn((V.fields || {}).sku);
    if (V.itemId !== 'key' && sku && vCols.has(sku)) {
      const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ident(V.table)} WHERE ${ident(sku)} IS NOT NULL AND ${ident(sku)} NOT REGEXP '^[A-Za-z0-9_]{1,34}$'`);
      if (Number(row.n)) add('item_id', 'Item ids the network accepts', `${row.n} SKU(s) have characters ONDC rejects. Ids become prod_<product>_var_<variant>; ids already published still work.`, (x) => { x.variants.itemId = 'key'; });
    }
    const st = V.stock;
    const sCols = st && st.table && s.get(st.table);
    if (sCols) {
      const reserved = !st.reserved && find(sCols, /^(qty_|quantity_)?reserved(_qty|_quantity)?$/i);
      if (reserved) add('stock_reserved', 'Reserve stock for ONDC orders', `Pieces sold move to ${st.table}.${reserved} until delivery, as for the site's own orders. Apply only if the site's own orders lower ${plainColumn(st.column)} too.`, (x) => { x.variants.stock.reserved = reserved; });
      if (!st.ledger) {
        const word = st.table.replace(/s$/, '').replace(/y$/, '');
        const hit = others.find(([t, c]) => t !== st.table && /(movement|transaction|ledger|log)/i.test(t) && find(c, new RegExp(`^${word}(y|ies|s)?_id$`, 'i')) && find(c, /^(qty|quantity)_?(delta|change)$/i));
        if (hit) {
          const [t, c] = hit;
          const type = find(c, /^(movement_|transaction_)?type$/i);
          const kinds = (type && enumOf(c, type)) || [];
          const kind = (re) => { const v = kinds.find((k) => re.test(k)); return v ? { [type]: v } : {}; };
          const columns = { stock_id: find(c, new RegExp(`^${word}(y|ies|s)?_id$`, 'i')), quantity: find(c, /^(qty|quantity)_?(delta|change)$/i) };
          if (find(c, /^reference(_id)?$/i)) columns.reference = find(c, /^reference(_id)?$/i);
          if (find(c, /^(note|notes|comment|remarks)$/i)) columns.comment = find(c, /^(note|notes|comment|remarks)$/i);
          const section = { table: t, columns, out: kind(/^(out|sale)$/i), in: kind(/^(in|return|restock)$/i) };
          if (Object.keys(kind(/^adjust/i)).length) section.release = kind(/^adjust/i);
          if (!type || (Object.keys(section.out).length && Object.keys(section.in).length)) add('stock_ledger', 'Record stock moves', `A row in ${t} for every ONDC sale and cancellation.`, (x) => { x.variants.stock.ledger = section; });
        }
      }
    }
  }
  return out;
};

const readMapping = () => {
  if (!fs.existsSync(connectorIndex.MAPPING_FILE)) return null;
  return JSON.parse(fs.readFileSync(connectorIndex.MAPPING_FILE, 'utf8'));
};

const errorKey = (e) => `${e.path}|${e.message}`;

/** The mapping with these improvements, or an error when one of them does not hold up against the database. */
const withAdvice = async (mapping, ids) => {
  const next = structuredClone(mapping);
  for (const a of (await advise(mapping)).filter((x) => ids.includes(x.id))) a.apply(next);
  const before = new Set((await validate(mapping, { pool })).errors.map(errorKey));
  const fresh = (await validate(next, { pool })).errors.filter((e) => !before.has(errorKey(e)));
  if (fresh.length) throw fail(422, fresh.map((e) => `${e.path}: ${e.message}`).join('\n'));
  return next;
};

const list = async () => {
  const mapping = readMapping();
  return { items: mapping ? (await advise(mapping)).map(({ id, title, detail }) => ({ id, title, detail, fix: ['order_status', 'item_id'].includes(id) || id.startsWith('filter_') })) : [] };
};

const apply = async (req) => {
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some((i) => typeof i !== 'string')) throw fail(422, 'ids are required');
  const mapping = readMapping();
  if (!mapping) throw fail(409, 'This site has no data mapping.');
  const next = await withAdvice(mapping, ids);
  const file = connectorIndex.MAPPING_FILE;
  fs.copyFileSync(file, `${file}.bak`);
  const tmp = path.join(path.dirname(file), '.ondc.mapping.tmp');
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, file);
  connectorIndex.resetConnector();
  invalidate();
  return list();
};

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.advice] ${req.method}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const router = () => {
  const r = express.Router();
  r.use(host.auth.requireRole('admin'));
  r.get('/', wrap(list));
  r.post('/', wrap(apply));
  return r;
};

module.exports = { advise, withAdvice, router };
