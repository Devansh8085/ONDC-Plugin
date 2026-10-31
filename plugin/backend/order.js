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
const { pool, toPaise, now } = require('./db');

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

const clip = (value, max) => String(value ?? '').slice(0, max);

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
  const conn = await pool.getConnection();
  const lockName = `ondc_confirm:${ondcOrderId}`.slice(0, 64);
  let locked = false;
  try {
    const [[lockRow]] = await conn.query('SELECT GET_LOCK(?, 10) AS got', [lockName]);
    locked = Boolean(lockRow && Number(lockRow.got) === 1);
    if (!locked) throw new Error(`could not take lock ${lockName}`);

    await conn.beginTransaction();
    try {
      const [[existing]] = await conn.query(
        'SELECT id FROM orders WHERE channel = ? AND channel_order_id = ? LIMIT 1 FOR UPDATE',
        [CHANNEL, ondcOrderId],
      );
      if (existing) {
        await conn.commit();
        console.log(`[ondc.order] ${ondcOrderId} already linked to local order ${existing.id}; not creating another`);
        return existing.id;
      }

      const breakup = Array.isArray(body.quote?.breakup) ? body.quote.breakup : [];
      const itemLines = breakup.filter((b) => b['@ondc/org/title_type'] === 'item'
        && parseInt(b['@ondc/org/item_quantity']?.count, 10) > 0);
      if (!itemLines.length) throw new Error('confirmed quote has no item lines');

      // Resolve each item id (variant SKU, or "<sku>_2" for a pack of two) the
      // way the quote did. Not gated on is_active: the order is already placed.
      const candidates = new Set();
      for (const b of itemLines) {
        const id = String(b['@ondc/org/item_id']);
        candidates.add(id);
        if (id.endsWith('_2')) candidates.add(id.slice(0, -2));
      }
      const [variantRows] = await conn.query(
        `SELECT v.id AS variant_id, v.sku, v.variant_name, v.product_id, p.title, p.hsn_code, p.tax_rate_percent
           FROM product_variants v JOIN products p ON p.id = v.product_id
          WHERE v.sku IN (?)`,
        [[...candidates]],
      );
      const bySku = new Map(variantRows.map((r) => [String(r.sku), r]));

      const lines = itemLines.map((b) => {
        const itemId = String(b['@ondc/org/item_id']);
        let variant = bySku.get(itemId);
        let multiplier = 1;
        if (!variant && itemId.endsWith('_2')) {
          variant = bySku.get(itemId.slice(0, -2));
          multiplier = 2;
        }
        if (!variant) throw new Error(`item ${itemId} no longer resolves to a variant`);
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

      // subtotal + tax + shipping - discount = quote total. Delivery, packing and
      // any other charge line count as shipping.
      const subtotalPaise = breakupPaise(breakup, ['item']);
      const taxPaiseTotal = breakupPaise(breakup, ['tax']);
      const discountPaise = Math.abs(breakupPaise(breakup, ['discount']));
      const shippingPaise = breakup
        .filter((b) => !['item', 'tax', 'discount'].includes(b['@ondc/org/title_type']))
        .reduce((sum, b) => sum + toPaise(b.price?.value), 0);
      const totalPaise = toPaise(body.quote.price.value);

      const billing = body.billing || {};
      const inboundEnd = ((inboundOrder?.fulfillments || [])[0] || {}).end || {};
      const outEnd = ((body.fulfillments || [])[0] || {}).end || {};
      const end = Object.keys(inboundEnd).length ? inboundEnd : outEnd;
      const contact = end.contact || {};
      const customerName = billing.name || end.person?.name || 'ONDC Buyer';
      const customerEmail = billing.email || contact.email || '';
      const customerPhone = billing.phone || contact.phone || '';
      const shippingAddress = localAddress(end.location, contact, end.person?.name || billing.name);
      const billingAddress = localAddress(
        { address: billing.address || {} }, { phone: billing.phone }, billing.name,
      );
      const paymentStatus = ondcPaymentStatusToLocal(body.payment?.status);

      // order_number is UNIQUE; a collision on the random part is retried.
      let localId = null;
      let orderNumber = null;
      for (let attempt = 0; attempt < 5 && !localId; attempt += 1) {
        orderNumber = `ONDC-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
        try {
          const [result] = await conn.query(
            `INSERT INTO orders (
               order_number, user_id, channel, channel_order_id, subtotal_amount, tax_amount,
               shipping_fee, discount_amount, total_amount, currency, status, payment_status,
               payment_gateway, customer_name, customer_email, customer_phone,
               shipping_address_json, billing_address_json
             ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 'INR', 'confirmed', ?, ?, ?, ?, ?, ?, ?)`,
            [
              orderNumber, CHANNEL, ondcOrderId,
              (subtotalPaise / 100).toFixed(2), (taxPaiseTotal / 100).toFixed(2),
              (shippingPaise / 100).toFixed(2), (discountPaise / 100).toFixed(2), (totalPaise / 100).toFixed(2),
              paymentStatus, PAYMENT_GATEWAY,
              clip(customerName, 150), clip(customerEmail, 191), clip(customerPhone, 20),
              JSON.stringify(shippingAddress), JSON.stringify(billingAddress),
            ],
          );
          localId = result.insertId;
        } catch (err) {
          if (err.code !== 'ER_DUP_ENTRY' || attempt === 4) throw err;
        }
      }

      for (const line of lines) {
        const v = line.variant;
        await conn.query(
          `INSERT INTO order_items (
             order_id, product_id, variant_id, product_title, variant_name,
             sku, unit_price, quantity, tax_rate, tax_amount, total_price, hsn_code
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            localId, v.product_id, v.variant_id, clip(v.title || v.sku, 255), clip(v.variant_name || '', 150),
            v.sku, (line.unitPaise / 100).toFixed(2), line.quantity, line.taxRate,
            (line.taxPaise / 100).toFixed(2), ((line.linePaise + line.taxPaise) / 100).toFixed(2),
            v.hsn_code || '5208',
          ],
        );

        // Take the stock from the primary warehouse row that can cover the line,
        // else whichever holds the most.
        const [[stock]] = await conn.query(
          `SELECT s.warehouse_id, s.quantity_on_hand, s.quantity_available
             FROM inventory_stock s JOIN warehouses w ON w.id = s.warehouse_id
            WHERE s.variant_id = ?
            ORDER BY (s.quantity_available >= ?) DESC, w.is_primary DESC, s.quantity_available DESC
            LIMIT 1 FOR UPDATE`,
          [v.variant_id, line.quantity],
        );
        if (!stock) {
          console.warn(`[ondc.order] ${ondcOrderId}: variant ${v.sku} has no inventory row; stock not decremented`);
          continue;
        }
        if (Number(stock.quantity_available) < line.quantity) {
          console.warn(`[ondc.order] ${ondcOrderId}: ${v.sku} oversold (available ${stock.quantity_available}, sold ${line.quantity})`);
        }
        await conn.query(
          'UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand - ? WHERE warehouse_id = ? AND variant_id = ?',
          [line.quantity, stock.warehouse_id, v.variant_id],
        );
        // reference_order_id is the local order_number, as for D2C, so the
        // admin cancel/restock path finds these rows.
        await conn.query(
          `INSERT INTO inventory_transactions (
             warehouse_id, variant_id, transaction_type, quantity_delta, balance_after, reference_order_id, notes
           ) VALUES (?, ?, 'ondc_sale', ?, ?, ?, ?)`,
          [
            stock.warehouse_id, v.variant_id, -line.quantity, Number(stock.quantity_on_hand) - line.quantity,
            orderNumber, `ONDC order ${ondcOrderId} (${context.bap_id || 'unknown buyer app'}) #${orderNumber}`,
          ],
        );
      }

      await conn.query(
        'INSERT INTO order_status_history (order_id, status, comment) VALUES (?, ?, ?)',
        [localId, 'confirmed', `ONDC order ${ondcOrderId} confirmed via ${context.bap_id || 'buyer app'}.`],
      );

      await conn.commit();
      console.log(`[ondc.order] ${ondcOrderId} -> local order ${orderNumber} (#${localId})`);
      return localId;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    }
  } finally {
    if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    conn.release();
  }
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
      localId = await createLocalOrder(body, c, inboundOrder);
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

module.exports = {
  ERR_SETTLEMENT_MISSING,
  bppTermsEntries,
  bppTermsTag,
  cancellationTerms,
  buildOnInit,
  buildOnConfirm,
  persist,
};
