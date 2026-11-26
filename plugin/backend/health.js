/**
 * Health check — one read-only report on whether the installed plugin works, for the admin
 * "Health check" page. Built from the same checks the rest of the plugin uses, so it can never
 * disagree with them:
 *
 *   installation   version, setup finished, migrations applied, plugin tables, data connector
 *   configuration  every .env variable (missing / invalid / restart needed), ONDC_ENABLED
 *   go-live        the dashboard's preflight checks (keys, callback URL, registry, settlement…)
 *   catalogue      products offered vs. actually publishable, and why the rest are held back
 *   network        traffic in the last 24 hours, NACKs and failed callbacks
 *
 * Each check: { key, label, state: 'ok' | 'warn' | 'bad' | 'info', detail, fix? }.
 */
const fs = require('fs');
const path = require('path');
const { all, one } = require('./db');
const { settings } = require('./config');
const { checkEnv, checkSchema } = require('./install/checks');
const { getState } = require('./install/state');

const DAY_MS = 24 * 60 * 60 * 1000;

const check = (key, label, state, detail, fix) => ({ key, label, state, detail, ...(fix ? { fix } : {}) });

const installation = async (schema) => {
  const out = [];
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(__dirname, 'plugin.package.json'), 'utf8')).version;
  } catch { /* shown as unknown */ }
  const completed = await getState('completed_at').catch(() => null);
  out.push(check('setup', 'Setup wizard', completed ? 'ok' : 'bad',
    completed ? `Finished on ${String(completed).slice(0, 10)} · plugin v${version || '?'}` : 'Setup is not finished.',
    completed ? null : 'Run the Setup wizard to the end.'));

  const files = fs.readdirSync(path.join(__dirname, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  const applied = new Set((await all("SELECT file FROM ondcp_migrations WHERE plugin = 'ondc'").catch(() => [])).map((r) => r.file));
  const pending = files.filter((f) => !applied.has(f));
  out.push(check('migrations', 'Database migrations', pending.length ? 'bad' : 'ok',
    pending.length ? `Not applied: ${pending.join(', ')}` : `All ${files.length} applied`,
    pending.length ? 'Restart the backend (migrations run at start-up), or Setup wizard → Database → Create plugin tables.' : null));

  const missing = [...schema.plugin.missing_tables, ...schema.plugin.missing_columns];
  out.push(check('tables', 'Plugin tables', missing.length ? 'bad' : 'ok',
    missing.length ? `Missing: ${missing.join(', ')}` : 'All in place',
    missing.length ? 'Setup wizard → Database → Create plugin tables.' : null));

  if (schema.connector === 'mapping') {
    out.push(check('connector', 'Data connection', schema.mapping.ok ? 'ok' : 'bad',
      schema.mapping.ok ? `Through your data mapping${schema.mapping.warnings.length ? ` (${schema.mapping.warnings.length} note(s))` : ''}` : `Data mapping has ${schema.mapping.errors.length} error(s): ${schema.mapping.errors.slice(0, 2).map((e) => e.message).join('; ')}`,
      schema.mapping.ok ? null : 'Switch → MetaConsole AI → Data mapping.'));
  } else {
    out.push(check('connector', 'Data connection', schema.totals.blocking ? 'bad' : 'ok',
      schema.totals.blocking ? `${schema.totals.blocking} website table(s) no longer match what the plugin needs` : 'Your tables match the standard layout',
      schema.totals.blocking ? 'Switch → MetaConsole AI → Data mapping (connect your tables through a data mapping).' : null));
  }
  return out;
};

const configuration = () => {
  const env = checkEnv();
  const out = [];
  const bad = env.groups.flatMap((g) => g.vars).filter((v) => ['missing', 'invalid'].includes(v.state) && v.required);
  out.push(check('env', 'Credentials & seller details', bad.length ? 'bad' : 'ok',
    bad.length ? `${bad.length} to fix: ${bad.slice(0, 5).map((v) => v.name).join(', ')}${bad.length > 5 ? '…' : ''}` : `All ${env.totals.required} required settings are valid`,
    bad.length ? 'Set them in the plugin .env (src/plugins/ondc/.env) and restart the backend.' : null));
  if (env.restart_needed) {
    out.push(check('restart', 'Backend restart', 'warn', 'The plugin .env changed since the backend started; the new values are not in use yet.', 'Restart the backend.'));
  }
  out.push(check('enabled', 'ONDC switch', settings.ONDC_ENABLED ? 'ok' : 'info',
    settings.ONDC_ENABLED ? `On (${settings.ONDC_ENVIRONMENT || 'unknown environment'})` : 'Off — the node does not answer the network yet.',
    settings.ONDC_ENABLED ? null : 'When registration with ONDC is done: ONDC_ENABLED=true in the plugin .env, then restart.'));
  return out;
};

// the dashboard's preflight checks, as health rows
const goLive = (status) => status.checks.map((c) => check(c.key, c.label, c.ok ? 'ok' : (c.key === 'observability' ? 'warn' : 'bad'), String(c.detail || '')));

const catalogue = (rows) => {
  const offered = rows.filter((r) => r.enabled);
  const publishable = offered.filter((r) => r.publishable);
  const held = offered.filter((r) => r.issues.length);
  const reasons = {};
  held.forEach((r) => r.issues.forEach((i) => { reasons[i] = (reasons[i] || 0) + 1; }));
  const top = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const out = [check('publishable', 'Products on the network', publishable.length ? (held.length ? 'warn' : 'ok') : 'bad',
    `${publishable.length} of ${offered.length} offered product(s) can be published${held.length ? `; ${held.length} held back` : ''}`,
    held.length ? 'Catalogue → open each held-back product and fill what it lists.' : null)];
  if (top.length) {
    out.push(check('held', 'Why products are held back', 'warn', top.map(([reason, n]) => `${reason} (${n})`).join(' · '),
      'Fill these in the product form (ONDC section, box size, weight, photos).'));
  }
  return { checks: out, counts: { offered: offered.length, publishable: publishable.length, held: held.length } };
};

const network = async () => {
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const row = (await one(
    `SELECT SUM(direction = 'BAP') AS received, SUM(direction = 'BPP') AS sent,
            SUM(direction = 'BPP' AND response_ack = 'NACK') AS nacked,
            SUM(direction = 'BPP' AND (http_status IS NULL OR http_status >= 400) AND response_ack IS NULL) AS failed
       FROM ondcp_messages WHERE created_at >= ?`, [since],
  ).catch(() => null)) || {};
  const last = await one("SELECT created_at FROM ondcp_messages WHERE direction = 'BAP' ORDER BY id DESC LIMIT 1").catch(() => null);
  const received = Number(row.received || 0);
  const sent = Number(row.sent || 0);
  const nacked = Number(row.nacked || 0);
  const failed = Number(row.failed || 0);
  const out = [check('traffic', 'Requests from the network (24 h)', received ? 'ok' : 'info',
    received ? `${received} received, ${sent} callback(s) sent` : `None in the last 24 hours${last ? ` · last one ${String(last.created_at).slice(0, 19).replace('T', ' ')}` : ' · never received yet'}`,
    received ? null : 'Normal before registration. After it, check the callback URL and that ONDC_ENABLED is on.')];
  if (sent) {
    out.push(check('callbacks', 'Callbacks accepted by buyer apps', nacked || failed ? 'warn' : 'ok',
      nacked || failed ? `${nacked} rejected (NACK), ${failed} failed to deliver` : `All ${sent} accepted`,
      nacked || failed ? 'Request Monitor → filter by NACK to see the reasons.' : null));
  }
  return out;
};

const STATE_RANK = { bad: 3, warn: 2, info: 1, ok: 0 };

/** The full report. `status` / `catalogRows` come from adminController (the dashboard's own checks). */
const report = async ({ status, catalogRows }) => {
  const schema = await checkSchema();
  const [inst, st, rows, net] = await Promise.all([
    installation(schema),
    status(),
    catalogRows().then((r) => r.rows).catch(() => []),
    network(),
  ]);
  const cat = catalogue(rows);
  const groups = [
    { key: 'installation', title: 'Installation', checks: inst },
    { key: 'configuration', title: 'Configuration', checks: configuration() },
    { key: 'golive', title: 'Go-live checks', checks: goLive(st) },
    { key: 'catalogue', title: 'Catalogue', checks: cat.checks },
    { key: 'network', title: 'Network activity', checks: net },
  ];
  const flat = groups.flatMap((g) => g.checks);
  const worst = flat.reduce((w, c) => (STATE_RANK[c.state] > STATE_RANK[w] ? c.state : w), 'ok');
  return {
    checked_at: new Date().toISOString(),
    overall: worst === 'info' ? 'ok' : worst,
    totals: { ok: flat.filter((c) => c.state === 'ok').length, warn: flat.filter((c) => c.state === 'warn').length, bad: flat.filter((c) => c.state === 'bad').length },
    catalogue: cat.counts,
    groups,
  };
};

module.exports = { report };
