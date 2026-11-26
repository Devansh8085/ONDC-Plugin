/**
 * Buyer app analytics — mounted at /api/ondc-admin/buyer-analytics (staff with the ondc permission). Read-only.
 *   GET /          every buyer app over a period: its funnel (search → cart → checkout → order), sales, cancellations,
 *                  errors and speed, with totals and the orders per day
 *   GET /:bapId    one buyer app: funnel, orders per day, top products ordered, products left in the cart, cities,
 *                  cancellation reasons and error types
 *
 * Query: days (1–365, default 30; 0 = all time), domain, city, tests=1 to count the Workbench's test buyer too.
 * A step counts a transaction once, however many times the buyer app sent it. Sales leave out cancelled orders.
 * Conversion is carts that became orders: searches come through the gateway to every seller, so they show reach, not intent.
 */
const express = require('express');
const { all, json } = require('./db');
const { KIND, ERROR_TYPES, whole } = require('./apiLogs');
const { isTestBap } = require('./workbench/identity');

const FAILED = `COALESCE((${KIND}) IN ('refused','rejected','undelivered','http'), 0)`;
const STEPS = [['search', 'Searched'], ['select', 'Added to cart'], ['init', 'Checkout'], ['confirm', 'Ordered']];
const MAX_PAYLOADS = 3000;

const fail = (status, message) => Object.assign(new Error(message), { status });

/** The period and filters, as SQL on ondcp_transactions t. */
const scope = (q) => {
  const days = q.days === undefined ? 30 : whole(q.days, 30, 0, 365);
  const since = days ? new Date(Date.now() - days * 86400000).toISOString() : null;
  const where = ['t.bap_id IS NOT NULL'];
  const params = [];
  if (since) { where.push('t.created_at >= ?'); params.push(since); }
  if (typeof q.domain === 'string' && q.domain.trim()) { where.push('t.domain = ?'); params.push(q.domain.trim()); }
  if (typeof q.city === 'string' && q.city.trim()) { where.push('t.city = ?'); params.push(q.city.trim()); }
  return { days, since, where, params, tests: q.tests === '1' };
};

const keepApp = (s) => (id) => s.tests || !isTestBap(id);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

/** Per buyer app: steps reached (by the buyer app's own requests), orders and sales, errors, speed. */
const perApp = async (s, extraWhere = '', extraParams = []) => {
  const cond = `WHERE ${[...s.where, ...(extraWhere ? [extraWhere] : [])].join(' AND ')}`;
  const params = [...s.params, ...extraParams];
  const [steps, msgs, orders] = await Promise.all([
    all(`SELECT t.bap_id, ${STEPS.map(([a]) => `COUNT(DISTINCT CASE WHEN m.action = '${a}' AND m.direction = 'BAP' THEN m.transaction_id END) AS step_${a}`).join(', ')},
           COUNT(DISTINCT t.transaction_id) AS transactions, MAX(m.created_at) AS last_at
         FROM ondcp_transactions t JOIN ondcp_messages m ON m.transaction_id = t.transaction_id ${cond} GROUP BY t.bap_id`, params),
    all(`SELECT t.bap_id, COUNT(*) AS n, SUM(${FAILED}) AS failed, AVG(CASE WHEN m.direction = 'BPP' THEN m.response_ms END) AS ms
         FROM ondcp_transactions t JOIN ondcp_messages m ON m.transaction_id = t.transaction_id ${cond} GROUP BY t.bap_id`, params),
    all(`SELECT t.bap_id, COUNT(*) AS orders, SUM(o.state = 'Cancelled') AS cancelled, SUM(o.state = 'Completed') AS completed,
           SUM(CASE WHEN o.state <> 'Cancelled' THEN o.total_paise ELSE 0 END) AS sales
         FROM ondcp_transactions t JOIN ondcp_orders o ON o.transaction_id = t.transaction_id ${cond} GROUP BY t.bap_id`, params),
  ]);
  const by = (list) => new Map(list.map((r) => [r.bap_id, r]));
  const m = by(msgs);
  const o = by(orders);
  return steps.filter((r) => keepApp(s)(r.bap_id)).map((r) => {
    const mm = m.get(r.bap_id) || {};
    const oo = o.get(r.bap_id) || {};
    const ordersN = Number(oo.orders || 0);
    const kept = ordersN - Number(oo.cancelled || 0);
    const sales = Number(oo.sales || 0);
    return {
      bap_id: r.bap_id,
      test: isTestBap(r.bap_id),
      transactions: Number(r.transactions || 0),
      steps: Object.fromEntries(STEPS.map(([a]) => [a, Number(r[`step_${a}`] || 0)])),
      orders: ordersN,
      cancelled: Number(oo.cancelled || 0),
      completed: Number(oo.completed || 0),
      sales_paise: sales,
      average_paise: kept > 0 ? Math.round(sales / kept) : null,
      // carts that became orders (searches are broadcast by the gateway to every seller, so they are not intent)
      conversion: pct(Math.min(Number(r.step_confirm || 0), Number(r.step_select || 0)), Number(r.step_select || 0)),
      cancel_rate: pct(Number(oo.cancelled || 0), ordersN),
      messages: Number(mm.n || 0),
      error_rate: pct(Number(mm.failed || 0), Number(mm.n || 0)),
      response_ms: mm.ms === null || mm.ms === undefined ? null : Math.round(Number(mm.ms)),
      last_at: r.last_at || null,
    };
  });
};

/** Orders and sales per day (UTC dates), every day of the period present. */
const perDay = async (s, extraWhere = '', extraParams = []) => {
  const cond = `WHERE ${[...s.where, ...(extraWhere ? [extraWhere] : [])].join(' AND ')}`;
  const rows = await all(`SELECT t.bap_id, LEFT(o.created_at, 10) AS d, COUNT(*) AS orders, SUM(CASE WHEN o.state <> 'Cancelled' THEN o.total_paise ELSE 0 END) AS sales
       FROM ondcp_transactions t JOIN ondcp_orders o ON o.transaction_id = t.transaction_id ${cond} GROUP BY t.bap_id, LEFT(o.created_at, 10)`, [...s.params, ...extraParams]);
  const map = new Map();
  rows.filter((r) => keepApp(s)(r.bap_id)).forEach((r) => {
    const had = map.get(r.d) || { orders: 0, sales_paise: 0 };
    map.set(r.d, { orders: had.orders + Number(r.orders), sales_paise: had.sales_paise + Number(r.sales || 0) });
  });
  const days = s.days || (map.size ? Math.min(365, Math.max(14, Math.ceil((Date.now() - Date.parse(`${[...map.keys()].sort()[0]}T00:00:00Z`)) / 86400000) + 1)) : 30);
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    out.push({ day: d, ...(map.get(d) || { orders: 0, sales_paise: 0 }) });
  }
  return out;
};

const list = async (req) => {
  const s = scope(req.query);
  const [apps, days, controls, domains, cities] = await Promise.all([
    perApp(s),
    perDay(s),
    all('SELECT bap_id, is_blocked FROM ondcp_bap_controls'),
    all('SELECT DISTINCT domain AS v FROM ondcp_transactions WHERE domain IS NOT NULL ORDER BY domain'),
    all("SELECT DISTINCT city AS v FROM ondcp_transactions WHERE city IS NOT NULL AND city <> '*' ORDER BY city"),
  ]);
  const blocked = new Set(controls.filter((c) => Number(c.is_blocked)).map((c) => c.bap_id));
  const rows = apps.map((a) => ({ ...a, blocked: blocked.has(a.bap_id) })).sort((a, b) => b.sales_paise - a.sales_paise || b.transactions - a.transactions);
  const sum = (k) => rows.reduce((t, r) => t + (typeof k === 'function' ? k(r) : r[k]), 0);
  const searches = sum((r) => r.steps.search);
  const ordersN = sum('orders');
  return {
    period: { days: s.days, since: s.since },
    totals: {
      apps: rows.length,
      searches,
      carts: sum((r) => r.steps.select),
      orders: ordersN,
      cancelled: sum('cancelled'),
      sales_paise: sum('sales_paise'),
      conversion: pct(sum((r) => Math.min(r.steps.confirm, r.steps.select)), sum((r) => r.steps.select)),
    },
    days,
    rows,
    options: { domains: domains.map((d) => d.v), cities: cities.map((c) => c.v) },
  };
};

/** Item ids and titles from a quote breakup. */
const titlesFrom = (quote, into) => {
  for (const b of (quote && quote.breakup) || []) {
    const id = b['@ondc/org/item_id'];
    if (id && b['@ondc/org/title_type'] === 'item' && b.title && !into.has(id)) into.set(id, String(b.title).trim());
  }
};

const detail = async (req) => {
  const bapId = String(req.params.bapId || '');
  if (!bapId || bapId.length > 128) throw fail(404, 'Unknown buyer app');
  const s = scope(req.query);
  s.tests = true; // asked for by name
  const one = ['t.bap_id = ?', [bapId]];
  const cond = `WHERE ${[...s.where, one[0]].join(' AND ')}`;
  const params = [...s.params, bapId];
  const [apps, days, orders, carts, cities, errors] = await Promise.all([
    perApp(s, ...one),
    perDay(s, ...one),
    all(`SELECT o.transaction_id, o.state, o.items, o.quote, o.cancellation_reason, o.cancellation_reason_id, o.total_paise
         FROM ondcp_transactions t JOIN ondcp_orders o ON o.transaction_id = t.transaction_id ${cond}`, params),
    // what was put in the cart, and the answer that named the items
    all(`SELECT m.transaction_id, m.action, m.payload FROM ondcp_transactions t JOIN ondcp_messages m ON m.transaction_id = t.transaction_id
         ${cond} AND ((m.action = 'select' AND m.direction = 'BAP') OR (m.action = 'on_select' AND m.direction = 'BPP')) ORDER BY m.id DESC LIMIT ${MAX_PAYLOADS}`, params),
    all(`SELECT COALESCE(NULLIF(t.city, ''), '—') AS city, COUNT(*) AS n FROM ondcp_transactions t ${cond} GROUP BY 1 ORDER BY n DESC LIMIT 12`, params),
    all(`SELECT (${KIND}) AS kind, m.error_code AS code, COUNT(*) AS n FROM ondcp_transactions t JOIN ondcp_messages m ON m.transaction_id = t.transaction_id
         ${cond} AND (${KIND}) IS NOT NULL GROUP BY 1, 2 ORDER BY n DESC LIMIT 12`, params),
  ]);
  const app = apps[0];
  if (!app) return { bap_id: bapId, empty: true, period: { days: s.days, since: s.since }, days };

  // products ordered (cancelled ones apart), and the titles they were sold under
  const titles = new Map();
  const ordered = new Map();
  const orderedTx = new Set();
  const reasons = new Map();
  for (const o of orders) {
    const quote = json(o.quote, {});
    titlesFrom(quote, titles);
    orderedTx.add(o.transaction_id);
    if (o.state === 'Cancelled') {
      const r = o.cancellation_reason || (o.cancellation_reason_id ? `Reason ${o.cancellation_reason_id}` : 'No reason given');
      reasons.set(r, (reasons.get(r) || 0) + 1);
      continue;
    }
    const prices = new Map(((quote && quote.breakup) || []).filter((b) => b['@ondc/org/title_type'] === 'item').map((b) => [b['@ondc/org/item_id'], Math.round(Number(b.price?.value || 0) * 100)]));
    for (const it of json(o.items, []) || []) {
      const had = ordered.get(it.id) || { qty: 0, sales_paise: 0, orders: 0 };
      ordered.set(it.id, { qty: had.qty + Number(it.quantity?.count || 0), sales_paise: had.sales_paise + (prices.get(it.id) || 0), orders: had.orders + 1 });
    }
  }
  // products put in the cart in a transaction that never became an order
  const left = new Map();
  for (const m of carts) {
    const p = json(m.payload, {});
    if (m.action === 'on_select') { titlesFrom(p?.message?.order?.quote, titles); continue; }
    if (orderedTx.has(m.transaction_id)) continue;
    for (const it of p?.message?.order?.items || []) {
      const had = left.get(it.id) || { carts: new Set(), qty: 0 };
      had.carts.add(m.transaction_id);
      had.qty += Number(it.quantity?.count || 0);
      left.set(it.id, had);
    }
  }
  const named = (id) => titles.get(id) || id;
  const funnel = STEPS.map(([a, label]) => ({ step: a, label, transactions: app.steps[a] }));
  return {
    bap_id: bapId,
    period: { days: s.days, since: s.since },
    app,
    funnel,
    days,
    products: [...ordered.entries()].map(([id, v]) => ({ id, title: named(id), ...v })).sort((a, b) => b.sales_paise - a.sales_paise || b.qty - a.qty).slice(0, 10),
    left_in_cart: [...left.entries()].map(([id, v]) => ({ id, title: named(id), carts: v.carts.size, qty: v.qty })).sort((a, b) => b.carts - a.carts).slice(0, 10),
    cities: cities.map((c) => ({ city: c.city === '*' ? 'All cities (*)' : c.city, transactions: Number(c.n) })),
    cancellations: [...reasons.entries()].map(([reason, n]) => ({ reason, orders: n })).sort((a, b) => b.orders - a.orders),
    errors: errors.map((e) => ({ type: ERROR_TYPES[e.kind] || e.kind, code: e.code || null, messages: Number(e.n) })),
    payloads_read: carts.length,
    payloads_capped: carts.length >= MAX_PAYLOADS,
  };
};

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.buyers] ${req.method}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const router = express.Router();
router.get('/', wrap(list));
router.get('/:bapId', wrap(detail));

module.exports = { router, list, detail };
