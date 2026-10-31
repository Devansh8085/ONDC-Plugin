/**
 * Setup wizard API — mounted at /api/ondc-admin/install. Admins only (it reads the server's
 * configuration and can change the database structure), except /state, which any ONDC staff can
 * read so their console knows whether it is unlocked yet.
 *
 *   GET  /state                setup finished, and when (any staff with the ondc permission)
 *   GET  /env                  step 1 — every ONDC variable: ok / missing / invalid / needs restart
 *   POST /env/template         the .env block to paste; { generate_keys: true } fills in a fresh keypair
 *   GET  /schema               step 2 — the website's tables against what the plugin needs
 *   POST /migrate              re-run the plugin's own migrations (after a schema fix)
 *   POST /ai/propose           step 3 — MetaConsole AI drafts the SQL fix (nothing runs yet)
 *   POST /ai/models            the Gemini models this key can use (Google retires ids often)
 *   POST /sql/check            check pasted SQL against the installer's rules
 *   POST /sql/apply            run reviewed statements (re-checked here, one at a time)
 *   GET  /mapping, POST /mapping/{validate,preview,dry-run,draft,save,remove}   Data mapping (ondc.mapping.json)
 *   POST /complete | /reset    unlock / re-lock the console (see the gate in ../index.js)
 */
const express = require('express');
const host = require('../host');
const { toJson, json, now } = require('../db');
const state = require('./state');
const signing = require('../signing');
const envSpec = require('./envSpec');
const { checkEnv, checkSchema } = require('./checks');
const sqlGuard = require('./sqlGuard');
const metaconsole = require('./metaconsole');
const mapping = require('./mapping');

const { getState, setState } = state;

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.install] ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ success: false, message: err.message });
  }
};

const fail = (status, message) => Object.assign(new Error(message), { status });

const publicSchema = (s) => {
  const { _structure, ...rest } = s;
  return rest;
};

module.exports = ({ migrate }) => {
  const router = express.Router();
  const { requireAuth, requireRole } = host.auth;
  const { requirePermission } = host.permissions;
  router.use(requireAuth);

  router.get('/state', requirePermission('ondc'), wrap(async (req) => {
    const [completed, fixes] = await Promise.all([getState('completed_at'), getState('schema_fixes')]);
    return {
      completed_at: completed,
      can_setup: req.user?.role === 'admin',
      schema_fixes: json(fixes, []).length,
      ai: metaconsole.getAiStatus()
    };
  }));

  // everything below changes or reveals server configuration
  router.use(requireRole('admin'));

  router.get('/ai/status', wrap(async () => metaconsole.getAiStatus()));

  router.get('/env', wrap(async () => checkEnv()));

  router.post('/env/template', wrap(async (req) => {
    let values = {};
    if (req.body?.generate_keys) {
      const k = signing.generateKeys();
      values = { BPP_SIGN_PRIV_KEY: k.signingPrivateKey, BPP_SIGN_PUB_KEY: k.signingPublicKey, BPP_ENC_PRIV_KEY: k.encryptionPrivateKey, BPP_ENC_PUB_KEY: k.encryptionPublicKey };
    }
    return { template: envSpec.template(values), generated_keys: Boolean(req.body?.generate_keys) };
  }));

  router.get('/schema', wrap(async () => publicSchema(await checkSchema())));

  router.post('/migrate', wrap(async () => {
    try {
      const applied = await migrate();
      return { applied, schema: publicSchema(await checkSchema()) };
    } catch (err) {
      throw fail(422, `Plugin migration failed: ${err.message}`);
    }
  }));

  router.post('/ai/propose', wrap(async (req) => {
    const { provider, api_key: apiKey, model, notes } = req.body || {};
    const schema = await checkSchema();
    try {
      return await metaconsole.propose({ provider, apiKey, model, notes, schema });
    } catch (err) {
      if (err instanceof metaconsole.AiError) throw fail(err.status, err.message);
      throw err;
    }
  }));

  router.post('/ai/models', wrap(async (req) => {
    const { provider, api_key: apiKey } = req.body || {};
    try {
      return { models: await metaconsole.listModels({ provider, apiKey }) };
    } catch (err) {
      if (err instanceof metaconsole.AiError) throw fail(err.status, err.message);
      throw err;
    }
  }));

  router.post('/sql/check', wrap(async (req) => {
    const list = Array.isArray(req.body?.statements) ? req.body.statements : [];
    return { statements: list.slice(0, 100).map((sql, i) => ({ id: i + 1, ...sqlGuard.check(sql) })) };
  }));

  router.post('/sql/apply', wrap(async (req) => {
    const list = Array.isArray(req.body?.statements) ? req.body.statements.slice(0, 100) : [];
    if (!list.length) throw fail(400, 'Nothing to apply.');
    const verdicts = list.map((sql) => sqlGuard.check(sql));
    const refused = verdicts.find((v) => !v.ok);
    if (refused) throw fail(422, `Refused: ${refused.reason}\n${refused.sql}`);

    // One at a time and stop at the first failure: DDL commits as it goes, so the admin
    // must see exactly which statements ran.
    const results = [];
    const conn = await host.db.getConnection();
    try {
      for (const v of verdicts) {
        try {
          await conn.query(v.sql);
          results.push({ sql: v.sql, ok: true });
        } catch (err) {
          results.push({ sql: v.sql, ok: false, error: err.message });
          break;
        }
      }
    } finally {
      conn.release();
    }

    const log = json(await getState('schema_fixes'), []);
    log.push(...results.map((r) => ({ ...r, at: now(), by: req.user?.id || null })));
    await setState('schema_fixes', toJson(log.slice(-200))).catch(() => {});
    return { results, applied: results.filter((r) => r.ok).length, failed: results.some((r) => !r.ok), schema: publicSchema(await checkSchema()) };
  }));

  // Data mapping (install/mapping.js): the same Mapping Studio the setup wizard uses.
  const aiFail = (err) => (err instanceof metaconsole.AiError ? fail(err.status, err.message) : err);
  router.get('/mapping', wrap(async () => mapping.state()));
  router.post('/mapping/validate', wrap(async (req) => mapping.check(req.body?.mapping)));
  router.post('/mapping/preview', wrap(async (req) => mapping.preview(req.body?.mapping, 5)));
  router.post('/mapping/dry-run', wrap(async (req) => mapping.dryRun(req.body?.mapping)));
  router.post('/mapping/draft', wrap(async (req) => {
    const { provider, api_key: apiKey, model, notes } = req.body || {};
    try {
      return await mapping.draft({ provider, apiKey, model, notes });
    } catch (err) {
      throw aiFail(err);
    }
  }));
  router.post('/mapping/save', wrap(async (req) => ({ ...await mapping.save(req.body?.mapping), schema: publicSchema(await checkSchema()) })));
  router.post('/mapping/remove', wrap(async () => ({ ...mapping.remove(), schema: publicSchema(await checkSchema()) })));

  router.post('/complete', wrap(async () => {
    const [env, schema] = [checkEnv(), await checkSchema()];
    if (!schema.ready) throw fail(409, 'The database still does not match what the plugin needs.');
    await state.markComplete();
    return { completed_at: await getState('completed_at'), env_ready: env.ready };
  }));

  router.post('/reset', wrap(async () => {
    await state.reset();
    return { reset: true };
  }));

  return router;
};
