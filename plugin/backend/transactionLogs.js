/**
 * Transaction Logs page API — mounted at /api/ondc-admin/txn-logs (staff with the ondc permission).
 *   GET  /          transactions and how far each one got, with totals for the whole filtered set
 *   GET  /:id       the messages of one transaction, without their payloads
 *   POST /delete    { ids } | { filter } | { all: true }
 *
 * A transaction that became an order is never deleted here: its messages are the record of what was agreed.
 */
const express = require('express');
const { pool, all, one } = require('./db');
const providers = require('./providers');
const { KIND, ERROR_TYPES, sellerNames, whole, like } = require('./apiLogs');

const STAGES = ['search', 'select', 'init', 'confirm', 'status', 'track'];
const CHUNK = 500;

// ok: our answer arrived and carried no error; tried: we answered at all
const stageColumns = STAGES.map((s) => `
    MAX(m.direction = 'BPP' AND m.action = 'on_${s}' AND (${KIND}) IS NULL) AS ok_${s},
    MAX(m.direction = 'BPP' AND m.action = 'on_${s}') AS tried_${s}`).join(',');

const FROM = `ondcp_transactions t
  LEFT JOIN (SELECT m.transaction_id, COUNT(*) AS messages, SUM((${KIND}) IS NOT NULL) AS errors, MAX(m.created_at) AS last_at,
      MAX(m.provider_id) AS provider_id,${stageColumns}
    FROM ondcp_messages m GROUP BY m.transaction_id) a ON a.transaction_id = t.transaction_id
  LEFT JOIN (SELECT o.transaction_id, MAX(o.order_id) AS order_id, MAX(o.provider_id) AS provider_id, SUM(o.total_paise) AS total_paise
    FROM ondcp_orders o GROUP BY o.transaction_id) ord ON ord.transaction_id = t.transaction_id`;
const PROVIDER = 'COALESCE(ord.provider_id, a.provider_id)';
const UPDATED = 'COALESCE(a.last_at, t.updated_at)';
const CONFIRMED = '(COALESCE(a.ok_confirm, 0) = 1 OR ord.order_id IS NOT NULL)';
const ERRORS = 'COALESCE(a.errors, 0)';
const SORT = { updated: UPDATED, transaction: 't.transaction_id', seller: PROVIDER, buyer: 't.bap_id', amount: 'ord.total_paise', messages: 'a.messages', errors: ERRORS };

const fail = (status, message) => Object.assign(new Error(message), { status });

/** { cond, params, filtered } from plain-text filters; anything else is ignored. */
const filtersOf = (src) => {
  const q = Object.fromEntries(Object.entries(src || {}).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, v.trim()]));
  const where = [];
  const params = [];
  const add = (sql, ...values) => { where.push(sql); params.push(...values); };
  if (q.search) { const s = like(q.search); add('(t.transaction_id LIKE ? OR t.bap_id LIKE ? OR ord.order_id LIKE ?)', s, s, s); }
  for (const s of (q.stages || '').split(',')) if (STAGES.includes(s)) add(`a.ok_${s} = 1`);
  if (q.result === 'confirmed') add(CONFIRMED);
  if (q.result === 'open') add(`NOT ${CONFIRMED}`);
  if (q.result === 'errors') add(`${ERRORS} > 0`);
  if (q.domain) add('t.domain = ?', q.domain);
  if (q.bap) add('t.bap_id = ?', q.bap);
  if (q.seller && providers.isMulti()) add(`${PROVIDER} = ?`, q.seller);
  if (q.since && !Number.isNaN(Date.parse(q.since))) add(`${UPDATED} >= ?`, new Date(q.since).toISOString());
  return { cond: where.length ? `WHERE ${where.join(' AND ')}` : '', params, filtered: where.length > 0 };
};

const list = async (req) => {
  const { cond, params } = filtersOf(req.query);
  const limit = whole(req.query.limit, 12, 1, 500);
  const offset = whole(req.query.offset, 0, 0, 1e9);
  const sort = Object.hasOwn(SORT, String(req.query.sort)) ? SORT[req.query.sort] : UPDATED;
  const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
  const [sellers, totals, rows, domains, baps] = await Promise.all([
    sellerNames(),
    one(`SELECT COUNT(*) AS n, SUM(${CONFIRMED}) AS confirmed, SUM(${ERRORS} > 0) AS errors FROM ${FROM} ${cond}`, params),
    all(`SELECT t.transaction_id, t.bap_id, t.domain, ${PROVIDER} AS provider, ${UPDATED} AS updated_at, t.created_at, a.messages, ${ERRORS} AS errors,
           ord.order_id, ord.total_paise, ${STAGES.map((s) => `a.ok_${s}, a.tried_${s}`).join(', ')}
         FROM ${FROM} ${cond} ORDER BY ${sort} ${dir}, t.transaction_id LIMIT ? OFFSET ?`, [...params, limit, offset]),
    all('SELECT DISTINCT domain AS v FROM ondcp_transactions WHERE domain IS NOT NULL ORDER BY domain'),
    all('SELECT DISTINCT bap_id AS v FROM ondcp_transactions WHERE bap_id IS NOT NULL ORDER BY bap_id'),
  ]);
  const multi = providers.isMulti();
  const single = multi ? null : providers.single().name;
  return {
    rows: rows.map((r) => ({
      id: r.transaction_id,
      seller: multi ? (r.provider && (sellers.get(r.provider) || r.provider)) || null : single,
      bap_id: r.bap_id || null,
      domain: r.domain || null,
      stages: Object.fromEntries(STAGES.map((s) => [s, Number(r[`ok_${s}`]) ? 'yes' : Number(r[`tried_${s}`]) ? 'failed' : 'no'])),
      order_id: r.order_id || null,
      amount_paise: r.total_paise === null || r.total_paise === undefined ? null : Number(r.total_paise),
      messages: Number(r.messages || 0),
      errors: Number(r.errors || 0),
      updated_at: r.updated_at,
      created_at: r.created_at,
    })),
    total: Number(totals?.n || 0),
    confirmed: Number(totals?.confirmed || 0),
    with_errors: Number(totals?.errors || 0),
    options: {
      domains: domains.map((d) => d.v),
      baps: baps.map((b) => b.v),
      sellers: [...sellers].map(([value, label]) => ({ value, label })),
    },
  };
};

const detail = async (req) => {
  const id = String(req.params.id);
  const txn = await one('SELECT transaction_id, bap_id, domain, city, created_at FROM ondcp_transactions WHERE transaction_id = ?', [id]);
  if (!txn) throw fail(404, 'That transaction is no longer stored');
  const rows = await all(
    `SELECT m.id, m.action, m.direction, m.http_status, m.response_ack, m.response_error, m.response_ms, m.error_code, m.created_at, (${KIND}) AS kind
       FROM ondcp_messages m WHERE m.transaction_id = ? ORDER BY m.id LIMIT 500`, [id],
  );
  const order = await one('SELECT order_id, total_paise, state, fulfillment_state FROM ondcp_orders WHERE transaction_id = ? LIMIT 1', [id]);
  return {
    id,
    bap_id: txn.bap_id || null,
    domain: txn.domain || null,
    city: txn.city || null,
    created_at: txn.created_at,
    order: order ? { id: order.order_id, state: order.fulfillment_state || order.state || null, total_paise: Number(order.total_paise || 0) } : null,
    events: rows.map((r) => ({
      id: Number(r.id),
      action: r.action,
      direction: r.direction === 'BAP' ? 'Inbound' : 'Outbound',
      failed: Boolean(r.kind) && r.kind !== 'answered',
      ack: r.response_ack || null,
      http_status: r.http_status === null ? null : Number(r.http_status),
      response_ms: r.response_ms === null ? null : Number(r.response_ms),
      error_code: r.error_code || null,
      error_type: r.kind ? ERROR_TYPES[r.kind] : null,
      error_message: r.response_error || null,
      at: r.created_at,
    })),
  };
};

const remove = async (req) => {
  const body = req.body || {};
  let ids;
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 500 || body.ids.some((i) => typeof i !== 'string' || !i)) throw fail(422, 'ids must be a list of 1 to 500 transaction ids');
    ids = [...new Set(body.ids)];
  } else {
    const f = filtersOf(body.filter && typeof body.filter === 'object' ? body.filter : {});
    if (!f.filtered && body.all !== true) throw fail(422, 'Choose a filter, or say that everything should go');
    ids = (await all(`SELECT t.transaction_id AS id FROM ${FROM} ${f.cond}`, f.params)).map((r) => r.id);
  }
  const out = { deleted: 0, deleted_messages: 0, kept: 0 };
  if (!ids.length) return out;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // one IN () with tens of thousands of ids exceeds max_allowed_packet
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const [ordered] = await conn.query('SELECT DISTINCT transaction_id AS id FROM ondcp_orders WHERE transaction_id IN (?) FOR UPDATE', [part]);
      const keep = new Set(ordered.map((r) => r.id));
      const go = part.filter((id) => !keep.has(id));
      out.kept += part.length - go.length;
      if (!go.length) continue;
      const [m] = await conn.query('DELETE FROM ondcp_messages WHERE transaction_id IN (?)', [go]);
      const [t] = await conn.query('DELETE FROM ondcp_transactions WHERE transaction_id IN (?)', [go]);
      out.deleted_messages += Number(m.affectedRows || 0);
      out.deleted += Number(t.affectedRows || 0);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  console.log(`[ondc.txns] ${out.deleted} transaction(s) and ${out.deleted_messages} message(s) deleted by user ${req.user?.id ?? '?'}; ${out.kept} kept (they have an order)`);
  return out;
};

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.txns] ${req.method}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const router = () => {
  const r = express.Router();
  r.get('/', wrap(list));
  r.get('/:id', wrap(detail));
  r.post('/delete', wrap(remove));
  return r;
};

module.exports = { router };
