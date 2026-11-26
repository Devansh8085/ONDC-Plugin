/**
 * How much the ONDC network really uses each part of the website, through which switch operation.
 *
 * The connector is wrapped once (connector/index.js): while the code runs for the network (a protocol call, a
 * callback, a push), every operation is counted with the rows it read or wrote. What the console itself reads is
 * not counted. Counts are kept in memory, added to ondcp_switch_usage every few seconds, per hour.
 *
 * Counting never fails an operation: everything here is caught.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { all, pool } = require('./db');

const FLUSH_MS = 5000;
const KEEP_DAYS = 30;
const network = new AsyncLocalStorage();

/** Run `fn`, and everything it starts, as work done for the network. */
const forNetwork = (fn) => network.run(true, fn);

const waiting = new Map();
let timer = null;

const hourOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 13);

/** Add one use. part '' is the operation itself. */
const count = (op, part, { read = 0, written = 0, runs = 1 } = {}) => {
  const key = `${hourOf()}|${op}|${part}`;
  const had = waiting.get(key) || { runs: 0, read: 0, written: 0 };
  waiting.set(key, { runs: had.runs + runs, read: had.read + read, written: had.written + written });
  if (!timer) {
    timer = setTimeout(() => { timer = null; flush().catch((err) => console.warn(`[ondc.usage] not saved: ${err.message}`)); }, FLUSH_MS);
    if (timer.unref) timer.unref();
  }
};

let prunedAt = 0;
const flush = async () => {
  if (waiting.size) {
    const batch = [...waiting.entries()];
    waiting.clear();
    try {
      await pool.query(
        `INSERT INTO ondcp_switch_usage (hour, op, part, runs, rows_read, rows_written) VALUES ?
         ON DUPLICATE KEY UPDATE runs = runs + VALUES(runs), rows_read = rows_read + VALUES(rows_read), rows_written = rows_written + VALUES(rows_written)`,
        [batch.map(([key, v]) => [...key.split('|'), v.runs, v.read, v.written])],
      );
    } catch (err) {
      // the table is not there yet, or the database is away: keep the counts for the next try, but not for ever
      if (waiting.size < 2000) {
        for (const [key, v] of batch) {
          const had = waiting.get(key) || { runs: 0, read: 0, written: 0 };
          waiting.set(key, { runs: had.runs + v.runs, read: had.read + v.read, written: had.written + v.written });
        }
      }
      throw err;
    }
  }
  if (Date.now() - prunedAt > 3600000) {
    prunedAt = Date.now();
    await pool.query('DELETE FROM ondcp_switch_usage WHERE hour < ?', [hourOf(Date.now() - KEEP_DAYS * 86400000)]);
  }
};

/* ───────────── what each operation touches ───────────── */

const size = (list) => (Array.isArray(list) ? list.length : list ? 1 : 0);
const distinct = (list, field) => new Set((list || []).map((x) => x[field]).filter((x) => x !== null && x !== undefined)).size;

/** method → [switch operation, (result, args, connector) → { part: { read, written } }] */
const TOUCHES = {
  listCatalog: ['catalog', (r) => ({
    products: { read: size(r.products) }, variants: { read: size(r.variants) }, stock: { read: size(r.variants) }, images: { read: size(r.images) }, categories: { read: distinct(r.products, 'category_id') },
  })],
  quoteVariants: ['quote', (r) => ({ variants: { read: size(r) }, stock: { read: size(r) }, products: { read: distinct(r, 'product_id') } })],
  undeliverable: ['quote', (r, [ids], c) => (c.mapping && c.mapping.products.serviceable ? { products: { read: size(ids) } } : {})],
  listProviders: ['catalog', (r, a, c) => (c.hasProviders ? { sellers: { read: size(r) } } : {})],
  createOrder: ['order', (r) => {
    if (!r || !r.created) return { orders: { read: 1 } };
    const w = r.wrote || {};
    return {
      orders: { written: 1 }, orderLines: { written: w.lines || 0 }, stock: { written: w.stock || 0 }, ledger: { written: w.ledger || 0 }, statusHistory: { written: w.history || 0 },
      variants: { read: w.variants || 0 }, products: { read: w.products || 0 },
    };
  }],
  getOrder: ['status', (r) => ({ orders: { read: size(r) } })],
  getOrderBrief: ['status', (r) => ({ orders: { read: size(r) } })],
  setOrderStatus: ['status', () => ({ orders: { written: 1 } })],
  addStatusHistory: ['status', () => ({ statusHistory: { written: 1 } })],
  productBySku: ['status', (r) => ({ products: { read: size(r) } })],
  productById: ['status', (r) => ({ products: { read: size(r) } })],
  restockOrder: ['restock', (r) => ({ stock: { written: r?.stock ?? 1 }, ledger: { written: r?.ledger || 0 } })],
  releaseReserved: ['restock', (r) => (r && r.stock ? { stock: { written: r.stock }, ledger: { written: r.ledger || 0 } } : null)],
  getShipment: ['tracking', (r) => ({ shipments: { read: size(r) } })],
  getShipmentEvents: ['tracking', (r) => (size(r) ? { shipments: { read: size(r) } } : null)],
};

// reads made on the way of an operation: their rows count, but they are not a run of it
const HELPERS = new Set(['listProviders', 'undeliverable', 'getOrderBrief', 'productBySku', 'productById']);

/** The same connector, counting what the network uses. */
const wrap = (connector) => {
  const out = { ...connector };
  for (const [method, [op, touched]] of Object.entries(TOUCHES)) {
    if (typeof connector[method] !== 'function') continue;
    out[method] = async (...args) => {
      const result = await connector[method](...args);
      if (network.getStore()) {
        try {
          const parts = touched(result, args, connector);
          if (parts) {
            if (!HELPERS.has(method)) count(op, '');
            for (const [part, v] of Object.entries(parts)) if (v.read || v.written) count(op, part, v);
          }
        } catch (err) {
          console.warn(`[ondc.usage] ${method} not counted: ${err.message}`);
        }
      }
      return result;
    };
  }
  return out;
};

/** { since, rows: [{ op, part, day: {runs, read, written}, week: {…} }] } */
const report = async () => {
  await flush().catch(() => {});
  const day = hourOf(Date.now() - 86400000);
  const [rows, first] = await Promise.all([
    all(`SELECT op, part, SUM(runs) AS runs, SUM(rows_read) AS r, SUM(rows_written) AS w,
           SUM(IF(hour >= ?, runs, 0)) AS runs1, SUM(IF(hour >= ?, rows_read, 0)) AS r1, SUM(IF(hour >= ?, rows_written, 0)) AS w1
         FROM ondcp_switch_usage WHERE hour >= ? GROUP BY op, part`, [day, day, day, hourOf(Date.now() - 7 * 86400000)]),
    all('SELECT MIN(hour) AS h FROM ondcp_switch_usage'),
  ]);
  return {
    since: first[0] && first[0].h ? `${first[0].h}:00:00.000Z` : null,
    rows: rows.map((x) => ({
      op: x.op, part: x.part, week: { runs: Number(x.runs), read: Number(x.r), written: Number(x.w) }, day: { runs: Number(x.runs1), read: Number(x.r1), written: Number(x.w1) },
    })),
  };
};

module.exports = { forNetwork, wrap, report, flush, count };
