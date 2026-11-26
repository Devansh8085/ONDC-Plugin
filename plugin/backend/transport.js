/**
 * Recording and outbound delivery shared by the protocol router and the
 * unsolicited pushes.
 *
 *   record()          an INBOUND call + what we answered (ACK/NACK)
 *   recordOutbound()  a callback WE sent + what the buyer app replied
 *   postCallback()    sign and POST an on_* callback to bap_uri
 *   sendBuiltCallback() run a builder after the ACK and post its result
 *
 * Nothing here throws into a handler: a logging failure must never turn a valid
 * protocol exchange into a NACK.
 */
const axios = require('axios');
const { settings, defaultDomain } = require('./config');
const ctx = require('./context');
const signing = require('./signing');
const observability = require('./observability');
const { query, one, toJson, now } = require('./db');

const CALLBACK_TIMEOUT_MS = 15000;

/** When each inbound request arrived (protocolRoutes guard), for the response time in the log. */
const receivedAt = new WeakMap();
const providerOf = (payload) => { const id = payload?.message?.order?.provider?.id; return id ? String(id).slice(0, 64) : null; };

/**
 * Persist the inbound transaction and its payload; push it (and our reply) to
 * observability. Every inbound endpoint calls this, so it is the single hook.
 */
const record = async (inbound, action, status, { payload = null, errorCode = null, errorMessage = null } = {}) => {
  const ms = inbound && receivedAt.has(inbound) ? Date.now() - receivedAt.get(inbound) : null;
  if (payload) observability.push(action, payload);
  if (status === 'NACK') observability.push(action, ctx.nack(inbound, errorCode || '', errorMessage || ''), { isResponse: true });
  else if (status === 'ACK') observability.push(action, ctx.ack(inbound), { isResponse: true });

  try {
    const c = inbound || {};
    const transactionId = c.transaction_id || '';
    if (!transactionId) return;
    const ts = now();

    await query(
      `INSERT INTO ondcp_transactions
         (transaction_id, message_id, bap_id, bap_uri, domain, city, action, status, error_code, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE message_id = VALUES(message_id), bap_id = VALUES(bap_id), bap_uri = VALUES(bap_uri),
         domain = VALUES(domain), city = VALUES(city), action = VALUES(action), status = VALUES(status),
         error_code = VALUES(error_code), error_message = VALUES(error_message), updated_at = VALUES(updated_at)`,
      [transactionId, c.message_id || null, c.bap_id || null, c.bap_uri || null, c.domain || defaultDomain(),
        c.city || null, action, status, errorCode, errorMessage ? String(errorMessage).slice(0, 500) : null, ts, ts],
    );

    await query(
      `INSERT INTO ondcp_messages (transaction_id, message_id, action, direction, response_ack, response_error, error_code, response_ms, provider_id, payload, created_at)
       VALUES (?, ?, ?, 'BAP', ?, ?, ?, ?, ?, ?, ?)`,
      [transactionId, c.message_id || null, action, status || null, errorMessage ? String(errorMessage).slice(0, 500) : null,
        errorCode ? String(errorCode).slice(0, 32) : null, ms, providerOf(payload), toJson(payload), ts],
    );

    // Track every buyer app we see, so the console can govern them.
    if (c.bap_id) {
      await query(
        `INSERT INTO ondcp_bap_controls (bap_id, bap_uri, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE bap_uri = VALUES(bap_uri), last_seen_at = VALUES(last_seen_at)`,
        [c.bap_id, c.bap_uri || null, ts, ts, ts],
      );
    }
  } catch (err) {
    console.error(`[ondc.protocol] could not record ${action}: ${err.message}`);
  }
};

/**
 * [ACK|NACK|null, errorText|null] from a buyer app's reply. ONDC answers HTTP 200
 * for BOTH, so the verdict lives at message.ack.status and the reason in `error`.
 */
const parseBuyerReply = (body) => {
  if (!body) return [null, null];
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return [null, null];
    }
  }
  if (!parsed || typeof parsed !== 'object') return [null, null];
  const verdict = parsed.message?.ack?.status || null;
  const err = parsed.error;
  if (err && typeof err === 'object' && Object.keys(err).length) {
    const detail = ['code', 'type', 'message', 'path'].filter((k) => err[k]).map((k) => String(err[k])).join(' ').trim();
    return [verdict, detail.slice(0, 500) || null];
  }
  return [verdict, null];
};

/** The buyer app's error code, else the one our own answer carries. */
const errorCodeOf = (responseBody, payload) => {
  let reply = responseBody;
  if (typeof reply === 'string') { try { reply = JSON.parse(reply); } catch { reply = null; } }
  const code = reply?.error?.code || payload?.error?.code;
  return code ? String(code).slice(0, 32) : null;
};

/** Log a callback we sent, plus the buyer app's reply, in both trails. */
const recordOutbound = async (transactionId, action, payload, httpStatus, responseBody = null, ms = null) => {
  observability.push(action, payload);
  if (responseBody && typeof responseBody === 'object') observability.push(action, responseBody, { isResponse: true });

  try {
    const [verdict, err] = parseBuyerReply(responseBody);
    const ts = now();
    // A NACKed on_search is a CATALOGUE rejection, and the reason arrives only
    // here. Surfacing it is the difference between "no traffic" and "every
    // search is being rejected and nobody noticed".
    if (verdict === 'NACK' && action === 'on_search' && err) {
      await query(
        'INSERT INTO ondcp_catalog_rejections (bap_id, reason, resolved, created_at) VALUES (?, ?, 0, ?)',
        [payload?.context?.bap_id || null, err, ts],
      );
    }
    await query(
      `INSERT INTO ondcp_messages
         (transaction_id, message_id, action, direction, http_status, response_ack, response_error, error_code, response_ms, provider_id, payload, created_at)
       VALUES (?, ?, ?, 'BPP', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [transactionId || '', payload?.context?.message_id || null, action, httpStatus, verdict, err, errorCodeOf(responseBody, payload), ms, providerOf(payload), toJson(payload), ts],
    );
  } catch (e) {
    console.error(`[ondc.protocol] could not record outbound ${action}: ${e.message}`);
  }
};

const callbackUrl = (bapUri, action) => {
  const base = String(bapUri || '').replace(/\/+$/, '');
  return base.endsWith(`/${action}`) ? base : `${base}/${action}`;
};

/**
 * Sign and POST an on_* callback. Never sends unsigned: an unsigned callback is
 * guaranteed to be rejected and puts an unauthenticated payload out under our
 * name. `extraHeaders` (e.g. X-ONDC-Search-Response) are applied BEFORE signing
 * so they can never displace Authorization.
 *
 * Resolves to { status, verdict, error, delivered } — never rejects. delivered: a 2xx that is not a NACK
 * (a redirect is not delivery: the body is never re-sent elsewhere).
 */
const postCallback = async (bapUri, action, payload, extraHeaders = {}) => {
  const transactionId = payload?.context?.transaction_id || '';
  const url = callbackUrl(bapUri, action);
  if (!bapUri) {
    console.warn(`[ondc.protocol] ${action}: no bap_uri, cannot send`);
    await recordOutbound(transactionId, action, payload, null, null);
    return { status: null, verdict: null, error: 'no bap_uri' };
  }

  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  try {
    Object.assign(headers, signing.signPayload(raw, settings.BPP_SUBSCRIBER_ID, settings.BPP_UNIQUE_KEY_ID, settings.BPP_SIGN_PRIV_KEY));
  } catch (err) {
    console.error(`[ondc.protocol] refusing to send unsigned ${action}: ${err.message}`);
    await recordOutbound(transactionId, action, payload, null, null);
    return { status: null, verdict: null, error: err.message };
  }

  let status = null;
  let body = null;
  let ms = null;
  const sentAt = Date.now();
  try {
    const response = await axios.post(url, raw, {
      headers,
      timeout: CALLBACK_TIMEOUT_MS,
      transformRequest: [(data) => data],
      validateStatus: () => true,
      // never follow a redirect: it would re-send our signed body to an address we never chose
      maxRedirects: 0,
    });
    ms = Date.now() - sentAt;
    status = response.status;
    body = response.data;
    const [verdict, reason] = parseBuyerReply(body);
    console.log(`[ondc.protocol] ${action} -> ${url} HTTP ${status}${verdict ? ` ${verdict}` : ''}${reason ? ` (${reason})` : ''}`);
  } catch (err) {
    ms = Date.now() - sentAt;
    console.warn(`[ondc.protocol] ${action} -> ${url} failed: ${err.message}`);
  }
  await recordOutbound(transactionId, action, payload, status, body, ms);
  const [verdict, error] = parseBuyerReply(body);
  return { status, verdict, error, delivered: status >= 200 && status < 300 && verdict !== 'NACK' };
};

/**
 * Run a builder AFTER the ACK has gone and post its callback. Builders resolve to
 * { message, error }. `message === null` with no error means "no callback"
 * (e.g. a payment /update is an FYI). An empty message is omitted when there is
 * an error, so the network reports the one error instead of thirty absent fields.
 */
const sendBuiltCallback = async (inbound, action, work) => {
  let result;
  try {
    result = (await work()) || {};
  } catch (err) {
    // Never send a fabricated answer. Silence is recoverable; wrong terms are not.
    console.error(`[ondc.protocol] could not build ${action}: ${err.stack || err.message}`);
    return;
  }
  const { message = null, error = null } = result;
  if (message === null && !error) {
    console.log(`[ondc.protocol] ${action} recorded; no callback`);
    return;
  }
  const payload = { context: ctx.buildContext(inbound, action) };
  const hasMessage = message && (typeof message !== 'object' || Object.keys(message).length > 0);
  if (hasMessage || !error) payload.message = message || {};
  if (error) {
    payload.error = error;
    console.log(`[ondc.protocol] ${action} carries ${error.code}: ${error.message}`);
  }
  await postCallback(inbound.bap_uri || '', action, payload);
};

/** Fire a task after the response has been sent; never lets it crash the process. */
const spawn = (fn, delayMs = 0) => {
  const run = () => Promise.resolve().then(fn).catch((err) => console.error(`[ondc.protocol] background task failed: ${err.stack || err.message}`));
  if (delayMs > 0) setTimeout(run, delayMs);
  else setImmediate(run);
};

// ─────────────────────────────────────────────────────────────────────────────
// Quote cache: /select -> /init -> /confirm. An OPTIMISATION ONLY — every builder
// recomputes from product rows on a miss. Bounded, since the gateway sends
// continuous traffic.
// ─────────────────────────────────────────────────────────────────────────────
const QUOTE_CACHE_MAX = 2000;
const quoteCache = new Map();

const cacheQuote = (transactionId, message) => {
  const order = message?.order || {};
  if (!transactionId || !order.quote) return;
  const breakup = order.quote.breakup || [];
  const items = (order.items || []).map((item) => {
    const match = breakup.find((b) => b['@ondc/org/item_id'] === item.id && b['@ondc/org/title_type'] === 'item');
    if (!match) return item;
    const row = { ...item, title: match.title || `Item ${item.id}`, price: match.price || { currency: 'INR', value: '0.00' } };
    if (!row.quantity && match['@ondc/org/item_quantity']) row.quantity = match['@ondc/org/item_quantity'];
    return row;
  });
  quoteCache.delete(transactionId);
  quoteCache.set(transactionId, { quote: order.quote, items });
  while (quoteCache.size > QUOTE_CACHE_MAX) quoteCache.delete(quoteCache.keys().next().value);
};

/** Fill a missing quote/items on an inbound order from the /select cache. */
const inheritQuote = (transactionId, order) => {
  const cached = quoteCache.get(transactionId);
  if (!cached) return order;
  if (!order.quote) order.quote = cached.quote;
  if ((!order.items || !order.items.length) && cached.items) order.items = cached.items;
  return order;
};

/** Is this buyer app blocked by an operator? */
const isBlocked = async (bapId) => {
  if (!bapId) return false;
  try {
    const row = await one('SELECT is_blocked FROM ondcp_bap_controls WHERE bap_id = ?', [bapId]);
    return Boolean(row && Number(row.is_blocked));
  } catch {
    return false;
  }
};

module.exports = {
  receivedAt,
  record,
  recordOutbound,
  parseBuyerReply,
  postCallback,
  sendBuiltCallback,
  spawn,
  cacheQuote,
  inheritQuote,
  isBlocked,
};
