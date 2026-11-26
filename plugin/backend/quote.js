/**
 * Order quoting — the arithmetic behind on_select (and, through buildOrderCore,
 * on_init and on_confirm).
 *
 * /select asks "what would this basket cost?". The answer commits us: the buyer
 * app shows it to a shopper and ONDC holds the seller to it through /init and
 * /confirm. So everything here is computed from the SAME rows on_search
 * published, never from numbers the buyer sent.
 *
 * TWO RULES THAT CAUSE SILENT REJECTIONS
 *  - `quote.price.value` must equal the sum of `quote.breakup[].price.value`
 *    exactly. One paisa of drift fails validation with an opaque code.
 *  - Money is a STRING with exactly two decimals ("1200.00"). Amounts are held
 *    in paise and converted once, at the edge.
 *
 * Quantities are what the buyer asked for; prices are ours. An item we cannot
 * supply is refused rather than quoted — a quote the seller cannot honour is
 * worse than a refusal the buyer can act on.
 *
 * Native layout: the ONDC item is the VARIANT, item id = product_variants.sku,
 * price = final_price, stock = SUM(inventory_stock.quantity_available).
 */
const { settings } = require('./config');
const { rupees, pool } = require('./db');
const { getConnector } = require('./connector');
const canonical = require('./connector/canonical');
const catalog = require('./catalog');
const providers = require('./providers');
const host = require('./host');

/** Fulfillment id we publish for delivery in on_search. */
const DELIVERY_FULFILLMENT_ID = 'F1';
const PROVIDER_ID = providers.SINGLE_ID;
const LOCATION_ID = providers.locationIdOf(PROVIDER_ID);

// ONDC error codes used here.
const ERR_PROVIDER_NOT_FOUND = '30001'; // no such seller, or items of several sellers in one order
const ERR_PROVIDER_INACTIVE = '30021'; // the seller is off, or its details are incomplete
const ERR_ITEM_NOT_FOUND = '30004'; // not in our catalogue (or withdrawn from the network)
const ERR_QUANTITY_UNAVAILABLE = '40002'; // exists, but not in the quantity asked for
const ERR_NOT_SERVICEABLE = '30009'; // the courier does not deliver to the buyer's pincode

/** [[itemId, count]] from the inbound order, counts coerced to positive ints. */
const requestedItems = (order) => {
  const out = [];
  for (const raw of (order && order.items) || []) {
    if (!raw || typeof raw !== 'object') continue;
    const itemId = raw.id;
    if (!itemId) continue;
    const count = parseInt(((raw.quantity || {}).count) || 0, 10);
    if (Number.isFinite(count) && count > 0) out.push([String(itemId), count]);
  }
  return out;
};

/**
 * Map requested item ids (variant SKUs) to variant rows with stock and tax.
 * Still gated on publication, `ondc_enabled` and an active variant, so an item
 * withdrawn from the network cannot be quoted just because the buyer still has
 * its id cached from an earlier catalogue. Stock is judged separately.
 *
 * Returns { [itemId]: { ...row, multiplier } }.
 */
const variantsByItemId = async (itemIds) => {
  if (!itemIds.length) return {};
  let rows = await getConnector().quoteVariants(canonical.candidateSkus(itemIds));
  if (providers.isMulti()) {
    // an item of a seller that is off, incomplete or gone is not on the network
    await providers.attach(rows);
    rows = rows.filter((r) => providers.usable(r.provider));
  }
  const bySku = new Map(rows.map((r) => [String(r.sku), r]));
  const out = {};
  for (const id of itemIds) {
    const hit = canonical.resolveItem(bySku, id);
    if (hit) out[id] = { ...hit.variant, multiplier: hit.multiplier };
  }
  return out;
};

/**
 * Unit selling price in paise — the catalogue's own price function, so the quote
 * matches what on_search published (including the ONDC_TEST_CATALOG_REJECTION
 * +₹50 over MRP).
 */
const unitPaise = (variant) => catalog.itemPrice(
  { base_price: variant.base_price, compare_at_price: variant.compare_at_price },
  { final_price: variant.final_price },
)[0];

/** Variant stock, never negative. */
const stockOf = (variant) => Math.max(0, parseInt(variant.stock, 10) || 0);

/** GST percent for a product row; the configured default when the row has none. */
const gstPercentOf = (variant) => {
  const rate = Number(variant.tax_rate_percent);
  return Number.isFinite(rate) && variant.tax_rate_percent !== null ? rate : settings.ONDC_DEFAULT_GST_RATE;
};

/**
 * GST on one quote line, in paise, rounded half-up. The selling price is the
 * goods value and GST is added on top, one line per item. Rounding each line
 * (not the basket once) keeps line tax equal to what we print, and the total
 * equal to the sum of the breakup.
 */
const taxPaise = (linePaise, rate) => {
  if (linePaise <= 0 || rate <= 0) return 0;
  return Math.floor((linePaise * rate + 50) / 100);
};

/**
 * ONDC_TEST_OUT_OF_STOCK: the workbench out-of-stock flow. ONDC_TEST_OUT_OF_STOCK_ITEM
 * lists the targets (sku, variant id, product id or prod_<product id>); with no
 * target every item is treated as out of stock.
 */
const isTestOutOfStock = (variant, itemId = null) => {
  if (!settings.ONDC_TEST_OUT_OF_STOCK) return false;
  const targets = String(settings.ONDC_TEST_OUT_OF_STOCK_ITEM || '')
    .split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (!targets.length) return true;
  const candidates = new Set([
    String(variant.variant_id).toLowerCase(),
    String(variant.sku || '').toLowerCase(),
    String(variant.product_id).toLowerCase(),
    `prod_${variant.product_id}`.toLowerCase(),
    String(itemId || '').toLowerCase(),
  ]);
  return targets.some((t) => candidates.has(t));
};

/** Can we actually ship this many? A pack of two needs twice the pieces. */
const isAvailable = (variant, count, itemId = null) => {
  if (isTestOutOfStock(variant, itemId)) return false;
  return stockOf(variant) >= count * (variant.multiplier || 1);
};

/**
 * A "lat,long" string in the precision ONDC demands, or null.
 *
 * The network validates gps with `\.\d{4,}` on BOTH halves. A buyer app sending
 * "12.97,77.59" sends a good coordinate we would be rejected for echoing, so it is
 * reformatted: same point, padded to four decimals, more precision kept when
 * given. null when it is not a coordinate — inventing one would put the order
 * somewhere the buyer never asked for.
 */
const normaliseGps = (value) => {
  if (!value) return null;
  const parts = String(value).split(',').map((p) => p.trim());
  if (parts.length !== 2) return null;
  const out = [];
  for (const part of parts) {
    if (!part || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(part)) return null;
    const number = Number(part);
    if (!Number.isFinite(number)) return null;
    const decimals = part.includes('.') ? part.split('.')[1].length : 0;
    out.push(number.toFixed(Math.max(4, decimals)));
  }
  return out.join(',');
};

/** The buyer's delivery pincode, from the fulfillment's end location. */
const dropPincode = (order) => {
  for (const f of (order && order.fulfillments) || []) {
    if (!f || typeof f !== 'object') continue;
    const area = f.end?.location?.address?.area_code;
    if (area) {
      const digits = String(area).replace(/\D/g, '');
      if (digits.length === 6) return digits;
    }
  }
  return null;
};

const dropCity = (order) => ((order && order.fulfillments) || []).map((f) => f?.end?.location?.address?.city).find(Boolean) || null;

/** Despatch pincode: logistics settings first, then the seller address we publish. */
const originPincode = async (seller) => {
  // a marketplace seller ships from its own address
  if (seller && seller.key !== null) return seller.pincode;
  try {
    // Required lazily: logistics pulls in the mailer and store settings.
    const { logistics } = host;
    const pin = await logistics.originPincode(pool);
    if (pin) return pin;
  } catch (err) {
    console.warn(`[ondc.quote] origin pincode lookup failed: ${err.message}`);
  }
  return settings.ONDC_SELLER_PINCODE;
};

/**
 * { serviceable, reason, tatDays } — asked of the real courier.
 *
 * Claiming "Serviceable" everywhere is easy and expensive: the order arrives, we
 * cannot ship it, and the cancellation counts against the node's rating.
 * Three outcomes, kept distinct:
 *  - the courier says no      -> not serviceable
 *  - the courier says yes     -> serviceable, and we take its TAT too
 *  - the lookup itself failed -> UNKNOWN; answers ONDC_SERVICEABILITY_FALLBACK
 *    (serviceable by default) so a courier outage or missing token does not
 *    quietly take us off the network.
 *
 * Never throws: a serviceability check must not turn a valid /select into a NACK.
 */
const checkDelivery = async (order, seller, productIds = []) => {
  // a product the seller sends only to some pincodes or cities; read failures are not a refusal
  const connector = getConnector();
  if (connector.undeliverable && dropPincode(order)) {
    try {
      const refused = await connector.undeliverable([...new Set(productIds)], { pincode: dropPincode(order), city: dropCity(order) });
      if (refused.length) return { serviceable: false, reason: 'product_not_serviceable', tatDays: null };
    } catch (err) {
      console.error(`[ondc.quote] product serviceability lookup failed: ${err.message}`);
    }
  }
  if (!settings.ONDC_SERVICEABILITY_CHECK) return { serviceable: true, reason: 'check_disabled', tatDays: null };

  const pincode = dropPincode(order);
  // /select does not always carry a drop address yet. Nothing to check, so no refusal.
  if (!pincode) return { serviceable: true, reason: 'no_drop_pincode', tatDays: null };

  let result;
  try {
    result = await host.delhivery.checkServiceability(pincode);
  } catch (err) {
    result = { ok: false, serviceable: false, detail: err.message };
  }
  if (!result || !result.ok) {
    const fallback = settings.ONDC_SERVICEABILITY_FALLBACK;
    const detail = result ? result.detail : 'no_result';
    console.log(`[ondc.quote] serviceability lookup failed for ${pincode} (${detail}); answering ${fallback ? 'Serviceable' : 'Non-serviceable'}`);
    return { serviceable: fallback, reason: `lookup_failed:${detail}`, tatDays: null };
  }
  if (!result.serviceable) {
    console.log(`[ondc.quote] courier does not deliver to ${pincode}`);
    return { serviceable: false, reason: 'courier_not_serviceable', tatDays: null };
  }

  let tatDays = null;
  try {
    // Without the seller-address fallback an unset logistics setting would
    // silently disable the courier TAT everywhere.
    const origin = await originPincode(seller);
    if (origin) {
      const tat = await host.delhivery.expectedTat({ originPin: origin, destPin: pincode });
      const days = parseInt(tat && tat.days, 10);
      tatDays = Number.isFinite(days) && days > 0 ? days : null;
    } else {
      console.log('[ondc.quote] no origin pincode configured — using the default TAT');
    }
  } catch (err) {
    // A missing TAT only costs us the configured default.
    console.log(`[ondc.quote] TAT lookup skipped: ${err.message}`);
  }
  return { serviceable: true, reason: null, tatDays };
};

/**
 * The delivery fulfillment, echoing the buyer's drop location. The id and type
 * are echoed when present: the buyer app tracks its own fulfillment ids through
 * /init and /confirm, and may have chosen Self-Pickup — silently answering
 * "Delivery" would confirm a fulfilment they did not ask for.
 */
const fulfillmentBlock = (order, seller, serviceable, tatDays = null) => {
  let inbound = ((order && order.fulfillments) || [{}])[0];
  if (!inbound || typeof inbound !== 'object') inbound = {};
  const block = {
    id: String(inbound.id || DELIVERY_FULFILLMENT_ID),
    type: String(inbound.type || 'Delivery'),
    '@ondc/org/provider_name': seller.name,
    tracking: false,
    '@ondc/org/category': settings.ONDC_DELIVERY_CATEGORY,
    // The courier's estimate when we have one, as an ISO-8601 duration.
    '@ondc/org/TAT': tatDays ? `P${tatDays}D` : settings.ONDC_DELIVERY_TAT,
    state: { descriptor: { code: serviceable ? 'Serviceable' : 'Non-serviceable' } },
  };
  const end = inbound.end;
  if (end && typeof end === 'object' && Object.keys(end).length) {
    const endCopy = { ...end };
    const location = { ...(end.location || {}) };
    const gps = normaliseGps(location.gps);
    if (gps) {
      location.gps = gps;
      endCopy.location = location;
    } else if (location.gps) {
      console.log(`[ondc.quote] drop gps ${JSON.stringify(location.gps)} is not a coordinate; echoing it`);
    }
    block.end = endCopy;
  }
  return block;
};

/**
 * { message: orderBody, error, delivery } — provider, items, fulfillments and the
 * priced quote. Shared by on_select, on_init and on_confirm: all three must agree
 * to the paisa, so there is one piece of arithmetic and three callers.
 *
 * `error`, when present, becomes a SIBLING of message in the payload, and the
 * body is still returned so the buyer app can show which line failed.
 * `delivery` is the serviceability answer, so callers need not ask the courier twice.
 */
const buildOrderCore = async (order, domain = null) => {
  const requested = requestedItems(order);
  if (!requested.length) {
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: ERR_ITEM_NOT_FOUND, message: 'No items were selected' }, delivery: null };
  }

  if (providers.isMulti() && order.provider && order.provider.id) {
    const named = (await providers.list()).find((p) => p.id === String(order.provider.id));
    if (named && !providers.usable(named)) {
      return { message: {}, error: { type: 'DOMAIN-ERROR', code: ERR_PROVIDER_INACTIVE, message: 'Merchant is not available on the network' }, delivery: null };
    }
  }

  const found = await variantsByItemId(requested.map(([id]) => id));
  // an item listed under another domain is not part of this one's catalogue
  const missing = requested.filter(([id]) => !found[id] || (domain && found[id].ondc_domain && found[id].ondc_domain !== domain)).map(([id]) => id);
  if (missing.length) {
    return {
      message: {},
      error: { type: 'DOMAIN-ERROR', code: ERR_ITEM_NOT_FOUND, message: `Not available on the network: ${missing.join(', ')}` },
      delivery: null,
    };
  }

  // One order, one seller: the buyer app builds its cart per provider.
  let seller = providers.single();
  if (providers.isMulti()) {
    const sellers = new Map(requested.map(([id]) => [found[id].provider.id, found[id].provider]));
    const named = order.provider && order.provider.id;
    if (sellers.size > 1 || (named && !sellers.has(String(named)))) {
      const message = sellers.size > 1 ? 'Items of different sellers cannot be in one order' : `Provider ${named} does not sell these items`;
      return { message: {}, error: { type: 'DOMAIN-ERROR', code: ERR_PROVIDER_NOT_FOUND, message }, delivery: null };
    }
    [seller] = sellers.values();
  }

  const unavailableItems = requested.filter(([id, c]) => !isAvailable(found[id], c, id)).map(([id]) => id);

  const delivery = await checkDelivery(order, seller, requested.map(([id]) => found[id].product_id));
  const fulfillment = fulfillmentBlock(order, seller, delivery.serviceable, delivery.tatDays);
  const fulfillmentId = fulfillment.id;

  const itemsBlock = [];
  const breakup = [];
  let totalPaise = 0;
  const hasAllocatedItems = requested.some(([id, c]) => isAvailable(found[id], c, id));

  for (const [itemId, count] of requested) {
    const variant = found[itemId];
    const multiplier = variant.multiplier || 1;
    const unit = unitPaise(variant) * multiplier;
    const available = isAvailable(variant, count, itemId);
    const allocatedCount = available ? count : 0;
    const linePaise = unit * allocatedCount;
    totalPaise += linePaise;

    itemsBlock.push({ id: itemId, fulfillment_id: fulfillmentId, quantity: { count } });
    const [availCount, maxCount] = available ? catalog.publishedStockCounts(variant) : ['0', '0'];
    let title = variant.title || itemId;
    if (multiplier > 1 && variant.title) title = `${variant.title} (Pack of ${multiplier})`;
    breakup.push({
      '@ondc/org/item_id': itemId,
      '@ondc/org/item_quantity': { count: allocatedCount },
      title,
      '@ondc/org/title_type': 'item',
      price: { currency: 'INR', value: rupees(linePaise) },
      item: {
        quantity: { available: { count: availCount }, maximum: { count: maxCount } },
        price: { currency: 'INR', value: rupees(unit) },
      },
    });
    if (linePaise > 0) {
      const tax = taxPaise(linePaise, gstPercentOf(variant));
      totalPaise += tax;
      breakup.push({
        '@ondc/org/item_id': itemId,
        title: 'Tax',
        '@ondc/org/title_type': 'tax',
        price: { currency: 'INR', value: rupees(tax) },
      });
    }
  }

  // Charges are quoted against the FULFILLMENT id, not an item id — that is what
  // distinguishes "delivery for this shipment" from "a line item called delivery".
  const charges = delivery.serviceable
    ? [
      ['Delivery charges', 'delivery', settings.ONDC_DELIVERY_CHARGE_PAISE],
      ['Packing charges', 'packing', settings.ONDC_PACKING_CHARGE_PAISE],
    ]
    : [];
  for (const [title, titleType, amount] of charges) {
    const chargeAmount = hasAllocatedItems ? amount : 0;
    totalPaise += chargeAmount;
    breakup.push({
      '@ondc/org/item_id': fulfillmentId,
      title,
      '@ondc/org/title_type': titleType,
      price: { currency: 'INR', value: rupees(chargeAmount) },
    });
    if (titleType === 'delivery' && chargeAmount > 0) {
      const deliveryTax = taxPaise(chargeAmount, 18);
      totalPaise += deliveryTax;
      breakup.push({
        '@ondc/org/item_id': fulfillmentId,
        title: 'Tax',
        '@ondc/org/title_type': 'tax',
        price: { currency: 'INR', value: rupees(deliveryTax) },
        item: { tags: [{ code: 'quote', list: [{ code: 'type', value: 'fulfillment' }] }] },
      });
    }
  }

  const body = {
    provider: providers.ref(seller.id),
    items: itemsBlock,
    fulfillments: [fulfillment],
    quote: {
      // Summed in PAISE and converted once; adding rupee floats is how the total
      // ends up a paisa off the breakup.
      price: { currency: 'INR', value: rupees(totalPaise) },
      breakup,
      ttl: settings.ONDC_QUOTE_TTL,
    },
  };

  if (unavailableItems.length) {
    return {
      message: body,
      error: {
        type: 'DOMAIN-ERROR',
        code: ERR_QUANTITY_UNAVAILABLE,
        message: JSON.stringify(unavailableItems.map((i) => ({ item_id: i, error: ERR_QUANTITY_UNAVAILABLE }))),
      },
      delivery,
      seller,
    };
  }

  if (!delivery.serviceable) {
    // Items and prices still go back: the buyer app can show the basket while
    // telling the shopper we cannot reach them.
    const pincode = dropPincode(order);
    return {
      message: body,
      error: {
        type: 'DOMAIN-ERROR',
        code: ERR_NOT_SERVICEABLE,
        message: pincode ? `We do not deliver to ${pincode}` : 'Delivery is not available to that location',
      },
      delivery,
      seller,
    };
  }
  return { message: body, error: null, delivery, seller };
};

/**
 * { message, error } for on_select — the order core, wrapped. In on_select the
 * items only map id -> fulfillment_id; quantity is quoted in the breakup under
 * @ondc/org/item_quantity.
 */
const buildOnSelect = async (order, inbound = null) => {
  const { message: body, error } = await buildOrderCore(order, (inbound && inbound.domain) || null);
  if (body && Array.isArray(body.items)) {
    body.items = body.items.map(({ quantity, ...rest }) => rest); // eslint-disable-line no-unused-vars
  }
  return { message: { order: body }, error };
};

module.exports = {
  DELIVERY_FULFILLMENT_ID,
  PROVIDER_ID,
  LOCATION_ID,
  ERR_ITEM_NOT_FOUND,
  ERR_QUANTITY_UNAVAILABLE,
  ERR_NOT_SERVICEABLE,
  normaliseGps,
  dropPincode,
  checkDelivery,
  buildOrderCore,
  buildOnSelect,
  // Shared with order.js so persistence resolves item ids exactly as the quote did.
  variantsByItemId,
  gstPercentOf,
};
