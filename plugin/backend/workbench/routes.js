/**
 * Workbench API. Nothing here works on the production network.
 *   adminRouter  /api/ondc-admin/workbench, behind the console's own guards (staff with the ondc permission)
 *   buyerRouter  /api/ondc/v1.2.5/workbench-buyer/:token/:action, where the test buyer receives this node's callbacks
 *
 * The engine and its libraries load on first use, so a missing library never stops the plugin from starting.
 */
const express = require('express');
const host = require('../host');
const { settings, isProduction } = require('../config');
const { pool, all, one, json } = require('../db');
const identity = require('./identity');
const specs = require('./specs');

const { WorkbenchError } = specs;
const engine = () => require('./engine');

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.workbench] ${req.method} ${req.path}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const notInProduction = (req, res, next) => (isProduction() ? res.status(404).json({ success: false, message: 'The Workbench is disabled on the production network.' }) : next());

/** Where this server reaches itself: the socket this very request came in on, or ONDC_WORKBENCH_SELF_URL. */
const originOf = (req) => {
  const fixed = String(process.env.ONDC_WORKBENCH_SELF_URL || '').trim().replace(/\/+$/, '');
  if (fixed) return fixed;
  const port = req.socket?.localPort;
  if (!port) throw new WorkbenchError(409, 'This server does not listen on a port. Set ONDC_WORKBENCH_SELF_URL (e.g. http://127.0.0.1:5002) in the plugin .env.');
  const address = String(req.socket.localAddress || '127.0.0.1').replace(/^::ffff:/, '');
  // ONDC's rules do not accept an IPv6 address in bap_uri
  if (address === '::1') return `http://localhost:${port}`;
  return `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
};

const indexOf = (req) => {
  const n = Number(req.params.index);
  if (!Number.isInteger(n) || n < 0) throw new WorkbenchError(404, 'Unknown step');
  return n;
};
const sessionOf = (req) => engine().getSession(req.params.id);
const domains = () => specs.listDomains().filter((d) => settings.ONDC_DOMAINS.includes(d));

/* ───────────── flows and sessions ───────────── */

const info = async () => ({
  enabled: settings.ONDC_ENABLED,
  environment: settings.ONDC_ENVIRONMENT,
  subscriber_id: settings.BPP_SUBSCRIBER_ID,
  subscriber_url: settings.BPP_BASE_URI,
  test_bap_id: identity.testBapId(),
  domains: await Promise.all(domains().map(async (domain) => {
    const index = specs.loadIndex(domain);
    let sellable = 0;
    let error = null;
    try { sellable = await engine().countSellable(domain); } catch (err) { error = err.message; }
    return {
      domain,
      commit: index.commit,
      sellable,
      error,
      flows: index.flows.map(({ id, tags, description, steps }) => ({ id, description, steps, mandatory: tags.includes('MANDATORY') })),
    };
  })),
});

const startSession = async (req) => engine().view(engine().createSession(String(req.body?.domain || ''), String(req.body?.flow_id || ''), originOf(req)));

const buildStep = async (req) => {
  const s = sessionOf(req);
  const index = indexOf(req);
  const inputs = req.body?.inputs || (await engine().defaultInputs(s, index));
  return engine().hide(s, { inputs, payload: await engine().generatePayload(s, index, inputs) });
};
const step = (name) => async (req) => {
  const s = sessionOf(req);
  await engine()[name](s, indexOf(req), req.body?.payload);
  return engine().view(s);
};
const auto = async (req) => {
  const s = sessionOf(req);
  if (s.busy) throw new WorkbenchError(409, 'This test is already running');
  engine().autoRun(s).catch((err) => console.error(`[ondc.workbench] ${err.message}`));
  return engine().view(s);
};

/* ───────────── run a whole domain ───────────── */

const runs = new Map();

const runDomain = async (run, previous, origin) => {
  const e = engine();
  for (const flow of specs.loadIndex(run.domain).flows) {
    const base = { flow_id: flow.id, mandatory: flow.tags.includes('MANDATORY'), session_id: null, verdict: 'not_offered', issues: 0, not_checked: 0, unsupported: 0, failed_step: null, reason: null, before: previous?.flows.find((f) => f.flow_id === flow.id)?.verdict || null };
    if (!e.isOffered(run.domain, flow.id)) { run.flows.push(base); continue; }
    const s = e.createSession(run.domain, flow.id, origin);
    run.live = { flow_id: flow.id, session: s };
    await e.autoRun(s);
    run.live = null;
    const failed = s.steps.find((x) => x.status === 'failed');
    run.flows.push({
      ...base,
      session_id: s.id,
      verdict: e.verdict(s),
      issues: s.steps.reduce((n, x) => n + x.issues.length, 0),
      not_checked: new Set(s.steps.flatMap((x) => x.not_checked)).size,
      unsupported: s.steps.filter((x) => x.status === 'unsupported').length,
      failed_step: failed?.action_id || null,
      reason: failed?.issues[0]?.message || null,
    });
  }
};

const runView = (r) => ({
  ...r,
  live: r.live ? { flow_id: r.live.flow_id, done: r.live.session.steps.filter((x) => x.status !== 'pending').length, total: r.live.session.steps.length } : null,
});

const startRun = async (req) => {
  const domain = String(req.body?.domain || '');
  if (!domains().includes(domain)) throw new WorkbenchError(404, 'Unknown domain');
  if ([...runs.values()].some((r) => !r.finished_at)) throw new WorkbenchError(409, 'A run is already in progress');
  if (!settings.ONDC_ENABLED) throw new WorkbenchError(409, 'ONDC is off on this server. Set ONDC_ENABLED=true in the plugin .env and restart the backend.');
  const origin = originOf(req);
  const run = { domain, started_at: new Date().toISOString(), finished_at: null, total: specs.loadIndex(domain).flows.length, flows: [], live: null, error: null };
  const previous = runs.get(domain);
  runs.set(domain, run);
  runDomain(run, previous, origin)
    .catch((err) => { run.error = err.message; })
    .finally(() => { run.live = null; run.finished_at = new Date().toISOString(); });
  return runView(run);
};

/* ───────────── calls from ONDC's own site ───────────── */

const official = async () => all(
  `SELECT t.transaction_id, t.bap_id, t.domain, t.updated_at AS last_at,
          (SELECT COUNT(*) FROM ondcp_messages m WHERE m.transaction_id = t.transaction_id) AS calls
     FROM ondcp_transactions t
    WHERE t.bap_id IS NOT NULL AND t.bap_id <> ?
    ORDER BY t.updated_at DESC LIMIT 50`, [identity.testBapId()],
);

const officialDetail = async (req) => {
  const id = String(req.params.txnId);
  const txn = await one('SELECT domain FROM ondcp_transactions WHERE transaction_id = ?', [id]);
  const rows = await all('SELECT id, action, direction, http_status, response_ack, payload, created_at FROM ondcp_messages WHERE transaction_id = ? ORDER BY id LIMIT 200', [id]);
  const checkable = txn && specs.listDomains().includes(txn.domain);
  return rows.map(({ payload: raw, ...row }) => {
    const payload = json(raw, null);
    const check = checkable && row.direction === 'BPP' && payload ? require('./rules').checkPayload(txn.domain, row.action, payload) : null;
    return { ...row, payload, check };
  });
};

/* ───────────── test data ───────────── */

const testIds = async () => {
  const bap = identity.testBapId();
  const col = async (sql) => (await all(sql, [bap])).map((r) => r.v);
  return {
    bap,
    orders: await col('SELECT order_id AS v FROM ondcp_orders WHERE bap_id = ?'),
    issues: await col('SELECT issue_id AS v FROM ondcp_issues WHERE bap_id = ?'),
    txns: await col('SELECT transaction_id AS v FROM ondcp_transactions WHERE bap_id = ?'),
  };
};
const testData = async () => {
  const t = await testIds();
  return { orders: t.orders.length, issues: t.issues.length, transactions: t.txns.length };
};

/** Rows of the test buyer only, in the plugin's own tables. */
const deleteTestData = async () => {
  if ([...runs.values()].some((r) => !r.finished_at)) throw new WorkbenchError(409, 'A run is in progress. Wait for it to finish.');
  const t = await testIds();
  if (!t.bap) throw new WorkbenchError(409, 'BPP_SUBSCRIBER_ID is not set.');
  const conn = await pool.getConnection();
  let rows = 0;
  try {
    await conn.beginTransaction();
    const del = async (table, column, values) => {
      for (let i = 0; i < values.length; i += 500) {
        const [r] = await conn.query(`DELETE FROM ${table} WHERE ${column} IN (?)`, [values.slice(i, i + 500)]);
        rows += r.affectedRows;
      }
    };
    await del('ondcp_issue_actions', 'issue_id', t.issues);
    await del('ondcp_settlements', 'order_id', t.orders);
    await del('ondcp_messages', 'transaction_id', t.txns);
    for (const table of ['ondcp_issues', 'ondcp_ratings', 'ondcp_catalog_rejections', 'ondcp_orders', 'ondcp_transactions', 'ondcp_bap_controls']) await del(table, 'bap_id', [t.bap]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return { rows };
};

/* ───────────── routers ───────────── */

const adminRouter = () => {
  const r = express.Router();
  r.use(notInProduction);
  r.get('/', wrap(info));
  r.post('/sessions', wrap(startSession));
  r.get('/sessions/:id', wrap(async (req) => engine().view(sessionOf(req))));
  r.post('/sessions/:id/auto', wrap(auto));
  r.post('/sessions/:id/steps/:index/payload', wrap(buildStep));
  r.post('/sessions/:id/steps/:index/send', wrap(step('runBuyerStep')));
  r.post('/sessions/:id/steps/:index/seller', wrap(step('runSellerStep')));
  r.post('/sessions/:id/steps/:index/skip', wrap(step('skipStep')));
  r.get('/runs', wrap(async () => [...runs.values()].map(runView)));
  r.post('/runs', wrap(startRun));
  r.get('/official', wrap(official));
  r.get('/official/:txnId', wrap(officialDetail));
  r.get('/test-data', wrap(testData));
  r.delete('/test-data', host.auth.requireRole('admin'), wrap(deleteTestData));
  return r;
};

/** Open like any buyer app's address: the session token and transaction id are the check. */
const buyerRouter = () => {
  const r = express.Router();
  r.use(notInProduction);
  r.post('/:token/:action', (req, res) => {
    const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8');
    const ok = engine().receiveCallback(req.params.token, req.params.action, raw, req.body, req.get('authorization'), req.get('x-ondc-search-response') || '');
    res.status(ok ? 200 : 404).json({ message: { ack: { status: ok ? 'ACK' : 'NACK' } } });
  });
  return r;
};

module.exports = { adminRouter, buyerRouter };
