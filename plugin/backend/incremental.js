/**
 * Incremental catalogue refresh: the Discovery Flow's second on_search.
 *
 * A buyer app opens a session with /search carrying
 * `intent.tags[catalog_inc].list[mode].value = "start"`. We answer with the FULL
 * catalogue, tagged `X-ONDC-Search-Response: full`, and then keep pushing
 * UNSOLICITED on_search messages carrying only what has CHANGED since the last
 * push, tagged `inc`, until a /search arrives with mode "stop".
 *
 * Three things make this different from an ordinary on_search:
 *   - The transaction_id is REUSED for every push (it is one session) while each
 *     push gets a fresh message_id. A buyer app files the delta against the
 *     session it opened.
 *   - Only changed and new items go out. A push repeating the whole catalogue is
 *     both wasteful and indistinguishable from a full refresh.
 *   - An empty delta is NOT pushed. Nothing changed is not news, and the network
 *     penalises a node that repeats itself.
 *
 * Provider-level changes are out of scope: the contract requires a full refresh
 * for a new provider, and this node has exactly one.
 *
 * Sessions live in this process's memory, which is correct only while the API
 * runs as ONE Node process. Under a cluster / several PM2 instances the session
 * would open in one process and only that process would ever push; if that ever
 * happens, the registry has to move to the database.
 */
const { settings, defaultDomain } = require('./config');
const ctx = require('./context');
const catalogBuilder = require('./catalog');
const transport = require('./transport');
const usage = require('./usage');

// ONDC's mandated push cadence is 1-30 minutes. Configurable within that range;
// a certification run usually wants the floor.
const MIN_INTERVAL = 60;
const MAX_INTERVAL = 30 * 60;

const pollInterval = () => {
  let raw = parseInt(settings.ONDC_INCREMENTAL_INTERVAL_SECONDS, 10);
  if (!Number.isFinite(raw)) raw = MIN_INTERVAL;
  return Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, raw));
};

/** transaction_id -> { context, snapshot, timer, busy } */
const sessions = new Map();

const incTags = (intent) => ((intent && Array.isArray(intent.tags)) ? intent.tags : []).filter((tag) => {
  if (!tag || typeof tag !== 'object') return false;
  const code = String(tag.code || '');
  // Indexed ("catalog_inc[0]") when a buyer app opens more than one session.
  return code === 'catalog_inc' || code.startsWith('catalog_inc[');
});

/** "start", "stop", or null, from intent.tags[catalog_inc].list[mode]. */
const catalogIncMode = (intent) => {
  for (const tag of incTags(intent)) {
    for (const entry of tag.list || []) {
      if (entry && typeof entry === 'object' && entry.code === 'mode') {
        const mode = String(entry.value || '');
        if (mode === 'start' || mode === 'stop') return mode;
      }
    }
  }
  return null;
};

const parseTime = (value) => {
  if (value === null || value === undefined || value === '') return null;
  let s = String(value).trim();
  if (/T\d/.test(s) && !/(Z|[+-]\d\d:?\d\d)$/.test(s)) s = `${s}Z`;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * [start, end] Dates of an incremental PULL (intent.tags[catalog_inc]
 * start_time/end_time), or null when the search is not a pull: no catalog_inc
 * tag, or one that opens or closes a push session instead of naming a window.
 */
const catalogIncWindow = (intent) => {
  for (const tag of incTags(intent)) {
    const values = {};
    for (const entry of tag.list || []) {
      if (entry && typeof entry === 'object') values[entry.code] = entry.value;
    }
    const start = parseTime(values.start_time);
    const end = parseTime(values.end_time);
    if (start && end) return start <= end ? [start, end] : [end, start];
  }
  return null;
};

/**
 * The catalogue cut down to items whose time.timestamp falls in [start, end].
 * A provider with no such item is left out; with none at all the catalogue has
 * no providers, which says "nothing changed". Answering with the full catalogue
 * instead is what the network reports as "incremental changes not sent".
 */
const changedBetween = (catalog, start, end) => {
  const from = start instanceof Date ? start : parseTime(start);
  const to = end instanceof Date ? end : parseTime(end);
  const providers = [];
  for (const provider of catalog['bpp/providers'] || []) {
    const items = (provider.items || []).filter((item) => {
      const stamp = parseTime((item.time || {}).timestamp);
      return stamp && from && to && stamp >= from && stamp <= to;
    });
    if (items.length) providers.push({ ...provider, items });
  }
  return { ...catalog, 'bpp/providers': providers };
};

/** Key-sorted JSON, so object key order cannot masquerade as a change. */
const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

/**
 * A stable string for diffing one item. `time` is stripped: it falls back to the
 * CURRENT time for a row with no timestamp, so such an item would look changed
 * on every tick and be pushed forever. Every field a buyer sees is derived from
 * the same rows, so a real edit still shows up in the rest of the item.
 */
const serialise = (item) => {
  const { time, ...rest } = item || {};
  return stable(rest);
};

/** { "<provider>::<item>": serialised } for every item in a catalogue. */
const flatten = (catalog) => {
  const out = {};
  for (const provider of catalog['bpp/providers'] || []) {
    for (const item of provider.items || []) out[`${provider.id}::${item.id}`] = serialise(item);
  }
  return out;
};

const schedule = (transactionId) => {
  const session = sessions.get(transactionId);
  if (!session) return;
  session.timer = setTimeout(() => tick(transactionId), pollInterval() * 1000);
  // A pending push must never keep the process alive on shutdown.
  if (session.timer.unref) session.timer.unref();
};

const tick = async (transactionId) => {
  try {
    await pushDelta(transactionId);
  } catch (err) {
    // A failed push must not end the session: the next tick tries again.
    console.error(`[ondc.incremental] tick failed for ${transactionId}: ${err.message}`);
  }
  if (isOpen(transactionId)) schedule(transactionId);
};

/**
 * Open a session, with the catalogue we just sent as the baseline. It is passed
 * in rather than rebuilt: a rebuild could pick up an edit made in between, which
 * would then be in our baseline but never in their catalogue.
 */
const start = (context, catalog) => {
  const transactionId = context && context.transaction_id;
  if (!transactionId) return;
  const existing = sessions.get(transactionId);
  if (existing && existing.timer) clearTimeout(existing.timer);
  const snapshot = flatten(catalog || {});
  // context.domain is kept: the delta is rebuilt for the domain the session opened on.
  sessions.set(transactionId, { context: { ...context }, snapshot, timer: null, busy: false });
  console.log(`[ondc.incremental] session open for ${transactionId} (${Object.keys(snapshot).length} items)`);
  schedule(transactionId);
};

/** Close a session. Safe to call for one that was never opened. */
const stop = (transactionId) => {
  if (!transactionId) return;
  const session = sessions.get(transactionId);
  if (!session) return;
  if (session.timer) clearTimeout(session.timer);
  sessions.delete(transactionId);
  console.log(`[ondc.incremental] session closed for ${transactionId}`);
};

const isOpen = (transactionId) => Boolean(transactionId) && sessions.has(transactionId);

/**
 * Push the items that changed since the last push. Resolves to how many.
 * 0 without sending when nothing changed. `force` sends the whole catalogue
 * instead, which a certification run needs when it will not wait for a change.
 */
const pushDelta = (transactionId, opts = {}) => usage.forNetwork(() => pushDeltaNow(transactionId, opts));
const pushDeltaNow = async (transactionId, { force = false } = {}) => {
  const session = sessions.get(transactionId);
  if (!session) return 0;
  if (session.busy) return 0; // a tick and a manual push must not interleave
  session.busy = true;
  try {
    let catalog;
    try {
      catalog = await catalogBuilder.buildCatalog({ domain: session.context.domain || defaultDomain() });
    } catch (err) {
      console.error(`[ondc.incremental] could not build the catalogue: ${err.message}`);
      return 0;
    }

    const current = flatten(catalog);
    // an item that is gone from a seller still listed goes out once more, disabled and at 0
    const listed = new Map((catalog['bpp/providers'] || []).map((p) => [String(p.id), p]));
    const gone = Object.keys(session.snapshot).filter((key) => !(key in current) && listed.has(key.split('::')[0]));
    const changed = new Set(Object.keys(current).filter((key) => session.snapshot[key] !== current[key]));
    if (!changed.size && !gone.length && !force) {
      console.log(`[ondc.incremental] nothing changed for ${transactionId}; not pushing`);
      return 0;
    }

    const providers = [];
    for (const provider of catalog['bpp/providers'] || []) {
      const items = (provider.items || []).filter((item) => force || changed.has(`${provider.id}::${item.id}`));
      for (const key of gone) {
        if (key.split('::')[0] !== String(provider.id)) continue;
        const item = JSON.parse(session.snapshot[key]);
        items.push({
          ...item,
          time: { label: 'disable', timestamp: ctx.nowIso() },
          quantity: { ...item.quantity, available: { count: '0' }, maximum: { count: '0' } },
        });
      }
      if (items.length) providers.push({ ...provider, items });
    }
    if (!providers.length) return 0;

    const payload = {
      context: ctx.unsolicitedContext(session.context, 'on_search'),
      message: { catalog: { ...catalog, 'bpp/providers': providers } },
    };
    const count = providers.reduce((sum, p) => sum + (p.items || []).length, 0);
    await transport.postCallback(session.context.bap_uri || '', 'on_search', payload, { 'X-ONDC-Search-Response': 'inc' });

    const live = sessions.get(transactionId);
    if (live) live.snapshot = current;
    console.log(`[ondc.incremental] pushed ${count} changed item(s) for ${transactionId}`);
    return count;
  } finally {
    session.busy = false;
  }
};

/**
 * A seller opened or closed: told to every open session (or only to `transactionId`), with its id and time alone.
 * Its items follow in the next delta when it opens. Resolves to how many messages were sent.
 */
const pushProviderState = async (changes, transactionId = null) => {
  const targets = [...sessions.entries()].filter(([id]) => !transactionId || id === transactionId);
  const sent = await Promise.allSettled(targets.map(([, session]) => transport.postCallback(session.context.bap_uri || '', 'on_search', {
    context: ctx.unsolicitedContext(session.context, 'on_search'),
    message: { catalog: { 'bpp/providers': changes.map((c) => ({ id: c.id, time: { label: c.open ? 'enable' : 'disable', timestamp: ctx.nowIso() } })) } },
  }, { 'X-ONDC-Search-Response': 'inc' })));
  return sent.filter((r) => r.status === 'fulfilled').length;
};

/** For the operator console: which sessions are open, and how big. */
const openSessions = () => [...sessions.entries()].map(([transactionId, session]) => ({
  transaction_id: transactionId,
  bap_id: session.context.bap_id || null,
  domain: session.context.domain || null,
  items_tracked: Object.keys(session.snapshot).length,
}));

module.exports = {
  pollInterval,
  catalogIncMode,
  catalogIncWindow,
  changedBetween,
  start,
  stop,
  isOpen,
  pushDelta,
  pushProviderState,
  openSessions,
};
