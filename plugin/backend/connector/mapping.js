/**
 * Mapping connector — any website schema, described in ondc.mapping.json, read and written without
 * changing the site's code or tables. Implements the same operations as native.js and returns the
 * same canonical rows (canonical.js), so the ONDC builders cannot tell the two apart.
 *
 * Shape of the mapping (see mapping.example.json for a full one):
 *
 *   products    { table, key, filter?, fields: { canonical: expr } }          required
 *   variants    { table?, key?, productKey?, filter?, fields, stock }          table omitted = each product is its own variant
 *     stock       { column: expr } | { table, key, variantKey, column, filter? } | { fixed: n }
 *   images      { table, productKey, url, primary?, orderBy? }                 or products.fields.image_url
 *   categories  { table, key, fields: { name, parent_id?, slug?, ondc_category_code? } }
 *   orders      { table, key, columns: { canonical: column }, fixed?, statusMap?, paymentStatusMap?, amountsIn? }
 *   orderLines  { table, orderKey, columns, fixed?, amountsIn? }
 *   statusHistory { table, orderKey, columns: { status, comment }, fixed? }
 *   shipments   { table, orderKey, fields }                                    read only
 *   providers   { table, key, productKey, filter?, fields, joins? }            multi-vendor sites (providers.js)
 *
 * Optional, for marketplace schemas:
 *   products.joins      as providers.joins: more tables with fields of the product; required drops the product
 *   products.serviceable { column, lists: [{ mode, kind: 'pincode'|'city', table, productKey, column }] }
 *   attributes          { table, productKey, variantKey?, name, value }         one row per attribute (brand, colour, …)
 *   variants.itemId     'key': item ids are prod_<product>_var_<variant>, not the sku; old sku ids still resolve
 *   variants.parentKey  column naming a parent variant: a variant that has children is not sold itself
 *   variants.images     { table, variantKey, url, orderBy? }
 *   stock.reserved      column that holds pieces sold but not delivered yet
 *   stock.ledger        { table, columns: { stock_id, quantity, reference, comment }, out, in, release }  a row per stock move
 *   defaults    { ondcEnabled: true, ondcDomain, returnable, cancellable, returnWindowDays: n | { domain: n } }
 *
 * Expressions are dsl.js; every identifier is checked against INFORMATION_SCHEMA before use and
 * every value is a ? parameter. The ONDC switch per product and the order links live in the
 * plugin's own tables (migrations/003), never on the site's.
 */
const { pool: defaultPool } = require('../db');
const { defaultDomain } = require('../config');
const { compile, where, ident, plainColumn, MappingError } = require('./dsl');

const CHANNEL = 'ondc_isn';

/** An item id made from keys, when both are plain: ONDC allows 36 characters and, in some domains, no hyphen or slash. */
const keyItemId = (productKey, variantKey) => {
  const id = `prod_${productKey}_var_${variantKey}`;
  return /^[A-Za-z0-9]+$/.test(String(productKey)) && /^[A-Za-z0-9]+$/.test(String(variantKey)) && id.length <= 34 ? id : null;
};
const KEY_ITEM_ID = /^prod_([A-Za-z0-9]+)_var_([A-Za-z0-9]+)$/;

/** A site's yes / no / default word as 1 / 0 / the mapping's defaults.returnable or .cancellable; numbers and unmapped values stay as they are. */
const choice = (v, byDefault) => {
  if (typeof v !== 'string' || /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return v;
  if (/^\s*(default|)\s*$/i.test(v)) return byDefault ? 1 : 0;
  return flag(v);
};

/** Attribute names as sites write them → what the catalogue calls them. */
const ATTRIBUTE_NAMES = { color: 'colour', color_name: 'colour_name', sizechart: 'size_chart' };
const ATTRIBUTES = new Set(['brand', 'gender', 'colour', 'colour_name', 'size', 'size_chart', 'fabric', 'material', 'pattern']);

/** A site flag as 1/0: numbers, booleans and words like yes / active / enabled / live. */
const flag = (v) => {
  if (typeof v === 'number' || typeof v === 'boolean') return v ? 1 : 0;
  const t = String(v ?? '').trim().toLowerCase();
  if (/^(y|yes|true|on|active|enabled|live|published|available)$/.test(t)) return 1;
  return Number(t) > 0 ? 1 : 0;
};
const PRODUCT_DEFAULTS = {
  title: null, description: null, category_id: null, hsn_code: null, tax_rate_percent: null,
  base_price: null, compare_at_price: null, ondc_category: null, created_at: null, updated_at: null,
};

/** Every table:column of the current database: Map(table → Map(column → { type, extra, key, nullable, hasDefault })). */
const loadSchema = async (pool) => {
  const [rows] = await pool.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, DATA_TYPE AS type, EXTRA AS extra, COLUMN_KEY AS k,
            IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLUMN_TYPE AS ct
       FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`,
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.t)) out.set(r.t, new Map());
    out.get(r.t).set(r.c, {
      type: r.type, extra: r.extra || '', key: r.k || '', nullable: r.n === 'YES', hasDefault: r.d !== null && r.d !== undefined, columnType: r.ct || '',
    });
  }
  return out;
};

/** The variants entity with its defaults filled: no table means the product row is the variant. */
const variantsOf = (m) => {
  const v = m.variants || {};
  if (v.table) return { key: 'id', ...v };
  return { ...v, table: m.products.table, key: m.products.key, productKey: m.products.key, filter: v.filter || m.products.filter };
};

const create = (mapping, { pool = defaultPool } = {}) => {
  if (!mapping || !mapping.products || !mapping.products.table) throw new MappingError('the mapping has no products.table');
  const m = mapping;
  const defaults = m.defaults || {};
  const V = variantsOf(m);
  const G = m.providers && m.providers.table ? m.providers : null;
  let schemaPromise = null;
  const schema = () => {
    if (!schemaPromise) schemaPromise = loadSchema(pool).catch((err) => { schemaPromise = null; throw err; });
    return schemaPromise;
  };
  const columnCheck = (s, table) => {
    if (!s.has(table)) throw new MappingError(`table "${table}" does not exist`);
    return (c) => s.get(table).has(c);
  };

  /* ---------- reading ---------- */

  /** SELECT for an entity: its key as __key, each field as its canonical name, plus extra columns. */
  const select = async (entity, { extra = [], conditions = [], orderBy = null, alias = 't' } = {}) => {
    const s = await schema();
    const has = columnCheck(s, entity.table);
    const cols = [`${alias}.${ident(entity.key)} AS __key`];
    const params = [];
    for (const x of extra) { cols.push(`${x.sql} AS ${ident(x.as)}`); params.push(...(x.params || [])); }
    for (const [name, expr] of Object.entries(entity.fields || {})) {
      const c = compile(expr, alias, has);
      cols.push(`${c.sql} AS ${ident(name)}`);
      params.push(...c.params);
    }
    const f = where(entity.filter, alias, has);
    const conds = [...f.sql];
    params.push(...f.params);
    for (const c of conditions) { conds.push(c.sql); params.push(...(c.params || [])); }
    const sql = `SELECT ${cols.join(', ')} FROM ${ident(entity.table)} ${alias}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''}${orderBy ? ` ORDER BY ${orderBy}` : ''}`;
    const [rows] = await pool.query(sql, params);
    return rows;
  };

  /** A field of an entity compiled for use in a condition. */
  const fieldSql = async (entity, name, alias = 't') => {
    const s = await schema();
    const expr = (entity.fields || {})[name];
    if (expr === undefined) throw new MappingError(`${entity.table}: field "${name}" is not mapped`);
    return compile(expr, alias, columnCheck(s, entity.table));
  };

  /** Add each join's fields to rows that carry its parent column as __j<i>; a required join that finds nothing drops the row. */
  const parentColumns = async (entity, path) => {
    const has = columnCheck(await schema(), entity.table);
    return (entity.joins || []).map((j, i) => {
      if (!has(j.parent)) throw new MappingError(`${path}.joins: column "${j.parent}" does not exist in ${entity.table}`);
      return { sql: `t.${ident(j.parent)}`, as: `__j${i}` };
    });
  };
  const addJoins = async (entity, rows) => {
    const joins = entity.joins || [];
    const found = await Promise.all(joins.map((j, i) => {
      const parents = [...new Set(rows.map((r) => r[`__j${i}`]).filter((v) => v !== null && v !== undefined))];
      return parents.length
        ? select({ ...j, key: j.column }, { conditions: [{ sql: `t.${ident(j.column)} IN (?)`, params: [parents] }], orderBy: j.orderBy ? `t.${ident(j.orderBy)}` : null })
        : [];
    }));
    let out = rows;
    for (const [i, j] of joins.entries()) {
      const byParent = new Map();
      for (const f of found[i]) if (!byParent.has(String(f.__key))) byParent.set(String(f.__key), f);
      out = out.filter((r) => {
        const hit = byParent.get(String(r[`__j${i}`]));
        delete r[`__j${i}`];
        if (!hit) return !j.required;
        const { __key, ...fields } = hit;
        Object.assign(r, fields);
        return true;
      });
    }
    return out;
  };

  /** product key → { product: {name: value}, variants: Map(variant key → {name: value}) } */
  const attributesFor = async (ids) => {
    const A = m.attributes;
    const out = new Map();
    if (!A || !A.table || !ids.length) return out;
    const has = columnCheck(await schema(), A.table);
    for (const c of [A.productKey, A.variantKey]) if (c && !has(c)) throw new MappingError(`attributes: column "${c}" does not exist`);
    const name = compile(A.name, 'a', has);
    const value = compile(A.value, 'a', has);
    const [rows] = await pool.query(
      `SELECT a.${ident(A.productKey)} AS p, ${A.variantKey ? `a.${ident(A.variantKey)}` : 'NULL'} AS v, ${name.sql} AS n, ${value.sql} AS val
         FROM ${ident(A.table)} a WHERE a.${ident(A.productKey)} IN (?)`, [...name.params, ...value.params, ids],
    );
    for (const r of rows) {
      const raw = String(r.n ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
      const n = ATTRIBUTE_NAMES[raw] || raw;
      const val = String(r.val ?? '').trim();
      if (!ATTRIBUTES.has(n) || !val) continue;
      if (!out.has(String(r.p))) out.set(String(r.p), { product: {}, variants: new Map() });
      const entry = out.get(String(r.p));
      let into = entry.product;
      if (r.v !== null) {
        if (!entry.variants.has(String(r.v))) entry.variants.set(String(r.v), {});
        into = entry.variants.get(String(r.v));
      }
      if (into[n] === undefined) into[n] = val;
    }
    return out;
  };

  const settingsFor = async (keys) => {
    if (!keys.length) return new Map();
    const [rows] = await pool.query('SELECT * FROM ondcp_product_settings WHERE product_key IN (?)', [keys.map(String)]);
    return new Map(rows.map((r) => [String(r.product_key), r]));
  };

  /** The site's own attributes, under the ONDC overrides saved from the console. */
  const mergeMetadata = (attributes, saved) => {
    if (!attributes || !Object.keys(attributes.product).length) return saved;
    let own = saved;
    if (typeof own === 'string') { try { own = JSON.parse(own); } catch { own = {}; } }
    return JSON.stringify({ ...attributes.product, ...(own && typeof own === 'object' ? own : {}) });
  };

  const productRows = async (conditions = [], orderBy = null) => {
    const extra = [];
    if (G) {
      if (!columnCheck(await schema(), m.products.table)(G.productKey)) throw new MappingError(`providers.productKey "${G.productKey}" does not exist`);
      extra.push({ sql: `t.${ident(G.productKey)}`, as: '__provider' });
    }
    extra.push(...await parentColumns(m.products, 'products'));
    const raw = await addJoins(m.products, await select(m.products, { extra, conditions, orderBy }));
    const keys = raw.map((r) => r.__key);
    const [settings, attributes] = await Promise.all([settingsFor(keys), attributesFor(keys)]);
    const rows = raw.map(({ __key, __provider, ...rest }) => {
      const st = settings.get(String(__key)) || {};
      const domain = st.ondc_domain || rest.ondc_domain || defaults.ondcDomain || defaultDomain();
      const returnable = choice(rest.is_returnable, defaults.returnable === true);
      // the shop's own window, for a returnable product that names none
      const days = defaults.returnWindowDays && typeof defaults.returnWindowDays === 'object' ? defaults.returnWindowDays[domain] : defaults.returnWindowDays;
      const enabled = st.ondc_enabled ?? (defaults.ondcEnabled === false ? 0 : 1);
      return {
        ...PRODUCT_DEFAULTS,
        ...rest,
        id: __key,
        is_published: 1,
        ondc_enabled: Number(enabled) ? 1 : 0,
        ondc_domain: domain,
        ondc_metadata: mergeMetadata(attributes.get(String(__key)), st.ondc_metadata ?? rest.ondc_metadata ?? null),
        ...(rest.is_returnable === undefined ? {} : { is_returnable: returnable }),
        ...(Number(days) > 0 && Number(returnable) === 1 && !(Number(rest.return_window_days) > 0) ? { return_window_days: Number(days) } : {}),
        ...(rest.is_cancellable === undefined ? {} : { is_cancellable: choice(rest.is_cancellable, defaults.cancellable !== false) }),
        ...(rest.force_out_of_stock === undefined ? {} : { force_out_of_stock: flag(rest.force_out_of_stock) }),
        ...(G ? { provider_key: __provider ?? null } : {}),
      };
    });
    await attachCategories(rows);
    return rows;
  };

  /* ---------- sellers of a multi-vendor site ---------- */

  /** Raw seller rows: { key, name, phone, … }, with each join's fields added; a required join that finds nothing drops the seller. */
  const listProviders = async () => {
    if (!G) return [];
    const extra = await parentColumns(G, 'providers');
    const rows = await addJoins(G, await select(G, { extra, orderBy: `t.${ident(G.key)}` }));
    return rows.map(({ __key, ...r }) => ({ ...r, key: __key }));
  };

  const productsByKeys = async (ids) => {
    if (!ids.length) return [];
    return productRows([{ sql: `t.${ident(m.products.key)} IN (?)`, params: [ids] }]);
  };

  const categoriesByIds = async (ids) => {
    if (!m.categories || !ids.length) return [];
    const rows = await select(m.categories, { conditions: [{ sql: `t.${ident(m.categories.key)} IN (?)`, params: [ids] }] });
    return rows.map(({ __key, ...rest }) => ({ parent_id: null, slug: null, ondc_category_code: null, ...rest, id: __key }));
  };

  const attachCategories = async (products) => {
    const ids = [...new Set(products.map((p) => p.category_id).filter((x) => x !== null && x !== undefined))];
    const cats = new Map((await categoriesByIds(ids)).map((c) => [String(c.id), c]));
    for (const p of products) {
      const c = cats.get(String(p.category_id));
      if (p.category_name === undefined) p.category_name = c ? c.name : null;
      if (p.category_slug === undefined) p.category_slug = c ? c.slug : null;
      if (p.category_ondc_code === undefined) p.category_ondc_code = c ? c.ondc_category_code : null;
    }
  };

  /** The stock expression for alias `t` of the variants table, as an extra SELECT column. */
  const stockColumn = async () => {
    const st = V.stock || { fixed: 0 };
    const s = await schema();
    if ('fixed' in st) return { sql: '?', params: [Number(st.fixed) || 0], as: '__stock' };
    if (st.table) {
      const has = columnCheck(s, st.table);
      const col = compile(st.column, 's', has);
      const f = where(st.filter, 's', has);
      if (!has(st.variantKey)) throw new MappingError(`stock.variantKey "${st.variantKey}" does not exist`);
      return {
        sql: `(SELECT COALESCE(SUM(${col.sql}), 0) FROM ${ident(st.table)} s WHERE s.${ident(st.variantKey)} = t.${ident(V.key)}${f.sql.length ? ` AND ${f.sql.join(' AND ')}` : ''})`,
        params: [...col.params, ...f.params],
        as: '__stock',
      };
    }
    const c = compile(st.column, 't', columnCheck(s, V.table));
    return { sql: `COALESCE(${c.sql}, 0)`, params: c.params, as: '__stock' };
  };

  /** Attributes kept per variant fill what the variants table does not say. */
  const variantAttributes = (row, entry, key) => {
    const own = entry && entry.variants.get(String(key));
    if (!own) return {};
    const out = {};
    for (const [field, name] of [['size', 'size'], ['color_hex', 'colour'], ['color_name', 'colour_name']]) {
      if ((row[field] === undefined || row[field] === null || row[field] === '') && own[name]) out[field] = own[name];
    }
    return out;
  };

  /** `sku` is the ONDC item id; with itemId 'key' the site's own sku is kept beside it. */
  const itemIds = (row, product, key) => {
    const sku = row.sku === undefined || row.sku === null ? String(key) : String(row.sku);
    const id = V.itemId === 'key' ? keyItemId(product, key) : null;
    return id ? { sku: id, site_sku: sku } : { sku };
  };

  const variantRows = async (conditions, orderBy = null) => {
    const extra = [{ sql: `t.${ident(V.productKey)}`, as: '__product' }, await stockColumn()];
    const conds = [...conditions];
    if (V.parentKey) {
      if (!columnCheck(await schema(), V.table)(V.parentKey)) throw new MappingError(`variants.parentKey "${V.parentKey}" does not exist`);
      conds.push({ sql: `NOT EXISTS (SELECT 1 FROM ${ident(V.table)} child WHERE child.${ident(V.parentKey)} = t.${ident(V.key)})` });
    }
    const raw = await select(V, { extra, conditions: conds, orderBy });
    const attributes = m.attributes && m.attributes.variantKey ? await attributesFor([...new Set(raw.map((r) => r.__product))]) : new Map();
    return raw.map(({ __key, __product, __stock, ...rest }) => ({
      variant_name: null,
      final_price: null,
      ...rest,
      ...variantAttributes(rest, attributes.get(String(__product)), __key),
      ...itemIds(rest, __product, __key),
      id: __key,
      product_id: __product,
      is_active: rest.is_active === undefined ? 1 : flag(rest.is_active),
      stock: Math.max(0, parseInt(__stock, 10) || 0),
      stock_updated_at: rest.stock_updated_at || null,
    }));
  };

  /** Variants whose sku is one of these (sku unmapped = the variant key is the sku). */
  const variantsBySku = async (skus) => {
    if (!skus.length) return [];
    const sku = (V.fields || {}).sku !== undefined ? await fieldSql(V, 'sku') : { sql: `t.${ident(V.key)}`, params: [] };
    if (V.itemId !== 'key') return variantRows([{ sql: `${sku.sql} IN (?)`, params: [...sku.params, skus.map(String)] }]);
    const wanted = new Set(skus.map(String));
    const keys = [...wanted].map((id) => KEY_ITEM_ID.exec(id)).filter(Boolean).map((hit) => hit[2]);
    const rows = await variantRows([keys.length
      ? { sql: `(t.${ident(V.key)} IN (?) OR ${sku.sql} IN (?))`, params: [keys, ...sku.params, [...wanted]] }
      : { sql: `${sku.sql} IN (?)`, params: [...sku.params, [...wanted]] }]);
    // an id published before the change still names the same variant
    return rows.flatMap((r) => [
      ...(wanted.has(r.sku) ? [r] : []),
      ...(r.site_sku !== undefined && wanted.has(r.site_sku) ? [{ ...r, sku: r.site_sku }] : []),
    ]);
  };

  /** products.fields.image_url, one cover per product: the image source when no images table is mapped, else its fallback. */
  const coverRows = async (productIds) => {
    if (!productIds.length || (m.products.fields || {}).image_url === undefined) return [];
    const rows = await select({ ...m.products, fields: { image_url: m.products.fields.image_url } },
      { conditions: [{ sql: `t.${ident(m.products.key)} IN (?)`, params: [productIds] }] });
    return rows.filter((r) => r.image_url).map((r) => ({ product_id: r.__key, image_url: r.image_url, is_primary: 1 }));
  };

  const imagesFor = async (productIds) => {
    if (!productIds.length) return [];
    if (m.images && m.images.table) {
      const im = m.images;
      const s = await schema();
      const has = columnCheck(s, im.table);
      const url = compile(im.url, 'i', has);
      const primary = im.primary ? compile(im.primary, 'i', has) : { sql: '0', params: [] };
      const order = [primary.sql === '0' ? null : `${primary.sql} DESC`, im.orderBy ? `i.${ident(im.orderBy)}` : null].filter(Boolean);
      if (!has(im.productKey)) throw new MappingError(`images.productKey "${im.productKey}" does not exist`);
      const [rows] = await pool.query(
        `SELECT i.${ident(im.productKey)} AS product_id, ${url.sql} AS image_url, ${primary.sql} AS is_primary
           FROM ${ident(im.table)} i WHERE i.${ident(im.productKey)} IN (?)${order.length ? ` ORDER BY ${order.join(', ')}` : ''}`,
        // SELECT url, primary · WHERE ids · ORDER BY primary
        [...url.params, ...primary.params, productIds, ...(primary.sql === '0' ? [] : primary.params)],
      );
      const pictured = new Set(rows.map((r) => String(r.product_id)));
      return [...rows, ...await coverRows(productIds.filter((id) => !pictured.has(String(id))))];
    }
    return coverRows(productIds);
  };

  /** variant key → its own pictures. */
  const variantImagesFor = async (variants) => {
    const im = V.images;
    const out = new Map();
    if (!im || !im.table || !variants.length) return out;
    const has = columnCheck(await schema(), im.table);
    for (const c of [im.variantKey, im.orderBy]) if (c && !has(c)) throw new MappingError(`variants.images: column "${c}" does not exist`);
    const url = compile(im.url, 'i', has);
    const [rows] = await pool.query(
      `SELECT i.${ident(im.variantKey)} AS v, ${url.sql} AS image_url FROM ${ident(im.table)} i WHERE i.${ident(im.variantKey)} IN (?)${im.orderBy ? ` ORDER BY i.${ident(im.orderBy)}` : ''}`,
      [...url.params, variants.map((v) => v.id)],
    );
    for (const r of rows) {
      if (!r.image_url) continue;
      if (!out.has(String(r.v))) out.set(String(r.v), []);
      out.get(String(r.v)).push(r.image_url);
    }
    return out;
  };

  /** Which of these products do not go to the buyer's pincode or city (products.serviceable). */
  const undeliverable = async (productIds, { pincode, city } = {}) => {
    const S = m.products.serviceable;
    if (!S || !S.column || !productIds.length) return [];
    const has = columnCheck(await schema(), m.products.table);
    const mode = compile(S.column, 't', has);
    const [rows] = await pool.query(
      `SELECT t.${ident(m.products.key)} AS k, ${mode.sql} AS mode FROM ${ident(m.products.table)} t WHERE t.${ident(m.products.key)} IN (?)`,
      [...mode.params, productIds],
    );
    const out = [];
    for (const l of S.lists || []) {
      const value = String((l.kind === 'city' ? city : pincode) || '').trim();
      const limited = rows.filter((r) => String(r.mode) === String(l.mode)).map((r) => r.k);
      if (!value || !limited.length) continue;
      const lHas = columnCheck(await schema(), l.table);
      for (const c of [l.productKey, l.column]) if (!lHas(c)) throw new MappingError(`products.serviceable: column "${c}" does not exist in ${l.table}`);
      const [served] = await pool.query(
        `SELECT DISTINCT ${ident(l.productKey)} AS k FROM ${ident(l.table)} WHERE ${ident(l.productKey)} IN (?) AND LOWER(TRIM(${ident(l.column)})) = ?`,
        [limited, value.toLowerCase()],
      );
      const ok = new Set(served.map((r) => String(r.k)));
      out.push(...limited.filter((k) => !ok.has(String(k))));
    }
    return out;
  };

  /* ---------- orders ---------- */

  const O = m.orders || null;
  const statusToSite = (s) => (O && O.statusMap && O.statusMap[s] !== undefined ? O.statusMap[s] : s);
  const statusFromSite = (v) => {
    const hit = O && O.statusMap && Object.entries(O.statusMap).find(([, site]) => String(site) === String(v));
    return hit ? hit[0] : v;
  };
  const paymentToSite = (s) => (O && O.paymentStatusMap && O.paymentStatusMap[s] !== undefined ? O.paymentStatusMap[s] : s);
  const amount = (entity, rupeesString) => (entity && entity.amountsIn === 'paise' ? Math.round(Number(rupeesString) * 100) : rupeesString);

  /** INSERT of canonical `values` through an entity's `columns` + `fixed`; only mapped fields are written. */
  const insertMapped = async (conn, entity, values, s) => {
    const has = columnCheck(s, entity.table);
    const cols = [];
    const params = [];
    for (const [canonicalName, expr] of Object.entries(entity.columns || {})) {
      if (!(canonicalName in values)) continue;
      const col = plainColumn(expr);
      if (!col || !has(col)) throw new MappingError(`${entity.table}.${canonicalName} must name a column of ${entity.table}`);
      cols.push(ident(col));
      params.push(values[canonicalName]);
    }
    for (const [col, value] of Object.entries(entity.fixed || {})) {
      if (!has(col)) throw new MappingError(`${entity.table}: fixed column "${col}" does not exist`);
      cols.push(ident(col));
      params.push(value);
    }
    const [result] = await conn.query(`INSERT INTO ${ident(entity.table)} (${cols.join(', ')}) VALUES (?)`, [params]);
    return result;
  };

  /** One row in the site's stock ledger, when it is mapped. */
  const stockLedger = async (conn, kind, values, s) => {
    const L = (V.stock || {}).ledger;
    if (!L || !L.table || (kind === 'release' && !L.release)) return;
    await insertMapped(conn, { ...L, fixed: { ...L.fixed, ...L[kind] } }, values, s);
  };

  /** The order is delivered, or on its way back: its pieces are no longer reserved. Once per order. */
  const releaseReserved = async (localOrderId) => {
    if (!(V.stock || {}).reserved) return null;
    let released = null;
    const s = await schema();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[link]] = await conn.query('SELECT * FROM ondcp_order_links WHERE local_order_id = ? LIMIT 1 FOR UPDATE', [localOrderId]);
      const moves = link && !link.restocked_at ? parseMoves(link) : [];
      const held = moves.filter((mv) => mv.reserved && !mv.released);
      for (const mv of held) {
        await conn.query(`UPDATE ${ident(mv.table)} SET ${ident(mv.reserved)} = GREATEST(${ident(mv.reserved)} - ?, 0) WHERE ${ident(mv.key)} = ?`, [mv.qty, mv.id]);
        await stockLedger(conn, 'release', { stock_id: mv.id, quantity: 0, reference: link.channel_order_id, comment: `ONDC order ${link.channel_order_id}: reservation of ${mv.qty} released` }, s);
        mv.released = true;
      }
      released = { stock: held.length, ledger: held.length && V.stock.ledger && V.stock.ledger.table && V.stock.ledger.release ? held.length : 0 };
      if (held.length) await conn.query('UPDATE ondcp_order_links SET stock_moves = ? WHERE channel_order_id = ?', [JSON.stringify(moves), link.channel_order_id]);
      await conn.commit();
      return released;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  };
  const parseMoves = (link) => { try { return JSON.parse(link.stock_moves || '[]') || []; } catch { return []; } };

  const createOrder = async (input) => {
    if (!O || !O.table) throw new MappingError('the mapping has no orders.table, so ONDC orders cannot be saved');
    const s = await schema();
    const lockName = `ondc_confirm:${input.channelOrderId}`.slice(0, 64);
    const conn = await pool.getConnection();
    let locked = false;
    const skipped = [];
    try {
      const [[lockRow]] = await conn.query('SELECT GET_LOCK(?, 10) AS got', [lockName]);
      locked = Boolean(lockRow && Number(lockRow.got) === 1);
      if (!locked) throw new Error(`could not take lock ${lockName}`);
      await conn.beginTransaction();
      try {
        const [[existing]] = await conn.query(
          'SELECT local_order_id FROM ondcp_order_links WHERE channel_order_id = ? FOR UPDATE', [input.channelOrderId],
        );
        if (existing) {
          await conn.commit();
          return { localOrderId: Number(existing.local_order_id), orderNumber: null, created: false };
        }

        // Read through the pool, not conn: plain SELECTs, and the variants are not locked by a sale.
        const variants = await variantsBySku(input.candidateSkus);
        const products = new Map((await productsByKeys([...new Set(variants.map((v) => v.product_id))])).map((p) => [String(p.id), p]));
        const bySku = new Map(variants.map((v) => {
          const p = products.get(String(v.product_id)) || {};
          return [v.sku, {
            variant_id: v.id, sku: v.sku, site_sku: v.site_sku, variant_name: v.variant_name, product_id: v.product_id,
            title: p.title, hsn_code: p.hsn_code, tax_rate_percent: p.tax_rate_percent, provider_key: p.provider_key ?? null,
          }];
        }));
        const lines = input.buildLines(bySku);
        const t = input.totals;
        const money = (paise) => amount(O, (paise / 100).toFixed(2));

        const values = {
          channel: CHANNEL,
          channel_order_id: input.channelOrderId,
          provider_id: input.providerId || null,
          bap_id: input.bapId || null,
          transaction_id: input.transactionId || null,
          provider_key: lines[0]?.variant.provider_key ?? null,
          subtotal_amount: money(t.subtotalPaise),
          tax_amount: money(t.taxPaise),
          shipping_fee: money(t.shippingPaise),
          discount_amount: money(t.discountPaise),
          total_amount: money(t.totalPaise),
          currency: 'INR',
          status: statusToSite('confirmed'),
          payment_status: paymentToSite(input.paymentStatus),
          payment_gateway: input.paymentGateway,
          customer_name: String(input.customer.name || '').slice(0, 150),
          customer_email: String(input.customer.email || '').slice(0, 191),
          customer_phone: String(input.customer.phone || '').slice(0, 20),
          shipping_address_json: JSON.stringify(input.shippingAddress),
          billing_address_json: JSON.stringify(input.billingAddress),
        };
        const numbered = plainColumn((O.columns || {}).order_number);
        let localId = null;
        let orderNumber = null;
        for (let attempt = 0; attempt < 5 && !localId; attempt += 1) {
          orderNumber = `${O.orderNumberPrefix || 'ONDC-'}${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
          try {
            const result = await insertMapped(conn, O, numbered ? { ...values, order_number: orderNumber } : values, s);
            localId = result.insertId;
            if (!localId) throw new MappingError(`${O.table}.${O.key} must be an AUTO_INCREMENT number`);
          } catch (err) {
            if (err.code !== 'ER_DUP_ENTRY' || !numbered || attempt === 4) throw err;
          }
        }

        const L = m.orderLines;
        if (!L || !L.table) skipped.push('order lines');
        const st = V.stock || { fixed: 0 };
        const moves = [];
        for (const line of lines) {
          const v = line.variant;
          if (L && L.table) {
            const lineMoney = (paise) => amount(L, (paise / 100).toFixed(2));
            await insertMapped(conn, { ...L, columns: { order_id: L.orderKey, ...L.columns } }, {
              order_id: localId, product_id: v.product_id, variant_id: v.variant_id,
              product_title: String(v.title || v.sku).slice(0, 255), variant_name: String(v.variant_name || '').slice(0, 150),
              provider_id: input.providerId || null, provider_key: v.provider_key ?? null,
              sku: v.site_sku || v.sku, item_id: v.sku, channel_order_id: input.channelOrderId, unit_price: lineMoney(line.unitPaise), quantity: line.quantity, tax_rate: line.taxRate,
              tax_amount: lineMoney(line.taxPaise), total_price: lineMoney(line.linePaise + line.taxPaise), hsn_code: v.hsn_code || null,
            }, s);
          }
          if ('fixed' in st) continue;
          if (st.table) {
            const has = columnCheck(s, st.table);
            const col = plainColumn(st.column);
            if (!col || !has(col) || !st.key || !has(st.key)) throw new MappingError('stock.table needs key and a plain column to take stock from');
            const f = where(st.filter, 's', has);
            const [rows] = await conn.query(
              `SELECT s.${ident(st.key)} AS k, s.${ident(col)} AS n FROM ${ident(st.table)} s WHERE s.${ident(st.variantKey)} = ?${f.sql.length ? ` AND ${f.sql.join(' AND ')}` : ''} ORDER BY s.${ident(st.key)} FOR UPDATE`,
              [v.variant_id, ...f.params],
            );
            if (!rows.length) { console.warn(`[ondc.mapping] ${input.channelOrderId}: ${v.sku} has no stock row; stock not decremented`); continue; }
            if (st.reserved && !has(st.reserved)) throw new MappingError(`stock.reserved "${st.reserved}" does not exist`);
            // one location that has it all; otherwise the fullest first. The rest is left to the last one: the sale stands.
            rows.sort((a, b) => Number(b.n) - Number(a.n));
            let left = line.quantity;
            for (const [i, row] of rows.entries()) {
              const take = i === rows.length - 1 ? left : Math.min(left, Math.max(0, Number(row.n)));
              if (!take) continue;
              left -= take;
              await conn.query(
                `UPDATE ${ident(st.table)} SET ${ident(col)} = ${ident(col)} - ?${st.reserved ? `, ${ident(st.reserved)} = ${ident(st.reserved)} + ?` : ''} WHERE ${ident(st.key)} = ?`,
                [take, ...(st.reserved ? [take] : []), row.k],
              );
              moves.push({ table: st.table, key: st.key, id: row.k, column: col, qty: take, ...(st.reserved ? { reserved: st.reserved } : {}) });
              await stockLedger(conn, 'out', { stock_id: row.k, quantity: -take, reference: input.channelOrderId, comment: `ONDC order ${input.channelOrderId}` }, s);
              if (!left) break;
            }
          } else {
            const col = plainColumn(st.column);
            if (!col || !columnCheck(s, V.table)(col)) throw new MappingError('stock.column must be a plain column of the variants table to take stock from');
            await conn.query(`UPDATE ${ident(V.table)} SET ${ident(col)} = ${ident(col)} - ? WHERE ${ident(V.key)} = ?`, [line.quantity, v.variant_id]);
            moves.push({ table: V.table, key: V.key, id: v.variant_id, column: col, qty: line.quantity });
          }
        }
        if ('fixed' in st) skipped.push('stock decrement');

        const H = m.statusHistory;
        if (H && H.table) {
          await insertMapped(conn, { ...H, columns: { order_id: H.orderKey, ...H.columns } },
            { order_id: localId, status: statusToSite('confirmed'), comment: input.historyComment }, s);
        } else skipped.push('status history');

        await conn.query(
          'INSERT INTO ondcp_order_links (channel_order_id, local_order_id, order_number, stock_moves) VALUES (?, ?, ?, ?)',
          [input.channelOrderId, localId, numbered ? orderNumber : null, JSON.stringify(moves)],
        );
        await conn.commit();
        if (skipped.length) console.log(`[ondc.mapping] ${input.channelOrderId}: not mapped, skipped: ${skipped.join(', ')}`);
        const wrote = {
          lines: L && L.table ? lines.length : 0, stock: moves.length, ledger: st.ledger && st.ledger.table ? moves.length : 0, history: H && H.table ? 1 : 0,
          variants: variants.length, products: products.size,
        };
        return { localOrderId: localId, orderNumber: numbered ? orderNumber : String(localId), created: true, skipped, wrote };
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      }
    } finally {
      if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
      conn.release();
    }
  };

  const linkFor = async (localOrderId) => {
    const [[row]] = await pool.query('SELECT * FROM ondcp_order_links WHERE local_order_id = ? LIMIT 1', [localOrderId]);
    return row || null;
  };

  const getOrder = async (localOrderId) => {
    if (!O || !O.table) return null;
    const s = await schema();
    const has = columnCheck(s, O.table);
    const fields = {};
    for (const [canonicalName, expr] of Object.entries(O.columns || {})) {
      const col = plainColumn(expr);
      if (col && has(col)) fields[canonicalName] = col;
    }
    const [row] = await select({ table: O.table, key: O.key, fields }, { conditions: [{ sql: `t.${ident(O.key)} = ?`, params: [localOrderId] }] });
    if (!row) return null;
    const { __key, ...rest } = row;
    const link = await linkFor(__key);
    if (O.amountsIn === 'paise') {
      for (const k of ['subtotal_amount', 'tax_amount', 'shipping_fee', 'discount_amount', 'total_amount']) {
        if (rest[k] !== undefined && rest[k] !== null) rest[k] = (Number(rest[k]) / 100).toFixed(2);
      }
    }
    return {
      tracking_number: null, tracking_url: null, shipped_at: null, delivered_at: null, logistics_carrier: null,
      ...rest,
      id: __key,
      order_number: rest.order_number || (link && link.order_number) || String(__key),
      channel: link ? CHANNEL : (rest.channel || null),
      channel_order_id: link ? link.channel_order_id : (rest.channel_order_id || null),
      status: statusFromSite(rest.status),
    };
  };

  const getOrderBrief = async (localOrderId) => {
    const o = await getOrder(localOrderId);
    return o ? { id: o.id, channel: o.channel, status: o.status } : null;
  };

  const setOrderStatus = async (localOrderId, status) => {
    const col = O && plainColumn((O.columns || {}).status);
    if (!col) return;
    const s = await schema();
    if (!columnCheck(s, O.table)(col)) throw new MappingError(`orders.status column "${col}" does not exist`);
    await pool.query(`UPDATE ${ident(O.table)} SET ${ident(col)} = ? WHERE ${ident(O.key)} = ?`, [statusToSite(status), localOrderId]);
  };

  const addStatusHistory = async (localOrderId, status, comment) => {
    const H = m.statusHistory;
    if (!H || !H.table) return;
    const s = await schema();
    await insertMapped(pool, { ...H, columns: { order_id: H.orderKey, ...H.columns } },
      { order_id: localOrderId, status: statusToSite(status), comment: String(comment).slice(0, 1000) }, s);
  };

  /** Put back exactly the stock createOrder took, once (restocked_at guards a second call). */
  const restockOrder = async (local, ondcOrderId) => {
    const conn = await pool.getConnection();
    let done = { stock: 0, ledger: 0 };
    try {
      await conn.beginTransaction();
      const [[link]] = await conn.query(
        'SELECT * FROM ondcp_order_links WHERE channel_order_id = ? OR local_order_id = ? LIMIT 1 FOR UPDATE',
        [String(ondcOrderId || ''), local.id],
      );
      if (link && !link.restocked_at) {
        const s = await schema();
        const moves = parseMoves(link);
        done = { stock: moves.length, ledger: moves.filter((mv) => mv.table === (V.stock || {}).table).length && V.stock.ledger && V.stock.ledger.table ? moves.length : 0 };
        for (const mv of moves) {
          const held = mv.reserved && !mv.released;
          await conn.query(
            `UPDATE ${ident(mv.table)} SET ${ident(mv.column)} = ${ident(mv.column)} + ?${held ? `, ${ident(mv.reserved)} = GREATEST(${ident(mv.reserved)} - ?, 0)` : ''} WHERE ${ident(mv.key)} = ?`,
            [mv.qty, ...(held ? [mv.qty] : []), mv.id],
          );
          if (mv.table === (V.stock || {}).table) await stockLedger(conn, 'in', { stock_id: mv.id, quantity: mv.qty, reference: link.channel_order_id, comment: `ONDC order ${link.channel_order_id}: cancelled, put back` }, s);
        }
        await conn.query('UPDATE ondcp_order_links SET restocked_at = NOW() WHERE channel_order_id = ?', [link.channel_order_id]);
      }
      await conn.commit();
      return done;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  };

  /* ---------- shipping (read only, optional) ---------- */

  const getShipment = async (localOrderId) => {
    const S = m.shipments;
    if (!S || !S.table) return null;
    const [row] = await select({ table: S.table, key: S.orderKey, fields: S.fields },
      { conditions: [{ sql: `t.${ident(S.orderKey)} = ?`, params: [localOrderId] }] });
    if (!row) return null;
    const { __key, ...rest } = row;
    return { order_id: __key, waybill: null, status_bucket: null, last_status: null, ...rest };
  };

  /* ---------- products by id / sku ---------- */

  const productBySku = async (sku) => {
    const [v] = await variantsBySku([String(sku)]);
    if (!v) return null;
    return (await productsByKeys([v.product_id]))[0] || null;
  };

  const productById = async (id) => (await productsByKeys([id]))[0] || null;

  const variantProductsBySku = async (skus) => {
    const variants = await variantsBySku(skus);
    const products = new Map((await productsByKeys([...new Set(variants.map((v) => v.product_id))])).map((p) => [String(p.id), p]));
    return variants.filter((v) => products.has(String(v.product_id)))
      .map((v) => ({ ...products.get(String(v.product_id)), sku: v.sku, variant_name: v.variant_name, variant_id: v.id }));
  };

  const variantSummaryBySku = async (sku) => {
    const [v] = await variantsBySku([String(sku)]);
    if (!v) return null;
    const p = (await productsByKeys([v.product_id]))[0] || {};
    const [img] = await imagesFor([v.product_id]);
    return {
      variant_id: v.id, final_price: v.final_price, product_id: v.product_id,
      title: p.title || null, base_price: p.base_price ?? null, image_url: img ? img.image_url : null,
    };
  };

  /* ---------- catalogue and quote ---------- */

  const listCatalog = async ({ domain = null, includeDisabled = false } = {}) => {
    const title = (m.products.fields || {}).title !== undefined ? '`title`, __key' : '__key';
    let products = await productRows([], title);
    if (!includeDisabled) products = products.filter((p) => p.ondc_enabled);
    if (domain) products = products.filter((p) => p.ondc_domain === domain);
    if (!products.length) return { products, variants: [], images: [] };
    const ids = products.map((p) => p.id);
    const [variants, pictures] = await Promise.all([
      variantRows([{ sql: `t.${ident(V.productKey)} IN (?)`, params: [ids] }], '__product, __key'),
      imagesFor(ids),
    ]);
    const images = pictures.map((r) => ({ product_id: r.product_id, image_url: r.image_url }));
    const off = new Set(products.filter((p) => p.force_out_of_stock).map((p) => String(p.id)));
    if (off.size) for (const v of variants) if (off.has(String(v.product_id))) v.stock = 0;
    const own = await variantImagesFor(variants);
    if (own.size) for (const v of variants) if (own.has(String(v.id))) v.images = own.get(String(v.id));
    return { products, variants, images };
  };

  const quoteVariants = async (skus) => {
    const variants = (await variantsBySku(skus)).filter((v) => v.is_active);
    const products = new Map((await productsByKeys([...new Set(variants.map((v) => v.product_id))]))
      .filter((p) => p.ondc_enabled).map((p) => [String(p.id), p]));
    return variants.filter((v) => products.has(String(v.product_id))).map((v) => {
      const p = products.get(String(v.product_id));
      return {
        variant_id: v.id, sku: v.sku, variant_name: v.variant_name, product_id: v.product_id, final_price: v.final_price,
        title: p.title, hsn_code: p.hsn_code, tax_rate_percent: p.tax_rate_percent, base_price: p.base_price, ondc_domain: p.ondc_domain,
        compare_at_price: p.compare_at_price, stock: p.force_out_of_stock ? 0 : v.stock, provider_key: p.provider_key ?? null,
      };
    });
  };

  /* ---------- the ONDC switch per product (plugin table) ---------- */

  const productDomain = async (id) => {
    const p = await productById(id);
    return p ? { id: p.id, ondc_domain: p.ondc_domain } : null;
  };

  const upsertEnabled = (id, enabled) => pool.query(
    `INSERT INTO ondcp_product_settings (product_key, ondc_enabled) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE ondc_enabled = VALUES(ondc_enabled)`, [String(id), enabled ? 1 : 0],
  );

  const setProductOndcEnabled = (id, enabled) => upsertEnabled(id, enabled);

  /** Merge ONDC attribute overrides into the plugin's own ondcp_product_settings row (never the site's tables). */
  const setProductOndcMetadata = async (id, patch) => {
    const [[row]] = await pool.query('SELECT ondc_metadata FROM ondcp_product_settings WHERE product_key = ?', [String(id)]);
    let current = {};
    try { current = row && row.ondc_metadata ? JSON.parse(row.ondc_metadata) : {}; } catch { current = {}; }
    await pool.query(
      `INSERT INTO ondcp_product_settings (product_key, ondc_metadata) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE ondc_metadata = VALUES(ondc_metadata)`,
      [String(id), JSON.stringify({ ...current, ...patch })],
    );
    return true;
  };

  const setProductsOndcEnabled = async (ids, enabled, domains) => {
    const products = (await productsByKeys(ids)).filter((p) => !p.ondc_domain || domains.includes(p.ondc_domain));
    for (const p of products) await upsertEnabled(p.id, enabled);
    return products.length;
  };

  return {
    name: 'mapping',
    hasProviders: Boolean(G),
    listProviders,
    mapping: m,
    schema,
    listCatalog,
    quoteVariants,
    createOrder,
    getOrder,
    getOrderBrief,
    setOrderStatus,
    addStatusHistory,
    restockOrder,
    releaseReserved,
    undeliverable,
    getShipment,
    getPickup: async () => null,
    getShipmentEvents: async () => [],
    productBySku,
    productById,
    variantProductsBySku,
    productsByIds: productsByKeys,
    productImages: imagesFor,
    categoriesByIds,
    variantSummaryBySku,
    productDomain,
    setProductOndcEnabled,
    setProductsOndcEnabled,
    setProductOndcMetadata,
    // for validate.js / previews
    variantRows,
    productRows,
  };
};

module.exports = { create, loadSchema, variantsOf };
