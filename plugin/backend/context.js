/**
 * Beckn context, ACK and NACK envelopes.
 *
 * Three counter-intuitive rules, all of which cause rejections:
 *  1. The response context is the INBOUND context echoed verbatim with exactly four
 *     overrides: action, bpp_id, bpp_uri, timestamp. core_version is NOT pinned.
 *  2. A synchronous ACK keeps the INBOUND action ("search"); only the async
 *     callback uses "on_search".
 *  3. ACK and NACK both ride HTTP 200. Only an auth failure is 401.
 *
 * The ack is at message.ack.status; `error` is a sibling of `message`.
 */
const { randomUUID } = require('crypto');
const { settings } = require('./config');

// Fields ONDC requires on every inbound context. Absent or blank is a 20000.
const REQUIRED_CONTEXT_FIELDS = [
  'domain', 'country', 'city', 'action', 'core_version',
  'bap_id', 'bap_uri', 'transaction_id', 'message_id', 'timestamp',
];

/**
 * ISO-8601 UTC with real milliseconds. Load-bearing on context.timestamp: the
 * workbench checks sequential actions are strictly ordered.
 */
const nowIso = () => new Date().toISOString();

/**
 * ISO-8601 with milliseconds zeroed, for timestamps INSIDE the catalogue. They
 * must be stable between builds or every item looks modified on every search.
 */
const catalogIso = (value) => {
  const d = value ? new Date(value) : new Date();
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  return `${safe.toISOString().slice(0, 19)}.000Z`;
};

/** Echo the inbound context, overriding exactly four keys. */
const buildContext = (inbound, action) => {
  const context = { ...(inbound || {}) };
  context.action = action;
  context.bpp_id = settings.BPP_SUBSCRIBER_ID;
  context.bpp_uri = settings.BPP_BASE_URI;

  // A reply must never be timestamped before the request. When a workbench
  // simulates a future timestamp, advance past it.
  const now = new Date();
  const inboundTs = String((inbound || {}).timestamp || '').trim();
  const inboundDate = inboundTs ? new Date(inboundTs) : null;
  if (inboundDate && !Number.isNaN(inboundDate.getTime()) && inboundDate > now) {
    const deltaMs = action.startsWith('on_') ? 1000 : 50;
    context.timestamp = new Date(inboundDate.getTime() + deltaMs).toISOString();
  } else {
    context.timestamp = now.toISOString();
  }
  return context;
};

/**
 * Context for a callback the buyer did NOT ask for: same transaction_id, NEW
 * message_id (reusing one makes the push look like a duplicate of our reply).
 */
const unsolicitedContext = (stored, action) => {
  const context = buildContext(stored, action);
  context.message_id = randomUUID();
  return context;
};

/** Synchronous ACK. Keeps the inbound action. */
const ack = (inbound) => ({
  context: buildContext(inbound, (inbound || {}).action || ''),
  message: { ack: { status: 'ACK' } },
});

/** Synchronous NACK. Also keeps the inbound action; `error` sits beside `message`. */
const nack = (inbound, code, message, errorType = 'CONTEXT-ERROR', path = null) => {
  const error = { type: errorType, code, message };
  if (path) error.path = path;
  return {
    context: buildContext(inbound, (inbound || {}).action || ''),
    message: { ack: { status: 'NACK' } },
    error,
  };
};

/** [code, message, path] for the first problem, or null if valid. */
const validateContext = (inbound) => {
  const ctx = inbound || {};
  for (const field of REQUIRED_CONTEXT_FIELDS) {
    const value = ctx[field];
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      return ['20000', `Missing required context field: ${field}`, `context.${field}`];
    }
  }
  if (!settings.ONDC_DOMAINS.includes(ctx.domain)) {
    return ['20000', `Unsupported domain: ${ctx.domain}`, 'context.domain'];
  }
  return null;
};

module.exports = {
  REQUIRED_CONTEXT_FIELDS,
  nowIso,
  catalogIso,
  buildContext,
  unsolicitedContext,
  ack,
  nack,
  validateContext,
};
