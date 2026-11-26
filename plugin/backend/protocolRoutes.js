/**
 * Beckn protocol endpoints — what the ONDC network actually calls.
 *
 * Mounted at /api/ondc/v1.2.5. On the preprod./prod. subscriber hosts server.js
 * rewrites the root paths onto this prefix, so the registered callback URL stays
 * the bare domain (https://preprod.yourstore.com/search).
 *
 * SHAPE OF EVERY HANDLER
 *     verify signature -> validate context -> record -> ACK (HTTP 200)
 *                                                    -> then build + POST on_*
 *
 * ONDC is asynchronous: doing the work before replying breaches the ACK TTL and
 * the network treats the node as down. ACK and NACK are both HTTP 200; only an
 * auth failure is 401. The synchronous reply keeps the INBOUND action.
 */
const express = require('express');
const { settings } = require('./config');
const ctx = require('./context');
const registry = require('./registry');
const transport = require('./transport');
const usage = require('./usage');
const gate = require('./gate');
const { query, now } = require('./db');

const catalogBuilder = require('./catalog');
const incremental = require('./incremental');
const quoteBuilder = require('./quote');
const initBuilder = require('./initBuilder');
const confirmBuilder = require('./confirmBuilder');
const orderStore = require('./order');
const orderRepo = require('./orderRepo');
const lifecycle = require('./lifecycle');
const igm = require('./igm');
const feedback = require('./feedback');

const router = express.Router();
// everything below, and all it starts, is work for the network (usage.js)
router.use((req, res, next) => usage.forNetwork(next));

// ─────────────────────────────────────────────────────────────────────────────
// Request plumbing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * [rawBytes, body, context]. The digest must be over the bytes as received,
 * which server.js keeps on req.rawBody. The context is a NESTED key of the body.
 */
const read = (req) => {
  const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8');
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const context = body.context && typeof body.context === 'object' ? body.context : {};
  return [raw, body, context];
};

const authFailure = (res, inbound, reason) =>
  res.status(401).json(ctx.nack(inbound, '20001', reason, 'CORE-ERROR'));

/**
 * Signature + context + blocklist checks shared by every endpoint. Sends the
 * refusal itself and resolves to null, or resolves to { body, inbound }.
 */
const guard = async (req, res) => {
  const [raw, body, inbound] = read(req);
  if (inbound && typeof inbound === 'object') transport.receivedAt.set(inbound, Date.now());

  if (!settings.ONDC_ENABLED) {
    res.status(200).json(ctx.nack(inbound, '20000', 'ONDC is not enabled on this node', 'POLICY-ERROR'));
    return null;
  }

  // Local testing only: ?insecure=1 skips signature checks when ONDC_ALLOW_INSECURE is on,
  // the environment is not production and the caller is this machine (gate.js).
  const skipSignature = gate.insecureAllowed(req);
  if (skipSignature) {
    console.warn(`[ondc.protocol] WARNING: signature verification skipped (?insecure=1, ONDC_ALLOW_INSECURE on, loopback caller) for ${inbound.action || 'unknown'}`);
  } else {
    const auth = req.get('authorization') || '';
    if (!auth) {
      authFailure(res, inbound, 'Missing Authorization header');
      return null;
    }
    const [ok, reason] = await registry.verifyInbound(raw, auth);
    if (!ok) {
      authFailure(res, inbound, reason);
      return null;
    }
    // /search arrives via the gateway, which signs it a second time.
    const gatewayAuth = req.get('x-gateway-authorization');
    if (gatewayAuth) {
      const [gwOk, gwReason] = await registry.verifyInbound(raw, gatewayAuth);
      if (!gwOk) {
        authFailure(res, inbound, `Gateway signature: ${gwReason}`);
        return null;
      }
    }
  }

  // The signer must be the buyer app the context names — never this node itself.
  const who = gate.identityProblem(req, inbound);
  if (who) {
    authFailure(res, inbound, who);
    return null;
  }

  const problem = ctx.validateContext(inbound);
  if (problem) {
    const [code, message, path] = problem;
    await transport.record(inbound, inbound.action || '', 'NACK', { payload: body, errorCode: code, errorMessage: message });
    res.status(200).json(ctx.nack(inbound, code, message, 'CONTEXT-ERROR', path));
    return null;
  }

  // The context must ask for THIS endpoint, with a public callback address that is not us
  // (stops callback loops and requests that would make us POST to internal addresses).
  const mismatch = gate.contextProblem(req, inbound);
  if (mismatch) {
    const [message, path] = mismatch;
    await transport.record(inbound, inbound.action || '', 'NACK', { payload: body, errorCode: '20000', errorMessage: message });
    res.status(200).json(ctx.nack(inbound, '20000', message, 'CONTEXT-ERROR', path));
    return null;
  }

  // A blocked buyer app is refused after its signature checks out, so the
  // decision is recorded against a known identity.
  if (await transport.isBlocked(inbound.bap_id)) {
    await transport.record(inbound, inbound.action || '', 'NACK', { payload: body, errorCode: '20002', errorMessage: 'Buyer app is blocked' });
    res.status(200).json(ctx.nack(inbound, '20002', 'Buyer app is blocked', 'POLICY-ERROR'));
    return null;
  }

  return { body, inbound };
};

/** Wrap an async handler so a thrown error still answers with a NACK, not a 500. */
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error(`[ondc.protocol] ${req.path} failed: ${err.stack || err.message}`);
    if (!res.headersSent) {
      const [, , inbound] = read(req);
      res.status(200).json(ctx.nack(inbound, '31001', 'Internal error', 'CORE-ERROR'));
    }
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Endpoints
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Catalogue discovery, and the control channel for incremental refresh
 * (intent.tags[catalog_inc]): "start" gets the full catalogue then periodic
 * deltas, "stop" gets silence, a start_time/end_time window gets only changes.
 */
/**
 * The invoice the on_status / on_cancel / on_update "documents" block links to
 * (${BPP_BASE_URI}/orders/:id/invoice). Public like the earlier ONDC node's: buyer apps and
 * the network fetch it without logging in to our console. Known ONDC order ids only.
 */
router.get('/orders/:orderId/invoice', async (req, res) => {
  try {
    // eslint-disable-next-line global-require
    await require('./adminController').invoice(req, res);
  } catch (err) {
    if (!res.headersSent) res.status(err.status || 500).json({ message: err.status ? err.message : 'Invoice unavailable' });
  }
});

router.post('/search', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  await transport.record(inbound, 'search', 'ACK', { payload: body });

  const intent = body.message?.intent;
  const mode = incremental.catalogIncMode(intent);
  res.status(200).json(ctx.ack(inbound));

  if (mode === 'stop') {
    incremental.stop(inbound.transaction_id);
    return;
  }

  transport.spawn(async () => {
    const catalog = await catalogBuilder.catalogForSearch(inbound.domain);
    const window = incremental.catalogIncWindow(intent);
    const sent = window ? incremental.changedBetween(catalog, window[0], window[1]) : catalog;
    // Opened BEFORE the callback (which can take seconds), with this catalogue as the
    // baseline: a "stop" arriving meanwhile then finds the session instead of leaving
    // an orphan that keeps pushing deltas.
    if (mode === 'start') incremental.start({ ...inbound }, catalog);
    const payload = { context: ctx.buildContext(inbound, 'on_search'), message: { catalog: sent } };
    await transport.postCallback(inbound.bap_uri, 'on_search', payload, { 'X-ONDC-Search-Response': window ? 'inc' : 'full' });
  });
}));

/**
 * Quote the basket. Built from OUR product rows, never from prices the buyer
 * sent. Quoting may ask the courier about serviceability, so it runs after the ACK.
 */
router.post('/select', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  await transport.record(inbound, 'select', 'ACK', { payload: body });
  const order = body.message?.order || {};
  res.status(200).json(ctx.ack(inbound));

  transport.spawn(() => transport.sendBuiltCallback(inbound, 'on_select', async () => {
    const result = await quoteBuilder.buildOnSelect(order, inbound);
    if (!result.error) transport.cacheQuote(inbound.transaction_id, result.message);
    return result;
  }));
}));

router.post('/init', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  await transport.record(inbound, 'init', 'ACK', { payload: body });
  const order = transport.inheritQuote(inbound.transaction_id, body.message?.order || {});
  res.status(200).json(ctx.ack(inbound));

  transport.spawn(() => transport.sendBuiltCallback(inbound, 'on_init', () => initBuilder.buildOnInit(order, inbound)));
}));

/** Order placement: confirm, persist against the transaction, link to `orders`. */
router.post('/confirm', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  await transport.record(inbound, 'confirm', 'ACK', { payload: body });
  const order = transport.inheritQuote(inbound.transaction_id, body.message?.order || {});
  res.status(200).json(ctx.ack(inbound));

  transport.spawn(() => transport.sendBuiltCallback(inbound, 'on_confirm', async () => {
    // a repeated /confirm gets the same answer: the order is already placed, whatever the stock or the seller's switch say now
    const placed = await orderStore.confirmedAnswer(order, inbound);
    if (placed) return { message: placed, error: null };
    const result = await confirmBuilder.buildOnConfirm(order, inbound);
    const confirmed = result.message?.order;
    // /status, /update and /cancel read this row. The callback itself is unchanged.
    if (confirmed?.id && !result.error) await orderStore.persist(confirmed, inbound, order);
    return result;
  }));
}));

/**
 * The network telling us which catalogue items it refused. One-way: no
 * callback. The errors arrive as a SIBLING of context, so both placements count.
 */
router.post('/catalog_rejection', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  await transport.record(inbound, 'catalog_rejection', 'ACK', { payload: body });

  const errors = Array.isArray(body.errors) ? body.errors : (body.message?.errors || []);
  let recorded = 0;
  for (const err of errors) {
    if (!err || typeof err !== 'object') continue;
    const reason = ['code', 'type', 'message', 'path'].filter((k) => err[k]).map((k) => String(err[k])).join(' ').trim()
      || 'Rejected without a stated reason';
    try {
      await query(
        'INSERT INTO ondcp_catalog_rejections (item_id, bap_id, reason, resolved, created_at) VALUES (?, ?, ?, 0, ?)',
        [err.item_id || err.id || null, inbound.bap_id || null, reason.slice(0, 1000), now()],
      );
      recorded += 1;
    } catch (e) {
      console.error(`[ondc.protocol] could not record a rejection: ${e.message}`);
    }
  }
  console.log(recorded
    ? `[ondc.protocol] catalogue rejected: recorded ${recorded} error(s)`
    : '[ondc.protocol] catalog_rejection carried no errors');
  res.status(200).json(ctx.ack(inbound));
}));

/**
 * Tracking. Refused SYNCHRONOUSLY with 40005 while we publish no tracking
 * channel — ONDC requires a refusal, not an ACK followed by a dead URL.
 */
router.post('/track', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  const message = body.message || {};
  const error = await lifecycle.trackingRefusal(message, inbound);
  if (error) {
    await transport.record(inbound, 'track', 'NACK', { payload: body, errorCode: error.code, errorMessage: error.message });
    // No on_track follows a NACK. The refusal IS the complete answer.
    res.status(200).json(ctx.nack(inbound, error.code, error.message, error.type));
    return;
  }
  await transport.record(inbound, 'track', 'ACK', { payload: body });
  res.status(200).json(ctx.ack(inbound));
  transport.spawn(() => transport.sendBuiltCallback(inbound, 'on_track', () => lifecycle.buildOnTrack(message, inbound)));
}));

/**
 * Buyer cancellation. `force: no` asks whether we can; `force: yes` says do it.
 * A refusal is synchronous and complete.
 */
router.post('/cancel', handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  const message = body.message || {};
  const error = await lifecycle.cancelRefusal(message, inbound);
  if (error) {
    await transport.record(inbound, 'cancel', 'NACK', { payload: body, errorCode: error.code, errorMessage: error.message });
    res.status(200).json(ctx.nack(inbound, error.code, error.message, error.type));
    return;
  }
  await transport.record(inbound, 'cancel', 'ACK', { payload: body });

  // No bap_uri on the request? Use the one stored at /confirm.
  const orderId = String(message.order_id || '').trim();
  if (orderId && !inbound.bap_uri) {
    const stored = await orderRepo.findOrder(orderId);
    if (stored?.bap_uri) inbound.bap_uri = stored.bap_uri;
  }

  const send = await lifecycle.shouldSendOnCancel(message, inbound);
  res.status(200).json(ctx.ack(inbound));
  if (send) {
    // The ACK has to land, and the workbench open the on_cancel step, before
    // this arrives — sent in the same breath it is logged out of sequence.
    transport.spawn(() => transport.sendBuiltCallback(inbound, 'on_cancel', () => lifecycle.buildOnCancel(message, inbound)), 3000);
  } else {
    console.log(`[ondc.protocol] cancel ACKed without callback (asking call for dispatched order ${orderId})`);
  }
}));

/** Endpoints whose callback is built from `message` (they address an order or issue by id). */
const messageEndpoint = (action, build) => handle(async (req, res) => {
  const g = await guard(req, res);
  if (!g) return;
  const { body, inbound } = g;
  await transport.record(inbound, action, 'ACK', { payload: body });
  const message = body.message || {};
  res.status(200).json(ctx.ack(inbound));
  transport.spawn(() => transport.sendBuiltCallback(inbound, `on_${action}`, () => build(message, inbound)));
});

// ─────────────────────────────────────────────────────────────────────────────
// The protocol surface, as data. Routes are registered from this list and the
// admin console reads its "what is built" view from the same list, so the two
// cannot drift.
// ─────────────────────────────────────────────────────────────────────────────
const PROTOCOL_ENDPOINTS = [
  { action: 'search', callback: 'on_search', state: 'live', summary: 'Catalogue discovery. Builds the catalogue for the requested domain from products and posts on_search.' },
  { action: 'select', callback: 'on_select', state: 'live', summary: 'Buyer picks items and asks for a quote. Prices the basket from our own product rows and posts on_select with the breakup.' },
  { action: 'init', callback: 'on_init', state: 'live', summary: 'Buyer supplies billing and fulfilment. Returns the firm quote with payment, settlement and cancellation terms.' },
  { action: 'confirm', callback: 'on_confirm', state: 'live', summary: 'Order placement. Records the order against its transaction, links it to the store orders, and confirms it.' },
  { action: 'status', callback: 'on_status', state: 'live', summary: 'Order state poll. Reports the fulfilment state from the order and courier record.' },
  { action: 'track', callback: 'on_track', state: 'live', summary: 'Shipment tracking. NACKs with 40005 unless ONDC_TRACKING_ENABLED is on and the parcel has a waybill.' },
  { action: 'cancel', callback: 'on_cancel', state: 'live', summary: 'Cancellation. Honours the published cancellation terms.' },
  { action: 'update', callback: 'on_update', state: 'live', summary: 'Buyer return, or a refund notice. A return is answered with on_update; a payment update has no callback.' },
  { action: 'rating', callback: 'on_rating', state: 'live', summary: 'Buyer rating of the seller or item. Recorded against the subject, one score per buyer.' },
  { action: 'issue', callback: 'on_issue', state: 'live', summary: 'IGM complaint raised. Recorded against the response clock and acknowledged.' },
  { action: 'issue_status', callback: 'on_issue_status', state: 'live', summary: 'IGM status poll. Reports what an operator has written.' },
  { action: 'catalog_rejection', callback: null, state: 'live', summary: 'The network reporting which catalogue items it refused. One-way; reasons land on the admin console.' },
  { action: 'recon', callback: 'on_recon', state: 'live', summary: 'RSF settlement reconciliation. Agrees or disagrees from OUR settlement record.' },
];

const MESSAGE_BUILDERS = {
  status: lifecycle.buildOnStatus,
  update: lifecycle.buildOnUpdate,
  issue: igm.buildOnIssue,
  issue_status: igm.buildOnIssueStatus,
  rating: feedback.buildOnRating,
  recon: feedback.buildOnRecon,
};

for (const [action, build] of Object.entries(MESSAGE_BUILDERS)) {
  router.post(`/${action}`, messageEndpoint(action, build));
}

module.exports = router;
module.exports.PROTOCOL_ENDPOINTS = PROTOCOL_ENDPOINTS;
