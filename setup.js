#!/usr/bin/env node
'use strict';
/**
 * ONDC Network — setup wizard.
 *
 *   1. Put this ONDC folder in your project root (next to backend/ and frontend/).
 *   2. Run:  node ONDC/setup.js
 *   3. Your browser opens the wizard. It installs (or updates) the plugin and walks you through
 *      credentials, the database check, MetaConsole AI and finishing.
 *
 * A small local server with no dependencies. It listens on 127.0.0.1 only, every API call needs
 * the one-time token printed in the URL, and it stops by itself after Finish (or 60 idle minutes).
 * Everything after the install step runs the INSTALLED plugin's own code (install/checks.js,
 * install/metaconsole.js, …) with the backend as working directory, so it sees exactly what your
 * running site will see: the same .env files, database settings and node_modules.
 *
 * Options:  ONDC_SETUP_PORT=4545   ONDC_SETUP_NO_BROWSER=1
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HERE = __dirname;
const PLUGIN = path.join(HERE, 'plugin');
const WIZARD = path.join(HERE, 'setup-wizard');
const ROOT = path.resolve(HERE, '..');
const KEY = 'ondc';
const TOKEN = crypto.randomBytes(18).toString('hex');
const IDLE_MS = 60 * 60 * 1000;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const exists = (p) => fs.existsSync(p);
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/') || '.';

/* ───────────────────────── project detection ───────────────────────── */

// backend = backend/ (or any top folder whose package.json depends on express); frontend = frontend/ (or vite)
const findApp = (preferred, dep) => {
  const direct = path.join(ROOT, preferred);
  if (exists(path.join(direct, 'package.json'))) return direct;
  for (const d of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name === 'ONDC' || d.name.startsWith('.') || d.name === 'node_modules') continue;
    const pkg = readJson(path.join(ROOT, d.name, 'package.json'));
    if (pkg && ({ ...pkg.dependencies, ...pkg.devDependencies })[dep]) return path.join(ROOT, d.name);
  }
  return null;
};

const BACKEND = findApp('backend', 'express');
const FRONTEND = findApp('frontend', 'vite');
const PLUGINS = {
  backend: BACKEND && path.join(BACKEND, 'src', 'plugins'),
  frontend: FRONTEND && path.join(FRONTEND, 'src', 'plugins')
};
const TARGET = {
  backend: PLUGINS.backend && path.join(PLUGINS.backend, KEY),
  frontend: PLUGINS.frontend && path.join(PLUGINS.frontend, KEY)
};

const packageInfo = () => readJson(path.join(PLUGIN, 'plugin.package.json')) || {};
const installedInfo = () => (TARGET.backend && readJson(path.join(TARGET.backend, 'plugin.package.json'))) || null;
const isInstalled = () => Boolean(TARGET.backend && TARGET.frontend
  && exists(path.join(TARGET.backend, 'manifest.js')) && exists(path.join(TARGET.frontend, 'plugin.jsx')));

const cmpVersion = (a = '0', b = '0') => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  return 0;
};

const detect = () => {
  const pkg = packageInfo();
  const inst = isInstalled() ? installedInfo() || { version: '?' } : null;
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const bpkg = BACKEND ? readJson(path.join(BACKEND, 'package.json')) || {} : {};
  const deps = { ...bpkg.dependencies };
  const has = (m) => BACKEND && exists(path.join(BACKEND, 'node_modules', m));
  const loaders = {
    backend: Boolean(PLUGINS.backend && exists(path.join(PLUGINS.backend, 'index.js')) && exists(path.join(PLUGINS.backend, 'installer.js'))),
    frontend: Boolean(PLUGINS.frontend && exists(path.join(PLUGINS.frontend, 'index.js')))
  };
  let mode = 'install';
  if (inst) {
    const c = cmpVersion(pkg.version, inst.version);
    mode = c > 0 ? 'update' : c === 0 ? 'reinstall' : 'downgrade';
  }
  const checks = [
    { key: 'backend', label: 'Backend found', ok: Boolean(BACKEND), detail: BACKEND ? rel(BACKEND) : 'No backend/ folder (or Express app) next to ONDC/' },
    { key: 'frontend', label: 'Frontend found', ok: Boolean(FRONTEND), detail: FRONTEND ? rel(FRONTEND) : 'No frontend/ folder (or Vite app) next to ONDC/' },
    { key: 'node', label: `Node.js ${process.versions.node}`, ok: nodeMajor >= 18, detail: nodeMajor >= 18 ? 'Version 18 or newer' : 'Needs Node.js 18 or newer' },
    { key: 'modules', label: 'Backend packages installed', ok: Boolean(has('express') && has('mysql2') && has('dotenv')), detail: has('express') ? 'express, mysql2, dotenv' : 'Run npm install in the backend first' },
    { key: 'stack', label: 'Express + MySQL backend', ok: Boolean(deps.express && deps.mysql2), detail: deps.mysql2 ? 'mysql2 found' : 'The plugin needs mysql2 (MySQL 8 / MariaDB 10.4+)' },
    { key: 'loaders', label: 'Plugin loaders', ok: true, info: true, detail: loaders.backend && loaders.frontend ? 'Already set up' : 'Will be added in the next step' }
  ];
  const warnings = [];
  if (process.env.NODE_ENV === 'production') warnings.push('NODE_ENV is production. Install on your development copy, then commit and deploy.');
  if (isDir(path.join(ROOT, '.git'))) warnings.push('This project is a git repository: after setup, commit the new plugin folders so your deploy picks them up.');
  return {
    project: path.basename(ROOT), root: ROOT,
    package: { name: pkg.name || 'ONDC Network', version: pkg.version || null },
    installed: inst ? { version: inst.version } : null,
    mode, loaders, checks, warnings,
    paths: { backend: BACKEND && rel(BACKEND), frontend: FRONTEND && rel(FRONTEND), pluginBackend: TARGET.backend && rel(TARGET.backend), pluginFrontend: TARGET.frontend && rel(TARGET.frontend) },
    ready: checks.filter((c) => !c.info).every((c) => c.ok)
  };
};

/* ───────────────────────── step 1: install / update ───────────────────────── */

const runNode = (script, args, cwd) => new Promise((resolve) => {
  const child = spawn(process.execPath, [script, ...args], { cwd, env: process.env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => resolve({ code, out }));
});

const parseBootstrap = (out) => out.split(/\r?\n/).map((l) => {
  const m = /^(✔ added|• already|✎ by hand|○ optional)\s+(.+?) — (.+)$/.exec(l.trim());
  if (!m) return null;
  const status = { '✔ added': 'added', '• already': 'present', '✎ by hand': 'manual', '○ optional': 'optional' }[m[1]];
  return { status, file: m[2], text: m[3] };
}).filter(Boolean);

const manualSnippets = (out) => {
  // lines indented under a "by hand" entry are the snippet to add
  const lines = out.split(/\r?\n/);
  const snippets = [];
  let cur = null;
  lines.forEach((l) => {
    if (/^✎ by hand/.test(l.trim())) { cur = { head: l.trim(), code: [] }; snippets.push(cur); return; }
    if (cur && /^ {13}/.test(l)) { cur.code.push(l.slice(13)); return; }
    cur = null;
  });
  return snippets.filter((s) => s.code.length).map((s) => ({ file: s.head.replace(/^✎ by hand\s+/, '').split(' — ')[0], code: s.code.join('\n') }));
};

const clearPluginCache = () => {
  Object.keys(require.cache).forEach((k) => {
    if (TARGET.backend && k.startsWith(TARGET.backend)) delete require.cache[k];
  });
};

const install = async () => {
  const info = detect();
  if (!info.ready) throw Object.assign(new Error('Fix the items marked in step 0 first.'), { status: 409 });
  const steps = [];
  const step = (label, detail, status = 'done') => steps.push({ label, detail, status });

  // 1. plugin folders
  [PLUGINS.backend, PLUGINS.frontend].forEach((dir) => {
    if (!isDir(dir)) { fs.mkdirSync(dir, { recursive: true }); step('Created folder', rel(dir)); }
    else step('Folder found', rel(dir));
  });

  // 2. loaders + connecting lines (idempotent)
  const boot = await runNode(path.join(PLUGIN, 'bootstrap.js'), [], ROOT);
  const report = parseBootstrap(boot.out);
  step('Plugin loaders', report.length ? `${report.filter((r) => r.status === 'added').length} added, ${report.filter((r) => r.status === 'present').length} already there` : 'see output', boot.code === 0 ? 'done' : 'error');

  // 3. back up an existing install, keeping the plugin's own .env
  let keptEnv = null;
  let backup = null;
  if (exists(TARGET.backend) || exists(TARGET.frontend)) {
    const envFile = path.join(TARGET.backend, '.env');
    if (exists(envFile)) keptEnv = fs.readFileSync(envFile);
    const old = installedInfo();
    backup = path.join(HERE, 'backups', `${old?.version || 'unknown'}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(backup, { recursive: true });
    if (exists(TARGET.backend)) fs.cpSync(TARGET.backend, path.join(backup, 'backend'), { recursive: true });
    if (exists(TARGET.frontend)) fs.cpSync(TARGET.frontend, path.join(backup, 'frontend'), { recursive: true });
    fs.rmSync(TARGET.backend, { recursive: true, force: true });
    fs.rmSync(TARGET.frontend, { recursive: true, force: true });
    step('Backed up previous version', rel(backup));
  }

  // 4. copy the two halves (never a .env from the package)
  const noEnv = (src) => path.basename(src) !== '.env';
  try {
    fs.cpSync(path.join(PLUGIN, 'backend'), TARGET.backend, { recursive: true, filter: noEnv });
    fs.cpSync(path.join(PLUGIN, 'frontend'), TARGET.frontend, { recursive: true, filter: noEnv });
    fs.copyFileSync(path.join(PLUGIN, 'plugin.package.json'), path.join(TARGET.backend, 'plugin.package.json'));
    if (keptEnv) fs.writeFileSync(path.join(TARGET.backend, '.env'), keptEnv);
  } catch (err) {
    if (backup) { // put the previous version back
      fs.rmSync(TARGET.backend, { recursive: true, force: true });
      fs.rmSync(TARGET.frontend, { recursive: true, force: true });
      if (exists(path.join(backup, 'backend'))) fs.cpSync(path.join(backup, 'backend'), TARGET.backend, { recursive: true });
      if (exists(path.join(backup, 'frontend'))) fs.cpSync(path.join(backup, 'frontend'), TARGET.frontend, { recursive: true });
    }
    throw err;
  }
  step('Copied backend', rel(TARGET.backend));
  step('Copied frontend', rel(TARGET.frontend));
  if (keptEnv) step('Kept your plugin settings', `${rel(TARGET.backend)}/.env`);
  clearPluginCache();

  // 5. database tables
  let migrations = [];
  try {
    migrations = await runMigrations();
    step('Database tables', migrations.length ? `Applied ${migrations.join(', ')}` : 'Already up to date');
  } catch (err) {
    step('Database tables', `Not created yet: ${err.message} — the Database step can fix this.`, 'warn');
  }

  return { steps, bootstrap: report, manual: manualSnippets(boot.out), backup: backup && rel(backup), detect: detect() };
};

/* ───────────────────────── using the installed plugin ───────────────────────── */

let chdirDone = false;
const plugin = (file) => {
  if (!isInstalled()) throw Object.assign(new Error('Install the plugin first (step 1).'), { status: 409 });
  if (!chdirDone) { process.chdir(BACKEND); chdirDone = true; } // the site's .env and node_modules resolve from here
  return require(path.join(TARGET.backend, file));
};
const pool = () => plugin('db.js').pool;

// Same rules as the plugin loader: each migrations/*.sql once, tracked in plugin_migrations.
const runMigrations = async () => {
  const manifest = plugin('manifest.js');
  const dir = path.join(TARGET.backend, manifest.migrations || 'migrations');
  if (!isDir(dir)) return [];
  const statements = require(path.join(PLUGINS.backend, 'index.js')).statements;
  const conn = await pool().getConnection();
  const ran = [];
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS plugin_migrations (
      plugin VARCHAR(64) NOT NULL, file VARCHAR(191) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (plugin, file))`);
    const [done] = await conn.query('SELECT file FROM plugin_migrations WHERE plugin = ?', [KEY]);
    const applied = new Set(done.map((r) => r.file));
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (applied.has(file)) continue;
      for (const sql of statements(fs.readFileSync(path.join(dir, file), 'utf8'))) await conn.query(sql);
      await conn.query('INSERT INTO plugin_migrations (plugin, file) VALUES (?, ?)', [KEY, file]);
      ran.push(file);
    }
  } finally {
    conn.release();
  }
  return ran;
};

const publicSchema = (s) => { const { _structure, ...rest } = s; return rest; };

/* ───────────────────────── step 2: environment ───────────────────────── */

const AI_VARS = ['METACONSOLE_AI_PROVIDER', 'METACONSOLE_AI_MODEL', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY'];

const envForm = () => {
  const spec = plugin('install/envSpec.js');
  const check = plugin('install/checks.js').checkEnv();
  const byName = new Map(check.groups.flatMap((g) => g.vars).map((v) => [v.name, v]));
  const file = plugin('env.js').readPluginEnvFile();
  return {
    file: rel(file.path), found: file.found,
    totals: check.totals, ready: check.ready, restart_needed: check.restart_needed,
    groups: spec.GROUPS.map((g) => ({
      key: g.key, title: g.title, note: g.note,
      vars: g.vars.map((v) => {
        const c = byName.get(v.name) || {};
        return {
          name: v.name, required: Boolean(v.required), secret: Boolean(v.secret), hint: v.hint || '', example: v.example || '',
          state: c.state, message: c.message,
          value: v.secret ? '' : (file.values[v.name] ?? (c.value && !c.value.startsWith('••') ? c.value : '')) || '',
          has_value: Boolean(c.value)
        };
      })
    }))
  };
};

// write KEY=value lines into the plugin's own .env (replace in place, append the rest)
const quote = (v) => (/[\s#"'=]/.test(v) ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : v);
const saveEnv = (values) => {
  const spec = plugin('install/envSpec.js');
  const allowed = new Set([...spec.ALL.map((v) => v.name), ...AI_VARS]);
  const secrets = new Set([...spec.ALL.filter((v) => v.secret).map((v) => v.name), 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY']);
  const envPath = plugin('env.js').getPluginEnvPath();
  let text = exists(envPath) ? fs.readFileSync(envPath, 'utf8') : '# ONDC plugin settings — written by the ONDC setup wizard\n';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const changed = [];
  Object.entries(values || {}).forEach(([name, raw]) => {
    if (!allowed.has(name)) return;
    const value = String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (secrets.has(name) && !value) return; // blank secret = keep the saved one
    const line = `${name}=${quote(value)}`;
    const re = new RegExp(`^${name}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\s*$/, '')}${eol}${line}${eol}`;
    process.env[name] = value;
    changed.push(name);
  });
  fs.writeFileSync(envPath, text);
  return { saved: changed.length, file: rel(envPath) };
};

/* ───────────────────────── step 4: MetaConsole AI ───────────────────────── */

const sdkInstalled = () => { try { require.resolve('@anthropic-ai/sdk', { paths: [BACKEND] }); return true; } catch { return false; } };

const installSdk = () => new Promise((resolve) => {
  const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '@anthropic-ai/sdk'], { cwd: BACKEND, shell: process.platform === 'win32' });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => resolve({ ok: code === 0, output: out.split(/\r?\n/).slice(-8).join('\n') }));
});

const applySql = async (list) => {
  const guard = plugin('install/sqlGuard.js');
  const verdicts = list.slice(0, 100).map((sql) => guard.check(sql));
  const refused = verdicts.find((v) => !v.ok);
  if (refused) throw Object.assign(new Error(`Refused: ${refused.reason}\n${refused.sql}`), { status: 422 });
  const conn = await pool().getConnection();
  const results = [];
  try {
    for (const v of verdicts) {
      try { await conn.query(v.sql); results.push({ sql: v.sql, ok: true }); } catch (err) { results.push({ sql: v.sql, ok: false, error: err.message }); break; }
    }
  } finally {
    conn.release();
  }
  return results;
};

/* ───────────────────────── HTTP ───────────────────────── */

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const send = (res, status, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
};

const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
});

let port = Number(process.env.ONDC_SETUP_PORT) || 4545;
let idleTimer = null;
let server = null;
const touch = () => {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { console.log('\nNo activity for 60 minutes — setup wizard stopped.'); process.exit(0); }, IDLE_MS);
};
const shutdown = () => setTimeout(() => { console.log('\nSetup finished — wizard stopped. You can close the browser tab.'); process.exit(0); }, 1500);

const API = {
  'GET /api/detect': async () => detect(),
  'POST /api/install': async () => install(),
  'GET /api/env': async () => envForm(),
  'POST /api/env': async (b) => ({ ...saveEnv(b.values), form: envForm() }),
  'POST /api/env/keys': async () => {
    const k = plugin('signing.js').generateKeys();
    return { BPP_SIGN_PRIV_KEY: k.signingPrivateKey, BPP_SIGN_PUB_KEY: k.signingPublicKey, BPP_ENC_PRIV_KEY: k.encryptionPrivateKey, BPP_ENC_PUB_KEY: k.encryptionPublicKey };
  },
  'GET /api/schema': async () => publicSchema(await plugin('install/checks.js').checkSchema()),
  'POST /api/migrate': async () => {
    const applied = await runMigrations();
    return { applied, schema: publicSchema(await plugin('install/checks.js').checkSchema()) };
  },
  'GET /api/ai/status': async () => {
    const mc = plugin('install/metaconsole.js');
    return { ...mc.getAiStatus(), config: (({ provider, model }) => ({ provider, model }))(mc.getAiConfig()), defaults: mc.DEFAULT_MODELS, sdk: sdkInstalled() };
  },
  'POST /api/ai/install-sdk': async () => installSdk(),
  'POST /api/ai/propose': async (b) => {
    if (b.save_key && b.api_key) {
      saveEnv({ METACONSOLE_AI_PROVIDER: b.provider, [b.provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY']: b.api_key, ...(b.model ? { METACONSOLE_AI_MODEL: b.model } : {}) });
    }
    const mc = plugin('install/metaconsole.js');
    const schema = await plugin('install/checks.js').checkSchema();
    try {
      return await mc.propose({ provider: b.provider, apiKey: b.api_key, model: b.model, notes: b.notes, schema });
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: err.status || 502 });
    }
  },
  'POST /api/sql/check': async (b) => ({ statements: (b.statements || []).slice(0, 100).map((sql, i) => ({ id: i + 1, ...plugin('install/sqlGuard.js').check(sql) })) }),
  'POST /api/sql/apply': async (b) => {
    const results = await applySql(Array.isArray(b.statements) ? b.statements : []);
    return { results, applied: results.filter((r) => r.ok).length, failed: results.some((r) => !r.ok), schema: publicSchema(await plugin('install/checks.js').checkSchema()) };
  },
  'POST /api/finish': async () => {
    const schema = await plugin('install/checks.js').checkSchema();
    if (!schema.ready) throw Object.assign(new Error('The database still does not match what the plugin needs.'), { status: 409 });
    await plugin('install/state.js').markComplete();
    const env = plugin('install/checks.js').checkEnv();
    shutdown();
    return { done: true, env_ready: env.ready, paths: detect().paths };
  }
};

const handler = async (req, res) => {
  touch();
  // only this machine, only under the name we printed
  const host = String(req.headers.host || '');
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return send(res, 403, { message: 'Forbidden host' });
  const url = new URL(req.url, `http://${host}`);

  if (url.pathname.startsWith('/api/')) {
    if (req.headers['x-setup-token'] !== TOKEN) return send(res, 403, { message: 'Invalid or missing setup token — use the link printed in the terminal.' });
    const route = API[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { message: 'Not found' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      return send(res, 200, await route(body));
    } catch (err) {
      if (!err.status || err.status >= 500) console.error(`[setup] ${req.method} ${url.pathname}: ${err.message}`);
      return send(res, err.status || 500, { message: err.message });
    }
  }

  if (url.pathname === '/' ) { res.writeHead(302, { Location: '/ONDC' }); return res.end(); }
  if (url.pathname === '/ONDC' || url.pathname === '/ONDC/') return send(res, 200, fs.readFileSync(path.join(WIZARD, 'index.html')), MIME['.html']);
  if (url.pathname.startsWith('/ONDC/')) {
    const file = path.normalize(path.join(WIZARD, url.pathname.slice('/ONDC/'.length)));
    if (!file.startsWith(WIZARD) || !exists(file) || isDir(file)) return send(res, 404, 'Not found', 'text/plain');
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  }
  return send(res, 404, 'Not found', 'text/plain');
};

const openBrowser = (link) => {
  if (process.env.ONDC_SETUP_NO_BROWSER) return;
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', link]] : process.platform === 'darwin' ? ['open', [link]] : ['xdg-open', [link]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch { /* print only */ }
};

const listen = (attempt = 0) => {
  server = http.createServer((req, res) => { handler(req, res).catch((err) => send(res, 500, { message: err.message })); });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 10) { port += 1; return listen(attempt + 1); }
    console.error(`Could not start the setup wizard: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const link = `http://localhost:${port}/ONDC?t=${TOKEN}`;
    const pkg = packageInfo();
    console.log(`\n  ONDC Network ${pkg.version ? `v${pkg.version} ` : ''}— setup wizard`);
    console.log(`  Project: ${ROOT}\n`);
    console.log(`  Open:    ${link}\n`);
    console.log('  Only this computer can open it. Press Ctrl+C to stop.\n');
    touch();
    openBrowser(link);
  });
};

if (!exists(PLUGIN) || !exists(WIZARD)) {
  console.error('This ONDC folder is incomplete: plugin/ and setup-wizard/ must sit next to setup.js.');
  process.exit(1);
}
listen();
