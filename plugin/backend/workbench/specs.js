/** Reads ONDC's official flows and rules from workbench/specs (made by scripts/sync-workbench.cjs). */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, 'specs');

class WorkbenchError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const cache = new Map();

/** `file` comes from our own index, never from a request. */
const read = (domain, file) => {
  const short = String(domain).replace(/^ONDC:/, '');
  if (!/^[A-Z0-9]+$/.test(short)) throw new WorkbenchError(404, 'Unknown domain');
  const full = path.join(ROOT, short, `${file}.gz`);
  if (!cache.has(full)) {
    if (!fs.existsSync(full)) throw new WorkbenchError(404, `No Workbench files for ${domain}`);
    cache.set(full, JSON.parse(zlib.gunzipSync(fs.readFileSync(full)).toString('utf8')));
  }
  return cache.get(full);
};

const listDomains = () => (fs.existsSync(ROOT) ? fs.readdirSync(ROOT).filter((d) => fs.existsSync(path.join(ROOT, d, 'index.json.gz'))).map((d) => `ONDC:${d}`) : []);

const loadIndex = (domain) => read(domain, 'index.json');
const loadRules = (domain) => read(domain, 'rules.json');
const loadSchemas = (domain) => read(domain, 'schemas.json');

const loadFlow = (domain, flowId) => {
  const info = loadIndex(domain).flows.find((f) => f.id === flowId);
  if (!info) throw new WorkbenchError(404, 'Unknown flow');
  return { info, config: structuredClone(read(domain, `flows/${info.file}`)) };
};

module.exports = { WorkbenchError, listDomains, loadIndex, loadRules, loadSchemas, loadFlow };
