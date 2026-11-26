#!/usr/bin/env node
'use strict';
/**
 * ONDC Network — setup wizard.
 *
 *   1. Put this ONDC folder in your project root (next to your backend and website, whatever they are called).
 *   2. Run:  node ONDC/setup.js
 *   3. Your browser opens the wizard. It finds your backend, website, admin panel, sidebar, .env and database
 *      (discover.js, checked by MetaConsole AI); you confirm. Then it installs (or updates) the plugin and walks you through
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
const discover = require('./discover');
const bridge = require('./bridge');

const HERE = __dirname;
const PLUGIN = path.join(HERE, 'plugin');
const WIZARD = path.join(HERE, 'setup-wizard');
const ROOT = path.resolve(HERE, '..');
const KEY = 'ondc';
let chdirDone = false; // true once the installed plugin's code has been loaded from the backend
const TOKEN = crypto.randomBytes(18).toString('hex');
const IDLE_MS = 60 * 60 * 1000;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const exists = (p) => fs.existsSync(p);
const slash = (p) => p.replace(/\\/g, '/');
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/') || '.';

/* ───────────────────────── project detection ───────────────────────── */

// discover.js finds every part; what you (or the AI) chose is kept in ONDC/ondc.project.json (paths only)
const CHOICES_FILE = path.join(HERE, 'ondc.project.json');
// a file from another project (this folder was copied from somewhere else) is ignored
const saved = (() => { const s = readJson(CHOICES_FILE) || {}; return s.root && path.resolve(s.root) === ROOT ? s : {}; })();
let choices = saved.choices || {};
let chosenBy = saved.by || {};
let aiInfo = saved.ai || null;
let confirmed = false;
let project = null;
let MAP = {};
let BACKEND = null;
let FRONTEND = null; // the app that holds the admin panel
let PLUGINS = {};
let TARGET = {};

const rescan = () => {
  const result = discover.scan(ROOT, { choices, by: chosenBy });
  if (chdirDone && (result.map.backend !== MAP.backend || result.map.backendEnv !== MAP.backendEnv || result.map.dbConfig !== MAP.dbConfig)) {
    throw Object.assign(new Error('The backend is already in use by this wizard. Stop it (Ctrl+C), run node ONDC/setup.js again, then change it.'), { status: 409 });
  }
  if (process.env.NODE_ENV === 'production' && !/^(1|true|yes)$/i.test(process.env.PLUGINS_ALLOW_INSTALL || '')) {
    result.blockers.push('This looks like a live server (NODE_ENV=production). Install on your development copy, then commit and deploy. To install here anyway, set PLUGINS_ALLOW_INSTALL=true.');
  }
  project = result;
  MAP = result.map;
  BACKEND = MAP.backend ? path.join(ROOT, MAP.backend) : null;
  FRONTEND = MAP.admin ? path.join(ROOT, MAP.admin) : null;
  PLUGINS = { backend: BACKEND && path.join(BACKEND, 'src', 'plugins'), frontend: FRONTEND && path.join(FRONTEND, 'src', 'plugins') };
  TARGET = { backend: PLUGINS.backend && path.join(PLUGINS.backend, KEY), frontend: PLUGINS.frontend && path.join(PLUGINS.frontend, KEY) };
  if (isInstalled()) { // a working installation may have been adapted by hand: report, don't stop
    result.warnings.push(...result.blockers);
    result.blockers = [];
  }
};
const saveChoices = () => fs.writeFileSync(CHOICES_FILE, `${JSON.stringify({ root: ROOT, choices, by: chosenBy, ai: aiInfo }, null, 2)}\n`);
// change the choices; the old ones come back when the new ones cannot be used
const choose = (nextChoices, nextBy, nextAi = aiInfo) => {
  const before = [choices, chosenBy, aiInfo];
  [choices, chosenBy, aiInfo] = [nextChoices, nextBy, nextAi];
  try { rescan(); } catch (err) { [choices, chosenBy, aiInfo] = before; throw err; }
  confirmed = false;
  saveChoices();
};
const needConfirmed = () => {
  if (!confirmed) throw Object.assign(new Error('Confirm where everything is first (step 1).'), { status: 409 });
  if (project.blockers.length) throw Object.assign(new Error(project.blockers.join('\n')), { status: 409 });
};

// the AI key for discovery: typed in, from this terminal, or from an installed plugin's own .env
let pendingKey = null;
const aiKey = (b = {}) => {
  if (b.api_key) return { provider: b.provider, apiKey: String(b.api_key).trim() };
  if (pendingKey) return { provider: pendingKey.provider, apiKey: pendingKey.apiKey };
  const file = TARGET.backend ? discover.parseEnv(discover.readText(path.join(TARGET.backend, '.env'))) : {};
  const get = (k) => process.env[k] || file[k];
  const keys = { gemini: get('GEMINI_API_KEY'), claude: get('ANTHROPIC_API_KEY') };
  const provider = [get('METACONSOLE_AI_PROVIDER'), 'gemini', 'claude'].find((p) => keys[p]);
  return provider ? { provider, apiKey: keys[provider] } : null;
};
// a key typed before the plugin exists is written to the plugin .env once there is one
const flushKey = () => {
  if (!pendingKey || !pendingKey.save || !isInstalled()) return;
  saveEnv({ METACONSOLE_AI_PROVIDER: pendingKey.provider, [pendingKey.provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY']: pendingKey.apiKey });
  pendingKey.save = false;
};
const discovery = () => ({ ...discover.toPublic(project), project: path.basename(ROOT), root: ROOT, ai: aiInfo, ai_ready: Boolean(aiKey()), confirmed });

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

/* ───────────────────────── plugin dependencies ───────────────────────── */

// Packages the plugin needs in the website's backend / frontend (oldest major that works).
// Installed into the site itself, never bundled: a second copy of React would break the admin panel.
// `core` packages are your site's own framework: the plugin never installs or upgrades them, it only checks them.
const DEPS = [
  { app: 'backend', name: 'express', major: 4, core: true },
  { app: 'backend', name: 'mysql2', major: 3 },
  { app: 'backend', name: 'dotenv', major: 16 },
  { app: 'backend', name: 'axios', major: 1 },
  { app: 'backend', name: '@anthropic-ai/sdk', major: 1, why: 'MetaConsole AI (optional helper in setup)' },
  // the Workbench: ONDC's own test engine, at the version the flows were checked with
  { app: 'backend', name: '@ondc/automation-mock-runner', major: 1, version: '1.3.56', why: 'Workbench (ONDC test flows)' },
  { app: 'backend', name: 'jsonpath', major: 1, version: '1.1.1', why: 'Workbench (ONDC test flows)' },
  { app: 'frontend', name: 'react', major: 18, core: true },
  { app: 'frontend', name: 'react-dom', major: 18, core: true },
  { app: 'frontend', name: 'react-router-dom', major: 6, core: true },
  { app: 'frontend', name: 'lucide-react', major: 0, why: 'icons in the ONDC console' }
];
const appDir = (app) => (app === 'backend' ? BACKEND : FRONTEND);
// found the way Node finds it: in the app, or hoisted to a parent folder (npm / yarn workspaces)
const installedVersion = (dep) => {
  const dir = appDir(dep.app);
  if (!dir) return null;
  for (let d = dir; ; d = path.dirname(d)) {
    const pj = readJson(path.join(d, 'node_modules', ...dep.name.split('/'), 'package.json'));
    if (pj && pj.version) return String(pj.version);
    if (path.dirname(d) === d || !path.relative(ROOT, d) || path.relative(ROOT, d).startsWith('..')) break;
  }
  try { return String(require(require.resolve(`${dep.name}/package.json`, { paths: [dir] })).version); } catch { return null; }
};
const installedMajor = (dep) => { const v = installedVersion(dep); return v ? Number(v.split('.')[0]) : null; };
// a site on react-router 7 without react-router-dom must not get a second router
const deps = () => DEPS.map((d) => (d.name === 'react-router-dom' && project.site.router === 'react-router' ? { ...d, name: 'react-router', major: 7 } : d));
/** Absent packages the plugin may add (never a newer major of one your site already has). */
const missingDeps = () => deps().filter((d) => appDir(d.app) && !d.core && installedMajor(d) === null);
/** Packages your site has at a version the plugin cannot use: setup stops, nothing is upgraded. */
const depConflicts = () => deps().filter((d) => appDir(d.app)).map((d) => ({ ...d, have: installedVersion(d) })).filter((d) => (d.core && !d.have) || (d.have && Number(d.have.split('.')[0]) < d.major))
  .map((d) => (d.have ? `Your ${d.app === 'backend' ? 'backend' : 'admin panel'} uses ${d.name} ${d.have}; the plugin needs ${d.major} or newer. Upgrade it yourself when you are ready, then run setup again: setup never upgrades your site's packages.`
    : `Your ${d.app === 'backend' ? 'backend' : 'admin panel'} has no ${d.name}. The plugin needs ${d.name} ${d.major} or newer.`));
// the package manager your project already uses (its lock file), so no second lock file appears
const managerOf = (dir) => {
  for (let d = dir; ; d = path.dirname(d)) {
    if (exists(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm';
    if (exists(path.join(d, 'yarn.lock'))) return 'yarn';
    if (exists(path.join(d, 'package-lock.json'))) return 'npm';
    if (path.dirname(d) === d || !path.relative(ROOT, d) || path.relative(ROOT, d).startsWith('..')) return 'npm';
  }
};

// one background install at a time; the page polls its progress
let depJob = { status: 'idle', total: 0, done: 0, startedAt: 0, stepStartedAt: 0, error: null };
const EXPECTED_MS = 25000; // a typical single package install, for a smooth progress bar between packages

const depProgress = () => {
  const j = depJob;
  if (j.status === 'done') return 100;
  if (!j.total) return 0;
  const within = j.status === 'running' ? Math.min(0.92, (Date.now() - j.stepStartedAt) / EXPECTED_MS) : 0;
  return Math.min(99, Math.round(((j.done + within) / j.total) * 100));
};

const npmInstall = (dir, spec) => new Promise((resolve) => {
  const win = process.platform === 'win32';
  const tool = managerOf(dir);
  const args = { npm: ['install', spec, '--no-audit', '--no-fund', '--loglevel=error'], yarn: ['add', spec], pnpm: ['add', spec] }[tool];
  const child = spawn(win ? `${tool}.cmd` : tool, args, { cwd: dir, shell: win });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('error', (err) => resolve({ ok: false, out: err.message }));
  child.on('close', (code) => resolve({ ok: code === 0, out }));
});

// packages the wizard added, so uninstall.js --code can say how to take them out again
const rememberPackage = (dep) => {
  try {
    const file = path.join(PLUGINS.backend || path.join(BACKEND, 'src', 'plugins'), 'ondc-install.json');
    const list = readJson(file) || { created: [], edited: [] };
    list.packages = (list.packages || []).filter((p) => p.name !== dep.name);
    list.packages.push({ name: dep.name, app: rel(appDir(dep.app)), tool: managerOf(appDir(dep.app)) });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(list, null, 2)}
`);
  } catch (err) { console.warn(`[setup] package not recorded: ${err.message}`); }
};

const startDepInstall = () => {
  if (depJob.status === 'running') return;
  const todo = missingDeps();
  depJob = { status: todo.length ? 'running' : 'done', total: todo.length, done: 0, startedAt: Date.now(), stepStartedAt: Date.now(), error: null };
  if (!todo.length) return;
  (async () => {
    for (const dep of todo) {
      depJob.stepStartedAt = Date.now();
      // "name@major" (no ^ — Windows' shell would eat it): npm picks the newest release of that major
      const res = await npmInstall(appDir(dep.app), `${dep.name}@${dep.version || dep.major || 'latest'}`);
      if (!res.ok) {
        depJob.status = 'error';
        depJob.error = res.out.split(/\r?\n/).filter(Boolean).slice(-6).join('\n') || 'npm install failed';
        console.error(`[setup] dependency install failed:\n${depJob.error}`);
        return;
      }
      depJob.done += 1;
      rememberPackage(dep);
    }
    depJob.status = missingDeps().length ? 'error' : 'done';
    if (depJob.status === 'error') depJob.error = 'Some dependencies are still missing after installing. Run npm install in the backend and frontend, then try again.';
  })();
};

const depStatus = () => {
  const todo = missingDeps();
  const conflicts = depConflicts();
  return {
    status: depJob.status, percent: depProgress(), done: depJob.done, total: depJob.total, missing: todo.length, ready: todo.length === 0 && !conflicts.length, error: depJob.error,
    // what would be added, and where, shown before anything is installed
    list: todo.map((d) => ({ name: d.name, version: d.version || (d.major ? `${d.major}.x` : 'latest'), app: rel(appDir(d.app)), why: d.why || 'used by the plugin', tool: managerOf(appDir(d.app)) })),
    conflicts
  };
};

const detect = () => {
  const pkg = packageInfo();
  const inst = isInstalled() ? installedInfo() || { version: '?' } : null;
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const missing = missingDeps().length;
  const loaders = {
    backend: Boolean(PLUGINS.backend && exists(path.join(PLUGINS.backend, 'index.js')) && exists(path.join(PLUGINS.backend, 'installer.js'))),
    frontend: Boolean(PLUGINS.frontend && exists(path.join(PLUGINS.frontend, 'index.js')))
  };
  // install: not there yet · repair: plugin there but a loader is missing · update: this package is newer
  // current: installed and complete (same or newer version) — nothing to install, just continue
  let mode = 'install';
  if (inst) {
    if (!loaders.backend || !loaders.frontend) mode = 'repair';
    else mode = cmpVersion(pkg.version, inst.version) > 0 ? 'update' : 'current';
  }
  const checks = [
    { key: 'backend', label: 'Backend found', ok: Boolean(BACKEND), detail: BACKEND ? rel(BACKEND) : 'Not found: go back to step 1' },
    { key: 'frontend', label: 'Admin panel found', ok: Boolean(FRONTEND), detail: FRONTEND ? rel(FRONTEND) : 'Not found: go back to step 1' },
    ...(project.blockers.length ? [{ key: 'layout', label: 'Project layout', ok: false, detail: project.blockers.join(' ') }] : []),
    { key: 'node', label: `Node.js ${process.versions.node}`, ok: nodeMajor >= 18, detail: nodeMajor >= 18 ? 'Version 18 or newer' : 'Needs Node.js 18 or newer' },
    ...depConflicts().map((text, i) => ({ key: `conflict${i}`, label: 'Your site\u2019s packages', ok: false, detail: text })),
    { key: 'deps', label: 'Plugin dependencies', ok: missing === 0, detail: missing === 0 ? 'Everything the plugin needs is installed' : `${missing} missing ${missing === 1 ? 'dependency' : 'dependencies'} for the plugin` },
    { key: 'loaders', label: 'Plugin loaders', ok: true, info: true, detail: loaders.backend && loaders.frontend ? 'Already set up' : 'Will be added in the next step' }
  ];
  const warnings = [];
  if (process.env.NODE_ENV === 'production') warnings.push('NODE_ENV is production. Install on your development copy, then commit and deploy.');
  if (isDir(path.join(ROOT, '.git'))) warnings.push('This project is a git repository: after setup, commit the new plugin folders so your deploy picks them up.');
  return {
    project: path.basename(ROOT), root: ROOT,
    package: { name: pkg.name || 'ONDC Network', version: pkg.version || null },
    installed: inst ? { version: inst.version } : null,
    mode, loaders, checks, warnings, deps: depStatus(),
    paths: { backend: BACKEND && rel(BACKEND), frontend: FRONTEND && rel(FRONTEND), pluginBackend: TARGET.backend && rel(TARGET.backend), pluginFrontend: TARGET.frontend && rel(TARGET.frontend) },
    ready: checks.filter((c) => !c.info).every((c) => c.ok)
  };
};

/* ───────────────────────── step 1: install / update ───────────────────────── */

const clearPluginCache = () => {
  Object.keys(require.cache).forEach((k) => {
    if (TARGET.backend && k.startsWith(TARGET.backend)) delete require.cache[k];
  });
};

const install = async () => {
  needConfirmed();
  const info = detect();
  if (!info.ready) throw Object.assign(new Error('Fix the items marked in step 0 first.'), { status: 409 });
  const steps = [];
  const step = (label, detail, status = 'done') => steps.push({ label, detail, status });

  // 1. plugin folders
  [PLUGINS.backend, PLUGINS.frontend].forEach((dir) => {
    if (!isDir(dir)) { fs.mkdirSync(dir, { recursive: true }); step('Created folder', rel(dir)); }
    else step('Folder found', rel(dir));
  });

  // 2. loaders + connecting lines (idempotent; every edited file of yours is copied to <file>.ondc-bak first)
  let linked;
  try {
    linked = bridge.bootstrap(ROOT, PLUGIN, MAP, project.site, { fields: project.dbFields });
  } catch (err) {
    console.error(`[setup] connecting the plugin failed: ${err.message}`);
    throw Object.assign(new Error(`The plugin could not be connected to your site: ${err.message}. Nothing was copied.`), { status: 500 });
  }
  const report = linked.report;
  step('Plugin loaders', `${report.filter((r) => r.status === 'added').length} added, ${report.filter((r) => r.status === 'present').length} already there`);

  // 3. back up an existing install. Kept from it: the plugin's settings (.env) and your data mapping.
  // The backup itself never holds the .env (private keys).
  const KEEP = ['.env', 'ondc.mapping.json', 'ondc.mapping.json.bak', '.ondc.mapping.tmp'];
  const kept = {};
  let fallbacks = [];
  let backup = null;
  if (exists(TARGET.backend) || exists(TARGET.frontend)) {
    KEEP.forEach((f) => { const p = path.join(TARGET.backend, f); if (exists(p)) kept[f] = fs.readFileSync(p); });
    const old = installedInfo();
    backup = path.join(HERE, 'backups', `${old?.version || 'unknown'}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(backup, { recursive: true });
    const noSecrets = (src) => path.basename(src) !== '.env';
    if (exists(TARGET.backend)) fs.cpSync(TARGET.backend, path.join(backup, 'backend'), { recursive: true, filter: noSecrets });
    if (exists(TARGET.frontend)) fs.cpSync(TARGET.frontend, path.join(backup, 'frontend'), { recursive: true });
    fs.rmSync(TARGET.backend, { recursive: true, force: true });
    fs.rmSync(TARGET.frontend, { recursive: true, force: true });
    step('Backed up previous version', `${rel(backup)} (without the .env)`);
  }
  const putBack = () => Object.entries(kept).forEach(([f, body]) => fs.writeFileSync(path.join(TARGET.backend, f), body));

  // 4. copy the two halves (never a .env or a mapping from the package)
  const fromPackage = (src) => !KEEP.includes(path.basename(src));
  try {
    fs.cpSync(path.join(PLUGIN, 'backend'), TARGET.backend, { recursive: true, filter: fromPackage });
    fs.cpSync(path.join(PLUGIN, 'frontend'), TARGET.frontend, { recursive: true, filter: fromPackage });
    fs.copyFileSync(path.join(PLUGIN, 'plugin.package.json'), path.join(TARGET.backend, 'plugin.package.json'));
    putBack();
    fallbacks = bridge.adapt(TARGET.backend, TARGET.frontend, project.site);
  } catch (err) {
    fs.rmSync(TARGET.backend, { recursive: true, force: true });
    fs.rmSync(TARGET.frontend, { recursive: true, force: true });
    if (backup) { // put the previous version back, with its settings and mapping
      if (exists(path.join(backup, 'backend'))) fs.cpSync(path.join(backup, 'backend'), TARGET.backend, { recursive: true });
      if (exists(path.join(backup, 'frontend'))) fs.cpSync(path.join(backup, 'frontend'), TARGET.frontend, { recursive: true });
      putBack();
    }
    throw err;
  }
  const ignored = keepOutOfGit();
  if (ignored) step('Kept secrets out of git', ignored);
  step('Copied backend', rel(TARGET.backend));
  step('Copied frontend', rel(TARGET.frontend));
  step('Linked to your site', fallbacks.length ? `No ${fallbacks.join(' or ')} found on your site: a simple replacement is used (frontend host.js)` : 'Database, login, permissions and API client', fallbacks.length ? 'warn' : 'done');
  if (Object.keys(kept).length) step('Kept from your previous install', Object.keys(kept).filter((f) => !f.endsWith('.bak') && !f.endsWith('.tmp')).join(', '));
  clearPluginCache();

  try { flushKey(); } catch (err) { step('MetaConsole AI key', `Not saved: ${err.message}`, 'warn'); }

  // 5. database tables
  let migrations = [];
  try {
    migrations = await runMigrations();
    step('Database tables', migrations.length ? `Applied ${migrations.join(', ')}` : 'Already up to date');
  } catch (err) {
    step('Database tables', `Not created yet: ${err.message} — the Database step can fix this.`, 'warn');
  }

  const next = writeNextSteps(linked);
  step('What is left to do', next);
  return { steps, bootstrap: report, manual: linked.manual, backup: backup && rel(backup), next_steps: next, detect: detect() };
};

/** The plugin .env (private keys) and the wizard's backup copies never go into git. */
const keepOutOfGit = () => {
  if (!BACKEND) return null;
  const file = path.join(BACKEND, '.gitignore');
  const before = exists(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = ['src/plugins/*/.env', '*.ondc-bak', '*.new'].filter((l) => !before.split(/\r?\n/).includes(l));
  if (!lines.length) return null;
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync(file, `${before.replace(/\s*$/, '')}${before ? eol + eol : ''}# added by the ONDC plugin${eol}${lines.join(eol)}${eol}`);
  return `${rel(file)}: ${lines.join(', ')}`;
};

/** Everything still to do by hand, kept in the plugin folder (the wizard's own screen is gone after Finish). */
const writeNextSteps = (linked) => {
  const file = path.join(TARGET.backend, 'ONDC-NEXT-STEPS.md');
  const manual = linked.manual.map((m) => `### ${m.file}\n\n\`\`\`\n${m.code}\n\`\`\`\n`).join('\n');
  const body = `# ONDC plugin: what is left to do

Written by the setup wizard on ${new Date().toISOString().slice(0, 10)}. Delete this file when everything below is done.

## 1. Lines to add by hand

${manual || 'Nothing: every connecting line was added for you.'}

The order line matters most: without it buyer apps never hear that an order was packed, shipped or delivered.
Call it after every order status change, shipment booking and courier scan in your backend.
\`orderId\` is your own order id; the plugin ignores orders that did not come from ONDC.

## 2. Restart

Restart your backend and your admin panel. The ONDC console is under **Sales channels → ONDC network**.

## 3. When you deploy

- Deploy \`${rel(PLUGINS.backend)}\` and \`${rel(PLUGINS.frontend)}\` with the rest of your code.
- Put \`${rel(TARGET.backend)}/.env\` on your server yourself. It holds your private keys and is kept out of git.
- \`${rel(TARGET.backend)}/ondc.mapping.json\` (how the plugin reads your tables) should be deployed too.

## 4. Taking it out again

- In the console: **Settings → Uninstall ONDC**. Or, from \`${rel(BACKEND)}\`: \`node ${slash(path.relative(BACKEND, TARGET.backend))}/scripts/uninstall.js\`.
- Both save a copy of the ONDC data, settings and mapping first, then remove the tables, the added lines, the generated files and the folders.
- Take your order line out first: the uninstall stops, and names the file, while your own code still uses the plugin.
`;
  fs.writeFileSync(file, body);
  return rel(file);
};

/* ───────────────────────── using the installed plugin ───────────────────────── */

const plugin = (file) => {
  if (!isInstalled()) throw Object.assign(new Error('Install the plugin first (step 1).'), { status: 409 });
  if (!chdirDone) { // the site's .env and node_modules resolve from here
    process.chdir(BACKEND);
    chdirDone = true;
    // a .env that is not at backend/.env: the site loads it its own way, so load it here too
    if (MAP.backendEnv && path.join(ROOT, MAP.backendEnv) !== path.join(BACKEND, '.env')) {
      Object.entries(discover.parseEnv(discover.readText(path.join(ROOT, MAP.backendEnv)))).forEach(([k, v]) => { if (process.env[k] === undefined) process.env[k] = v; });
    }
  }
  return require(path.join(TARGET.backend, file));
};
const pool = () => plugin('db.js').pool;

// Same rules as the plugin loader: the plugin's own migrator (install/migrate.js), records in ondcp_migrations.
const runMigrations = async () => {
  const manifest = plugin('manifest.js');
  const dir = path.join(TARGET.backend, manifest.migrations || 'migrations');
  if (!isDir(dir)) return [];
  const statements = require(path.join(PLUGINS.backend, 'index.js')).statements;
  const conn = await pool().getConnection();
  try {
    const { applied } = await plugin(manifest.migrator || 'install/migrate.js').run(conn, {
      files: fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort(),
      read: (file) => fs.readFileSync(path.join(dir, file), 'utf8'),
      key: KEY, statements, log: (line) => console.log(`  ${line}`),
    });
    return applied;
  } finally {
    conn.release();
  }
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
const shutdown = (ms = 1500) => setTimeout(() => { console.log('\nSetup finished — wizard stopped.'); process.exit(0); }, ms);

// Where to send the browser after setup: the frontend dev server (setup runs on a development copy),
// else FRONTEND_URL from the site's .env, else Vite's default.
const siteUrl = () => {
  for (const name of ['vite.config.js', 'vite.config.mjs', 'vite.config.ts']) {
    const file = FRONTEND && path.join(FRONTEND, name);
    if (!file || !exists(file)) continue;
    const m = /\bport\s*:\s*(\d{2,5})/.exec(fs.readFileSync(file, 'utf8'));
    if (m) return `http://localhost:${m[1]}`;
  }
  return (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
};

/**
 * Remove this ONDC folder (setup.js, the wizard page, the package, backups) so the wizard can't be
 * opened again. The plugin itself already lives in backend/ and frontend/. Guarded: only a folder
 * named ONDC, directly in the project root, that holds this very setup.js.
 */
let finished = false;
/** Why this folder must not be deleted, or null: only a developer's own git copy of the package is kept. */
const keepReason = () => (exists(path.join(HERE, '.git')) ? 'it is a git repository (your own copy of the package)' : null);

/**
 * Once setup is finished on this site the wizard is closed: a copy of this folder put back later cannot rewrite the
 * settings, the database or the code. Only a newer version (an update) may run.
 */
const CLOSED = 'ONDC is already set up on this website, so the setup wizard is closed. Manage it in your admin panel (ONDC network). '
  + 'To install it again, first remove it there (Settings → Uninstall ONDC). A newer version of the plugin can still be installed as an update.';
let closedCache = null;
const wizardClosed = async () => {
  if (closedCache !== null) return closedCache;
  if (!isInstalled() || cmpVersion(packageInfo().version, (installedInfo() || {}).version) > 0) return false;
  try { closedCache = Boolean(await plugin('install/state.js').isSetupComplete()); } catch { closedCache = false; }
  return closedCache;
};
const removeSetupFolder = () => {
  const ok = path.basename(HERE).toLowerCase() === 'ondc' && path.dirname(HERE) === ROOT && exists(path.join(HERE, 'setup.js')) && isInstalled();
  if (!ok) return { removed: false, error: 'This folder does not look like the ONDC setup folder in a project root, so it was left alone.' };
  const why = keepReason();
  if (why) return { removed: false, error: `The setup folder was kept because ${why}. Delete it yourself when you no longer need it.` };
  try {
    fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return { removed: !exists(HERE) };
  } catch (err) {
    return { removed: false, error: `${err.message} — close any program using it and delete it by hand.` };
  }
};

const API = {
  // step 1: where everything is
  'GET /api/discover': async () => { rescan(); return discovery(); },
  'POST /api/discover/choose': async (b) => {
    const role = discover.ROLES.find((r) => r.key === b.role);
    if (!role) throw Object.assign(new Error('Unknown part.'), { status: 400 });
    const value = discover.validPath(ROOT, role, b.path);
    if (!value) throw Object.assign(new Error(`"${b.path}" is not a suitable ${role.kind === 'dir' ? 'folder' : 'file'} inside this project.`), { status: 422 });
    if (role.kind === 'file' && MAP[role.app] !== '.' && !value.startsWith(`${MAP[role.app]}/`)) {
      throw Object.assign(new Error(`${role.label} must be inside ${MAP[role.app] || `the ${role.app} folder, which was not found`}.`), { status: 422 });
    }
    choose({ ...choices, [role.key]: value }, { ...chosenBy, [role.key]: 'you' });
    return discovery();
  },
  'POST /api/discover/reset': async () => { choose({}, {}, null); return discovery(); },
  'POST /api/discover/ai': async (b) => {
    const cfg = aiKey(b);
    if (!cfg) throw Object.assign(new Error('Enter a Gemini or Claude API key.'), { status: 400 });
    const keep = Object.fromEntries(Object.entries(choices).filter(([k]) => chosenBy[k] === 'you'));
    const out = await discover.askAi(ROOT, { ...cfg, keep });
    if (b.api_key) pendingKey = { ...cfg, save: Boolean(b.save_key) };
    const next = {};
    const by = {};
    out.result.roles.forEach((r) => { if (r.source !== 'scan') { next[r.key] = r.value; by[r.key] = r.source; } });
    choose(next, by, { summary: out.summary, notes: out.notes, dropped: out.dropped });
    return discovery();
  },
  'POST /api/discover/db': async () => discover.testDatabase(ROOT, MAP),
  'POST /api/discover/confirm': async () => {
    rescan();
    if (project.blockers.length) throw Object.assign(new Error(project.blockers.join('\n')), { status: 409 });
    confirmed = true;
    flushKey();
    return { discovery: discovery(), detect: detect() };
  },
  'GET /api/detect': async () => detect(),
  'POST /api/install': async () => install(),
  'GET /api/env': async () => envForm(),
  'POST /api/env': async (b) => ({ ...saveEnv(b.values), form: envForm() }),
  'POST /api/env/keys': async () => {
    const k = plugin('signing.js').generateKeys();
    return { BPP_SIGN_PRIV_KEY: k.signingPrivateKey, BPP_SIGN_PUB_KEY: k.signingPublicKey, BPP_ENC_PRIV_KEY: k.encryptionPrivateKey, BPP_ENC_PUB_KEY: k.encryptionPublicKey };
  },
  'GET /api/schema': async () => publicSchema(await plugin('install/checks.js').checkSchema()),
  // product data (not structure): how much of the catalogue can reach ONDC; shown on Finish, never blocks it
  'GET /api/catalog': async () => plugin('adminController.js').catalogReadiness(),
  'POST /api/migrate': async () => {
    const applied = await runMigrations();
    return { applied, schema: publicSchema(await plugin('install/checks.js').checkSchema()) };
  },
  'GET /api/ai/status': async () => {
    const mc = plugin('install/metaconsole.js');
    return { ...mc.getAiStatus(), config: (({ provider, model }) => ({ provider, model }))(mc.getAiConfig()), defaults: mc.DEFAULT_MODELS, sdk: sdkInstalled() };
  },
  'POST /api/ai/install-sdk': async () => installSdk(),
  'GET /api/deps': async () => depStatus(),
  'POST /api/deps/install': async () => {
    needConfirmed();
    startDepInstall();
    return depStatus();
  },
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
  // MetaConsole Switch (install/switchConnect.js): analyse the site, then connect it part by part
  'POST /api/switch/analyse': async (b) => {
    if (b.save_key && b.api_key) {
      saveEnv({ METACONSOLE_AI_PROVIDER: b.provider, [b.provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY']: b.api_key, ...(b.model ? { METACONSOLE_AI_MODEL: b.model } : {}) });
    }
    await runMigrations(); // the Switch's own tables, needed to read the catalogue through it
    try {
      return await plugin('install/switchConnect.js').analyse({ provider: b.provider, apiKey: b.api_key, model: b.model });
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: err.status || 502 });
    }
  },
  'POST /api/switch/connect': async (b) => {
    if (b.step === 'tables') return { applied: await runMigrations() };
    return plugin('install/switchConnect.js').connect(b.step, b);
  },
  // Data mapping: connect a site whose tables differ, without changing them (install/mapping.js)
  'GET /api/mapping': async () => {
    await runMigrations(); // the mapping connector's own tables
    return plugin('install/mapping.js').state();
  },
  'POST /api/mapping/validate': async (b) => plugin('install/mapping.js').check(b.mapping),
  'POST /api/mapping/preview': async (b) => plugin('install/mapping.js').preview(b.mapping, 5),
  'POST /api/mapping/dry-run': async (b) => plugin('install/mapping.js').dryRun(b.mapping),
  'POST /api/mapping/save': async (b) => {
    const result = await plugin('install/mapping.js').save(b.mapping);
    return { ...result, schema: publicSchema(await plugin('install/checks.js').checkSchema()) };
  },
  'POST /api/mapping/remove': async () => ({ ...plugin('install/mapping.js').remove(), schema: publicSchema(await plugin('install/checks.js').checkSchema()) }),
  'POST /api/mapping/draft': async (b) => {
    if (b.save_key && b.api_key) {
      saveEnv({ METACONSOLE_AI_PROVIDER: b.provider, [b.provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY']: b.api_key, ...(b.model ? { METACONSOLE_AI_MODEL: b.model } : {}) });
    }
    try {
      return await plugin('install/mapping.js').draft({ provider: b.provider, apiKey: b.api_key, model: b.model, notes: b.notes });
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
    finished = true;
    return { done: true, env_ready: env.ready, paths: detect().paths, redirect: siteUrl(), can_remove: !keepReason(), keep_reason: keepReason() };
  },
  // after Finish: delete this ONDC folder (setup files, package, backups) so the wizard cannot be run again, then stop
  'POST /api/cleanup': async () => {
    if (!finished) throw Object.assign(new Error('Finish the setup first.'), { status: 409 });
    const result = removeSetupFolder();
    console.log(result.removed ? `\nRemoved ${HERE}` : `\nCould not remove ${HERE}: ${result.error}`);
    shutdown(800);
    return { ...result, folder: rel(HERE), redirect: siteUrl() };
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
    // a finished site: only looking around is allowed, nothing is installed or changed
    if (!(req.method === 'GET' && url.pathname === '/api/discover') && !(finished && url.pathname === '/api/cleanup') && await wizardClosed().catch(() => false)) {
      return send(res, 409, { message: CLOSED, code: 'setup_closed' });
    }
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
rescan();
listen();
