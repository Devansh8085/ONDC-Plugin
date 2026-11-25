/**
 * Providers page API — mounted at /api/ondc-admin/providers (staff with the ondc permission).
 *   GET  /               the sellers, their products and what is missing
 *   POST /active         { keys, active }
 *   GET  /setup          the saved "providers" section, and one suggested from the tables   (admin)
 *   POST /setup/preview  { providers } → errors and the sellers it would give               (admin)
 *   POST /setup          { providers | null } → saved into ondc.mapping.json                (admin)
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const host = require('./host');
const { pool, all } = require('./db');
const connectorIndex = require('./connector');
const { create, loadSchema } = require('./connector/mapping');
const providers = require('./providers');

const fail = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.providers] ${req.method} ${req.path}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const listAll = async () => {
  const catalog = require('./catalog');
  const multi = providers.isMulti();
  const [sellers, products, orderRows] = await Promise.all([
    providers.list(),
    catalog.loadCatalogProducts({ includeDisabled: true }),
    all('SELECT provider_id, COUNT(*) AS n FROM ondc_orders WHERE provider_id IS NOT NULL GROUP BY provider_id'),
  ]);
  const orders = new Map(orderRows.map((r) => [r.provider_id, Number(r.n)]));
  const tally = new Map();
  for (const p of products) {
    const key = multi ? p.provider && p.provider.key : providers.SINGLE_ID;
    if (!key) continue;
    const t = tally.get(key) || { products: 0, ready: 0 };
    t.products += 1;
    // "ready" ignores the seller's own switch: it says what turning the seller on would publish
    if (Number(p.ondc_enabled) && !catalog.productIssues({ ...p, provider: undefined }).issues.length) t.ready += 1;
    tally.set(key, t);
  }
  const rows = (multi ? sellers : [providers.single()]).map((s) => ({
    ...s,
    products: 0,
    ready: 0,
    ...tally.get(multi ? s.key : providers.SINGLE_ID),
    orders: orders.get(s.id) || 0,
  }));
  return { multi, can_map: connectorIndex.getConnector().name === 'mapping', providers: rows, unassigned: multi ? products.filter((p) => !p.provider).length : 0 };
};

const setActive = async (req) => {
  const { keys, active } = req.body || {};
  if (!Array.isArray(keys) || !keys.length || keys.length > 5000 || typeof active !== 'boolean') throw fail(422, 'keys and active are required');
  if (!providers.isMulti()) throw fail(409, 'Sellers are not set up on this site.');
  return { changed: await providers.setActive(keys, active) };
};

/* ───────────── setup ───────────── */

const readMapping = () => {
  if (!fs.existsSync(connectorIndex.MAPPING_FILE)) throw fail(409, 'This site has no data mapping yet. Set it up first: Settings → Run setup again → MetaConsole Switch.');
  return JSON.parse(fs.readFileSync(connectorIndex.MAPPING_FILE, 'utf8'));
};

const setup = async () => {
  const mapping = readMapping();
  return { saved: mapping.providers || null, suggested: providers.suggest(mapping, await loadSchema(pool)) };
};

const check = async (section) => {
  if (!section || typeof section !== 'object' || Array.isArray(section)) throw fail(422, 'providers must be a JSON object');
  const mapping = { ...readMapping(), providers: section };
  const { errors, warnings } = await require('./connector/validate').validate(mapping, { pool });
  const own = (x) => x.path === 'providers' || x.path.startsWith('providers.');
  return { mapping, errors: errors.filter(own), warnings: warnings.filter(own) };
};

const preview = async (req) => {
  const { mapping, errors, warnings } = await check(req.body?.providers);
  if (errors.length) return { errors, warnings, total: 0, sellers: [] };
  const rows = await create(mapping, { pool }).listProviders();
  return { errors, warnings, total: rows.length, sellers: rows.slice(0, 20).map((r) => providers.shape(r, false)) };
};

const save = async (req) => {
  const section = req.body?.providers;
  let mapping;
  if (section === null) {
    mapping = readMapping();
    delete mapping.providers;
  } else {
    const checked = await check(section);
    if (checked.errors.length) throw fail(422, checked.errors.map((e) => `${e.path}: ${e.message}`).join('\n'));
    mapping = checked.mapping;
  }
  // written beside and renamed: a crash never leaves half a mapping
  const tmp = path.join(path.dirname(connectorIndex.MAPPING_FILE), '.ondc.mapping.tmp');
  fs.writeFileSync(tmp, `${JSON.stringify(mapping, null, 2)}\n`);
  fs.renameSync(tmp, connectorIndex.MAPPING_FILE);
  connectorIndex.resetConnector();
  providers.invalidate();
  return listAll();
};

const router = () => {
  const r = express.Router();
  const admin = host.auth.requireRole('admin');
  r.get('/', wrap(listAll));
  r.post('/active', wrap(setActive));
  r.get('/setup', admin, wrap(setup));
  r.post('/setup/preview', admin, wrap(preview));
  r.post('/setup', admin, wrap(save));
  return r;
};

module.exports = { router, listAll };
