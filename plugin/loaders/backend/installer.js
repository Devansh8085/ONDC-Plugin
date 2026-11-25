/**
 * Plugin packages: a plugin delivered as ONE folder, installed from the admin panel's Welcome screen.
 *
 * A package is a folder dropped into EITHER plugins folder —
 *   backend/src/plugins/<name>/    or    frontend/src/plugins/<name>/
 * — that holds:
 *   plugin.package.json   { key, name, version, welcome: { … } }   (the Welcome screen's content)
 *   backend/              becomes backend/src/plugins/<key>/
 *   frontend/             becomes frontend/src/plugins/<key>/
 *   loaders/, bootstrap.js  only for a website that has no plugin loaders yet (see bootstrap.js)
 *
 * Neither loader treats a package as an installed plugin (no manifest.js / plugin.jsx at its top),
 * so it sits harmlessly until an admin presses Start.
 *
 * Installing moves files on disk, so it is meant for the development copy: in production
 * (NODE_ENV=production) it is refused unless PLUGINS_ALLOW_INSTALL=true. Commit the result and deploy.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const BACKEND_DIR = __dirname;
const frontendDir = () => path.resolve(process.env.PLUGINS_FRONTEND_DIR || path.join(__dirname, '..', '..', '..', 'frontend', 'src', 'plugins'));
const KEY = /^[a-z0-9][a-z0-9-]{0,40}$/;

const isDir = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
const writable = (dir) => {
  try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; }
};

const isPackage = (dir) => fs.existsSync(path.join(dir, 'plugin.package.json'))
  && isDir(path.join(dir, 'backend')) && isDir(path.join(dir, 'frontend'))
  && !fs.existsSync(path.join(dir, 'manifest.js')) && !fs.existsSync(path.join(dir, 'plugin.jsx'));

/** Every package waiting to be installed: [{ key, name, version, welcome, location, dir }]. */
const findPackages = () => {
  const out = [];
  [['backend', BACKEND_DIR], ['frontend', frontendDir()]].forEach(([location, base]) => {
    if (!isDir(base)) return;
    fs.readdirSync(base, { withFileTypes: true }).forEach((d) => {
      const dir = path.join(base, d.name);
      if (!d.isDirectory() || !isPackage(dir)) return;
      const meta = readJson(path.join(dir, 'plugin.package.json')) || {};
      const key = String(meta.key || d.name).toLowerCase();
      if (!KEY.test(key)) return;
      out.push({ key, name: meta.name || key, version: meta.version || null, welcome: meta.welcome || {}, next: meta.next || null, location, dir });
    });
  });
  return out;
};

const targets = (key) => ({ backend: path.join(BACKEND_DIR, key), frontend: path.join(frontendDir(), key) });

/** Is the plugin installed in both halves? */
const installed = (key) => {
  const t = targets(key);
  return { backend: fs.existsSync(path.join(t.backend, 'manifest.js')), frontend: fs.existsSync(path.join(t.frontend, 'plugin.jsx')) };
};

/** Why this package can't be installed here, or null. */
const blocker = (pkg) => {
  if (process.env.NODE_ENV === 'production' && process.env.PLUGINS_ALLOW_INSTALL !== 'true') {
    return 'This is the production server. Install on your development copy (npm run dev), commit, and deploy as usual.';
  }
  if (!isDir(frontendDir())) return `The frontend plugins folder was not found at ${frontendDir()}. Set PLUGINS_FRONTEND_DIR in backend/.env.`;
  if (!writable(BACKEND_DIR) || !writable(frontendDir())) return 'The server cannot write to the plugins folders.';
  const t = targets(pkg.key);
  const done = installed(pkg.key);
  if (done.backend && path.resolve(t.backend) !== path.resolve(pkg.dir)) return `${pkg.key} is already installed in the backend. Remove backend/src/plugins/${pkg.key} first to reinstall.`;
  if (done.frontend && path.resolve(t.frontend) !== path.resolve(pkg.dir)) return `${pkg.key} is already installed in the frontend. Remove frontend/src/plugins/${pkg.key} first to reinstall.`;
  return null;
};

/**
 * Move the package's halves into place. The package is staged in a temp folder first — its own
 * folder can be one of the targets (plugins/ondc → plugins/ondc) — and put back if anything fails.
 */
const install = (pkg) => {
  const reason = blocker(pkg);
  if (reason) throw Object.assign(new Error(reason), { status: 409 });
  const t = targets(pkg.key);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), `plugin-${pkg.key}-`));
  fs.cpSync(pkg.dir, stage, { recursive: true });
  fs.rmSync(pkg.dir, { recursive: true, force: true });
  try {
    fs.cpSync(path.join(stage, 'backend'), t.backend, { recursive: true });
    fs.cpSync(path.join(stage, 'frontend'), t.frontend, { recursive: true });
    // keep the package description with the backend half, so this site can pack the plugin again
    fs.copyFileSync(path.join(stage, 'plugin.package.json'), path.join(t.backend, 'plugin.package.json'));
  } catch (err) {
    [t.backend, t.frontend].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
    fs.cpSync(stage, pkg.dir, { recursive: true });
    throw err;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  console.log(`[plugins] ${pkg.key} installed: ${t.backend} + ${t.frontend}`);
  return t;
};

module.exports = { findPackages, blocker, install, installed, targets };
