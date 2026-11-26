/**
 * Server plugins. Any folder here with a manifest.js and an index.js is loaded when the server
 * starts — drop a plugin folder in (e.g. plugins/ondc) and it mounts itself. Delete the folder
 * and it's gone; the rest of the backend only talks to plugins through this file.
 *
 * A plugin folder has:
 *   manifest.js   plain data, no requires: { key, name, permissions: [...], migrations: 'migrations', migrator?: 'install/migrate.js' }
 *   index.js      { register(app, { on, emit, migrate }) } — mounts its routes, subscribes to host events
 *   host.js       its bridge to this website (db, auth, services); the only file to adapt per site
 *   migrations/   *.sql, applied once each, in name order
 *
 * Host → plugin events (fire-and-forget; a plugin failure never breaks the host request):
 *   emit('order.updated', { orderId, channel })   status changed, shipment booked or a courier scan landed
 *
 * A plugin can also arrive as ONE folder (a "package") and be installed from the admin panel's
 * Welcome screen — see installer.js. Admin API (admins only):
 *   GET  /api/plugins/pending        packages waiting to be installed, with their Welcome content
 *   POST /api/plugins/:key/install   move the package's halves into place and start the plugin (no restart)
 *   GET  /api/plugins/:key/status    installed yet?
 *
 * Env:
 *   PLUGINS_DISABLED=ondc,foo     skip these plugins
 *   PLUGINS_AUTO_MIGRATE=false    don't apply plugin SQL at start-up (run it by hand instead)
 *   PLUGINS_FRONTEND_DIR=…        frontend/src/plugins, if it isn't at ../frontend next to backend/
 *   PLUGINS_ALLOW_INSTALL=true    allow installing packages when NODE_ENV=production (off by default)
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(50);

const disabled = () => (process.env.PLUGINS_DISABLED || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Installed, enabled plugins: [{ key, name, dir, permissions, migrations }]. Read once. */
let cached = null;
const list = () => {
  if (cached) return cached;
  const off = disabled();
  cached = fs.readdirSync(__dirname, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(__dirname, d.name, 'manifest.js')))
    .map((d) => ({ dir: path.join(__dirname, d.name), ...require(path.join(__dirname, d.name, 'manifest.js')) }))
    .filter((p) => !off.includes(p.key));
  return cached;
};

/** Permissions every installed plugin adds to Staff & roles. */
const permissions = () => list().flatMap((p) => p.permissions || []);

const has = (key) => list().some((p) => p.key === key);

const emit = (event, payload) => bus.emit(event, payload);

// Listeners run after the current request and their errors are only logged.
const on = (key) => (event, fn) => bus.on(event, (payload) => {
  Promise.resolve().then(() => fn(payload)).catch((err) => console.warn(`[plugins] ${key} ${event}: ${err.message}`));
});

/* ---------- migrations ---------- */

// Split a .sql file into statements: ';' outside quotes and comments. USE lines are dropped so a
// plugin's SQL always runs against this site's database.
const statements = (sql) => {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    const next = sql[i + 1];
    if (quote) {
      cur += c;
      if (c === '\\') { cur += next || ''; i += 1; } else if (c === quote) quote = null;
    } else if (c === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      cur += '\n';
    } else if (c === '/' && next === '*') {
      i = sql.indexOf('*/', i + 2);
      if (i === -1) break;
      i += 1;
    } else if (c === '\'' || c === '"' || c === '`') {
      quote = c;
      cur += c;
    } else if (c === ';') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur.trim());
  return out.filter((s) => s && !/^USE\s/i.test(s));
};

/** Apply each plugin SQL file not yet recorded (in plugin_migrations, or the plugin's own `migrator`), on one connection (session variables). Resolves to the files applied. */
const migrate = async (plugin, pool) => {
  const dir = plugin.migrations && path.join(plugin.dir, plugin.migrations);
  if (!dir || !fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  if (!files.length) return [];
  const ran = [];

  const conn = await pool.getConnection();
  try {
    // a plugin may bring its own migration rules (its own records table, renames, safety checks)
    if (plugin.migrator) {
      const { applied } = await require(path.join(plugin.dir, plugin.migrator)).run(conn, {
        files, key: plugin.key, statements, read: (file) => fs.readFileSync(path.join(dir, file), 'utf8'),
        log: (line) => console.log(`[plugins] ${plugin.key}: ${line}`),
      });
      return applied;
    }
    await conn.query(`CREATE TABLE IF NOT EXISTS plugin_migrations (
      plugin VARCHAR(64) NOT NULL, file VARCHAR(191) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (plugin, file))`);
    const [done] = await conn.query('SELECT file FROM plugin_migrations WHERE plugin = ?', [plugin.key]);
    const applied = new Set(done.map((r) => r.file));
    for (const file of files) {
      if (applied.has(file)) continue;
      for (const sql of statements(fs.readFileSync(path.join(dir, file), 'utf8'))) await conn.query(sql);
      await conn.query('INSERT INTO plugin_migrations (plugin, file) VALUES (?, ?)', [plugin.key, file]);
      console.log(`[plugins] ${plugin.key}: applied ${file}`);
      ran.push(file);
    }
  } finally {
    conn.release();
  }
  return ran;
};

/* ---------- mounting ---------- */

let pluginRouter = null;
let dbPool = null;
const started = new Set();

// migrate: lets the plugin re-run its own migrations on demand (e.g. from a setup screen after a schema fix)
const start = (plugin) => {
  if (started.has(plugin.key)) return;
  const pluginEnv = path.join(plugin.dir, '.env');
  if (fs.existsSync(pluginEnv)) {
    try {
      require('dotenv').config({ path: pluginEnv, override: true });
    } catch (e) {
      console.warn(`[plugins] ${plugin.key} failed to load .env: ${e.message}`);
    }
  }
  require(plugin.dir).register(pluginRouter, { on: on(plugin.key), emit, migrate: () => (dbPool ? migrate(plugin, dbPool) : Promise.resolve([])) });
  started.add(plugin.key);
  console.log(`[plugins] ${plugin.key} mounted`);
};

const installerRoutes = () => {
  const express = require('express');
  const installer = require('./installer');
  const router = express.Router();
  const send = (fn) => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      res.status(err.status || 500).json({ success: false, message: err.message });
    }
  };

  router.get('/pending', send(async () => installer.findPackages().map(({ dir, ...pkg }) => {
    const reason = installer.blocker({ ...pkg, dir });
    return { ...pkg, canInstall: !reason, reason };
  })));

  router.get('/:key/status', send(async (req) => ({
    key: req.params.key,
    installed: installer.installed(req.params.key),
    running: started.has(req.params.key),
    pending: installer.findPackages().some((p) => p.key === req.params.key)
  })));

  router.post('/:key/install', send(async (req) => {
    const pkg = installer.findPackages().find((p) => p.key === req.params.key);
    if (!pkg) throw Object.assign(new Error(`No package called ${req.params.key} is waiting to be installed.`), { status: 404 });
    const target = installer.install(pkg);

    // start it right away: no restart needed (in development nodemon may restart anyway — that's fine)
    cached = null;
    const plugin = list().find((p) => path.resolve(p.dir) === path.resolve(target.backend));
    let applied = [];
    if (plugin) {
      start(plugin);
      if (dbPool) applied = await migrate(plugin, dbPool).catch((err) => { console.warn(`[plugins] ${plugin.key} migration failed: ${err.message}`); return []; });
    }
    return { installed: true, key: pkg.key, running: Boolean(plugin), migrations: applied, next: pkg.next || null };
  }));
  return router;
};

/**
 * Mount every plugin on the app. Call once, after body parsing and before the 404 handler.
 * Plugins share one router mounted here, so a plugin installed later from the admin panel joins
 * in the same place without a restart. Migrations run in the background: a database that is
 * down at start-up logs a warning (the plugin retries on the next start) instead of stopping the site.
 */
const mount = (app, { pool } = {}) => {
  const express = require('express');
  const { requireAuth, requireRole } = require('../middleware/authMiddleware');
  dbPool = pool || null;
  pluginRouter = express.Router();
  app.use('/api/plugins', requireAuth, requireRole('admin'), installerRoutes());
  app.use(pluginRouter);

  const autoMigrate = process.env.PLUGINS_AUTO_MIGRATE !== 'false' && process.env.NODE_ENV !== 'test';
  list().forEach((plugin) => {
    start(plugin);
    if (autoMigrate && dbPool) {
      migrate(plugin, dbPool).catch((err) => console.warn(`[plugins] ${plugin.key} migration failed: ${err.message}`));
    }
  });
};

module.exports = { list, has, permissions, emit, mount, statements };
