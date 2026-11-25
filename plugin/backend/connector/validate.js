/**
 * Check an ondc.mapping.json against the live database, and preview what it produces.
 *
 *   validate(mapping) → { ok, errors: [{ path, message }], warnings: [...] }
 *     errors    the mapping cannot work (missing table/column, bad expression, unmapped required field)
 *     warnings  it works, but something is skipped or published with a fallback
 *   preview(mapping, { limit }) → products as canonical rows, their issues, and the ONDC items built from them
 *
 * Read-only: SELECTs and INFORMATION_SCHEMA only.
 */
const { pool: defaultPool } = require('../db');
const { compile, where, plainColumn } = require('./dsl');
const { enumValues } = require('../providers');
const { create, loadSchema, variantsOf } = require('./mapping');

/** Canonical fields a mapping fills, by entity. required = the connector cannot work without it. */
const CANONICAL = {
  products: {
    required: ['title', 'base_price'],
    recommended: ['description', 'category_id', 'hsn_code', 'tax_rate_percent', 'compare_at_price', 'package_weight', 'time_to_ship'],
    optional: ['short_description', 'ondc_category', 'category_name', 'image_url', 'return_window_days', 'is_returnable', 'is_cancellable',
      'time_to_ship', 'time_unit', 'time_to_ship_hours', 'package_length', 'package_width', 'package_height', 'material', 'fabric', 'gender', 'country_of_origin', 'manufacturer_name', 'manufacturer_address',
      'packer_name', 'packer_address', 'product_weight', 'package_weight', 'size_chart_url', 'ondc_domain', 'force_out_of_stock', 'created_at', 'updated_at'],
  },
  variants: {
    required: ['final_price'],
    recommended: ['sku', 'variant_name'],
    optional: ['is_active', 'size', 'color_name', 'color_hex', 'weight_in_grams', 'barcode_ean', 'updated_at'],
  },
  categories: { required: ['name'], recommended: ['parent_id'], optional: ['slug', 'ondc_category_code'] },
  orders: {
    required: ['status', 'total_amount'],
    recommended: ['order_number', 'customer_name', 'customer_phone', 'shipping_address_json', 'payment_status'],
    optional: ['channel', 'channel_order_id', 'transaction_id', 'bap_id', 'provider_id', 'provider_key', 'subtotal_amount', 'tax_amount', 'shipping_fee', 'discount_amount', 'currency',
      'payment_gateway', 'customer_email', 'billing_address_json', 'tracking_number', 'tracking_url', 'shipped_at', 'delivered_at'],
  },
  orderLines: {
    required: ['quantity'],
    recommended: ['sku', 'unit_price', 'total_price', 'product_title'],
    optional: ['product_id', 'variant_id', 'item_id', 'channel_order_id', 'provider_id', 'provider_key', 'variant_name', 'tax_rate', 'tax_amount', 'hsn_code'],
  },
  statusHistory: { required: ['status'], recommended: ['comment'], optional: [] },
  providers: {
    required: ['name'], recommended: [],
    optional: ['phone', 'email', 'logo', 'pan', 'street', 'locality', 'city', 'state', 'pincode', 'gps', 'latitude', 'longitude', 'description', 'opens', 'closes'],
  },
};

/** The canonical order statuses a statusMap translates. */
const ORDER_STATUSES = ['pending', 'confirmed', 'processing_at_workshop', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'returned'];

const validate = async (mapping, { pool = defaultPool } = {}) => {
  const errors = [];
  const warnings = [];
  const err = (path, message) => errors.push({ path, message });
  const warn = (path, message) => warnings.push({ path, message });
  const s = await loadSchema(pool);
  const table = (path, name) => {
    if (!name) { err(path, 'no table given'); return null; }
    if (!s.has(name)) { err(path, `table "${name}" does not exist`); return null; }
    return s.get(name);
  };
  const column = (path, cols, name) => {
    if (!cols) return false;
    if (!name || !cols.has(name)) { err(path, `column "${name}" does not exist`); return false; }
    return true;
  };
  const expr = (path, cols, e) => {
    try {
      compile(e, 't', (c) => cols.has(c));
    } catch (e2) {
      err(path, e2.message);
    }
  };
  const fieldsOf = (path, cols, fields, spec, { writes = false } = {}) => {
    for (const [name, e] of Object.entries(fields || {})) {
      if (writes && !plainColumn(e)) { err(`${path}.${name}`, 'a written field must be a plain column'); continue; }
      expr(`${path}.${name}`, cols, e);
    }
    for (const f of spec.required) if (!(fields || {})[f]) err(`${path}.${f}`, `required field "${f}" is not mapped`);
    for (const f of spec.recommended) if (!(fields || {})[f]) warn(`${path}.${f}`, `"${f}" is not mapped; a fallback is used`);
  };

  // a value an ENUM column cannot hold: a filter on it matches nothing, a write of it fails
  const notInEnum = (cols, name, values) => {
    const allowed = cols && cols.has(name) ? enumValues(cols.get(name).columnType) : null;
    if (!allowed) return null;
    const bad = values.filter((v) => v !== null && v !== undefined && !allowed.some((a) => a.toLowerCase() === String(v).toLowerCase()));
    return bad.length ? `"${bad.join('", "')}" is not a value of ${name} (${allowed.join(', ')})` : null;
  };
  const filterEnums = (path, cols, filter) => {
    for (const f of Array.isArray(filter) ? filter : []) {
      const bad = notInEnum(cols, f.column, 'equals' in f ? [f.equals] : f.in || []);
      if (bad) err(path, bad);
    }
  };

  // more tables whose fields are added to the row (products.joins, providers.joins)
  const joinsOf = (path, cols, joins, mapped) => {
    if (joins !== undefined && !Array.isArray(joins)) err(`${path}.joins`, 'must be a list');
    for (const [i, j] of (Array.isArray(joins) ? joins : []).entries()) {
      const at = `${path}.joins.${i}`;
      const jCols = table(`${at}.table`, j && j.table);
      if (!jCols) continue;
      column(`${at}.column`, jCols, j.column);
      column(`${at}.parent`, cols, j.parent);
      if (j.orderBy) column(`${at}.orderBy`, jCols, j.orderBy);
      try { where(j.filter, 't', (c) => jCols.has(c)); } catch (e) { err(`${at}.filter`, e.message); }
      filterEnums(`${at}.filter`, jCols, j.filter);
      for (const [name, e] of Object.entries(j.fields || {})) { expr(`${at}.fields.${name}`, jCols, e); mapped.add(name); }
    }
  };

  // An INSERT fails on a NOT NULL column with no default that the mapping never fills.
  const notNullGaps = (path, cols, entity, key) => {
    const written = new Set([...Object.values(entity.columns || {}).map(plainColumn), ...Object.keys(entity.fixed || {}), key]);
    for (const [name, info] of cols) {
      if (written.has(name) || info.nullable || /auto_increment|generated/i.test(info.extra)) continue;
      if (!info.hasDefault) err(`${path}.columns`, `${entity.table}.${name} is NOT NULL with no default, and nothing is mapped to it`);
    }
  };

  if (!mapping || typeof mapping !== 'object') return { ok: false, errors: [{ path: '', message: 'the mapping is not a JSON object' }], warnings };

  // products
  const P = mapping.products || {};
  const pCols = table('products.table', P.table);
  if (pCols) {
    column('products.key', pCols, P.key);
    try { where(P.filter, 't', (c) => pCols.has(c)); } catch (e) { err('products.filter', e.message); }
    filterEnums('products.filter', pCols, P.filter);
    fieldsOf('products.fields', pCols, P.fields, CANONICAL.products);
    joinsOf('products', pCols, P.joins, new Set());
    const S = P.serviceable;
    if (S) {
      expr('products.serviceable.column', pCols, S.column);
      for (const [i, l] of (Array.isArray(S.lists) ? S.lists : []).entries()) {
        const at = `products.serviceable.lists.${i}`;
        const lCols = table(`${at}.table`, l && l.table);
        if (lCols) { column(`${at}.productKey`, lCols, l.productKey); column(`${at}.column`, lCols, l.column); }
        if (l && !['pincode', 'city'].includes(l.kind)) err(`${at}.kind`, 'must be pincode or city');
        const bad = plainColumn(S.column) && notInEnum(pCols, plainColumn(S.column), [l && l.mode]);
        if (bad) err(`${at}.mode`, bad);
      }
    }
  }

  // attributes kept one per row
  const A = mapping.attributes;
  if (A) {
    const aCols = table('attributes.table', A.table);
    if (aCols) {
      column('attributes.productKey', aCols, A.productKey);
      if (A.variantKey) column('attributes.variantKey', aCols, A.variantKey);
      expr('attributes.name', aCols, A.name);
      expr('attributes.value', aCols, A.value);
    }
  }

  // variants
  if (pCols) {
    const V = variantsOf(mapping);
    const vCols = table('variants.table', V.table);
    if (vCols) {
      column('variants.key', vCols, V.key);
      column('variants.productKey', vCols, V.productKey);
      fieldsOf('variants.fields', vCols, V.fields, CANONICAL.variants);
      if (V.itemId !== undefined && !['sku', 'key'].includes(V.itemId)) err('variants.itemId', 'must be sku or key');
      if (V.parentKey) column('variants.parentKey', vCols, V.parentKey);
      if (V.images) {
        const iCols = table('variants.images.table', V.images.table);
        if (iCols) {
          column('variants.images.variantKey', iCols, V.images.variantKey);
          expr('variants.images.url', iCols, V.images.url);
          if (V.images.orderBy) column('variants.images.orderBy', iCols, V.images.orderBy);
        }
      }
      const st = V.stock;
      if (!st) warn('variants.stock', 'no stock mapped: every item is published as out of stock');
      else if ('fixed' in st) warn('variants.stock', `fixed stock ${st.fixed}: published as always available, never decremented`);
      else if (st.table) {
        const sCols = table('variants.stock.table', st.table);
        if (sCols) {
          column('variants.stock.key', sCols, st.key);
          column('variants.stock.variantKey', sCols, st.variantKey);
          if (!plainColumn(st.column)) err('variants.stock.column', 'must be a plain column (stock is decremented on confirm)');
          else column('variants.stock.column', sCols, plainColumn(st.column));
          if (st.reserved) column('variants.stock.reserved', sCols, st.reserved);
          if (st.ledger) {
            const lCols = table('variants.stock.ledger.table', st.ledger.table);
            if (lCols) {
              for (const [name, c] of Object.entries(st.ledger.columns || {})) column(`variants.stock.ledger.columns.${name}`, lCols, plainColumn(c));
              for (const kind of ['fixed', 'out', 'in', 'release']) {
                for (const [col, v] of Object.entries(st.ledger[kind] || {})) {
                  if (!column(`variants.stock.ledger.${kind}.${col}`, lCols, col)) continue;
                  const bad = notInEnum(lCols, col, [v]);
                  if (bad) err(`variants.stock.ledger.${kind}.${col}`, bad);
                }
              }
              notNullGaps('variants.stock.ledger', lCols, { ...st.ledger, fixed: { ...st.ledger.fixed, ...st.ledger.out } }, null);
            }
          }
        }
      } else if (!plainColumn(st.column)) err('variants.stock.column', 'must be a plain column (stock is decremented on confirm)');
      else column('variants.stock.column', vCols, plainColumn(st.column));
    }
  }

  // images
  const I = mapping.images;
  if (I && I.table) {
    const iCols = table('images.table', I.table);
    if (iCols) {
      column('images.productKey', iCols, I.productKey);
      expr('images.url', iCols, I.url);
      if (I.primary) expr('images.primary', iCols, I.primary);
      if (I.orderBy) column('images.orderBy', iCols, I.orderBy);
    }
  } else if (!(P.fields || {}).image_url) warn('images', 'no images mapped: ONDC buyer apps reject items without an image');

  // categories
  const C = mapping.categories;
  if (C && C.table) {
    const cCols = table('categories.table', C.table);
    if (cCols) {
      column('categories.key', cCols, C.key);
      fieldsOf('categories.fields', cCols, C.fields, CANONICAL.categories);
    }
  }

  // the shop's defaults
  const D = (mapping.defaults || {}).returnWindowDays;
  for (const n of D === undefined ? [] : D && typeof D === 'object' ? Object.values(D) : [D]) if (!(Number.isInteger(n) && n > 0 && n <= 365)) err('defaults.returnWindowDays', 'must be a whole number of days (1-365), or one per domain');

  // sellers of a multi-vendor site
  const G = mapping.providers;
  if (G) {
    const gCols = table('providers.table', G.table);
    if (gCols) {
      column('providers.key', gCols, G.key);
      if (pCols) column('providers.productKey', pCols, G.productKey);
      try { where(G.filter, 't', (c) => gCols.has(c)); } catch (e) { err('providers.filter', e.message); }
      filterEnums('providers.filter', gCols, G.filter);
      for (const [name, e] of Object.entries(G.fields || {})) expr(`providers.fields.${name}`, gCols, e);
      const mapped = new Set(Object.keys(G.fields || {}));
      joinsOf('providers', gCols, G.joins, mapped);
      for (const f of [...mapped]) if (![...CANONICAL.providers.required, ...CANONICAL.providers.optional].includes(f)) warn(`providers.fields.${f}`, 'not a field the plugin uses');
      if (!mapped.has('name')) err('providers.fields.name', 'required field "name" is not mapped');
      for (const f of ['city', 'state', 'pincode']) if (!mapped.has(f)) warn(`providers.fields.${f}`, 'not mapped: sellers stay incomplete and are not published');
      if (!mapped.has('gps') && !(mapped.has('latitude') && mapped.has('longitude'))) warn('providers.fields.gps', 'no map location mapped: sellers stay incomplete and are not published');
    }
  }

  // orders and what is written with them
  const O = mapping.orders;
  if (!O || !O.table) {
    err('orders', 'no orders table: confirmed ONDC orders would have nowhere to go');
  } else {
    const oCols = table('orders.table', O.table);
    if (oCols && column('orders.key', oCols, O.key) && !/auto_increment/i.test(oCols.get(O.key).extra)) {
      err('orders.key', `${O.table}.${O.key} must be an AUTO_INCREMENT number`);
    }
    if (oCols) {
      fieldsOf('orders.columns', oCols, O.columns, CANONICAL.orders, { writes: true });
      for (const col of Object.keys(O.fixed || {})) column(`orders.fixed.${col}`, oCols, col);
      const unmapped = ORDER_STATUSES.filter((st) => !(O.statusMap || {})[st]);
      if (O.statusMap && unmapped.length) warn('orders.statusMap', `no site status for: ${unmapped.join(', ')} (written as-is)`);
      notNullGaps('orders', oCols, O, O.key);
      const statusCol = plainColumn((O.columns || {}).status);
      const badStatus = statusCol && notInEnum(oCols, statusCol, Object.values(O.statusMap || {}));
      if (badStatus) err('orders.statusMap', badStatus);
      for (const [col, v] of Object.entries(O.fixed || {})) { const bad = notInEnum(oCols, col, [v]); if (bad) err(`orders.fixed.${col}`, bad); }
    }
    for (const [key, spec] of [['orderLines', CANONICAL.orderLines], ['statusHistory', CANONICAL.statusHistory]]) {
      const E = mapping[key];
      if (!E || !E.table) { warn(key, `not mapped: ${key === 'orderLines' ? 'order lines are not saved' : 'no status trail is kept'}`); continue; }
      const eCols = table(`${key}.table`, E.table);
      if (eCols) {
        column(`${key}.orderKey`, eCols, E.orderKey);
        fieldsOf(`${key}.columns`, eCols, E.columns, spec, { writes: true });
        for (const col of Object.keys(E.fixed || {})) column(`${key}.fixed.${col}`, eCols, col);
        notNullGaps(key, eCols, { ...E, columns: { order_id: E.orderKey, ...E.columns } }, null);
      }
    }
  }
  if (mapping.shipments && mapping.shipments.table) {
    const shCols = table('shipments.table', mapping.shipments.table);
    if (shCols) {
      column('shipments.orderKey', shCols, mapping.shipments.orderKey);
      for (const [name, e] of Object.entries(mapping.shipments.fields || {})) expr(`shipments.fields.${name}`, shCols, e);
    }
  }
  for (const t of ['ondc_product_settings', 'ondc_order_links', ...(G ? ['ondc_plugin_providers'] : [])]) {
    if (!s.has(t)) err('plugin', `plugin table ${t} is missing: run the plugin migrations`);
  }

  return { ok: errors.length === 0, errors, warnings };
};

/** n real products through the mapping: canonical row, catalogue issues, and the ONDC items built from it. */
const preview = async (mapping, { limit = 5, pool = defaultPool } = {}) => {
  // eslint-disable-next-line global-require
  const catalog = require('../catalog');
  const connector = create(mapping, { pool });
  const products = (await catalog.loadCatalogProducts({ includeDisabled: true, connector })).slice(0, limit);
  const out = products.map((p) => ({ product: p, issues: catalog.productIssues(p).issues }));
  let items = [];
  const domain = products[0] && products[0].ondc_domain;
  if (domain) {
    const built = await catalog.buildCatalog({ domain, connector });
    const ids = new Set(products.map((p) => String(p.id)));
    const providers = (built && built['bpp/providers']) || (built && built.catalog && built.catalog['bpp/providers']) || [];
    items = providers.flatMap((pr) => pr.items || []).filter((it) => {
      const sku = String(it.id).replace(/_2$/, '');
      return products.some((p) => (p.variants || []).some((v) => String(v.sku) === sku)) || ids.has(String(it.parent_item_id));
    });
  }
  return { products: out, items };
};

module.exports = { validate, preview, CANONICAL, ORDER_STATUSES };
