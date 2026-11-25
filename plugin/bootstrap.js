#!/usr/bin/env node
/**
 * One-time setup of the plugin system on a website that doesn't have it yet. Ships inside every
 * plugin package as bootstrap.js; run it from wherever the package folder sits:
 *
 *   node backend/src/plugins/ondc/bootstrap.js        (or frontend/src/plugins/ondc/bootstrap.js)
 *   node …/bootstrap.js --dry                         show what would change, write nothing
 *   node …/bootstrap.js --root <dir> --map <json>     use the files the setup wizard found (ONDC/discover.js)
 *
 * It copies the plugin loaders (loaders/ in the package) into backend/src/plugins and
 * frontend/src/plugins, then adds the few lines that connect them to the site (the usual places; --map overrides them):
 *   backend/server.js                         mount the plugins
 *   backend/src/services/permissions.js       plugin permissions in Staff & roles
 *   frontend/src/components/admin/AdminSidebar.jsx    plugin groups in the sidebar
 *   frontend/src/pages/AdminDashboard.jsx     plugin pages (and the install page)
 *   frontend/src/utils/adminAccess.jsx        plugin page permissions
 * Every change is skipped when it's already there, and never forced: if a file doesn't look the
 * way this script expects, it says what to add by hand instead. Run it again any time.
 * Afterwards restart the backend and open the admin panel: the new plugin is in the sidebar under Sales channels.
 */
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const PKG = __dirname;

// the website root: the first folder above us that has backend/ and frontend/
const findRoot = () => {
  let dir = PKG;
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(dir, 'backend', 'package.json')) && fs.existsSync(path.join(dir, 'frontend', 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  return null;
};

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const ROOT = arg('--root') ? path.resolve(arg('--root')) : findRoot();
if (!ROOT) {
  console.error('Could not find the website root (a folder with backend/ and frontend/). Put this package in backend/src/plugins/ or frontend/src/plugins/ first.');
  process.exit(1);
}

/* ---------- where things are (from the wizard's map, else the usual layout) ---------- */

const MAP = arg('--map') ? JSON.parse(fs.readFileSync(arg('--map'), 'utf8')) : {};
const BACKEND = MAP.backend || 'backend';
const ADMIN = MAP.admin || 'frontend';
const under = (base, file) => path.posix.join(base, file);
const FILES = {
  entry: MAP.backendEntry || under(BACKEND, 'server.js'),
  permissions: MAP.permissions || under(BACKEND, 'src/services/permissions.js'),
  db: MAP.dbConfig || under(BACKEND, 'src/config/db.js'),
  auth: MAP.auth || under(BACKEND, 'src/middleware/authMiddleware.js'),
  nav: MAP.adminNav || under(ADMIN, 'src/components/admin/AdminSidebar.jsx'),
  routes: MAP.adminRoutes || under(ADMIN, 'src/pages/AdminDashboard.jsx'),
  access: MAP.adminAccess || under(ADMIN, 'src/utils/adminAccess.jsx'),
  api: MAP.adminApi || under(ADMIN, 'src/services/api.js')
};
const BE_PLUGINS = under(BACKEND, 'src/plugins');
const FE_PLUGINS = under(ADMIN, 'src/plugins');
// the import path of "to" as written inside "from" (both relative to the root)
const imp = (from, to) => {
  const rel2 = path.posix.relative(path.posix.dirname(from), to).replace(/\.(jsx?|tsx?|cjs)$/, '').replace(/\/index$/, '');
  return rel2.startsWith('.') ? rel2 : './' + rel2;
};

const report = [];
const note = (file, status, text, snippet) => report.push({ file, status, text, snippet });
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

/* ---------- files ---------- */

const read = (file) => {
  const raw = fs.readFileSync(file, 'utf8');
  const bom = raw.charCodeAt(0) === 0xfeff;
  const text = bom ? raw.slice(1) : raw;
  return { text, bom, eol: text.includes('\r\n') ? '\r\n' : '\n' };
};
const write = (file, f, text) => {
  if (!DRY) fs.writeFileSync(file, (f.bom ? '﻿' : '') + text);
};

// rewrite: [[text in the loader, text for this site]]
const copyLoader = (from, to, rewrite = []) => {
  const src = path.join(PKG, 'loaders', from);
  const dest = path.join(ROOT, to);
  if (!fs.existsSync(src)) return note(to, 'manual', `loaders/${from} is missing from the package.`);
  let body = fs.readFileSync(src, 'utf8');
  for (const [find, put] of rewrite) {
    if (!body.includes(find)) return note(to, 'manual', `loaders/${from} does not contain ${find} — the package is damaged.`);
    body = body.replace(find, () => put);
  }
  const lf = (s) => s.replace(/\r\n/g, '\n');
  if (!fs.existsSync(dest)) {
    if (!DRY) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body);
    }
    return note(to, 'added', 'plugin loader copied');
  }
  if (lf(body) === lf(fs.readFileSync(dest, 'utf8'))) return note(to, 'present', 'already up to date');
  return note(to, 'manual', `exists and differs from loaders/${from} — compare the two and keep the newer one.`);
};

/**
 * Apply one edit to a file. `has` (string) means it's already done; `edit(text, eol)` returns the
 * new text or null when the file doesn't look as expected (→ printed as a manual step with `snippet`).
 */
const patch = (file, label, { has, edit, snippet }) => {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return note(file, 'manual', `${label}: file not found — add this where it fits:`, snippet);
  const f = read(abs);
  if (has.some((h) => f.text.includes(h))) return note(file, 'present', label);
  const next = edit(f.text, f.eol);
  if (!next || next === f.text) return note(file, 'manual', `${label}: couldn't find where to put it — add by hand:`, snippet);
  write(abs, f, next);
  return note(file, 'added', label);
};

// insert `line` after the last top-of-file import
const afterImports = (line) => (text, eol) => {
  const lines = text.split(eol);
  let last = -1;
  lines.forEach((l, i) => { if (/^import\s.+from\s+['"].+['"];?\s*$/.test(l)) last = i; });
  if (last < 0) return null;
  lines.splice(last + 1, 0, ...line.split('\n'));
  return lines.join(eol);
};

// insert `lines` just before the closing bracket of the literal that starts at `opener` (e.g. "const NAV = [")
const beforeClose = (opener, close, lines) => (text, eol) => {
  const start = text.indexOf(opener);
  if (start < 0) return null;
  const end = text.indexOf(`${eol}${close}`, start);
  if (end < 0) return null;
  let head = text.slice(0, end).replace(/\s+$/, '');
  if (!/[,[{]$/.test(head)) head += ',';
  return `${head}${eol}${lines.join(eol)}${text.slice(end)}`;
};

// insert `lines` right after the line containing `opener`
const afterLine = (opener, lines) => (text, eol) => {
  const i = text.indexOf(opener);
  if (i < 0) return null;
  const lineEnd = text.indexOf(eol, i);
  if (lineEnd < 0) return null;
  return text.slice(0, lineEnd + eol.length) + lines.join(eol) + eol + text.slice(lineEnd + eol.length);
};

const chain = (...steps) => (text, eol) => steps.reduce((t, step) => (t === null ? null : step(t, eol)), text);

/* ---------- run ---------- */

console.log(`\nPlugin bootstrap${DRY ? ' (dry run — nothing is written)' : ''}\nWebsite: ${ROOT}\n`);

const quoted = (s) => `'${s}'`;
const API = [["'../services/api'", quoted(imp(`${FE_PLUGINS}/index.js`, FILES.api))]];
const FE_FROM_BE = path.posix.relative(BE_PLUGINS, FE_PLUGINS).split('/').map(quoted).join(', ');
copyLoader('backend/index.js', `${BE_PLUGINS}/index.js`, [["'../middleware/authMiddleware'", quoted(imp(`${BE_PLUGINS}/index.js`, FILES.auth))]]);
copyLoader('backend/installer.js', `${BE_PLUGINS}/installer.js`, [["'..', '..', '..', 'frontend', 'src', 'plugins'", FE_FROM_BE]]);
copyLoader('frontend/index.js', `${FE_PLUGINS}/index.js`, API);
copyLoader('frontend/PluginWelcome.jsx', `${FE_PLUGINS}/PluginWelcome.jsx`, API);
copyLoader('frontend/PluginOutlet.jsx', `${FE_PLUGINS}/PluginOutlet.jsx`);

const IN_ENTRY = imp(FILES.entry, BE_PLUGINS);
const IN_PERMISSIONS = imp(FILES.permissions, BE_PLUGINS);
const NAV_IMPORT = `import { PLUGIN_NAV, usePluginNavFilter } from '${imp(FILES.nav, FE_PLUGINS)}';`;
const PAGES_IMPORT = `import { PLUGIN_PAGES, PLUGIN_ALIASES } from '${imp(FILES.routes, FE_PLUGINS)}';\nimport { PluginOutlet } from '${imp(FILES.routes, `${FE_PLUGINS}/PluginOutlet`)}';`;
const ACCESS_IMPORT = `import { PLUGIN_PAGES } from '${imp(FILES.access, FE_PLUGINS)}';`;
const MOUNT = `require('${IN_ENTRY}').mount(app, { pool: require('${imp(FILES.entry, FILES.db)}') });`;
patch(FILES.entry, 'mount the plugins after body parsing', {
  has: [`require('${IN_ENTRY}')`],
  snippet: `// Plugins (src/plugins/*) — after express.json(), before your routes and 404 handler\n${MOUNT}`,
  edit: (text, eol) => {
    const lines = text.split(eol);
    let at = -1;
    lines.forEach((l, i) => { if (/app\.use\(\s*express\.(json|urlencoded)\(/.test(l)) at = i; });
    if (at < 0) return null;
    lines.splice(at + 1, 0, '', '// Plugins (src/plugins/*): before the site\'s own routes and the 404 handler', MOUNT);
    return lines.join(eol);
  }
});

patch(FILES.permissions, 'plugin permissions in Staff & roles', {
  has: [`require('${IN_PERMISSIONS}').permissions()`],
  snippet: `// inside the PERMISSIONS array:\n  ...require('${IN_PERMISSIONS}').permissions(),`,
  edit: beforeClose('const PERMISSIONS = [', '];', ['  // areas added by installed plugins (src/plugins/*/manifest.js)', `  ...require('${IN_PERMISSIONS}').permissions()`])
});

patch(FILES.nav, 'plugin groups in the sidebar', {
  has: ['PLUGIN_NAV'],
  snippet: `${NAV_IMPORT}\n// at the end of NAV:\n  { divider: 'Sales channels' },\n  ...PLUGIN_NAV,\n// in the component, and in the children filter:\n  const pluginShows = usePluginNavFilter();\n  item.children.filter((c) => canOpen(c.id) && pluginShows(c.id))`,
  edit: chain(
    afterImports(NAV_IMPORT),
    beforeClose('export const NAV = [', '];', ["  { divider: 'Sales channels' },", '  ...PLUGIN_NAV']),
    (text) => {
      const find = 'item.children.filter((c) => canOpen(c.id))';
      if (!text.includes(find)) return text; // nav still works; only the "hide until set up" filter is missing
      return text.replace(find, 'item.children.filter((c) => canOpen(c.id) && pluginShows(c.id))');
    },
    (text) => (text.includes('pluginShows(c.id)') && !text.includes('usePluginNavFilter()')
      ? text.replace(/(\n[ \t]*)(const visibleNav\b)/, '$1const pluginShows = usePluginNavFilter(); // plugins may hide items (e.g. until setup is done)$1$2')
      : text)
  )
});

patch(FILES.routes, 'plugin pages (and the install page)', {
  has: ['PluginOutlet', 'pluginPage('],
  snippet: `${PAGES_IMPORT}\n// first entry of TAB_ROUTES:\n  ...Object.fromEntries(PLUGIN_PAGES.map((p) => [p.id, p.route])),\n// first entry of ROUTE_ALIASES:\n  ...PLUGIN_ALIASES,\n// where the page is rendered:\n{renderPage() || <PluginOutlet tab={activeTab} onNavigate={setActiveTab} />}`,
  edit: chain(
    afterImports(PAGES_IMPORT),
    afterLine('const TAB_ROUTES = {', ['  // pages added by plugins (src/plugins/*)', '  ...Object.fromEntries(PLUGIN_PAGES.map((p) => [p.id, p.route])),']),
    afterLine('const ROUTE_ALIASES = [', ['  ...PLUGIN_ALIASES,']),
    (text) => (text.includes('{renderPage()}')
      ? text.replace('{renderPage()}', '{renderPage() || <PluginOutlet tab={activeTab} onNavigate={setActiveTab} />}')
      : null)
  )
});

patch(FILES.access, 'plugin page permissions', {
  has: ['PLUGIN_PAGES'],
  snippet: `${ACCESS_IMPORT}\n// first entry of PAGE_PERMISSION:\n  ...Object.fromEntries(PLUGIN_PAGES.map((p) => [p.id, p.permission ?? null])),`,
  edit: chain(
    afterImports(ACCESS_IMPORT),
    afterLine('export const PAGE_PERMISSION = {', ['  // pages added by plugins carry their own permission', '  ...Object.fromEntries(PLUGIN_PAGES.map((p) => [p.id, p.permission ?? null])),'])
  )
});

// order events: where an order changes is different on every site, so this one is always by hand
const hasEmit = (() => {
  try {
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return d.name !== 'node_modules' && d.name !== 'plugins' && walk(p);
      return /\.js$/.test(d.name) && fs.readFileSync(p, 'utf8').includes("emit('order.updated'");
    });
    return walk(path.join(ROOT, BACKEND, 'src'));
  } catch { return false; }
})();
if (hasEmit) note('backend (order code)', 'present', 'order.updated events');
else note('backend (order code)', 'manual', 'tell plugins when an order changes — after every order status change, shipment booking or courier scan add:', "require('../plugins').emit('order.updated', { orderId: order.id, channel: order.channel });");

// the Claude option in MetaConsole AI
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, BACKEND, 'package.json'), 'utf8'));
  if (!pkg.dependencies?.['@anthropic-ai/sdk']) note(under(BACKEND, 'package.json'), 'optional', 'for Claude in MetaConsole AI run in the backend folder:  npm install @anthropic-ai/sdk');
} catch { /* ignore */ }

/* ---------- summary ---------- */

const ICON = { added: '✔ added  ', present: '• already', manual: '✎ by hand', optional: '○ optional' };
report.forEach((r) => {
  console.log(`${ICON[r.status] || r.status}  ${r.file} — ${r.text}`);
  if (r.snippet && r.status === 'manual') console.log(r.snippet.split('\n').map((l) => `             ${l}`).join('\n'));
});
const manual = report.filter((r) => r.status === 'manual').length;
console.log(`\n${manual ? `${manual} step(s) to do by hand (above). ` : ''}Next: restart the backend, start the frontend, and open the admin panel — the new plugin is in the sidebar under Sales channels (its page has the Start button).\n`);
