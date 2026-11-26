/**
 * The live map's heartbeat: GET /health/bridge/live?after=<message id>&probe=1
 *
 *   events   messages newer than `after` (the last 20 on the first call), without payloads
 *   apps     the buyer apps of the last 7 days
 *   traffic  per action and per buyer app: messages, failures and average time
 *   probes   every mapped table really read once (SELECT … LIMIT 1), with the time it took
 *   node     what this node needs to be reachable: switch, keys, public address
 *
 * Read-only. Asked every few seconds by every open map, so the totals and probes are kept for a while.
 */
const { performance } = require('node:perf_hooks');
const { all, one, pool } = require('./db');
const { settings } = require('./config');
const { getConnector } = require('./connector');
const { KIND, whole } = require('./apiLogs');
const { isTestBap } = require('./workbench/identity');

const TOTALS_MS = 10000;
const PROBES_MS = 30000;
const FAILED = `COALESCE((${KIND}) IN ('refused','rejected','undelivered','http'), 0)`;
const day = (n) => new Date(Date.now() - n * 86400000).toISOString();

/** A value kept for a while; callers that come together share one read. */
const kept = (ms, read) => {
  let at = 0;
  let value = null;
  return (fresh = false) => {
    if (fresh || !value || Date.now() - at > ms) {
      at = Date.now();
      const asked = read();
      value = asked;
      asked.catch(() => { if (value === asked) value = null; });
    }
    return value;
  };
};

const totals = kept(TOTALS_MS, async () => {
  const [byAction, byApp, hour] = await Promise.all([
    all(`SELECT m.action, COUNT(*) AS n, SUM(m.created_at >= ?) AS n24, SUM(m.created_at >= ? AND ${FAILED}) AS bad24, SUM(${FAILED}) AS bad,
           AVG(CASE WHEN m.created_at >= ? THEN m.response_ms END) AS ms, MAX(m.created_at) AS last_at
         FROM ondcp_messages m WHERE m.created_at >= ? GROUP BY m.action`, [day(1), day(1), day(1), day(7)]),
    all(`SELECT t.bap_id, m.action, COUNT(*) AS n, SUM(m.created_at >= ?) AS n24, MAX(m.created_at) AS last_at, SUM(m.created_at >= ? AND ${FAILED}) AS bad24
         FROM ondcp_messages m JOIN ondcp_transactions t ON t.transaction_id = m.transaction_id
         WHERE m.created_at >= ? AND t.bap_id IS NOT NULL GROUP BY t.bap_id, m.action`, [day(1), day(1), day(7)]),
    one('SELECT COUNT(*) AS n FROM ondcp_messages WHERE created_at >= ?', [new Date(Date.now() - 3600000).toISOString()]),
  ]);
  const apps = new Map();
  for (const r of byApp) {
    const a = apps.get(r.bap_id) || { id: r.bap_id, test: isTestBap(r.bap_id), messages: 0, messages_day: 0, failed: 0, last_at: '', actions: {}, actions_day: {} };
    a.messages += Number(r.n);
    a.failed += Number(r.bad24 || 0);
    a.actions[r.action] = Number(r.n);
    if (Number(r.n24)) { a.actions_day[r.action] = Number(r.n24); a.messages_day += Number(r.n24); }
    if (String(r.last_at) > a.last_at) a.last_at = String(r.last_at);
    apps.set(r.bap_id, a);
  }
  return {
    last_hour: Number(hour?.n || 0),
    traffic: byAction.map((r) => ({
      action: r.action, week: Number(r.n), day: Number(r.n24 || 0), failed: Number(r.bad24 || 0), failed_week: Number(r.bad || 0), ms: r.ms === null ? null : Math.round(Number(r.ms)), last_at: r.last_at,
    })),
    apps: [...apps.values()].sort((a, b) => b.messages - a.messages).slice(0, 50),
  };
});

/** Every table the switch uses, read once. { table: { ok, ms, error? } } */
const probes = kept(PROBES_MS, async () => {
  const { tablesInUse } = require('./bridge');
  const out = {};
  for (const table of await tablesInUse(getConnector())) {
    const from = performance.now();
    try {
      // eslint-disable-next-line no-await-in-loop
      await pool.query(`SELECT 1 FROM \`${table.replace(/`/g, '')}\` LIMIT 1`);
      out[table] = { ok: true, ms: Math.max(0.1, Math.round((performance.now() - from) * 10) / 10) };
    } catch (err) {
      out[table] = { ok: false, ms: null, error: String(err.code || 'could not be read') };
    }
  }
  return { at: new Date().toISOString(), tables: out };
});

const usedNow = kept(TOTALS_MS, () => require('./usage').report());

const node = () => {
  let host = '';
  try { host = new URL(settings.BPP_BASE_URI).hostname; } catch { host = ''; }
  return {
    environment: settings.ONDC_ENVIRONMENT,
    checks: [
      { label: 'ONDC is on', ok: Boolean(settings.ONDC_ENABLED) },
      { label: 'Signing key', ok: Boolean(settings.BPP_SIGN_PRIV_KEY) },
      { label: 'Public address', ok: Boolean(host) && !/^(localhost|127\.|10\.|192\.168\.)/.test(host) },
    ],
  };
};

const live = async (req) => {
  const after = whole(req.query.after, 0, 0, Number.MAX_SAFE_INTEGER);
  const probe = req.query.probe === '1';
  const from = performance.now();
  await pool.query('SELECT 1');
  const dbMs = Math.max(0.1, Math.round((performance.now() - from) * 10) / 10);
  const [sums, used, tables, rows] = await Promise.all([
    totals(probe),
    usedNow(probe),
    probes(probe),
    all(`SELECT m.id, m.action, m.direction, m.response_ms, m.http_status, m.error_code, m.created_at, t.bap_id, ${FAILED} AS failed
           FROM ondcp_messages m LEFT JOIN ondcp_transactions t ON t.transaction_id = m.transaction_id
          ${after ? 'WHERE m.id > ?' : ''} ORDER BY m.id DESC LIMIT 20`, after ? [after] : []),
  ]);
  return {
    at: new Date().toISOString(),
    db_ms: dbMs,
    node: node(),
    ...sums,
    usage: used,
    probes: tables,
    events: rows.reverse().map((r) => ({
      id: Number(r.id), action: r.action, dir: r.direction === 'BAP' ? 'in' : 'out', bap_id: r.bap_id || null, failed: Boolean(Number(r.failed)),
      ms: r.response_ms === null ? null : Number(r.response_ms), error_code: r.error_code || null, at: r.created_at,
    })),
  };
};

module.exports = { live };
