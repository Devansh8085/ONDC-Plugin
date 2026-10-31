/**
 * Read-only display shape for the ONDC order page.
 *
 * Every value is taken from a row we already stored: the confirmed order, the
 * variant/product it points at, the store order it is linked to, and the courier
 * record if it was handed to one. Nothing here is guessed. A field the database
 * does not have is left empty, and the page shows that emptiness rather than a
 * stand-in.
 */
const { settings } = require('./config');
const { all, one, json } = require('./db');

const ADDRESS_KEYS = ['door', 'building', 'locality', 'street', 'city', 'state', 'area_code', 'country'];
const ITEM_TYPES = new Set(['item']);
const SHIPPING_TYPES = new Set(['delivery', 'packing', 'misc']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asObj = (v) => (isObj(v) ? v : {});

/** Rupee value -> paise, or null when there is no value. */
const paise = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(Number((n * 100).toFixed(4))) : null;
};

const qty = (raw) => {
  const value = isObj(raw) ? raw.count : raw;
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
};

const breakupOf = (quote) => {
  const rows = asObj(quote).breakup;
  return Array.isArray(rows) ? rows.filter(isObj) : [];
};

const addressParts = (raw) => {
  const block = asObj(raw);
  return isObj(block.address) ? block.address : block;
};

/** Relative /uploads/... paths become absolute, the way the catalogue publishes them. */
const absolute = (url) => {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : `${settings.ONDC_PUBLIC_ASSET_BASE}/${String(url).replace(/^\/+/, '')}`;
};

const isoOf = (value) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return String(value);
};

/** The drop address, preferring whichever stored block actually has a place in it. */
const formatShippingAddress = (billing, shipping) => {
  const billingAddress = asObj(asObj(billing).address);
  const candidates = [addressParts(shipping), billingAddress];
  const score = (addr) => ADDRESS_KEYS.filter((k) => String(addr[k] || '').trim()).length;
  // max() keeps the first of equals, as Python's does.
  const addr = candidates.reduce((best, c) => (score(c) > score(best) ? c : best));
  const parts = [];
  for (const key of ADDRESS_KEYS) {
    let value = String(addr[key] || '').trim();
    if (!value || parts.includes(value)) continue;
    if (key === 'country' && value.toUpperCase() === 'IND') value = 'India';
    parts.push(value);
  }
  return parts.join(', ') || null;
};

/** Delivery tax is tagged `type=fulfillment`. Item GST is not. */
const taxIsOnFulfillment = (line) => {
  const tags = asObj(line.item).tags;
  if (!Array.isArray(tags)) return false;
  return tags.some((tag) => isObj(tag) && Array.isArray(tag.list)
    && tag.list.some((e) => isObj(e) && e.code === 'type' && e.value === 'fulfillment'));
};

/**
 * Base, GST and shipping from the confirmed quote breakup.
 *
 * The grand total is the paise figure stored on the order, not a re-sum, so a
 * breakup we cannot read still shows the amount the buyer was charged.
 */
const priceBreakdown = (quote, totalPaise, paymentStatus, payment) => {
  const pay = asObj(payment);
  const status = String(paymentStatus || pay.status || '').toUpperCase();
  const payType = String(pay.type || '').toUpperCase();
  let mode;
  if (payType.includes('FULFILLMENT') || payType.includes('COD') || ['NOT-PAID', 'NOT_PAID', 'UNPAID'].includes(status)) mode = 'COD';
  else if (['PAID', 'PRE-PAID', 'PREPAID'].includes(status)) mode = 'Prepaid';
  else mode = paymentStatus || pay.status || pay.type;

  const ttl = asObj(quote).ttl;
  const lines = breakupOf(quote);
  if (!lines.length) {
    return {
      mode: mode ? String(mode) : null,
      base_paise: null,
      gst_paise: null,
      goods_paise: null,
      shipping_paise: null,
      grand_paise: totalPaise,
      ttl: ttl ? String(ttl) : null,
    };
  }
  let base = 0;
  let gst = 0;
  let shipping = 0;
  for (const line of lines) {
    const amount = paise(asObj(line.price).value) || 0;
    const kind = String(line['@ondc/org/title_type'] || '');
    if (ITEM_TYPES.has(kind)) base += amount;
    else if (kind === 'tax') {
      if (taxIsOnFulfillment(line)) shipping += amount;
      else gst += amount;
    } else if (SHIPPING_TYPES.has(kind)) shipping += amount;
  }
  return {
    mode: mode ? String(mode) : null,
    base_paise: base,
    gst_paise: gst,
    goods_paise: base + gst,
    shipping_paise: shipping,
    grand_paise: totalPaise,
    ttl: ttl ? String(ttl) : null,
  };
};

/**
 * { itemId: { product, variant } } for the order's item ids. The ONDC item is the
 * VARIANT (id = sku); a bare product id or "prod_<id>" is read as the product.
 */
const productsFor = async (itemIds) => {
  const out = {};
  const ids = itemIds.filter(Boolean);
  if (!ids.length) return out;
  const variants = await all(
    `SELECT v.sku, v.variant_name, v.id AS variant_id, p.* FROM product_variants v
     JOIN products p ON p.id = v.product_id WHERE v.sku IN (?)`, [ids],
  );
  for (const row of variants) out[row.sku] = row;
  const numeric = {};
  for (const id of ids) {
    if (out[id]) continue;
    const ref = id.startsWith('prod_') ? id.slice(5) : id;
    const base = ref.split('_')[0];
    if (/^\d+$/.test(base)) numeric[id] = Number(base);
  }
  const productIds = [...new Set(Object.values(numeric))];
  if (productIds.length) {
    const rows = await all('SELECT * FROM products WHERE id IN (?)', [productIds]);
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    for (const [id, pid] of Object.entries(numeric)) if (byId.has(pid)) out[id] = byId.get(pid);
  }
  return out;
};

/** Cover image per product: the primary image, else the first by sort order. */
const coverUrls = async (productIds) => {
  if (!productIds.length) return {};
  const rows = await all(
    'SELECT product_id, image_url, is_primary FROM product_images WHERE product_id IN (?) ORDER BY is_primary DESC, sort_order, id',
    [productIds],
  );
  const chosen = {};
  for (const row of rows) if (!(row.product_id in chosen)) chosen[row.product_id] = absolute(row.image_url);
  return chosen;
};

/** category_id -> [category, subcategory]; a child category reads as parent / child. */
const categoryPairs = async (products) => {
  const ids = [...new Set(products.map((p) => p.category_id).filter(Boolean))];
  if (!ids.length) return {};
  const rows = new Map((await all('SELECT id, parent_id, name FROM categories WHERE id IN (?)', [ids])).map((r) => [Number(r.id), r]));
  const parentIds = [...new Set([...rows.values()].map((r) => r.parent_id).filter((p) => p && !rows.has(Number(p))))];
  if (parentIds.length) {
    for (const r of await all('SELECT id, parent_id, name FROM categories WHERE id IN (?)', [parentIds])) rows.set(Number(r.id), r);
  }
  const pairs = {};
  for (const [id, category] of rows) {
    const parent = category.parent_id ? rows.get(Number(category.parent_id)) : null;
    pairs[id] = parent ? [parent.name, category.name] : [category.name, null];
  }
  return pairs;
};

const join = (values) => {
  const seen = [];
  for (const value of values) {
    const text = String(value || '').trim();
    if (text && !seen.includes(text)) seen.push(text);
  }
  return seen.join(', ') || null;
};

const itemRows = (order) => {
  const items = (Array.isArray(order.items) ? order.items : []).filter((r) => isObj(r) && r.id);
  if (items.length) return items;
  return breakupOf(order.quote)
    .filter((line) => String(line['@ondc/org/title_type'] || '') === 'item' && line['@ondc/org/item_id'])
    .map((line) => ({ id: line['@ondc/org/item_id'], quantity: { count: qty(line['@ondc/org/item_quantity']) } }));
};

const lines = async (order, shippingPaise) => {
  const rows = itemRows(order);
  const byItem = {};
  for (const line of breakupOf(order.quote)) {
    if (String(line['@ondc/org/title_type'] || '') === 'item' && line['@ondc/org/item_id']) byItem[String(line['@ondc/org/item_id'])] = line;
  }
  const products = await productsFor(rows.map((r) => String(r.id)));
  const unique = new Map();
  for (const p of Object.values(products)) unique.set(Number(p.id), p);
  const covers = await coverUrls([...unique.keys()]);
  const pairs = await categoryPairs([...unique.values()]);

  // Shipping is one fulfilment charge, not a per-line figure. It can sit on the
  // product row only when the order is a single line.
  const single = rows.length === 1;
  const out = rows.map((row) => {
    const itemId = String(row.id);
    const product = products[itemId] || null;
    const quoteLine = byItem[itemId] || {};
    const quantity = qty(row.quantity || quoteLine['@ondc/org/item_quantity']);
    const linePaise = paise(asObj(quoteLine.price).value);
    let unit = paise(asObj(asObj(quoteLine.item).price).value);
    if (unit === null && linePaise !== null) unit = Math.floor(linePaise / quantity);
    const lineShipping = single ? shippingPaise : null;
    const title = String(quoteLine.title || '').trim();
    return {
      item_id: itemId,
      name: title || (product ? [product.title, product.variant_name].filter(Boolean).join(' — ') : itemId),
      sku: product ? (product.sku || null) : null,
      product_slug: product ? product.slug : null,
      image_url: product ? covers[product.id] || null : null,
      quantity,
      list_price_paise: unit,
      line_paise: linePaise,
      shipping_paise: lineShipping,
      product_total_paise: linePaise !== null ? linePaise + (lineShipping || 0) : null,
    };
  });

  const found = [...unique.values()].filter((p) => p.category_id);
  const categories = found.map((p) => (pairs[Number(p.category_id)] || [null, null])[0]);
  const subcategories = found.map((p) => (pairs[Number(p.category_id)] || [null, null])[1]);
  // Chaapakhana is the only seller (ISN), so seller and store are both us.
  const seller = settings.ONDC_SELLER_NAME || null;
  return { lines: out, seller, store: seller, category: join(categories), subcategory: join(subcategories) };
};

const paymentMode = (order, ship) => {
  if (ship && ship.payment_mode) return ship.payment_mode;
  const pay = asObj(order.payment);
  const status = String(order.payment_status || pay.status || '').toUpperCase();
  const payType = String(pay.type || '').toUpperCase();
  if (['ON-FULFILLMENT', 'POST-FULFILLMENT', 'COD'].includes(payType) || ['NOT-PAID', 'NOT_PAID', 'UNPAID'].includes(status)) return 'COD';
  if (['PAID', 'PRE-PAID', 'PREPAID'].includes(status)) return 'Pre-paid';
  return payType || order.payment_status || null;
};

/** The latest pickup request carrying this order. order_ids is a JSON list, matched in JS. */
const pickupFor = async (localOrderId) => {
  if (!localOrderId) return null;
  const rows = await all('SELECT * FROM logistics_pickups WHERE order_ids IS NOT NULL ORDER BY created_at DESC LIMIT 500');
  return rows.find((row) => (json(row.order_ids, []) || []).map(Number).includes(Number(localOrderId))) || null;
};

const timeline = async (localOrderId) => {
  if (!localOrderId) return [];
  const rows = await all('SELECT * FROM shipment_events WHERE order_id = ? ORDER BY event_time, id', [localOrderId]);
  return rows.map((row) => ({
    status: row.status || 'Update',
    location: row.location,
    instructions: row.instructions,
    at: row.event_time || isoOf(row.created_at),
  }));
};

const orderInPayload = (payload) => {
  const body = asObj(payload);
  if (isObj(body.message) && isObj(body.message.order)) return body.message.order;
  if (isObj(body.order)) return body.order;
  return null;
};

const historyLabel = (payload, action) => {
  const order = orderInPayload(payload);
  if (!order) return action;
  const first = Array.isArray(order.fulfillments) ? order.fulfillments[0] : null;
  const state = asObj(asObj(asObj(first).state).descriptor).code;
  if (state) return String(state);
  if (order.state) return String(order.state);
  return action;
};

const statusHistory = async (order) => {
  const history = [];
  if (order.created_at) history.push({ label: 'Order placed', detail: order.state || null, at: order.created_at });
  if (order.transaction_id) {
    const messages = await all(
      `SELECT action, direction, payload, created_at FROM ondc_messages
       WHERE transaction_id = ? AND action IN ('confirm', 'on_confirm', 'on_status', 'on_cancel', 'cancel')
       ORDER BY created_at`, [order.transaction_id],
    );
    for (const m of messages) {
      history.push({
        label: historyLabel(json(m.payload, null), m.action),
        detail: `${m.action} ${m.direction === 'BPP' ? 'sent' : 'received'}`,
        at: isoOf(m.created_at),
      });
    }
  }
  if (order.delivered_at) history.push({ label: 'Order-delivered', detail: 'Delivered', at: order.delivered_at });
  if (order.state === 'Cancelled' || order.fulfillment_state === 'Cancelled') {
    let reason = order.cancellation_reason;
    if (!reason && order.cancellation_reason_id) reason = `Reason ${order.cancellation_reason_id}`;
    history.push({ label: 'Cancelled', detail: reason || null, at: order.updated_at || order.created_at });
  }
  history.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  const deduped = [];
  for (const row of history) {
    const last = deduped[deduped.length - 1];
    if (last && last.label === row.label && last.at === row.at) continue;
    deduped.push(row);
  }
  return deduped;
};

const logisticsView = async (order) => {
  const local = order.local_order_id ? await one('SELECT * FROM orders WHERE id = ?', [order.local_order_id]) : null;
  const ship = order.local_order_id ? await one('SELECT * FROM logistics_shipments WHERE order_id = ?', [order.local_order_id]) : null;
  const pickup = await pickupFor(order.local_order_id);
  const hasFulfillment = Boolean(order.fulfillment_id || order.fulfillment_state);
  let courier = null;
  if (local && local.logistics_carrier) courier = local.logistics_carrier;
  else if (ship) courier = 'Delhivery';
  const awb = (ship && ship.waybill) || (local && local.tracking_number) || null;
  return {
    type: hasFulfillment ? 'Delivery' : null,
    awb,
    courier,
    tracking_url: local ? local.tracking_url || null : null,
    provider: ship && ship.pickup_name ? ship.pickup_name : courier,
    pickup_id: pickup ? pickup.delhivery_ref || pickup.id : null,
    payment_mode: paymentMode(order, ship),
    pickup_date: pickup ? pickup.pickup_date : null,
    pickup_time: pickup ? pickup.pickup_time : null,
    pickup_status: pickup ? pickup.status : null,
    // The store order this ONDC order became, so the page can link to it.
    local_order_number: local ? local.order_number : null,
    local_status: local ? local.status : null,
    timeline: await timeline(order.local_order_id),
  };
};

/** The order page's fields, assembled only from stored rows. */
const buildOrderView = async (order) => {
  const billing = asObj(order.billing);
  const price = priceBreakdown(order.quote, Number(order.total_paise || 0), order.payment_status, order.payment);
  const view = await lines(order, price.shipping_paise);
  return {
    buyer_name: order.buyer_name || billing.name || null,
    buyer_phone: order.buyer_phone || billing.phone || null,
    buyer_email: order.buyer_email || billing.email || null,
    shipping_address: formatShippingAddress(order.billing, order.shipping_address),
    seller_name: view.seller,
    store_name: view.store,
    category: view.category,
    subcategory: view.subcategory,
    price,
    lines: view.lines,
    logistics: await logisticsView(order),
    status_history: await statusHistory(order),
  };
};

module.exports = { formatShippingAddress, priceBreakdown, buildOrderView };
