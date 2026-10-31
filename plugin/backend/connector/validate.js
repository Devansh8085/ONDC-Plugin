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
const { create, loadSchema, variantsOf } = require('./mapping');

/** Canonical fields a mapping fills, by entity. required = the connector cannot work without it. */
const CANONICAL = {
  products: {
    required: ['title', 'base_price'],
    recommended: ['description', 'category_id', 'hsn_code', 'tax_rate_percent', 'compare_at_price', 'package_weight', 'time_to_ship'],
    optional: ['short_description', 'ondc_category', 'category_name', 'image_url', 'return_window_days', 'is_returnable', 'is_cancellable',
      'time_to_ship', 'time_unit', 'time_to_ship_hours', 'package_length', 'package_width', 'package_height', 'material', 'fabric', 'gender', 'country_of_origin', 'manufacturer_name', 'manufacturer_address',
      'packer_name', 'packer_address', 'product_weight', 'package_weight', 'size_chart_url', 'created_at', 'updated_at'],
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
    optional: ['channel', 'channel_order_id', 'subtotal_amount', 'tax_amount', 'shipping_fee', 'discount_amount', 'currency',
      'payment_gateway', 'customer_email', 'billing_address_json', 'tracking_number', 'tracking_url', 'shipped_at', 'delivered_at'],
  },
  orderLines: {
    required: ['quantity'],
    recommended: ['sku', 'unit_price', 'total_price', 'product_title'],
    optional: ['product_id', 'variant_id', 'variant_name', 'tax_rate', 'tax_amount', 'hsn_code'],
  },
  statusHistory: { required: ['status'], recommended: ['comment'], optional: [] },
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
    fieldsOf('products.fields', pCols, P.fields, CANONICAL.products);
  }

  // variants
  if (pCols) {
    const V = variantsOf(mapping);
    const vCols = table('variants.table', V.table);
    if (vCols) {
      column('variants.key', vCols, V.key);
      column('variants.productKey', vCols, V.productKey);
      fieldsOf('variants.fields', vCols, V.fields, CANONICAL.variants);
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
  for (const t of ['ondc_product_settings', 'ondc_order_links']) {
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
