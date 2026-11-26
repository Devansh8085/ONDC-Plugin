/**
 * Order lifecycle — on_status, on_track, on_cancel and on_update.
 *
 * These four all answer the same question in different ways: what has happened to
 * an order that was already confirmed?
 *
 * THE RULE: they RESTATE the order as confirmed, from the snapshot taken at
 * /confirm, and never recompute it. Recomputing from live product rows would
 * reprice an order already placed — a shopper who paid ₹2,050 would be told at
 * /status that their order is ₹2,100 because someone edited the product in the
 * meantime. The quote is agreed once and then quoted back unchanged.
 *
 * The fulfilment state is the one thing that DOES move. It comes from the store's
 * own `orders` row (status, set by staff or by the Delhivery sync) and from the
 * courier snapshot in `logistics_shipments.status_bucket`, which
 * services/logistics.classify() maintains from every scan and webhook. The mapping
 * below turns those into the ONDC vocabulary.
 *
 * When ONDC cancels or returns an order, the local `orders` row is kept in step
 * (status, order_status_history, stock back on the shelf on cancel), so the admin
 * console and the network tell the same story.
 */
const { settings } = require('./config');
const { nowIso } = require('./context');
const { query, json } = require('./db');
const { getConnector } = require('./connector');
const canonical = require('./connector/canonical');
const orderRepo = require('./orderRepo');
const providers = require('./providers');

// ONDC error codes.
const ERR_ORDER_NOT_FOUND = '30007';
const ERR_CANCEL_NOT_PERMITTED = '22502';
const ERR_INVALID_RETURN_REASON = '30005';
const ERR_PART_CANCEL_SHAPE = '22508';
// "Tracking not enabled for this order." ONDC names this code specifically for a
// /track the seller cannot serve — it is not a generic 20000.
const ERR_TRACKING_UNAVAILABLE = '40005';

// Buyer return reason codes published for retail 1.2. Anything else is 30005.
const RETURN_REASONS = new Set(Array.from({ length: 10 }, (_, i) => String(i + 1).padStart(3, '0')));

/**
 * Courier bucket (services/logistics.classify) -> ONDC fulfilment state.
 *
 * ONDC's vocabulary is fixed; inventing a state outside it fails validation, and
 * reporting a state we cannot evidence is worse than reporting a stale one.
 */
const COURIER_TO_ONDC = {
  booked: 'Packed',
  agent_assigned: 'Agent-assigned',
  in_transit: 'Order-picked-up',
  out_for_delivery: 'Out-for-delivery',
  delivered: 'Order-delivered',
  ndr: 'Out-for-delivery', // a failed attempt is still out with the rider
  rto: 'RTO-Initiated',
  exception: 'Cancelled',
};

/**
 * Native `orders.status` -> ONDC fulfilment state. The workshop stages
 * (confirmed, processing_at_workshop) are all still Pending to the network: the
 * parcel does not exist yet. `returned` is a delivered order whose goods came
 * back; the return itself is told through on_update, not the delivery leg.
 */
const LOCAL_TO_ONDC = {
  pending: 'Pending',
  confirmed: 'Pending',
  processing_at_workshop: 'Pending',
  packed: 'Packed',
  shipped: 'Order-picked-up',
  out_for_delivery: 'Out-for-delivery',
  delivered: 'Order-delivered',
  returned: 'Order-delivered',
};

/**
 * The fulfilment states ONDC recognises, in the order a parcel passes through
 * them. This is the network's vocabulary, not ours — a state outside it fails
 * validation — and it is the single source the operator UI and the state-change
 * endpoint both read, so they cannot drift apart.
 */
const ONDC_FULFILMENT_FLOW = ['Pending', 'Packed', 'Agent-assigned', 'Order-picked-up', 'Out-for-delivery', 'Order-delivered'];

// Return states in the lifecycle — all valid states, including terminal ones.
const ONDC_RETURN_STATES = ['Return_Initiated', 'Return_Approved', 'Return_Picked', 'Return_Delivered', 'Return_Rejected'];

// Terminal or exceptional states, reached by their own action rather than by stepping forward.
const ONDC_TERMINAL_STATES = ['Cancelled', 'RTO-Initiated', 'RTO-Delivered', 'RTO-Disposed'];

const ONDC_FULFILMENT_STATES = [...ONDC_FULFILMENT_FLOW, ...ONDC_RETURN_STATES, ...ONDC_TERMINAL_STATES];

// ONDC order state follows from the fulfilment state.
const ORDER_STATE = {
  Pending: 'Created',
  Packed: 'In-progress',
  'Agent-assigned': 'In-progress',
  'Order-picked-up': 'In-progress',
  'Out-for-delivery': 'In-progress',
  'Order-delivered': 'Completed',
  Return_Initiated: 'In-progress',
  Return_Approved: 'In-progress',
  Return_Picked: 'In-progress',
  Return_Delivered: 'In-progress',
  Return_Rejected: 'Completed',
  // RTO states — MUST use ONDC's hyphenated format.
  'RTO-Initiated': 'In-progress',
  'RTO-Delivered': 'Cancelled',
  'RTO-Disposed': 'Cancelled',
  Cancelled: 'Cancelled',
};

/**
 * A return's states, in order. ONDC drives these as UNSOLICITED on_update: the
 * buyer asks once and then hears from us as the parcel comes back, exactly as
 * on_status works for the outbound leg.
 */
const ONDC_RETURN_FLOW = ['Return_Initiated', 'Return_Approved', 'Return_Picked', 'Return_Delivered'];

// A return that was refused ends here instead. Terminal either way.
const ONDC_RETURN_TERMINAL = ['Return_Delivered', 'Return_Rejected', 'Return_Cancelled'];

/**
 * From here the parcel is on its way back, so the order has changed: the returned
 * quantity sits under the Return fulfilment, the quote no longer charges for it,
 * and the Return fulfilment carries the quote_trail saying by how much. Before it
 * (Initiated, Approved) nothing has moved yet.
 */
const RETURN_SETTLES_FROM = ['Return_Picked', 'Return_Delivered'];

// From this state onwards the parcel is with the courier, so ONDC expects the
// Delivery fulfilment to carry `start.time.timestamp`.
const PICKED_UP_FROM = ONDC_FULFILMENT_FLOW.indexOf('Order-picked-up');

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asObj = (v) => (isObj(v) ? v : {});
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

const toInt = (value, fallback = 0) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

/** Rupee string -> integer paise, half-up, without float drift ("0.29" * 100 = 28.999...). */
const paise = (value) => {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return 0;
  return Math.round(Number((n * 100).toFixed(4)));
};

const rupees = (p) => (Number(p || 0) / 100).toFixed(2);

/**
 * bpp_terms entries. catalog.js owns them; the fallback is the same rule — each
 * entry OMITTED while unset, never sent empty (an empty tax_number declares that
 * we have no GST registration).
 */
const bppTermsEntries = (seller) => {
  try {
    const catalog = require('./catalog');
    if (typeof catalog.bppTermsEntries === 'function') return catalog.bppTermsEntries(seller);
  } catch { /* fall through */ }
  return [
    ['tax_number', settings.ONDC_SELLER_GST],
    ['provider_tax_number', settings.ONDC_SELLER_PAN],
    ['max_liability', settings.ONDC_MAX_LIABILITY],
    ['max_liability_cap', settings.ONDC_MAX_LIABILITY_CAP],
    ['delay_interest', settings.ONDC_DELAY_INTEREST],
    ['mandatory_arbitration', settings.ONDC_MANDATORY_ARBITRATION],
    ['court_jurisdiction', settings.ONDC_COURT_JURISDICTION],
  ].filter(([, v]) => v).map(([code, value]) => ({ code, value }));
};

/** services/logistics.classify, required lazily: that module pulls in mail and settings. */
const classify = (status) => {
  try {
    return require('./host').logistics.classify(status);
  } catch {
    return null;
  }
};

/**
 * An ONDC timestamp: exactly three decimal places and a literal Z.
 *
 * The network validates this with a regex, so an offset form like "+00:00" or
 * six-digit microseconds is rejected even though both are valid ISO-8601.
 * Anything unparseable becomes "now" rather than being sent through to fail
 * validation. A naive string (no zone) is read as UTC, like the Python node.
 */
const ondcTimestamp = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? nowIso() : value.toISOString();
  if (value) {
    let text = String(value).trim().replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text += 'Z';
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return nowIso();
};

/** A MySQL DATETIME (Date object, read in the pool's IST zone) as an ONDC timestamp, or null. */
const fromLocal = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const orderIdOf = (message) => {
  if (!isObj(message)) return String(message || '').trim();
  return String(message.order_id || asObj(message.order).id || '').trim();
};

const notFound = (orderId) => ({
  type: 'DOMAIN-ERROR',
  code: ERR_ORDER_NOT_FOUND,
  message: orderId ? `No such order: ${orderId}` : 'Order id is missing',
});

const domainError = (code, message) => ({ type: 'DOMAIN-ERROR', code, message });

/** Write the order back. `updatedAt` overrides the stamp saveOrder puts on it. */
const save = async (order, updatedAt = null) => {
  try {
    await orderRepo.saveOrder(order);
    if (updatedAt && updatedAt !== order.updated_at) {
      await query('UPDATE ondcp_orders SET updated_at = ? WHERE order_id = ?', [updatedAt, order.order_id]);
      order.updated_at = updatedAt;
    }
    return true;
  } catch (err) {
    console.error(`[ondc.lifecycle] could not record the update on ${order.order_id}: ${err.message}`);
    return false;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Lookups
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The order this call is about.
 *
 * By id first. Failing that, by TRANSACTION: an ONDC transaction carries exactly
 * one order, so the transaction identifies it unambiguously, and a buyer app that
 * sends a stale or placeholder order_id is still asking about the order we both
 * know. The mismatch is logged rather than hidden, because it usually means the
 * buyer is working from an id we never issued.
 */
const findOrder = async (orderId, context = null) => {
  if (orderId) {
    const order = await orderRepo.findOrder(orderId);
    if (order) return order;
  }
  const transactionId = (context || {}).transaction_id;
  if (!transactionId) return null;
  const order = await orderRepo.findOrderByTransaction(transactionId);
  if (order && orderId) {
    console.log(`[ondc.lifecycle] asked about order '${orderId}', which we never issued; answering about '${order.order_id}' from the same transaction`);
  }
  return order;
};

/** The store's own order row, or null when this ONDC order was never linked. */
const localOrder = async (order) => {
  if (!order || !order.local_order_id) return null;
  try {
    return await getConnector().getOrder(order.local_order_id);
  } catch (err) {
    console.error(`[ondc.lifecycle] could not read local order ${order.local_order_id}: ${err.message}`);
    return null;
  }
};

/** The courier record, if this order has been handed over yet. */
const shipment = async (order) => {
  if (!order || !order.local_order_id) return null;
  try {
    return await getConnector().getShipment(order.local_order_id);
  } catch {
    return null;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Fulfilment state
// ─────────────────────────────────────────────────────────────────────────────

const flowIndex = (state) => ONDC_FULFILMENT_FLOW.indexOf(state);

/**
 * Where the parcel actually is, asked of the store order and the courier record.
 *
 * Falls back to whatever was last recorded on the order rather than guessing: an
 * order with no local row is Pending (or its last known state), and a courier we
 * cannot reach leaves the last known state standing rather than inventing
 * progress. Within the forward flow the FURTHEST evidenced state wins, so a staff
 * edit and a courier scan that disagree never move the buyer's view backwards.
 */
const rtoOf = (order) => (isObj(asObj(order.amendments).rto) ? order.amendments.rto : null);

const fulfilmentState = async (order) => {
  const rto = rtoOf(order);
  if (rto) {
    if (rto.state !== 'RTO-Initiated') return rto.state;
    // the store books the parcel back in
    const back = await localOrder(order);
    return back && back.status === 'returned' ? 'RTO-Delivered' : rto.state;
  }
  if (order.state === 'Cancelled') return 'Cancelled';
  const stored = order.fulfillment_state || 'Pending';
  const local = await localOrder(order);
  if (!local) return stored;
  if (local.status === 'cancelled') return 'Cancelled';

  // `status_bucket` is already the classified bucket — logistics.ingestScan
  // maintains it from every Delhivery scan and webhook, so reading it keeps the
  // ONDC view and the seller's Logistics console telling the same story.
  const ship = await shipment(order);
  let bucket = null;
  if (ship) bucket = ship.status_bucket || classify(ship.last_status);
  else if (local.tracking_number) bucket = classify(local.delhivery_status);
  const courier = bucket ? COURIER_TO_ONDC[bucket] || null : null;

  // Exceptional legs are reported as such, never folded into the forward flow.
  if (courier === 'RTO-Initiated' || stored.startsWith('RTO-')) {
    if (local.status === 'returned') return 'RTO-Delivered';
    return stored.startsWith('RTO-') ? stored : 'RTO-Initiated';
  }
  if (courier === 'Cancelled') return 'Cancelled';

  // A return is told on its own fulfilment; the delivery leg stays delivered.
  const storedForward = stored.startsWith('Return_') ? 'Order-delivered' : stored;
  const candidates = [LOCAL_TO_ONDC[local.status], courier, storedForward].filter((s) => flowIndex(s) >= 0);
  if (!candidates.length) return stored;
  return candidates.reduce((best, s) => (flowIndex(s) > flowIndex(best) ? s : best));
};

/** Whether this state means the parcel has left us. */
const pickedUp = (state) => {
  const i = flowIndex(state || '');
  if (i >= 0) return i >= PICKED_UP_FROM;
  // RTO and Return states follow a pickup that already happened; Cancelled does not.
  const s = String(state || '');
  return s.startsWith('RTO-') || s.startsWith('Return_');
};

/**
 * Record the handover the first time a state implies it.
 *
 * Stamped at the transition rather than derived later: this is the timestamp the
 * network measures our TAT against, and `updated_at` moves every time anything on
 * the order changes. Once set it never moves — a pickup that appeared to happen
 * again on each re-report would be a different claim each time. `at` is the real
 * handover time when we have it (orders.shipped_at).
 */
const stampPickup = (order, state, at = null) => {
  if (pickedUp(state) && !order.picked_up_at) order.picked_up_at = at || nowIso();
};

/** Persist the state we just reported, so the console agrees with the network. */
const remember = async (order, state) => {
  if (order.fulfillment_state === state) return;
  const local = await localOrder(order);
  order.fulfillment_state = state;
  order.state = ORDER_STATE[state] || order.state;
  // Stamped once, the first time delivery is reported: the return window is
  // measured from it, so it must not move on later re-reports. The store's own
  // delivered_at is the real moment when we have it.
  if (state === 'Order-delivered' && !order.delivered_at) {
    order.delivered_at = fromLocal(local && local.delivered_at) || nowIso();
  }
  stampPickup(order, state, fromLocal(local && local.shipped_at));
  await save(order);
};

/**
 * Remember the order.updated_at and fulfilment state we just published.
 *
 * on_cancel's precancel_state is checked against the last on_status, not against
 * whatever the row says by the time cancel arrives. The row's updated_at is
 * rewritten when the push is logged, a few milliseconds later, and that mismatch
 * is enough for the workbench to refuse the call.
 */
const stampReported = async (order, body) => {
  const amendments = { ...asObj(order.amendments) };
  if (body.updated_at) amendments.reported_updated_at = body.updated_at;
  const code = asObj(asObj(asObj((body.fulfillments || [])[0]).state).descriptor).code;
  if (code) amendments.reported_fulfillment_state = code;
  order.amendments = amendments;
  const keep = order.updated_at;
  await save(order, keep || null);
};

// ─────────────────────────────────────────────────────────────────────────────
// Order body
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The buyer's billing details, with every field ONDC insists on present.
 *
 * ONDC validates name, the whole address, phone and both timestamps. A buyer app
 * that sent a sparse billing block at /confirm would otherwise have it echoed back
 * just as sparse, and the reply is rejected for fields the BUYER omitted. Missing
 * values become empty strings so the keys exist and the failure is visible in the
 * payload rather than as a schema error.
 */
const billingBlock = (order) => {
  const billing = { ...asObj(order.billing) };
  const address = { ...asObj(billing.address) };
  for (const key of ['name', 'locality', 'city', 'state', 'country', 'area_code']) {
    if (!(key in address)) address[key] = '';
  }
  if (!address.name) address.name = billing.name || order.buyer_name || '';
  billing.address = address;
  if (!('name' in billing)) billing.name = order.buyer_name || address.name || '';
  if (!('phone' in billing)) billing.phone = order.buyer_phone || '';
  if (order.buyer_email && !billing.email) billing.email = order.buyer_email;
  billing.created_at = ondcTimestamp(billing.created_at || order.created_at);
  billing.updated_at = ondcTimestamp(billing.updated_at || order.updated_at);
  return billing;
};

/**
 * Order items, each carrying the fulfillment_id ONDC requires. An item without
 * one is rejected outright, and the id must be the fulfilment this order actually
 * has rather than a default.
 */
const itemsBlock = (order) => {
  const fulfillmentId = order.fulfillment_id || 'F1';
  return (Array.isArray(order.items) ? order.items : []).filter(isObj).map((raw) => {
    const item = { ...raw };
    if (!('fulfillment_id' in item)) item.fulfillment_id = fulfillmentId;
    return item;
  });
};

/**
 * Invoice document block. From Order-picked-up and every state after it, ONDC
 * requires the order payload to carry documents with the invoice URL.
 */
const documentsBlock = (order) => {
  const base = (settings.BPP_BASE_URI
    || (settings.BPP_SUBSCRIBER_ID ? `https://${settings.BPP_SUBSCRIBER_ID}` : '')).replace(/\/+$/, '');
  if (!base) return []; // no public address configured yet: no invoice link rather than a wrong one
  // BPP_BASE_URI is where buyer apps reach our protocol router, which serves this publicly
  return [{ url: `${base}/orders/${encodeURIComponent(order.order_id)}/invoice`, label: 'Invoice' }];
};

const contact = (phone, email) => {
  const out = {};
  if (phone) out.phone = phone;
  if (email) out.email = email;
  return out;
};

/**
 * For an order picked up BEFORE picked_up_at was recorded. `updated_at` is the
 * closest evidence we hold, and omitting the field makes the network reject every
 * on_status for that order. Said out loud rather than returned quietly, because it
 * is an approximation of a timestamp the network scores us on.
 */
const fallbackPickup = (order) => {
  const stamped = order.updated_at || order.created_at || null;
  if (stamped) console.log(`[ondc.lifecycle] ${order.order_id}: no recorded pickup time; reporting updated_at (${stamped}) as the handover`);
  return stamped;
};

/** The original delivery, restated from the confirmed order and seller settings. */
const deliveryBlock = async (order, state) => {
  const seller = await providers.forOrder(order);
  const ship = await shipment(order);
  const block = {
    id: order.fulfillment_id || 'F1',
    type: 'Delivery',
    '@ondc/org/provider_name': seller.name,
    '@ondc/org/category': settings.ONDC_DELIVERY_CATEGORY,
    tracking: Boolean(ship),
    '@ondc/org/TAT': settings.ONDC_DELIVERY_TAT,
    state: { descriptor: { code: state } },
  };
  const address = {};
  for (const [key, value] of Object.entries({
    locality: seller.locality,
    city: seller.city,
    area_code: seller.pincode,
    state: seller.state,
  })) if (value) address[key] = value;

  const start = {};
  if (seller.gps || Object.keys(address).length) {
    const location = { id: seller.location_id };
    if (seller.name) location.descriptor = { name: seller.name };
    if (seller.gps) location.gps = seller.gps;
    if (Object.keys(address).length) location.address = address;
    start.location = location;
  }
  const sellerContact = contact(seller.phone, seller.email);
  if (Object.keys(sellerContact).length) start.contact = sellerContact;
  // The handover time. ONDC rejects a Delivery fulfilment without it once the
  // parcel has been picked up ("Delivery fulfillment start.time.timestamp is
  // missing"), and rejects a claim of pickup that has not happened — so it is
  // attached exactly when the state says the parcel has left us, and not before.
  if (pickedUp(state) || order.picked_up_at) {
    const stamped = order.picked_up_at || fallbackPickup(order);
    if (stamped) start.time = { timestamp: stamped };
  }
  if (Object.keys(start).length) block.start = start;

  const billing = asObj(order.billing);
  const billAddress = asObj(billing.address);
  const endAddress = {};
  for (const key of ['name', 'building', 'locality', 'city', 'state', 'country', 'area_code']) {
    if (billAddress[key]) endAddress[key] = billAddress[key];
  }
  const gps = asObj(order.shipping_address).gps || null;
  const end = {};
  if (gps || Object.keys(endAddress).length) {
    end.location = {};
    if (gps) end.location.gps = gps;
    if (Object.keys(endAddress).length) end.location.address = endAddress;
  }
  if (billing.name) end.person = { name: billing.name };
  const buyerContact = contact(order.buyer_phone || billing.phone, order.buyer_email || billing.email);
  if (Object.keys(buyerContact).length) end.contact = buyerContact;
  // The matching arrival time, once there is one. Not sent before delivery: an
  // `end.time` on a parcel still in transit says it has arrived.
  if (state === 'Order-delivered' && order.delivered_at) end.time = { timestamp: order.delivered_at };
  if (Object.keys(end).length) block.end = end;
  return block;
};

/** The confirmed order, restated with its current fulfilment state. */
const orderBody = async (order, fulfilment) => {
  const now = nowIso();
  const body = {
    id: order.order_id,
    state: ORDER_STATE[fulfilment] || order.state || 'Created',
    // locations included, as on_select / on_init / on_confirm do. The network
    // validates provider.locations[*].id — an order that omits it is rejected
    // with ORDER_PROVIDER_LOCATIONS_ID.
    provider: providers.ref(order.provider_id),
    items: itemsBlock(order),
    // ONE delivery builder. A second inline copy once carried no `start`/`end`,
    // so every on_status for a dispatched order was rejected while on_update,
    // which used this builder, passed.
    fulfillments: [await deliveryBlock(order, fulfilment)],
    created_at: ondcTimestamp(order.created_at),
    updated_at: order.updated_at && order.updated_at > now ? ondcTimestamp(order.updated_at) : now,
  };
  // A return that has come back moved its item under the Return fulfilment (see
  // returnBody). Every later restatement must carry that fulfilment too, or the
  // items point at a fulfilment the message omits.
  for (const entry of asObj(order.amendments).returns || []) {
    if (isObj(entry) && RETURN_SETTLES_FROM.includes(entry.state)) {
      const settled = await returnBody(order, entry, String(entry.state));
      body.fulfillments.push(...settled.fulfillments.filter((f) => f.type === 'Return'));
    }
  }
  // Quoted back exactly as agreed, never recomputed.
  if (order.quote) body.quote = order.quote;
  if (order.payment) body.payment = order.payment;
  // Always present: ONDC validates billing on every order-bearing callback.
  body.billing = billingBlock(order);
  // From Order-picked-up onwards, documents with the invoice URL must be present.
  if (pickedUp(fulfilment)) body.documents = documentsBlock(order);
  const agreed = asObj(order.amendments).bpp_terms;
  const entries = Array.isArray(agreed) ? agreed : bppTermsEntries(await providers.forOrder(order));
  if (entries.length) body.tags = [{ code: 'bpp_terms', list: entries }];
  return body;
};

/** A bare order frame for amendments (returns, part-cancel). */
const orderShell = (order, { state, items, fulfillments }) => {
  const body = {
    id: order.order_id,
    state,
    provider: providers.ref(order.provider_id),
    items,
    fulfillments,
    created_at: order.created_at || nowIso(),
    updated_at: nowIso(),
  };
  if (order.quote) body.quote = clone(order.quote);
  if (order.payment) body.payment = clone(order.payment);
  if (order.billing) body.billing = clone(order.billing);
  return body;
};

// ─────────────────────────────────────────────────────────────────────────────
// Keeping the local `orders` row in step
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Put back the stock an ONDC sale took: reverses each sale ledger row written for
 * the order (same warehouse + variant + quantity). Idempotent on a
 * 'return_restock' row for the same reference, the same guard the D2C
 * orderController.restockOrder uses, so the two never restock twice.
 */
const restockLocal = (local, ondcOrderId) => getConnector().restockOrder(local, ondcOrderId);

/**
 * Mirror an ONDC-side change onto the store order: status, a history row, and on
 * cancel the stock back on the shelf. Never throws — the network exchange has
 * already happened and must not be undone by a local bookkeeping failure.
 * Writes SQL directly (not through the admin endpoints), so it never re-triggers
 * an unsolicited push.
 */
const syncLocalStatus = async (order, status, comment, { restock = false } = {}) => {
  try {
    const local = await localOrder(order);
    if (!local) return false;
    if (status && local.status !== status) {
      await getConnector().setOrderStatus(local.id, status);
    }
    let note = comment;
    if (status === 'cancelled' && local.tracking_number && !['delivered', 'returned', 'cancelled'].includes(local.status)) {
      // The courier booking is not voided from here: that is a call to Delhivery
      // an operator should make (it may refuse once the parcel has moved).
      note += ` — courier AWB ${local.tracking_number} is still booked; cancel the shipment in Logistics`;
    }
    await getConnector().addStatusHistory(local.id, status || local.status, note);
    if (restock) {
      try {
        await restockLocal(local, order.order_id);
      } catch (err) {
        console.warn(`[ondc.lifecycle] restock for ${local.order_number} failed: ${err.message}`);
      }
    }
    return true;
  } catch (err) {
    console.error(`[ondc.lifecycle] could not sync local order for ${order.order_id}: ${err.message}`);
    return false;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// /status
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Where the order is now. `message.order_id` identifies it.
 *
 * CRITICAL: on_status carries ONLY the Delivery fulfilment, NEVER a Return
 * fulfilment — the workbench fails a Return on on_status as out-of-sequence.
 * Returns are told separately through on_update.
 */
const buildOnStatus = async (message, inbound = null) => {
  const orderId = orderIdOf(message);
  const order = await findOrder(orderId, inbound);
  // No `order` key at all. Sending an empty one makes the network validate thirty
  // absent fields and bury the actual reason.
  if (!order) return { message: {}, error: notFound(orderId) };

  const state = await fulfilmentState(order);
  if (rtoOf(order)) {
    const body = await rtoOrderBody(await setRtoState(order, state));
    await stampReported(order, body);
    return { message: { order: body }, error: null };
  }
  await remember(order, state);
  if (state === 'Order-delivered') await releaseReserved(order);
  const body = await orderBody(order, state);
  // The exact updated_at that went out on this call. precancel_state on a later
  // on_cancel is compared to it character for character.
  await stampReported(order, body);

  // Exactly ONE Delivery fulfilment, ZERO Return fulfilments.
  body.fulfillments = [await deliveryBlock(order, state)];

  // Drop items that point at a fulfilment this message does not carry — e.g. the
  // "C1" lines a part-cancel created — or the network rejects with
  // "items[*].fulfillment_id must be in fulfillments[*].id".
  const active = new Set(body.fulfillments.filter((f) => f.type !== 'Cancel').map((f) => String(f.id || '1')));
  const before = body.items.length;
  body.items = body.items.filter((item) => isObj(item) && active.has(String(item.fulfillment_id || '1')));

  console.log(`[ondc.lifecycle] on_status ${order.order_id}: ${state}, items ${body.items.length}/${before}`);
  return { message: { order: body }, error: null };
};

// ─────────────────────────────────────────────────────────────────────────────
// /track
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The error to NACK /track with, or null when there is a channel to track.
 *
 * ONDC is explicit and it is a SYNCHRONOUS answer: if the rider is not yet
 * assigned, or neither `gps_enabled` nor `url_enabled` is "yes" on the
 * fulfilment, the seller MUST return NACK 40005. Not an ACK followed by an
 * on_track carrying `status: "inactive"` — that answers asynchronously a question
 * the contract says to refuse outright. Decided before the ACK on purpose: it is
 * one indexed lookup.
 */
const trackingRefusal = async (message, inbound = null) => {
  if (!settings.ONDC_TRACKING_ENABLED) {
    // The honest answer while shipments are not booked on the network. The
    // catalogue never advertised tracking, so this contradicts nothing.
    return domainError(ERR_TRACKING_UNAVAILABLE, 'This seller does not support tracking');
  }
  const orderId = orderIdOf(message);
  const order = await findOrder(orderId, inbound);
  if (!order) return notFound(orderId);
  const ship = await shipment(order);
  if (!(ship && ship.waybill)) {
    // Kept from the the earlier ONDC node node: with tracking switched on, a parcel not yet
    // booked still gets an on_track (pointing at our order page) so a test flow
    // can continue through the track step.
    console.log(`[ondc.track] no shipment for ${orderId}; answering with the store tracking page`);
  }
  return null;
};

/**
 * The courier's own tracking page. Only reached once trackingRefusal has found a
 * live channel, so the not-found branch below is defensive.
 */
const buildOnTrack = async (message, inbound = null) => {
  const orderId = orderIdOf(message);
  const order = await findOrder(orderId, inbound);
  if (!order) return { message: {}, error: notFound(orderId) };

  const ship = await shipment(order);
  const local = await localOrder(order);
  const waybill = (ship && ship.waybill) || (local && local.tracking_number) || null;
  const now = nowIso();
  // Tracking id must match ^[0-9a-zA-Z_/-]{1,36}$.
  let trackingId = waybill ? String(waybill).replace(/[^0-9a-zA-Z_/-]/g, '').slice(0, 36) : '';
  if (!trackingId) trackingId = `TRACK${order.order_id}`.replace(/[^0-9a-zA-Z_/-]/g, '').slice(0, 36);

  let url;
  if (local && local.tracking_url) url = local.tracking_url;
  else if (waybill) {
    try {
      url = require('./host').delhivery.trackingUrl(waybill);
    } catch {
      url = null;
    }
  }
  if (!url) {
    url = `${settings.ONDC_PUBLIC_ASSET_BASE}/orders/${encodeURIComponent(local ? local.order_number : order.order_id)}`;
    console.log(`[ondc.lifecycle] no waybill for ${orderId}; on_track points at the store order page`);
  }

  return {
    message: {
      tracking: {
        id: trackingId,
        status: 'active',
        url,
        location: {
          gps: settings.ONDC_SELLER_GPS,
          time: { timestamp: now },
          updated_at: now,
        },
      },
    },
    error: null,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// /cancel
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether this /cancel is a FORCE cancel.
 *
 * ONDC's cancellation flow is two calls: `force: no` asks whether we can cancel,
 * and `force: yes` says to do it anyway. The marker lives at
 * message.descriptor.tags[params].list[force] — not in cancellation_reason_id,
 * which is the same on both.
 */
const forceRequested = (message) => {
  const descriptor = asObj(message).descriptor;
  if (!isObj(descriptor)) return false;
  for (const tag of descriptor.tags || []) {
    if (!isObj(tag) || tag.code !== 'params') continue;
    for (const entry of tag.list || []) {
      if (isObj(entry) && entry.code === 'force') return String(entry.value || '').trim().toLowerCase() === 'yes';
    }
  }
  return false;
};

/**
 * The error to NACK /cancel with, or null when we will cancel.
 *
 * SYNCHRONOUS, like the /track refusal. A refusal is the complete answer: sending
 * an on_cancel anyway puts a message in the conversation the flow has no place
 * for — which the workbench logs as out-of-sequence.
 *
 * A FORCE cancel passes everything below. That is what force means: the buyer has
 * been told we would rather not and has said to do it regardless. Only an order
 * that is already finished is still refused, because there is nothing left to stop.
 */
/** The return a /cancel names (descriptor.name "fulfillment", short_desc its id): the buyer takes the request back. */
const cancelledReturn = (order, message) => {
  const d = asObj(asObj(message).descriptor);
  if (String(d.name || '').trim().toLowerCase() !== 'fulfillment') return null;
  const id = String(d.short_desc || '').trim();
  return id ? (asObj(order.amendments).returns || []).find((r) => isObj(r) && String(r.id) === id) || null : null;
};

const cancelRefusal = async (message, inbound = null) => {
  const orderId = String(asObj(message).order_id || '').trim();
  const order = await findOrder(orderId, inbound);
  if (!order) return notFound(orderId);

  const back = cancelledReturn(order, message);
  if (back) {
    return ['Return_Initiated', 'Return_Approved'].includes(back.state) ? null
      : domainError(ERR_CANCEL_NOT_PERMITTED, `A return that is ${back.state} cannot be cancelled`);
  }
  const current = await fulfilmentState(order);
  if (current === 'Order-delivered' || current === 'Cancelled' || rtoOf(order)) {
    // True of a force cancel too: a delivered parcel cannot be recalled by saying
    // so, and cancelling a cancelled order is not a second event.
    return domainError(ERR_CANCEL_NOT_PERMITTED, `An order that is ${current} cannot be cancelled`);
  }
  if (forceRequested(message)) return null;
  if (!settings.ONDC_ITEMS_CANCELLABLE) {
    return domainError(ERR_CANCEL_NOT_PERMITTED, 'These items are not cancellable once the order is placed');
  }
  // An asking call (`force: no`) for a dispatched order is ACKed synchronously so
  // the buyer / workbench completes that step; shouldSendOnCancel suppresses the callback.
  return null;
};

/**
 * True when /cancel should spawn an on_cancel callback.
 *
 *  - `force: no` asks whether we can cancel. Once the parcel is with the courier a
 *    normal cancellation is not permitted: the request is ACKed, but NO on_cancel
 *    is sent and the order stays as it is.
 *  - `force: yes` cancels regardless of the handover: ACK and on_cancel.
 */
const shouldSendOnCancel = async (message, inbound = null) => {
  const orderId = String(asObj(message).order_id || '').trim();
  const order = await findOrder(orderId, inbound);
  if (!order) return false;
  if (cancelledReturn(order, message)) return true;
  const current = await fulfilmentState(order);
  if (pickedUp(current)) return forceRequested(message);
  return true;
};

/**
 * The agreed price, reversed, and the quote that remains after a full refund.
 *
 * Workbench checks that the price left on the order, minus the signed quote_trail,
 * still equals the price agreed at confirm. A trail of -0.00 is rejected, so a line
 * that was already zero is left out. The quote itself is zeroed rather than
 * deleted: the breakup shape confirm already accepted has to stay.
 */
const refundQuote = (quote, itemId) => {
  if (!isObj(quote)) return { trail: [], revised: null };
  const revised = clone(quote);
  const trail = [];
  for (const line of revised.breakup || []) {
    if (!isObj(line)) continue;
    const p = paise(asObj(line.price).value);
    // Unit price times quantity has to equal the line. A cancelled line is priced
    // at zero, so its quantity is zero too.
    if (isObj(line['@ondc/org/item_quantity'])) line['@ondc/org/item_quantity'] = { ...line['@ondc/org/item_quantity'], count: 0 };
    if (p === 0) continue;
    trail.push({ code: 'quote_trail', list: [
      { code: 'type', value: String(line['@ondc/org/title_type'] || 'item') },
      { code: 'id', value: String(line['@ondc/org/item_id'] || itemId || '') },
      { code: 'currency', value: 'INR' },
      { code: 'value', value: rupees(-p) },
    ] });
    line.price = { currency: 'INR', value: '0.00' };
  }
  if (!trail.length) {
    const total = paise(asObj(revised.price).value);
    if (total && itemId) {
      trail.push({ code: 'quote_trail', list: [
        { code: 'type', value: 'item' },
        { code: 'id', value: itemId },
        { code: 'currency', value: 'INR' },
        { code: 'value', value: rupees(-total) },
      ] });
    }
  }
  revised.price = { currency: 'INR', value: '0.00' };
  return { trail, revised };
};

const itemCount = (item) => toInt(asObj(item.quantity).count, 0);

/**
 * Forward lines at quantity 0, and the same items on the Cancel leg.
 *
 * The retail check is a sum, not a flag: every forward quantity must be 0, every
 * line on the Cancel fulfilment keeps the quantity ordered, and the two together
 * must still add up to what /select agreed.
 */
const splitCancelledItems = (items, deliveryId, cancelId) => {
  const forward = [];
  const cancelled = [];
  for (const raw of items) {
    if (!isObj(raw)) continue;
    const held = itemCount(raw);
    forward.push({ ...raw, fulfillment_id: deliveryId, quantity: { count: 0 } });
    if (held > 0) cancelled.push({ ...raw, fulfillment_id: cancelId, quantity: { count: held } });
  }
  return [...forward, ...cancelled];
};

/**
 * The on_cancel order the retail contract actually validates.
 *
 * A bare restatement — state Cancelled, one Delivery fulfilment, no trail — is a
 * legal-looking order the force-cancellation step will not accept. What it waits for:
 *   * the Delivery fulfilment keeps describing the leg that was moving, state
 *     Cancelled, with cancel_request and the state just before (precancel_state);
 *   * forward quantities 0, the same items on the Cancel fulfilment at the ordered quantity;
 *   * a Cancel fulfilment carrying quote_trail for the refund;
 *   * once the parcel has left us, cancel_request names the RTO leg;
 *   * cancellation.cancelled_by is a subscriber id.
 */
const cancelledOrderBody = async (order, {
  reasonId = '', cancelledBy = '', previousState = '', previousUpdatedAt = null, retryCount = '0',
} = {}) => {
  const body = await orderBody(order, 'Cancelled');
  const reason = reasonId || '001';
  const who = cancelledBy || '';
  const prior = previousState || 'Pending';
  const delivery = body.fulfillments[0];
  const deliveryId = String(delivery.id || order.fulfillment_id || 'F1');
  const cancelId = 'C1';
  body.items = splitCancelledItems(body.items || [], deliveryId, cancelId);
  const request = [
    { code: 'reason_id', value: reason },
    { code: 'initiated_by', value: who },
    { code: 'retry_count', value: retryCount || '0' },
  ];
  // A force-cancel after pickup is not the pre-dispatch flow: it requires rto_id.
  if (pickedUp(prior)) request.push({ code: 'rto_id', value: `${deliveryId}-RTO` });
  delivery.tags = [
    { code: 'cancel_request', list: request },
    { code: 'precancel_state', list: [
      { code: 'fulfillment_state', value: prior },
      { code: 'updated_at', value: ondcTimestamp(previousUpdatedAt) },
    ] },
  ];
  const firstItem = (body.items.find((i) => isObj(i) && i.id) || {}).id || '';
  const { trail, revised } = refundQuote(body.quote, String(firstItem));
  if (revised) body.quote = revised;
  const cancelFulfillment = { id: cancelId, type: 'Cancel', state: { descriptor: { code: 'Cancelled' } } };
  if (trail.length) cancelFulfillment.tags = trail;
  body.fulfillments.push(cancelFulfillment);
  body.cancellation = { cancelled_by: who, reason: { id: reason } };
  return body;
};

/**
 * Cancel the order. Only reached once cancelRefusal has decided we will; this
 * records the cancellation (ONDC row and the store order) and builds on_cancel.
 */
const buildOnCancel = async (message, inbound = null) => {
  const orderId = String(asObj(message).order_id || '').trim();
  const order = await findOrder(orderId, inbound);
  if (!order) return { message: {}, error: notFound(orderId) };

  const reasonId = String(asObj(message).cancellation_reason_id || '').trim();
  const back = cancelledReturn(order, message);
  if (back) return { message: { order: await cancelReturn(order, back, reasonId, (inbound || {}).bap_id || order.bap_id || '') }, error: null };
  const forced = forceRequested(message);
  // Read before the write. precancel_state has to name the state the buyer was
  // last told, and updated_at the timestamp ON that on_status.
  const reported = asObj(order.amendments);
  const previousState = reported.reported_fulfillment_state || order.fulfillment_state
    || (await fulfilmentState(order)) || 'Pending';
  const previousUpdatedAt = reported.reported_updated_at || order.updated_at || order.created_at;

  const how = forced ? 'Force-cancelled' : 'Cancelled';
  order.state = 'Cancelled';
  order.fulfillment_state = 'Cancelled';
  order.cancellation_reason_id = reasonId || null;
  order.cancellation_reason = reasonId ? `${how} by buyer app (reason ${reasonId})` : `${how} by buyer app`;
  order.pushed_state = 'Cancelled';
  // Never stamped before the request that caused it.
  const inboundTs = String((inbound || {}).timestamp || '').trim();
  let cancelUpdatedAt = nowIso();
  if (inboundTs && inboundTs > cancelUpdatedAt) cancelUpdatedAt = inboundTs;
  if (await save(order, cancelUpdatedAt)) {
    console.log(`[ondc.lifecycle] ${how.toLowerCase()} order ${order.order_id} (reason ${reasonId || 'unstated'})`);
  }
  // a parcel the courier already has is not back on the shelf
  await syncLocalStatus(order, 'cancelled',
    `${how} by the buyer app over ONDC${reasonId ? ` (reason ${reasonId})` : ''}`, { restock: !pickedUp(previousState) });
  if (pickedUp(previousState)) await releaseReserved(order);

  // The SUBSCRIBER ID of whoever cancelled, not a role word: ONDC resolves it
  // against the registry. This came from the buyer app, so it is theirs.
  const cancelledBy = (inbound || {}).bap_id || order.bap_id || '';
  const body = await cancelledOrderBody(order, {
    reasonId, cancelledBy, previousState, previousUpdatedAt, retryCount: forced ? '1' : '0',
  });
  return { message: { order: body }, error: null };
};

// ─────────────────────────────────────────────────────────────────────────────
// /update — returns, refunds, part-cancel
// ─────────────────────────────────────────────────────────────────────────────

const tagMap = (fulfillment, code) => {
  for (const tag of asObj(fulfillment).tags || []) {
    if (isObj(tag) && tag.code === code) {
      const out = {};
      for (const row of tag.list || []) if (isObj(row) && row.code) out[String(row.code)] = String(row.value);
      return out;
    }
  }
  return {};
};

/**
 * The product behind an ONDC item id. The item is the VARIANT (id = sku); older
 * ids are a bare product id or "prod_<id>".
 */
const productForItem = async (itemId) => {
  const id = String(itemId || '');
  if (!id) return null;
  try {
    const bySku = await getConnector().productBySku(id);
    if (bySku) return bySku;
    // a pack item ("<sku>_2") is the same product as its single sku
    if (id.endsWith(canonical.PACK_SUFFIX)) {
      const single = await getConnector().productBySku(id.slice(0, -canonical.PACK_SUFFIX.length));
      if (single) return single;
    }
    const productId = canonical.legacyProductId(id);
    if (productId !== null) return await getConnector().productById(productId);
  } catch (err) {
    console.error(`[ondc.lifecycle] could not read the product for ${id}: ${err.message}`);
  }
  return null;
};

/**
 * The return window on_search published for this product: its ONDC metadata,
 * else its return_window_days, else ONDC_DEFAULT_RETURN_WINDOW.
 */
const publishedReturnWindow = (product) => {
  if (product) {
    const meta = asObj(json(product.ondc_metadata, {}));
    if (meta.return_window) return String(meta.return_window);
    const days = toInt(product.return_window_days, 0);
    if (days > 0) return `P${days}D`;
  }
  return settings.ONDC_DEFAULT_RETURN_WINDOW;
};

/**
 * True when the catalogue return window has not expired.
 *
 * A product marked not returnable is closed. Otherwise the window is EXACTLY the
 * one the catalogue published: the buyer was promised that, and a second source
 * here would refuse returns the listing said were allowed.
 */
const windowStillOpen = (order, product) => {
  if (product && product.is_returnable !== null && product.is_returnable !== undefined && !Number(product.is_returnable)) return false;
  const text = String(publishedReturnWindow(product)).toUpperCase();
  let spanMs = null;
  let m = /^PT(\d+)H$/.exec(text);
  if (m) spanMs = Number(m[1]) * 3600 * 1000;
  m = /^P(\d+)D$/.exec(text);
  if (m) spanMs = Number(m[1]) * 86400 * 1000;
  if (spanMs === null) return true;
  // From DELIVERY, not from order placement. ONDC runs the return window from when
  // the buyer actually received the goods; counting from the order date shortens
  // it by however long the courier took.
  if (!order.delivered_at) return true; // nothing has arrived, no window has started
  const start = new Date(ondcTimestamp(order.delivered_at));
  if (Number.isNaN(start.getTime())) return true;
  return Date.now() <= start.getTime() + spanMs;
};

// ─────────────────────────────────────────────────────────────────────────────
// RTO: the courier could not deliver, and the parcel comes back to the seller
// ─────────────────────────────────────────────────────────────────────────────

const ONDC_RTO_STATES = ['RTO-Initiated', 'RTO-Delivered', 'RTO-Disposed'];

/** Delivered, or on its way back: the pieces are no longer held for this order. */
const releaseReserved = async (order) => {
  const connector = getConnector();
  if (!connector.releaseReserved || !order.local_order_id) return;
  try {
    await connector.releaseReserved(order.local_order_id);
  } catch (err) {
    console.warn(`[ondc.lifecycle] reserved stock of ${order.order_id} not released: ${err.message}`);
  }
};

/** Start the RTO. Returns a reason when it cannot start, else null. Goods are not put back on sale: they are not checked yet. */
const startRto = async (order, { reasonId = '013', cancelledBy = settings.BPP_SUBSCRIBER_ID } = {}) => {
  if (rtoOf(order)) return 'The order is already on its way back';
  const reported = asObj(order.amendments);
  const previous = reported.reported_fulfillment_state || order.fulfillment_state || 'Pending';
  const i = flowIndex(previous);
  if (order.state === 'Cancelled' || i < PICKED_UP_FROM || previous === 'Order-delivered') return 'An RTO can start only between pickup and delivery';
  order.amendments = {
    ...reported,
    rto: {
      id: `${order.fulfillment_id || 'F1'}-RTO`, state: 'RTO-Initiated', reason_id: reasonId, initiated_by: cancelledBy, started_at: nowIso(),
      precancel: { state: previous, updated_at: ondcTimestamp(reported.reported_updated_at || order.updated_at || order.created_at) },
    },
  };
  order.state = 'Cancelled';
  order.fulfillment_state = 'RTO-Initiated';
  order.cancellation_reason_id = reasonId;
  order.cancellation_reason = `Return to origin (reason ${reasonId})`;
  await save(order);
  await syncLocalStatus(order, 'cancelled', `ONDC RTO started (reason ${reasonId}); check the parcel when it arrives before putting it back in stock`);
  await releaseReserved(order);
  return null;
};

/** Move a started RTO on; it never goes back. Returns the order. */
const setRtoState = async (order, state) => {
  const rto = rtoOf(order);
  if (!rto || rto.state === state || ONDC_RTO_STATES.indexOf(state) <= 0 || rto.state !== 'RTO-Initiated') return order;
  order.amendments = { ...order.amendments, rto: { ...rto, state, ended_at: nowIso() } };
  order.fulfillment_state = state;
  await save(order);
  return order;
};

/**
 * The cancelled order with its RTO leg. The goods and their tax are refunded on the RTO fulfilment's quote_trail;
 * delivery and packing stay charged, because the parcel was carried. What an earlier part-cancel moved stays as it is.
 */
const rtoOrderBody = async (order) => {
  const rto = rtoOf(order);
  const body = await orderBody(order, 'Cancelled');
  const delivery = body.fulfillments[0];
  const deliveryId = String(delivery.id);
  const gone = (body.items || []).filter((i) => isObj(i) && i.fulfillment_id && String(i.fulfillment_id) !== deliveryId);
  const going = (body.items || []).filter((i) => isObj(i) && !gone.includes(i));
  body.items = [...splitCancelledItems(going, deliveryId, rto.id), ...gone];
  const goneLegs = (asObj(asObj(order.amendments).last_order).fulfillments || []).filter((f) => isObj(f) && gone.some((i) => i.fulfillment_id === f.id));

  const returned = new Set(going.filter((i) => itemCount(i) > 0).map((i) => String(i.id)));
  const trail = [];
  if (isObj(body.quote)) {
    const quote = clone(body.quote);
    for (const line of quote.breakup || []) {
      if (!isObj(line) || !returned.has(String(line['@ondc/org/item_id']))) continue;
      const value = paise(asObj(line.price).value);
      if (isObj(line['@ondc/org/item_quantity'])) line['@ondc/org/item_quantity'] = { ...line['@ondc/org/item_quantity'], count: 0 };
      if (value) trail.push({ code: 'quote_trail', list: [
        { code: 'type', value: String(line['@ondc/org/title_type'] || 'item') },
        { code: 'id', value: String(line['@ondc/org/item_id']) },
        { code: 'currency', value: 'INR' },
        { code: 'value', value: rupees(-value) },
      ] });
      line.price = { ...line.price, value: '0.00' };
    }
    quote.price = { ...quote.price, value: rupees((quote.breakup || []).reduce((sum, l) => sum + paise(asObj(asObj(l).price).value), 0)) };
    body.quote = quote;
  }

  delivery.tags = [
    { code: 'cancel_request', list: [
      { code: 'retry_count', value: '3' },
      { code: 'rto_id', value: rto.id },
      { code: 'reason_id', value: rto.reason_id },
      { code: 'initiated_by', value: rto.initiated_by },
    ] },
    { code: 'precancel_state', list: [
      { code: 'fulfillment_state', value: rto.precancel.state },
      { code: 'updated_at', value: rto.precancel.updated_at },
    ] },
  ];
  // from the buyer back to the seller: the delivery leg turned round
  const leg = {
    id: rto.id,
    type: 'RTO',
    '@ondc/org/provider_name': delivery['@ondc/org/provider_name'],
    state: { descriptor: { code: rto.state } },
    start: { ...clone(delivery.end || {}), time: { timestamp: rto.started_at } },
    end: { ...clone(delivery.start || {}) },
    tags: trail,
  };
  if (!trail.length) delete leg.tags;
  if (rto.state === 'RTO-Delivered' && rto.ended_at) leg.end.time = { timestamp: rto.ended_at };
  else delete leg.end.time;
  body.fulfillments = [delivery, leg, ...clone(goneLegs)];
  body.cancellation = { cancelled_by: rto.initiated_by, reason: { id: rto.reason_id } };
  return body;
};

/** The buyer takes a return request back: the order stays delivered and paid for. */
const cancelReturn = async (order, entry, reasonId, who) => {
  const precancel = entry.state;
  const before = ondcTimestamp(entry.updated_at);
  const closed = { ...entry, state: 'Return_Cancelled', updated_at: nowIso() };
  order.amendments = { ...asObj(order.amendments), returns: order.amendments.returns.map((r) => (r === entry ? closed : r)) };
  await save(order);
  await syncLocalStatus(order, null, `ONDC return ${entry.id} cancelled by the buyer app (reason ${reasonId || 'unstated'})`);
  const body = await returnBody(order, entry, precancel);
  // ONDC accepts no other state on on_cancel; the order itself stays delivered
  body.state = 'Cancelled';
  const leg = body.fulfillments.find((f) => f.type === 'Return');
  leg.state = { descriptor: { code: 'Cancelled' } };
  leg.tags = [...(leg.tags || []),
    { code: 'cancel_request', list: [{ code: 'id', value: `C${entry.id}` }, { code: 'reason_id', value: reasonId || '006' }, { code: 'initiated_by', value: who }] },
    { code: 'precancel_state', list: [{ code: 'fulfillment_state', value: precancel }, { code: 'updated_at', value: before }] }];
  return body;
};

/** Append the buyer's refund notice. There is no on_update for this call. */
const recordRefund = async (order, message) => {
  const incoming = asObj(asObj(asObj(message).order).payment)['@ondc/org/settlement_details'] || [];
  const payment = isObj(order.payment) ? clone(order.payment) : {};
  const details = [...(payment['@ondc/org/settlement_details'] || [])];
  for (const row of incoming) if (isObj(row)) details.push(row);
  payment['@ondc/org/settlement_details'] = details;
  order.payment = payment;
  await save(order);
};

/** The recorded return with this id, or null. */
const returnEntry = (order, returnId) => {
  for (const row of asObj(order.amendments).returns || []) {
    if (isObj(row) && String(row.id) === String(returnId)) return row;
  }
  return null;
};

/** The first R<n> no return on this order uses yet. */
const nextReturnId = (order) => {
  const taken = new Set((asObj(order.amendments).returns || []).filter(isObj).map((r) => String(r.id)));
  let n = 1;
  while (taken.has(`R${n}`)) n += 1;
  return `R${n}`;
};

const heldOf = (items, itemId) => items
  .filter((row) => isObj(row) && row.id === itemId)
  .reduce((sum, row) => sum + toInt(asObj(row.quantity).count, 0), 0);

/**
 * { items, quote, trail } once `quantity` of `itemId` is coming back.
 *
 * Always computed from the order as it stood BEFORE this return, so Picked and
 * Delivered restate one reduction rather than taking it twice.
 */
const settleReturn = (baseItems, baseQuote, deliveryId, returnId, itemId, quantity) => {
  const items = [];
  for (const row of baseItems) {
    if (row.id !== itemId) {
      items.push({ fulfillment_id: deliveryId, ...row });
      continue;
    }
    const held = toInt(asObj(row.quantity).count, 0);
    const kept = Math.max(held - quantity, 0);
    // The delivery line stays even at 0: ONDC reads the split as "this much stayed
    // under F1, this much moved to the Return". Dropping it reads as the item's
    // delivery line simply vanishing — "item section not updated".
    items.push({ ...row, fulfillment_id: deliveryId, quantity: { count: kept } });
    items.push({ ...row, fulfillment_id: returnId, quantity: { count: Math.min(quantity, held) || quantity } });
  }
  if (!isObj(baseQuote)) return { items, quote: null, trail: [] };

  const quote = clone(baseQuote);
  // The order's own currency, not an assumed one.
  const currency = asObj(quote.price).currency || 'INR';
  const removed = { item: 0, tax: 0 };
  const breakup = [];
  for (const line of quote.breakup || []) {
    if (!isObj(line) || line['@ondc/org/item_id'] !== itemId) {
      breakup.push(line);
      continue;
    }
    const titleType = line['@ondc/org/title_type'];
    const linePaise = paise(asObj(line.price).value);
    const count = toInt(asObj(line['@ondc/org/item_quantity']).count, 0) || heldOf(baseItems, itemId) || 1;
    const share = count ? Math.floor((linePaise * Math.min(quantity, count)) / count) : linePaise;
    if (titleType in removed) removed[titleType] += share;
    const updated = clone(line);
    updated.price = { currency: asObj(line.price).currency || currency, value: rupees(linePaise - share) };
    if (isObj(updated['@ondc/org/item_quantity'])) updated['@ondc/org/item_quantity'] = { count: Math.max(count - quantity, 0) };
    breakup.push(updated);
  }
  const total = breakup.filter(isObj).reduce((sum, line) => sum + paise(asObj(line.price).value), 0);
  quote.breakup = breakup;
  quote.price = { currency, value: rupees(total) };
  const trail = Object.entries(removed).map(([kind, amount]) => ({ code: 'quote_trail', list: [
    { code: 'type', value: kind },
    { code: 'id', value: itemId },
    { code: 'currency', value: currency },
    { code: 'value', value: amount ? `-${rupees(amount)}` : '0.00' },
  ] }));
  return { items, quote, trail };
};

/**
 * The order with its Return fulfilment at `state`.
 *
 * ONE builder for the solicited reply and every unsolicited push that follows; a
 * return restated differently each time would be the same fault the outbound leg
 * once had with two drifting Delivery builders.
 *
 *   * every state: the buyer's return_request, unchanged;
 *   * from Return_Approved: `start` and `end`, the outbound leg REVERSED — the
 *     parcel starts at the buyer and ends at our store;
 *   * from Return_Picked: items split (returned quantity under the Return
 *     fulfilment), the quote reduced by the item and its tax, and a quote_trail.
 */
const returnBody = async (order, entry, state) => {
  const deliveryId = order.fulfillment_id || '1';
  const returnId = String(entry.id || nextReturnId(order));
  const outbound = await deliveryBlock(order, 'Order-delivered');

  const returnFulfilment = { id: returnId, type: 'Return', state: { descriptor: { code: state } } };
  if (state !== 'Return_Initiated') {
    // Reversed: the buyer's address is where the return STARTS.
    const start = clone(outbound.end || {});
    delete start.time;
    if (entry.picked_at) start.time = { timestamp: entry.picked_at };
    const end = clone(outbound.start || {});
    delete end.time;
    if (entry.delivered_at) end.time = { timestamp: entry.delivered_at };
    if (Object.keys(start).length) returnFulfilment.start = start;
    if (Object.keys(end).length) returnFulfilment.end = end;
  }

  // The buyer's own return_request, carried unchanged through every state.
  let tags = [...(entry.tags || [])];
  const baseItems = (entry.base_items || order.items || []).filter(isObj).map((r) => ({ ...r }));
  const baseQuote = entry.base_quote || order.quote;
  let items = baseItems.map((row) => ({ fulfillment_id: deliveryId, ...row }));
  let quote = isObj(baseQuote) ? clone(baseQuote) : null;

  if (RETURN_SETTLES_FROM.includes(state)) {
    const settled = settleReturn(baseItems, baseQuote, deliveryId, returnId, String(entry.item_id || ''), toInt(entry.quantity, 1));
    items = settled.items;
    quote = settled.quote;
    tags = tags.concat(settled.trail);
  }
  if (tags.length) returnFulfilment.tags = tags;

  // The ORDER stays Completed throughout. A return is an amendment to a finished
  // order, not a reopening of it.
  const body = orderShell(order, { state: 'Completed', items, fulfillments: [outbound, returnFulfilment] });
  if (quote !== null) body.quote = quote;
  return body;
};

/**
 * Move a return to `state` and build the body that says so. Resolves
 * { body, error } (error is a message string). Refuses a state that is not ONDC's,
 * and refuses to go backwards: the buyer has already been told the parcel was
 * picked up, and saying it is only now approved contradicts what they hold.
 */
const advanceReturn = async (order, returnId, state) => {
  if (!ONDC_RETURN_FLOW.includes(state)) return { body: null, error: `Unsupported return state: ${state}` };
  const entry = returnEntry(order, returnId);
  if (!entry) return { body: null, error: `No such return on this order: ${returnId}` };

  const current = String(entry.state || 'Return_Initiated');
  if (ONDC_RETURN_TERMINAL.includes(current)) return { body: null, error: `This return is already ${current}` };
  if (ONDC_RETURN_FLOW.indexOf(state) <= ONDC_RETURN_FLOW.indexOf(current)) {
    return { body: null, error: `This return is already ${current}` };
  }

  const amendments = { ...asObj(order.amendments) };
  const rows = (amendments.returns || []).filter(isObj).map((r) => ({ ...r }));
  const ts = nowIso();
  for (const row of rows) {
    if (String(row.id) !== String(returnId)) continue;
    row.state = state;
    row.updated_at = ts;
    // The return leg's own clock, stamped once so a re-push restates the same times.
    if (RETURN_SETTLES_FROM.includes(state) && !row.picked_at) row.picked_at = ts;
    if (state === 'Return_Delivered' && !row.delivered_at) row.delivered_at = ts;
    // The order as it stood before the parcel came back; the reduction is taken once.
    if (RETURN_SETTLES_FROM.includes(state) && !('base_quote' in row)) {
      row.base_quote = isObj(order.quote) ? clone(order.quote) : null;
      row.base_items = Array.isArray(order.items) ? clone(order.items) : [];
    }
  }
  amendments.returns = rows;
  order.amendments = amendments;
  order.fulfillment_state = state;
  await save(order);
  console.log(`[ondc.lifecycle] return ${returnId} on ${order.order_id}: ${current} -> ${state}`);

  const body = await returnBody(order, returnEntry(order, returnId) || entry, state);
  if (RETURN_SETTLES_FROM.includes(state)) {
    // The order now IS what this body says: later on_status and on_update must
    // show the returned item gone from the quote, not the original.
    order.items = body.items;
    if (isObj(body.quote)) {
      order.quote = body.quote;
      order.total_paise = paise(asObj(body.quote.price).value);
    }
    await save(order);
  }
  if (state === 'Return_Delivered') {
    await syncLocalStatus(order, 'returned', `ONDC return ${returnId} received back at the workshop`);
  } else {
    await syncLocalStatus(order, null, `ONDC return ${returnId}: ${state.replace('Return_', '').toLowerCase()}`);
  }
  return { body, error: null };
};

const returnOnUpdate = async (order, message, inbound) => {
  const requested = (asObj(asObj(message).order).fulfillments || []).find((f) => isObj(f) && f.type === 'Return') || null;
  const restate = async (error = null) => ({
    message: { order: await orderBody(order, await fulfilmentState(order)) },
    error,
  });
  if (!requested) return restate();

  const fields = tagMap(requested, 'return_request');
  const reason = fields.reason_id || '';
  const itemId = fields.item_id || '';
  if (!RETURN_REASONS.has(reason)) {
    return restate(domainError(ERR_INVALID_RETURN_REASON, `Return reason ${reason || 'missing'} is not a valid reason code`));
  }
  const state = await fulfilmentState(order);
  if (state !== 'Order-delivered') {
    return restate(domainError(ERR_CANCEL_NOT_PERMITTED, 'A return can start only after the order is delivered'));
  }
  const known = new Set((order.items || []).filter((r) => isObj(r) && r.id).map((r) => String(r.id)));
  if (!known.has(itemId)) return restate(domainError('30004', `Item ${itemId || 'missing'} is not on this order`));

  const product = await productForItem(itemId);
  if (!windowStillOpen(order, product)) {
    return restate(domainError(ERR_CANCEL_NOT_PERMITTED, 'The return window for this item has closed'));
  }
  const qty = toInt(fields.item_quantity || '0', 0);
  const ordered = heldOf(order.items || [], itemId);
  if (qty < 1 || qty > ordered) return restate(domainError(ERR_PART_CANCEL_SHAPE, 'The return quantity is not on this order'));

  // The buyer's return id; failing that, the id of the fulfilment they sent;
  // failing both, the next free R<n> — never a fixed "R1" a second return would overwrite.
  const returnId = fields.id || String(requested.id || '') || nextReturnId(order);
  const requestList = Object.entries(fields).filter(([, v]) => v).map(([code, value]) => ({ code, value }));
  if (!requestList.some((row) => row.code === 'initiated_by')) {
    requestList.push({ code: 'initiated_by', value: (inbound || {}).bap_id || order.bap_id || '' });
  }
  const entry = {
    id: returnId,
    item_id: itemId,
    quantity: String(qty),
    reason_id: reason,
    state: 'Return_Initiated',
    // Kept so every later state restates the SAME request.
    tags: [{ code: 'return_request', list: requestList }],
    updated_at: nowIso(),
  };
  const amendments = { ...asObj(order.amendments) };
  // Replaced rather than appended: a re-sent /update must not open a second return.
  const existing = (amendments.returns || []).filter((r) => isObj(r) && String(r.id) !== returnId).map((r) => ({ ...r }));
  amendments.returns = [...existing, entry];
  order.amendments = amendments;
  await save(order);
  await syncLocalStatus(order, null, `ONDC return ${returnId} requested by the buyer app: ${itemId} x${qty} (reason ${reason})`);

  const body = await returnBody(order, entry, 'Return_Initiated');
  console.log(`[ondc.lifecycle] return ${returnId} initiated on ${order.order_id} for ${itemId} x${qty}`);
  return { message: { order: body }, error: null };
};

/**
 * Merchant part-cancel of a plain item, while the parcel is still Pending.
 *
 * Customisation components are not cancelled on their own: this catalogue has no
 * customisations, and cancelling one piece of a set is what the buyer rejects
 * with 22508. The cancelled quantity moves onto a Cancel fulfilment; the quote
 * keeps every other line and reduces this item and its tax.
 */
const partCancel = async (order, itemId, quantity, reasonId) => {
  const state = await fulfilmentState(order);
  const restate = async (error) => ({ message: { order: await orderBody(order, state) }, error });
  if (state !== 'Pending') return restate(domainError(ERR_CANCEL_NOT_PERMITTED, 'An item can be cancelled only while the order is Pending'));

  const sourceItems = (order.items || []).filter(isObj);
  const target = sourceItems.find((row) => row.id === itemId);
  if (!target) return restate(domainError('30004', `Item ${itemId} is not on this order`));
  const held = toInt(asObj(target.quantity).count, 0);
  const qty = toInt(quantity, 0);
  if (qty < 1 || qty > held) return restate(domainError(ERR_PART_CANCEL_SHAPE, 'The cancelled quantity is not on this order'));

  const deliveryId = order.fulfillment_id || 'F1';
  const cancelId = 'C1';
  const remaining = held - qty;
  const items = [];
  for (const row of sourceItems) {
    if (row.id !== itemId) {
      items.push({ fulfillment_id: deliveryId, ...row });
      continue;
    }
    if (remaining) items.push({ ...row, fulfillment_id: deliveryId, quantity: { count: remaining } });
    items.push({ ...row, fulfillment_id: cancelId, quantity: { count: qty } });
  }

  const quote = isObj(order.quote) ? clone(order.quote) : { breakup: [], price: { currency: 'INR', value: '0.00' } };
  let removedItem = 0;
  let removedTax = 0;
  const breakup = [];
  for (const line of quote.breakup || []) {
    if (!isObj(line) || line['@ondc/org/item_id'] !== itemId) {
      breakup.push(line);
      continue;
    }
    const titleType = line['@ondc/org/title_type'];
    const linePaise = paise(asObj(line.price).value);
    const count = toInt(asObj(line['@ondc/org/item_quantity']).count, 0) || held || 1;
    const share = count ? Math.floor((linePaise * qty) / count) : linePaise;
    if (titleType === 'item') removedItem += share;
    else if (titleType === 'tax') removedTax += share;
    const updated = clone(line);
    updated.price = { currency: 'INR', value: rupees(linePaise - share) };
    if (isObj(updated['@ondc/org/item_quantity'])) updated['@ondc/org/item_quantity'] = { count: Math.max(count - qty, 0) };
    breakup.push(updated);
  }
  const total = breakup.filter(isObj).reduce((sum, line) => sum + paise(asObj(line.price).value), 0);
  quote.breakup = breakup;
  quote.price = { currency: 'INR', value: rupees(total) };

  const trailFor = (kind, amount) => ({ code: 'quote_trail', list: [
    { code: 'type', value: kind },
    { code: 'id', value: itemId },
    { code: 'currency', value: 'INR' },
    { code: 'value', value: amount ? `-${rupees(amount)}` : '0.00' },
  ] });
  const cancelFulfillment = {
    id: cancelId,
    type: 'Cancel',
    state: { descriptor: { code: 'Cancelled' } },
    tags: [
      { code: 'cancel_request', list: [
        { code: 'reason_id', value: reasonId || '002' },
        { code: 'initiated_by', value: settings.BPP_SUBSCRIBER_ID },
      ] },
      trailFor('item', removedItem),
      trailFor('tax', removedTax),
    ],
  };
  const stillOpen = items.some((row) => toInt(asObj(row.quantity).count, 0) > 0 && row.fulfillment_id !== cancelId);
  const body = orderShell(order, {
    state: stillOpen ? 'Accepted' : 'Cancelled',
    items,
    fulfillments: [await deliveryBlock(order, 'Pending'), cancelFulfillment],
  });
  body.quote = quote;
  order.items = items;
  order.quote = quote;
  order.total_paise = total;
  if (!stillOpen) {
    order.state = 'Cancelled';
    order.fulfillment_state = 'Cancelled';
  }
  order.amendments = { ...asObj(order.amendments), last_order: body };
  await save(order);
  if (stillOpen) {
    await syncLocalStatus(order, null, `ONDC part-cancel: ${qty} x ${itemId} cancelled by the seller (reason ${reasonId || '002'})`);
  } else {
    await syncLocalStatus(order, 'cancelled', `ONDC part-cancel left nothing on the order (reason ${reasonId || '002'})`, { restock: true });
  }
  return { message: { order: body }, error: null };
};

/**
 * Buyer return, or a refund notice.
 *
 * A return is answered with on_update while the request is Return_Initiated;
 * approving or rejecting it is a later seller action. A payment update is the
 * buyer's refund receipt: the contract says there is no callback, so the message
 * is null and the caller does not post on_update.
 */
const buildOnUpdate = async (message, inbound = null) => {
  const orderBlock = asObj(asObj(message).order);
  const orderId = String(orderBlock.id || asObj(message).order_id || '').trim();
  const order = await findOrder(orderId, inbound);
  if (!order) return { message: {}, error: notFound(orderId) };

  const target = String(asObj(message).update_target || '').trim().toLowerCase();
  const payment = asObj(orderBlock.payment);
  // The settlement call. ONDC pairs it with no callback — it tells us money moved,
  // it does not ask us anything. Force cancellation ends on exactly this call.
  // A return (update_target item) can echo the order's payment block; that echo is
  // not a refund notice, and treating it as one would swallow the return's on_update.
  const settled = ['payment', 'settlement'].includes(target)
    || (target !== 'item' && Boolean(payment['@ondc/org/settlement_details']));
  if (settled) {
    await recordRefund(order, message);
    console.log(`[ondc.lifecycle] ${target || 'settlement'} notice recorded for ${order.order_id}; no on_update`);
    return { message: null, error: null };
  }
  if (target === 'item') return returnOnUpdate(order, message, inbound);

  // A cancelled order has nothing further to confirm. Replying on_update to the
  // trailing /update puts a call in the flow that has no step.
  if (order.state === 'Cancelled' || order.fulfillment_state === 'Cancelled') {
    console.log(`[ondc.lifecycle] update on cancelled order ${order.order_id}; no on_update`);
    return { message: null, error: null };
  }
  return { message: { order: await orderBody(order, await fulfilmentState(order)) }, error: null };
};

module.exports = {
  ERR_ORDER_NOT_FOUND,
  ERR_CANCEL_NOT_PERMITTED,
  ERR_INVALID_RETURN_REASON,
  ERR_PART_CANCEL_SHAPE,
  ERR_TRACKING_UNAVAILABLE,
  ONDC_FULFILMENT_FLOW,
  ONDC_RETURN_STATES,
  ONDC_TERMINAL_STATES,
  ONDC_FULFILMENT_STATES,
  ONDC_RETURN_FLOW,
  ONDC_RETURN_TERMINAL,
  ORDER_STATE,
  fulfilmentState,
  buildOnStatus,
  trackingRefusal,
  buildOnTrack,
  forceRequested,
  cancelRefusal,
  shouldSendOnCancel,
  cancelledOrderBody,
  buildOnCancel,
  pickedUp,
  stampPickup,
  returnEntry,
  returnBody,
  advanceReturn,
  rtoOf,
  startRto,
  setRtoState,
  rtoOrderBody,
  partCancel,
  buildOnUpdate,
  // Shared with push.js / orderView.js; not part of the Python public surface.
  orderBody,
  syncLocalStatus,
  findOrder,
  localOrder,
  shipment,
};
