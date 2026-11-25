/**
 * Order placement — on_init and on_confirm terms, and persisting a confirmed order.
 *
 * /select asks the price. /init adds the buyer's billing and asks for firm terms.
 * /confirm places the order and commits the seller.
 *
 * THE RULE THAT GOVERNS ALL THREE: the quote is recomputed from our own rows every
 * time, by the same function (quote.buildOrderCore). It is never copied from the
 * request — a buyer app that could restate the price in /confirm could buy a
 * ₹9,999 piece for ₹1, and ONDC would hold us to it. When the buyer's figure and
 * ours differ we send OURS and say so loudly in the log.
 *
 * NOTE: the protocol router builds on_init / on_confirm with initBuilder.js and
 * confirmBuilder.js; it uses this module for `persist`. buildOnInit/buildOnConfirm
 * here are the stricter variants (refuse with 31002 while settlement is unset).
 *
 * persist() writes the ondc_orders row AND the linked Chaapakhana `orders` row
 * (with order_items, status history and the stock decrement) so ONDC orders flow
 * through the same admin, packing and courier screens as D2C orders.
 */
const { settings } = require('./config');
const ctx = require('./context');
const quoteBuilder = require('./quote');
const catalog = require('./catalog');
const { paymentBlock, settlementConfigured } = require('./settlement');
const orderRepo = require('./orderRepo');
const { toPaise, now, all, json } = require('./db');
const { getConnector } = require('./connector');
const canonical = require('./connector/canonical');
const workbench = require('./workbench/identity');
const terms = require('./terms');

// ONDC error codes used here.
const ERR_SETTLEMENT_MISSING = '31002'; // we cannot be settled — refuse rather than take money blind

const CHANNEL = 'ondc_isn';
const PAYMENT_GATEWAY = 'ondc_bap_collected';

// ─────────────────────────────────────────────────────────────────────────────
// Terms shared by every order-stage builder
// ─────────────────────────────────────────────────────────────────────────────

// bpp_terms come from the catalogue module: ONDC compares the terms quoted on an
// order against the ones the provider advertises, so there is one source.
const { bppTermsEntries, bppTermsTag } = catalog;

/** The buyer's billing block, echoed: ONDC compares what we return with what they sent. */
const billingOf = (order) => {
  const billing = order && order.billing;
  return billing && typeof billing === 'object' && !Array.isArray(billing) ? billing : {};
};

/**
 * What it costs the buyer to cancel, per fulfilment state. ONDC wants these
 * stated UP FRONT, and they must agree with the per-item `@ondc/org/cancellable`
 * flag the catalogue publishes — both come from ONDC_ITEMS_CANCELLABLE.
 */
const cancellationTerms = () => {
  if (!settings.ONDC_ITEMS_CANCELLABLE) {
    // Stated explicitly rather than omitted: an absent array reads as "not
    // declared", which a buyer app may fill with its own default. A 100% fee is
    // how ONDC expresses "cannot be cancelled once placed".
    return [{
      fulfillment_state: { descriptor: { code: 'Pending' } },
      reason_required: false,
      cancellation_fee: { percentage: '100.00', amount: { currency: 'INR', value: '0.00' } },
    }];
  }
  return [['Pending', '0.00'], ['Packed', settings.ONDC_CANCELLATION_FEE_PACKED]].map(([state, fee]) => ({
    fulfillment_state: { descriptor: { code: state } },
    reason_required: state !== 'Pending',
    cancellation_fee: { percentage: fee, amount: { currency: 'INR', value: '0.00' } },
  }));
};

/** bpp_terms restated on the order, from the same entries the catalogue uses. */
const orderTags = () => {
  const entries = bppTermsEntries();
  return entries.length ? [{ code: 'bpp_terms', list: entries }] : [];
};

const quoteTotal = (body) => {
  const value = body?.quote?.price?.value;
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? toPaise(n) : null;
};

/**
 * Log when the buyer's idea of the price differs from ours. Not an error — ours
 * is what we will be held to — but a divergence means a price moved
 * mid-transaction, which is better seen now than in a settlement dispute.
 */
const warnIfBuyerQuotedDifferently = (inbound, ours, stage) => {
  const theirs = inbound && typeof inbound === 'object' ? quoteTotal(inbound) : null;
  const mine = quoteTotal(ours);
  if (theirs !== null && mine !== null && theirs !== mine) {
    console.log(`[ondc.order] ${stage}: buyer quoted ${inbound.quote.price.value} but our price is ${ours.quote.price.value}; sending ours`);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Builders (strict variants)
// ─────────────────────────────────────────────────────────────────────────────

/** { message, error } for on_init — firm terms, immediately before the order. */
const buildOnInit = async (order, inbound = null) => { // eslint-disable-line no-unused-vars
  const { message: body, error } = await quoteBuilder.buildOrderCore(order);
  if (error) return { message: { order: body }, error };

  // Refuse here rather than at /confirm: confirming an order we cannot be paid
  // for means shipping goods with no route for the money to come back.
  if (!settlementConfigured()) {
    console.log('[ondc.order] refusing /init: settlement account is not configured');
    return {
      message: { order: body },
      error: { type: 'DOMAIN-ERROR', code: ERR_SETTLEMENT_MISSING, message: 'Seller settlement account is not configured' },
    };
  }

  warnIfBuyerQuotedDifferently(order, body, 'on_init');
  body.billing = billingOf(order);
  // No amount and no status: nothing is paid at /init.
  body.payment = paymentBlock(order.payment || {});
  body.cancellation_terms = cancellationTerms();
  const tags = orderTags();
  if (tags.length) body.tags = tags;
  return { message: { order: body }, error: null };
};

/**
 * { message, error } for on_confirm, and persist the order. The order id comes
 * from the BUYER APP; inventing our own would orphan every later /status and
 * /cancel, which are addressed by that id.
 */
const buildOnConfirm = async (order, inbound) => {
  const { message: body, error } = await quoteBuilder.buildOrderCore(order);
  if (error) return { message: { order: body }, error };

  if (!settlementConfigured()) {
    console.log('[ondc.order] refusing /confirm: settlement account is not configured');
    return {
      message: { order: body },
      error: { type: 'DOMAIN-ERROR', code: ERR_SETTLEMENT_MISSING, message: 'Seller settlement account is not configured' },
    };
  }

  const orderId = String(order.id || '').trim();
  if (!orderId) {
    return {
      message: { order: body },
      error: { type: 'DOMAIN-ERROR', code: '30000', message: 'Order id is missing from the confirm request' },
    };
  }

  warnIfBuyerQuotedDifferently(order, body, 'on_confirm');
  const inboundPayment = order.payment || {};
  const stamp = ctx.nowIso();
  body.id = orderId;
  // "Created" rather than "Accepted": pieces are packed by hand, so the order is
  // recorded, not yet promised to a courier.
  body.state = 'Created';
  body.billing = billingOf(order);
  body.payment = paymentBlock(inboundPayment, {
    totalValue: body.quote.price.value,
    status: inboundPayment.status || 'NOT-PAID',
  });
  body.cancellation_terms = cancellationTerms();
  const tags = orderTags();
  if (tags.length) body.tags = tags;
  body.created_at = stamp;
  body.updated_at = stamp;
  // Nothing has been picked yet; every later /status reports against this.
  for (const f of body.fulfillments || []) f.state = { descriptor: { code: 'Pending' } };

  await persist(body, inbound || {}, order);
  return { message: { order: body }, error: null };
};

// ─────────────────────────────────────────────────────────────────────────────
// Persistence
// ─────────────────────────────────────────────────────────────────────────────

/** ONDC location (+ contact) -> the address JSON shape D2C orders store. */
const localAddress = (location, contact = {}, fallbackName = '') => {
  const loc = location && typeof location === 'object' ? location : {};
  const a = loc.address && typeof loc.address === 'object' ? loc.address : {};
  return {
    name: a.name || fallbackName || '',
    line1: [a.door, a.building, a.street].filter(Boolean).join(', '),
    line2: a.locality || '',
    city: a.city || '',
    state: a.state || '',
    postalCode: a.area_code || '',
    country: a.country || 'IND',
    phone: (contact && contact.phone) || '',
    gps: loc.gps || null,
  };
};

const ondcPaymentStatusToLocal = (status) => (String(status || '').toUpperCase() === 'PAID' ? 'paid' : 'unpaid');

/** Sum the breakup lines of one title_type, in paise. */
const breakupPaise = (breakup, types) => breakup
  .filter((b) => types.includes(b['@ondc/org/title_type']))
  .reduce((sum, b) => sum + toPaise(b.price?.value), 0);

/**
 * Create the Chaapakhana `orders` row for a confirmed ONDC order, with its
 * order_items, status history and stock decrement, in ONE transaction.
 *
 * Idempotent: a retried /confirm for the same ONDC order id finds the existing
 * local order (channel_order_id) and returns its id. A named lock serialises two
 * retries arriving together, so neither can slip past the existence check.
 *
 * Amounts come from the CONFIRMED quote — our own recomputed figures — never
 * from the request. Resolves to orders.id.
 */
const createLocalOrder = async (body, context, inboundOrder) => {
  const ondcOrderId = String(body.id);
  const breakup = Array.isArray(body.quote?.breakup) ? body.quote.breakup : [];
  const itemLines = breakup.filter((b) => b['@ondc/org/title_type'] === 'item'
    && parseInt(b['@ondc/org/item_quantity']?.count, 10) > 0);

  // Resolve each item id (variant SKU, or "<sku>_2" for a pack of two) the way
  // the quote did. Runs inside the connector's transaction, after its
  // already-linked check, so a retry of an existing order never gets here.
  const buildLines = (bySku) => {
    if (!itemLines.length) throw new Error('confirmed quote has no item lines');
    return itemLines.map((b) => {
      const itemId = String(b['@ondc/org/item_id']);
      const hit = canonical.resolveItem(bySku, itemId);
      if (!hit) throw new Error(`item ${itemId} no longer resolves to a variant`);
      const { variant, multiplier } = hit;
      const count = parseInt(b['@ondc/org/item_quantity'].count, 10);
      const quantity = count * multiplier;
      const linePaise = toPaise(b.price?.value);
      const taxPaise = breakup
        .filter((t) => t['@ondc/org/title_type'] === 'tax' && String(t['@ondc/org/item_id']) === itemId)
        .reduce((sum, t) => sum + toPaise(t.price?.value), 0);
      return {
        variant,
        quantity,
        unitPaise: Math.round(linePaise / quantity),
        linePaise,
        taxPaise,
        taxRate: quoteBuilder.gstPercentOf(variant),
      };
    });
  };

  // subtotal + tax + shipping - discount = quote total. Delivery, packing and
  // any other charge line count as shipping.
  const totals = {
    subtotalPaise: breakupPaise(breakup, ['item']),
    taxPaise: breakupPaise(breakup, ['tax']),
    discountPaise: Math.abs(breakupPaise(breakup, ['discount'])),
    shippingPaise: breakup
      .filter((b) => !['item', 'tax', 'discount'].includes(b['@ondc/org/title_type']))
      .reduce((sum, b) => sum + toPaise(b.price?.value), 0),
    totalPaise: toPaise(body.quote?.price?.value),
  };

  const billing = body.billing || {};
  const inboundEnd = ((inboundOrder?.fulfillments || [])[0] || {}).end || {};
  const outEnd = ((body.fulfillments || [])[0] || {}).end || {};
  const end = Object.keys(inboundEnd).length ? inboundEnd : outEnd;
  const contact = end.contact || {};

  const result = await getConnector().createOrder({
    channel: CHANNEL,
    channelOrderId: ondcOrderId,
    providerId: body.provider?.id || null,
    bapId: context.bap_id || null,
    transactionId: context.transaction_id || null,
    paymentGateway: PAYMENT_GATEWAY,
    paymentStatus: ondcPaymentStatusToLocal(body.payment?.status),
    candidateSkus: canonical.candidateSkus(itemLines.map((b) => b['@ondc/org/item_id'])),
    buildLines,
    totals,
    customer: {
      name: billing.name || end.person?.name || 'ONDC Buyer',
      email: billing.email || contact.email || '',
      phone: billing.phone || contact.phone || '',
    },
    shippingAddress: localAddress(end.location, contact, end.person?.name || billing.name),
    billingAddress: localAddress({ address: billing.address || {} }, { phone: billing.phone }, billing.name),
    saleNote: (orderNumber) => `ONDC order ${ondcOrderId} (${context.bap_id || 'unknown buyer app'}) #${orderNumber}`,
    historyComment: `ONDC order ${ondcOrderId} confirmed via ${context.bap_id || 'buyer app'}.`,
  });
  if (result.created) console.log(`[ondc.order] ${ondcOrderId} -> local order ${result.orderNumber} (#${result.localOrderId})`);
  else console.log(`[ondc.order] ${ondcOrderId} already linked to local order ${result.localOrderId}; not creating another`);
  return result.localOrderId;
};

/**
 * Record a confirmed order against its transaction, and link it to `orders`.
 * Never throws into the callback: the buyer has placed the order either way, a
 * missing row is recoverable from the protocol log, a missing on_confirm is a
 * breach the network penalises.
 *
 * `body` is the confirmed order we send back, `context` the inbound context,
 * `inboundOrder` the order as the buyer sent it.
 */
const persist = async (body, context, inboundOrder) => {
  try {
    const orderId = String(body.id);
    const c = context || {};
    const existing = await orderRepo.findOrder(orderId).catch((err) => {
      console.error(`[ondc.order] ${orderId}: could not read ondc_orders: ${err.message}`);
      return null;
    });
    const row = existing || { order_id: orderId, created_at: now(), local_order_id: null, amendments: null };

    row.transaction_id = c.transaction_id || '';
    row.bap_id = c.bap_id || null;
    row.provider_id = body.provider?.id || null;
    // the terms agreed now: later messages restate these, whatever the settings say by then
    if (!existing) row.amendments = { ...(row.amendments || {}), bpp_terms: terms.ofOrderBody(body) };
    // A retried /confirm must not rewind an order that has already moved on.
    if (!existing) {
      row.state = body.state || 'Created';
      row.fulfillment_state = 'Pending';
    }
    // Paise, like every amount in the ONDC tables. Converted once, here.
    row.total_paise = toPaise(body.quote?.price?.value);
    row.currency = 'INR';
    row.payment_status = (body.payment || {}).status || null;
    const billing = body.billing || {};
    row.buyer_name = billing.name || null;
    row.buyer_phone = billing.phone || null;
    row.buyer_email = billing.email || null;
    const fulfillments = (inboundOrder && inboundOrder.fulfillments) || [{}];
    const end = fulfillments[0] && typeof fulfillments[0] === 'object' ? fulfillments[0].end : null;
    row.shipping_address = (end || {}).location || null;
    row.items = body.items || null;
    // Snapshot the agreed terms. on_status / on_cancel restate the order as
    // CONFIRMED; recomputing from live rows would silently reprice it.
    row.quote = body.quote || null;
    row.payment = body.payment || null;
    row.billing = Object.keys(billing).length ? billing : null;
    row.fulfillment_id = ((body.fulfillments || [{}])[0] || {}).id || null;
    // Captured so an unsolicited on_status can be addressed later.
    row.bap_uri = c.bap_uri || null;
    row.context = { ...c };

    // The ONDC row first, and the local order regardless of how that went: each
    // must exist even if the other cannot be written.
    let saved = false;
    try {
      await orderRepo.saveOrder(row);
      saved = true;
    } catch (err) {
      console.error(`[ondc.order] ${orderId}: could not write ondc_orders: ${err.message}`);
    }

    let localId = null;
    try {
      // a Workbench test order never becomes a store order: no row in the shop, no stock taken
      if (!workbench.isTestBap(c.bap_id)) localId = await createLocalOrder(body, c, inboundOrder);
    } catch (err) {
      console.error(`[ondc.order] ${orderId}: could not create the local order: ${err.message}`);
    }
    if (localId && (!saved || Number(row.local_order_id) !== Number(localId))) {
      row.local_order_id = localId;
      await orderRepo.saveOrder(row);
      saved = true;
    }
    if (saved) console.log(`[ondc.order] recorded order ${orderId} (${row.total_paise} paise)`);
  } catch (err) {
    console.error(`[ondc.order] could not record the order: ${err.message}`);
  }
};

/** The on_confirm message already sent for this order, or null. */
const confirmedAnswer = async (order, context) => {
  try {
    const id = String(order.id || '').trim();
    const existing = id ? await orderRepo.findOrder(id) : null;
    if (!existing || existing.bap_id !== context.bap_id || existing.transaction_id !== context.transaction_id) return null;
    const rows = await all(
      "SELECT payload FROM ondc_messages WHERE transaction_id = ? AND action = 'on_confirm' ORDER BY id DESC LIMIT 5", [context.transaction_id],
    );
    for (const r of rows) {
      const message = json(r.payload, {})?.message;
      if (message?.order && String(message.order.id) === id) return { order: message.order };
    }
  } catch (err) {
    console.error(`[ondc.order] could not look up an earlier on_confirm: ${err.message}`);
  }
  return null;
};

module.exports = {
  confirmedAnswer,
  ERR_SETTLEMENT_MISSING,
  bppTermsEntries,
  bppTermsTag,
  cancellationTerms,
  buildOnInit,
  buildOnConfirm,
  persist,
};
