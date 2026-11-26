/**
 * API Logs page API — mounted at /api/ondc-admin/api-logs (staff with the ondc permission).
 *   GET /       messages without their payloads: search, filters, sort, page
 *   GET /:id    one message with its payload
 */
const express = require('express');
const { all, one, json } = require('./db');
const providers = require('./providers');

const CATEGORIES = {
  'Search & Catalogue': ['search', 'on_search', 'catalog_rejection'],
  Order: ['select', 'on_select', 'init', 'on_init', 'confirm', 'on_confirm', 'status', 'on_status', 'cancel', 'on_cancel', 'update', 'on_update'],
  Fulfilment: ['track', 'on_track'],
  'Post-order': ['rating', 'on_rating', 'support', 'on_support', 'get_feedback_categories', 'on_get_feedback_categories',
    'get_feedback_form', 'on_get_feedback_form', 'get_rating_categories', 'on_get_rating_categories'],
  IGM: ['issue', 'on_issue', 'issue_status', 'on_issue_status'],
  RSF: ['settle', 'on_settle', 'report', 'on_report', 'recon', 'on_recon', 'receiver_recon', 'on_receiver_recon'],
};
const CATEGORY_OF = Object.fromEntries(Object.entries(CATEGORIES).flatMap(([c, list]) => list.map((a) => [a, c])));

// Outbound failed = refused, not answered, or an HTTP error. Inbound failed = we refused it.
const KIND = `CASE
  WHEN m.direction = 'BAP' AND m.response_ack = 'NACK' THEN 'refused'
  WHEN m.direction = 'BPP' AND m.response_ack = 'NACK' THEN 'rejected'
  WHEN m.direction = 'BPP' AND m.http_status IS NULL THEN 'undelivered'
  WHEN m.direction = 'BPP' AND m.http_status >= 300 THEN 'http'
  WHEN m.direction = 'BPP' AND m.error_code IS NOT NULL THEN 'answered'
  ELSE NULL END`;
const FAILED = ['refused', 'rejected', 'undelivered', 'http'];
const ERROR_TYPES = {
  refused: 'Refused by us', rejected: 'Rejected by buyer app', undelivered: 'Not delivered', http: 'HTTP error', answered: 'Answered with an error',
};
const PROVIDER = 'COALESCE(m.provider_id, (SELECT o.provider_id FROM ondcp_orders o WHERE o.transaction_id = m.transaction_id LIMIT 1))';
const SORT = {
  time: 'm.id', seller: 'provider', action: 'm.action', transaction: 'm.transaction_id', message: 'm.message_id', direction: 'm.direction',
  status: 'failed', response: 'm.response_ms', error: 'm.error_code',
};

const whole = (v, fallback, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback; };
const like = (v) => `%${v.slice(0, 128).replace(/[\\%_]/g, '\\$&')}%`;

const COLUMNS = `m.id, m.transaction_id, m.message_id, m.action, m.direction, m.http_status, m.response_ack, m.response_error, m.response_ms,
  m.error_code, m.created_at, t.bap_id, ${PROVIDER} AS provider, (${KIND}) AS kind, COALESCE((${KIND}) IN ('${FAILED.join("','")}'), 0) AS failed`;
const FROM = 'ondcp_messages m LEFT JOIN ondcp_transactions t ON t.transaction_id = m.transaction_id';

const sellerNames = async () => {
  if (!providers.isMulti()) return new Map();
  return new Map((await providers.list().catch(() => [])).map((p) => [p.id, p.name || p.id]));
};

/** Not delivered and HTTP failures have no ONDC code of their own. */
const codeOf = (r) => {
  if (r.error_code) return r.error_code;
  if (r.kind === 'http') return `HTTP ${r.http_status}`;
  if (r.kind === 'undelivered') return 'NOT SENT';
  return r.kind === 'rejected' || r.kind === 'refused' ? 'NACK' : null;
};

const shape = (sellers) => {
  const multi = providers.isMulti();
  const single = multi ? null : providers.single().name;
  return (r) => ({
    id: Number(r.id),
    at: r.created_at,
    seller: multi ? (r.provider && (sellers.get(r.provider) || r.provider)) || null : single,
    action: r.action,
    category: CATEGORY_OF[r.action] || 'Other',
    transaction_id: r.transaction_id,
    message_id: r.message_id,
    direction: r.direction === 'BAP' ? 'Inbound' : 'Outbound',
    status: Number(r.failed) ? 'Failed' : 'Success',
    response_ms: r.response_ms === null || r.response_ms === undefined ? null : Number(r.response_ms),
    error_code: codeOf(r),
    error_type: r.kind ? ERROR_TYPES[r.kind] : null,
    error_message: r.response_error || null,
    http_status: r.http_status === null ? null : Number(r.http_status),
    bap_id: r.bap_id || null,
  });
};

const list = async (req) => {
  // a repeated parameter arrives as an array; only plain text counts
  const q = Object.fromEntries(Object.entries(req.query).filter(([, v]) => typeof v === 'string'));
  const where = [];
  const params = [];
  const add = (sql, ...values) => { where.push(sql); params.push(...values); };
  if (q.search && q.search.trim()) {
    const s = like(q.search.trim());
    add('(m.transaction_id LIKE ? OR m.message_id LIKE ? OR m.action LIKE ? OR m.error_code LIKE ? OR t.bap_id LIKE ?)', s, s, s, s, s);
  }
  if (q.action) add('m.action = ?', q.action);
  if (q.direction === 'Inbound' || q.direction === 'Outbound') add('m.direction = ?', q.direction === 'Inbound' ? 'BAP' : 'BPP');
  if (q.status === 'Failed') add(`(${KIND}) IN (?)`, FAILED);
  if (q.status === 'Success') add(`((${KIND}) IS NULL OR (${KIND}) = 'answered')`);
  if (Object.hasOwn(CATEGORIES, q.category || '')) add('m.action IN (?)', CATEGORIES[q.category]);
  if (q.category === 'Other') add('m.action NOT IN (?)', Object.keys(CATEGORY_OF));
  if (Object.hasOwn(ERROR_TYPES, q.error || '')) add(`(${KIND}) = ?`, q.error);
  if (q.seller && providers.isMulti()) add(`${PROVIDER} = ?`, q.seller);
  if (q.since && !Number.isNaN(Date.parse(q.since))) add('m.created_at >= ?', new Date(q.since).toISOString());
  const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = whole(q.limit, 12, 1, 500);
  const offset = whole(q.offset, 0, 0, 1e9);
  const dir = q.dir === 'asc' ? 'ASC' : 'DESC';
  const sort = Object.hasOwn(SORT, q.sort || '') ? SORT[q.sort] : 'm.id';
  const [sellers, totals, rows, actions] = await Promise.all([
    sellerNames(),
    one(`SELECT COUNT(*) AS n FROM ${FROM} ${cond}`, params),
    all(`SELECT ${COLUMNS} FROM ${FROM} ${cond} ORDER BY ${sort} ${dir}${sort === 'm.id' ? '' : ', m.id DESC'} LIMIT ? OFFSET ?`, [...params, limit, offset]),
    all('SELECT DISTINCT action FROM ondcp_messages ORDER BY action'),
  ]);
  return {
    rows: rows.map(shape(sellers)),
    total: Number(totals?.n || 0),
    options: {
      actions: actions.map((a) => a.action),
      categories: [...Object.keys(CATEGORIES), 'Other'],
      errors: Object.entries(ERROR_TYPES).map(([value, label]) => ({ value, label })),
      sellers: [...sellers].map(([value, label]) => ({ value, label })),
    },
  };
};

const detail = async (req) => {
  const row = await one(`SELECT ${COLUMNS}, m.payload FROM ${FROM} WHERE m.id = ?`, [whole(req.params.id, 0, 0, Number.MAX_SAFE_INTEGER)]);
  if (!row) throw Object.assign(new Error('That message is no longer stored'), { status: 404 });
  const payload = json(row.payload, null);
  const out = shape(await sellerNames())(row);
  if (!out.error_message && payload?.error?.message) out.error_message = String(payload.error.message);
  return { ...out, payload };
};

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.logs] ${req.method}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const router = () => {
  const r = express.Router();
  r.get('/', wrap(list));
  r.get('/:id', wrap(detail));
  return r;
};

module.exports = { router, KIND, ERROR_TYPES, sellerNames, whole, like };
