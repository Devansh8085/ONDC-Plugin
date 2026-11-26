/**
 * Unsolicited callbacks — telling the buyer app what happened without being asked.
 *
 * Most ONDC retail flows are not request/response. After /confirm the buyer app
 * says nothing more: the SELLER pushes on_status as the parcel moves — Pending,
 * Packed, Order-picked-up, Out-for-delivery, Order-delivered — and pushes
 * on_cancel when the seller cancels, on_update when a return is actioned. In the
 * ONDC Workbench these steps are marked UNSOLICITED, and a flow that never
 * receives them stalls at that step forever however correct the replies before it were.
 *
 * WHAT MAKES A PUSH DIFFERENT FROM A REPLY
 *   * There is no inbound context to echo, so it is rebuilt from the one captured
 *     at /confirm — same transaction_id, new message_id (ctx.unsolicitedContext).
 *   * There is no request thread to run off, so the caller decides: an operator
 *     changing an order's status, or a courier scan arriving.
 *   * Nobody is waiting for it, so a failure must never reject into whatever
 *     triggered it. A courier webhook must not fail because a buyer app was down.
 *
 * Pushes are deduplicated on `pushed_state`: the network penalises a node that
 * repeats itself, and a scan webhook can fire several times for one real change.
 * Pushes for one order are also serialised in-process, so two hooks firing
 * together read the pushed_state the first one wrote.
 */
const { settings } = require('./config');
const ctx = require('./context');
const transport = require('./transport');
const usage = require('./usage');
const orderRepo = require('./orderRepo');
const lifecycle = require('./lifecycle');
const { getConnector } = require('./connector');

// One promise chain per order id. Entries are dropped once their chain settles.
const chains = new Map();
const serial = (key, fn) => {
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
};

/**
 * Build, sign, send and log one unsolicited callback. Never rejects.
 *
 * `build(order)` resolves to the `message`. Resolves true only when the buyer app
 * actually accepted it (HTTP < 400 and not a NACK), so a caller can decide whether
 * to retry — but a false is not an error anybody should act on automatically,
 * because the next state change will push again anyway. transport.postCallback
 * signs (never sends unsigned) and records the push in ondcp_messages and
 * observability, so the console shows it like any other callback.
 */
const push = (order, action, build) => usage.forNetwork(() => pushOne(order, action, build));
const pushOne = async (order, action, build) => {
  const stored = order.context || {};
  if (!stored || !Object.keys(stored).length) {
    console.log(`[ondc.push] ${action} for ${order.order_id}: no stored context, cannot address it`);
    return false;
  }
  let message;
  try {
    message = await build(order);
  } catch (err) {
    console.error(`[ondc.push] could not build ${action} for ${order.order_id}: ${err.stack || err.message}`);
    return false;
  }
  if (!message) {
    console.log(`[ondc.push] ${action} for ${order.order_id}: nothing to send`);
    return false;
  }
  const payload = { context: ctx.unsolicitedContext(stored, action), message };
  const bapUri = order.bap_uri || stored.bap_uri || '';
  try {
    const { status, verdict } = await transport.postCallback(bapUri, action, payload);
    return status !== null && status < 400 && verdict !== 'NACK';
  } catch (err) {
    console.error(`[ondc.push] ${action} for ${order.order_id} failed: ${err.message}`);
    return false;
  }
};

/** Persist push bookkeeping; never rejects. */
const saveQuietly = async (order) => {
  try {
    await orderRepo.saveOrder(order);
  } catch (err) {
    console.error(`[ondc.push] could not record push state on ${order.order_id}: ${err.message}`);
  }
};

const activeReturns = (order) => ((order.amendments || {}).returns || [])
  .filter((r) => r && typeof r === 'object' && !['Return_Rejected', 'Return_Cancelled'].includes(r.state));

/**
 * Tell the buyer where the parcel is.
 *
 * Skipped when the state has not moved since the last push; `force` is for an
 * operator who wants to resend deliberately.
 *
 * CRITICAL: skipped entirely while a return is active (Return_Initiated or later).
 * on_status during a return conflicts with on_update and fails validation;
 * returns are told exclusively through on_update.
 */
const pushOnStatus = async (order, { force = false } = {}) => {
  // the courier is bringing the parcel back: the buyer app hears that as a cancellation, once
  if (!force && !lifecycle.rtoOf(order) && (await lifecycle.fulfilmentState(order)) === 'RTO-Initiated') return (await pushRto(order)).sent;
  const returns = activeReturns(order);
  if (returns.length && !force) {
    console.log(`[ondc.push] on_status skipped: ${order.order_id} has active return(s): ${returns.map((r) => r.state).join(', ')}`);
    return false;
  }
  const state = await lifecycle.fulfilmentState(order);
  if (!force && order.pushed_state === state) return false;

  const sent = await push(order, 'on_status', async (row) => {
    const { message } = await lifecycle.buildOnStatus({ order_id: row.order_id });
    return message && message.order ? message : null;
  });
  if (sent) {
    // buildOnStatus saved the row; re-read so this write does not undo it.
    const fresh = (await orderRepo.findOrder(order.order_id)) || order;
    fresh.pushed_state = state;
    fresh.fulfillment_state = state;
    await saveQuietly(fresh);
    Object.assign(order, fresh);
  }
  return sent;
};

/**
 * Seller-initiated cancellation — out of stock, undeliverable, and so on.
 *
 * A separate flow from the buyer cancelling: here the buyer app finds out only
 * because we tell it, so this is the only notice the shopper gets. The body is
 * the same shape the buyer's on_cancel uses — Cancel fulfilment, precancel state,
 * quote trail — so a seller cancel is not a thinner, rejectable order. The store
 * order is cancelled and restocked too (idempotently, so a cancel that started
 * in the admin console is not restocked twice).
 */
const pushOnCancel = async (order, reasonId = '011') => {
  // once the courier has it, cancelling means bringing it back
  const last = (order.amendments || {}).reported_fulfillment_state || order.fulfillment_state || 'Pending';
  if (lifecycle.rtoOf(order)) return resendRto(order);
  if (lifecycle.pickedUp(last) && ['Order-picked-up', 'Out-for-delivery'].includes(last)) return (await pushRto(order, reasonId)).sent;
  const reported = order.amendments && typeof order.amendments === 'object' ? order.amendments : {};
  const previousState = reported.reported_fulfillment_state || order.fulfillment_state || 'Pending';
  const previousUpdatedAt = reported.reported_updated_at || order.updated_at || order.created_at;

  order.state = 'Cancelled';
  order.fulfillment_state = 'Cancelled';
  order.cancellation_reason_id = reasonId;
  order.cancellation_reason = `Cancelled by the seller (reason ${reasonId})`;
  await saveQuietly(order);
  await lifecycle.syncLocalStatus(order, 'cancelled', `Cancelled by the seller over ONDC (reason ${reasonId})`, { restock: true });

  // Our own subscriber id: this one is seller-initiated, and the same rule applies
  // as on the buyer's side — "PROVIDER" is a role, not a party.
  const sent = await push(order, 'on_cancel', async (row) => ({
    order: await lifecycle.cancelledOrderBody(row, {
      reasonId,
      cancelledBy: settings.BPP_SUBSCRIBER_ID,
      previousState,
      previousUpdatedAt,
    }),
  }));
  if (sent) {
    order.pushed_state = 'Cancelled';
    await saveQuietly(order);
  }
  return sent;
};

const resendRto = async (order) => {
  const sent = await push(order, 'on_cancel', async (row) => ({ order: await lifecycle.rtoOrderBody(row) }));
  if (sent) {
    order.pushed_state = order.fulfillment_state;
    await saveQuietly(order);
  }
  return sent;
};

/** Return to origin: cancel an order that is with the courier, and tell the buyer app. Resolves { sent, detail }. */
const pushRto = async (order, reasonId = '013') => {
  const refused = await lifecycle.startRto(order, { reasonId });
  if (refused) return { sent: false, detail: refused };
  const sent = await resendRto(order);
  return { sent, detail: sent ? 'on_cancel sent: RTO-Initiated' : 'RTO recorded, but the buyer app did not accept the notice' };
};

/** Tell the buyer an amendment or return has been actioned. */
const pushOnUpdate = async (order) => push(order, 'on_update', async (row) => {
  const amendments = row.amendments || {};
  const snap = amendments.last_order;
  if (snap && typeof snap === 'object') return { order: snap };

  // An active return is restated with its Return fulfilment.
  const active = (amendments.returns || [])
    .find((r) => r && typeof r === 'object' && !lifecycle.ONDC_RETURN_TERMINAL.includes(r.state));
  if (active) return { order: await lifecycle.returnBody(row, active, active.state || 'Return_Initiated') };

  return { order: await lifecycle.orderBody(row, await lifecycle.fulfilmentState(row)) };
});

/**
 * Move a return forward and tell the buyer, unsolicited. Resolves { sent, detail }.
 *
 * The state change is saved BEFORE the push, so a buyer app we cannot reach costs
 * a resend rather than losing the fact that the parcel came back.
 */
const pushReturnState = async (order, returnId, state) => {
  const { body, error } = await lifecycle.advanceReturn(order, returnId, state);
  if (error) return { sent: false, detail: error };
  const sent = await push(order, 'on_update', async () => ({ order: body }));
  let detail = 'the buyer app did not accept it';
  if (sent) detail = `on_update sent: ${state}`;
  else if (!order.bap_uri && !(order.context || {}).bap_uri) detail = 'no buyer app address on this order';
  return { sent, detail };
};

/** Convenience for callers holding only an ONDC order id — the console. */
const pushStatusForOrderId = async (orderId, { force = false } = {}) => serial(String(orderId), async () => {
  const order = await orderRepo.findOrder(orderId);
  if (!order) return false;
  return pushOnStatus(order, { force });
});

/**
 * For the store's own code paths, which hold an `orders.id`: the admin status
 * change, a shipment booked or voided, a courier scan. A no-op (false) when the
 * order did not come over ONDC.
 *
 * A store order cancelled by staff is a SELLER cancellation to the network, so it
 * is told with on_cancel, not an on_status saying "Cancelled".
 */
const pushStatusForLocalOrder = async (localOrderId, { force = false } = {}) => {
  if (!localOrderId) return false;
  const local = await getConnector().getOrderBrief(localOrderId);
  if (!local || local.channel !== 'ondc_isn') return false;
  const order = await orderRepo.findOrderByLocalId(local.id);
  if (!order) return false;
  return serial(String(order.order_id), async () => {
    const fresh = (await orderRepo.findOrder(order.order_id)) || order;
    if (local.status === 'cancelled') {
      if (fresh.state === 'Cancelled' && (fresh.pushed_state === 'Cancelled' || !force)) return false;
      return pushOnCancel(fresh);
    }
    return pushOnStatus(fresh, { force });
  });
};

module.exports = {
  pushRto,
  push,
  pushOnStatus,
  pushOnCancel,
  pushOnUpdate,
  pushReturnState,
  pushStatusForOrderId,
  pushStatusForLocalOrder,
};
