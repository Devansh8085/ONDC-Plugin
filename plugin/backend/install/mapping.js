/**
 * Mapping Studio service: everything both setup wizards (node ONDC/setup.js and the admin one) do with
 * ondc.mapping.json. Shared, so both screens behave the same.
 *
 *   state()            the active connector, the saved mapping (or the example), the site's tables
 *   check(mapping)     validation against the live schema
 *   preview(mapping)   real products through the mapping → canonical rows + ONDC items
 *   dryRun(mapping)    a test order written through the mapping and rolled back, with the SQL it ran
 *   draft(opts)        MetaConsole AI drafts a mapping from table structure only
 *   save(mapping)      validates, writes the file, switches the running plugin to it
 *   remove()           deletes the file: back to the native connector
 */
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const connectorIndex = require('../connector');
const { create, loadSchema } = require('../connector/mapping');
const { validate, preview, CANONICAL, ORDER_STATUSES } = require('../connector/validate');
const canonical = require('../connector/canonical');

const EXAMPLE_FILE = path.join(__dirname, '..', 'connector', 'mapping.example.json');
const example = () => JSON.parse(fs.readFileSync(EXAMPLE_FILE, 'utf8'));

const readSaved = () => {
  if (!fs.existsSync(connectorIndex.MAPPING_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(connectorIndex.MAPPING_FILE, 'utf8'));
  } catch (err) {
    return { __invalid: err.message };
  }
};

/** The site's own tables (not ondc_* / plugin_*), names and types only. */
const siteTables = async () => {
  const s = await loadSchema(pool);
  return [...s.entries()]
    .filter(([t]) => !/^(ondc_|plugin_)/.test(t))
    .map(([t, cols]) => ({
      table: t,
      columns: [...cols.entries()].map(([c, i]) => ({
        name: c, type: i.type, column_type: /^enum/i.test(i.columnType) ? i.columnType : undefined, nullable: i.nullable, has_default: i.hasDefault, auto_increment: /auto_increment/i.test(i.extra), key: i.key
      }))
    }));
};

const state = async () => {
  const saved = readSaved();
  // does the site already fit the standard layout? then no mapping is needed at all
  // eslint-disable-next-line global-require
  const schema = await require('./checks').checkSchema();
  return {
    active: connectorIndex.getConnector().name,
    native: { ready: schema.connector === 'native' && schema.totals.blocking === 0, blocking: schema.totals.blocking },
    ai: require('./metaconsole').getAiStatus(), // eslint-disable-line global-require
    saved: Boolean(saved),
    invalid_file: saved && saved.__invalid ? saved.__invalid : null,
    mapping: saved && !saved.__invalid ? saved : null,
    example: example(),
    tables: await siteTables(),
    spec: { canonical: CANONICAL, statuses: ORDER_STATUSES }
  };
};

const check = (mapping) => validate(mapping, { pool });

const previewMapping = async (mapping, limit = 5) => {
  const v = await check(mapping);
  if (!v.ok) return { validation: v, products: [], items: [] };
  return { validation: v, ...(await preview(mapping, { limit, pool })) };
};

/**
 * Write a test order through the mapping inside a transaction that is always rolled back:
 * commit is swapped for rollback on the connection the connector uses. Every statement is recorded.
 * (An AUTO_INCREMENT value may be used up; nothing else remains.)
 */
const dryRun = async (mapping) => {
  const v = await check(mapping);
  if (!v.ok) return { ok: false, validation: v, statements: [] };
  const statements = [];
  const wrapConn = (conn) => new Proxy(conn, {
    get(target, prop) {
      if (prop === 'commit') return () => target.rollback();
      if (prop === 'query') {
        return (sql, params) => {
          if (!/GET_LOCK|RELEASE_LOCK/.test(sql)) statements.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params: params || [] });
          return target.query(sql, params);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const trialPool = {
    query: (...args) => pool.query(...args),
    getConnection: async () => wrapConn(await pool.getConnection())
  };
  const connector = create(mapping, { pool: trialPool });
  const { variants } = await connector.listCatalog({});
  const variant = variants.find((r) => r.is_active && r.stock > 0);
  if (!variant) return { ok: false, validation: v, error: 'No ONDC-enabled product with stock to try an order with.', statements };
  const price = Math.round(Number(variant.final_price || 0) * 100);
  try {
    const result = await connector.createOrder({
      channel: 'ondc_isn',
      channelOrderId: `DRYRUN-${Date.now()}`,
      paymentGateway: 'ondc_bap_collected',
      paymentStatus: 'paid',
      candidateSkus: canonical.candidateSkus([variant.sku]),
      buildLines: (bySku) => {
        const hit = canonical.resolveItem(bySku, variant.sku);
        if (!hit) throw new Error(`item ${variant.sku} does not resolve through the mapping`);
        return [{ variant: hit.variant, quantity: 1, unitPaise: price, linePaise: price, taxPaise: 0, taxRate: Number(hit.variant.tax_rate_percent) || 0 }];
      },
      totals: { subtotalPaise: price, taxPaise: 0, shippingPaise: 0, discountPaise: 0, totalPaise: price },
      customer: { name: 'Dry run', email: '', phone: '9999999999' },
      shippingAddress: { name: 'Dry run', city: 'Test', pincode: '000000' },
      billingAddress: { name: 'Dry run' },
      saleNote: (n) => `dry run ${n}`,
      historyComment: 'Mapping dry run (rolled back)'
    });
    return { ok: true, validation: v, item: variant.sku, skipped: result.skipped || [], statements, rolled_back: true };
  } catch (err) {
    return { ok: false, validation: v, error: err.message, statements, rolled_back: true };
  }
};

const draft = async ({ provider, apiKey, model, notes }) => {
  // eslint-disable-next-line global-require
  const metaconsole = require('./metaconsole');
  const tables = (await siteTables()).map((t) => ({
    table: t.table,
    columns: t.columns.map((c) => `${c.name} ${c.column_type || c.type}${c.nullable ? ' NULL' : ' NOT NULL'}${c.has_default ? ' DEFAULT' : ''}${c.auto_increment ? ' AUTO_INCREMENT' : ''}${c.key === 'PRI' ? ' PRIMARY' : ''}`)
  }));
  return metaconsole.draftMapping({
    provider, apiKey, model, notes, tables, example: example(),
    spec: { canonical: CANONICAL, statuses: ORDER_STATUSES },
    validate: check
  });
};

/** Validate, then write the file and switch the running plugin to it. A mapping with errors is refused. */
const save = async (mapping) => {
  const v = await check(mapping);
  if (!v.ok) return { saved: false, validation: v };
  fs.writeFileSync(connectorIndex.MAPPING_FILE, `${JSON.stringify(mapping, null, 2)}\n`);
  connectorIndex.resetConnector();
  return { saved: true, validation: v, active: connectorIndex.getConnector().name };
};

const remove = () => {
  if (fs.existsSync(connectorIndex.MAPPING_FILE)) fs.unlinkSync(connectorIndex.MAPPING_FILE);
  connectorIndex.resetConnector();
  return { removed: true, active: connectorIndex.getConnector().name };
};

module.exports = { state, check, preview: previewMapping, dryRun, draft, save, remove, siteTables };
