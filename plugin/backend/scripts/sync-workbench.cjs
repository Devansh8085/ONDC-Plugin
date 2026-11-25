/**
 * Downloads ONDC's official Workbench flows and rules into workbench/specs. Run by hand, by whoever packages
 * the plugin; the server itself never downloads anything:
 *
 *   npm install --no-save js-yaml@4 && node scripts/sync-workbench.cjs
 *
 * Source: https://github.com/ONDC-Official/automation-specifications
 * The flow files contain JavaScript that the server later runs in ONDC's sandbox, so each domain is pinned to
 * a commit. To update, change the commit and review the difference.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const yaml = require('js-yaml');

const REPO = 'https://github.com/ONDC-Official/automation-specifications.git';
const DOMAINS = {
  RET10: '70f0c9d2d024f164054709e30912664034f12d35',
  RET12: '6118ffac0c1f19b8a5591a6f7a6dd2fc5e6710e3',
  RET16: '5e504eeb2c63c43da10fd39e7222ac8b5efea6a6',
};

const OUT = path.join(__dirname, '..', 'workbench', 'specs');
const readYaml = (file) => yaml.load(fs.readFileSync(file, 'utf8'), { schema: yaml.JSON_SCHEMA });
const save = (file, data) => fs.writeFileSync(`${file}.gz`, zlib.gzipSync(JSON.stringify(data), { level: 9 }));

for (const [domain, commit] of Object.entries(DOMAINS)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ondc-spec-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', tmp, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('fetch', '-q', '--depth', '1', REPO, commit);
    git('checkout', '-q', 'FETCH_HEAD');

    const config = path.join(tmp, 'config');
    const flowsDir = path.join(config, 'flows');
    const dest = path.join(OUT, domain);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.join(dest, 'flows'), { recursive: true });

    const index = [];
    for (const entry of readYaml(path.join(flowsDir, 'index.yaml')).flows) {
      if (index.some((f) => f.id === entry.id)) continue; // ONDC lists one RET16 flow twice
      const flow = readYaml(path.join(flowsDir, entry.config.$ref));
      for (const step of flow.steps) { delete step.examples; delete step.steps; }
      flow.transaction_history = [];
      const file = `${entry.id.replace(/[^A-Za-z0-9_-]+/g, '_')}.json`;
      save(path.join(dest, 'flows', file), flow);
      index.push({ id: entry.id, file, tags: entry.tags || [], description: entry.description || '', steps: flow.steps.length });
    }

    const openapi = readYaml(path.join(config, 'specs', 'openapi.yaml'));
    const schemas = {};
    for (const [route, def] of Object.entries(openapi.paths)) {
      const schema = def.post?.requestBody?.content?.['application/json']?.schema;
      if (schema) schemas[route.slice(1)] = schema;
    }
    save(path.join(dest, 'schemas.json'), schemas);
    save(path.join(dest, 'rules.json'), readYaml(path.join(config, 'validations', 'index.yaml')));
    save(path.join(dest, 'index.json'), { domain: `ONDC:${domain}`, version: '1.2.5', commit, flows: index });
    console.log(`${domain}: ${index.length} flows`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
