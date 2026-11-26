/**
 * Installer checks: the backend's .env against envSpec, and the website's database against schemaSpec.
 * Read-only. Neither check ever returns a secret value.
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { all } = require('../db');
const signing = require('../signing');
const { getPluginEnvPath, readPluginEnvFile } = require('../env');
const envSpec = require('./envSpec');
const { TABLES, PLUGIN_TABLES, PLUGIN_COLUMNS } = require('./schemaSpec');
const { MIGRATIONS_TABLE } = require('../tables');
const getConnectorFiles = () => require('../connector');
const { validate } = require('../connector/validate');

/* ---------- environment ---------- */

// The plugin's dedicated .env file on disk, read fresh: shows what an edit will do before the backend is restarted.
const ENV_FILE = () => getPluginEnvPath();
const readEnvFile = () => readPluginEnvFile();

const firstSet = (source, names) => {
  for (const n of names) {
    const v = source[n];
    if (v !== undefined && String(v).trim() !== '') return { name: n, value: String(v).trim() };
  }
  return null;
};

const mask = (v) => (v.length <= 6 ? '••••' : `••••${v.slice(-4)}`);

/**
 * Per variable: { name, group, required, state, message, value }
 *   state: ok | missing | invalid | restart (in .env but the running server has another value) | empty (optional, unset)
 */
const checkEnv = () => {
  const file = readEnvFile();
  const vars = envSpec.ALL.map((spec) => {
    const names = [spec.name, ...(spec.aliases || [])];
    const inFile = firstSet(file.values, names);
    const live = firstSet(process.env, names);
    const current = inFile || live;
    const base = { name: spec.name, required: Boolean(spec.required), secret: Boolean(spec.secret), hint: spec.hint || null };

    if (!current) {
      return { ...base, state: spec.required ? 'missing' : 'empty', message: spec.required ? 'Not set.' : 'Optional, not set.', value: null };
    }
    const shown = spec.secret ? mask(current.value) : current.value;
    const alias = current.name !== spec.name ? ` (read from the older name ${current.name})` : '';
    const problem = spec.check ? spec.check(current.value) : null;
    if (problem) return { ...base, state: 'invalid', message: problem + alias, value: shown };
    if (inFile && (!live || live.value !== inFile.value)) {
      return { ...base, state: 'restart', message: `Saved in .env — restart the backend to load it.${alias}`, value: shown };
    }
    return { ...base, state: 'ok', message: `Set${alias}.`, value: shown };
  });

  // The two key halves must belong together, or every callback is rejected.
  const pick = (n) => {
    const spec = envSpec.ALL.find((s) => s.name === n);
    return (firstSet(file.values, [n, ...(spec.aliases || [])]) || firstSet(process.env, [n, ...(spec.aliases || [])]))?.value;
  };
  const priv = pick('BPP_SIGN_PRIV_KEY');
  const pub = pick('BPP_SIGN_PUB_KEY');
  const pubRow = vars.find((v) => v.name === 'BPP_SIGN_PUB_KEY');
  if (priv && pub && pubRow.state !== 'invalid') {
    try {
      if (signing.derivePublicKey(priv) !== Buffer.from(pub, 'base64').toString('base64')) {
        pubRow.state = 'invalid';
        pubRow.message = 'Does not match BPP_SIGN_PRIV_KEY — buyer apps would reject every callback.';
      }
    } catch (err) {
      const privRow = vars.find((v) => v.name === 'BPP_SIGN_PRIV_KEY');
      privRow.state = 'invalid';
      privRow.message = `Unusable private key: ${err.message}`;
    }
  }

  const groups = envSpec.GROUPS.map((g) => ({
    key: g.key, title: g.title, note: g.note,
    vars: vars.filter((v) => g.vars.some((s) => s.name === v.name))
  }));
  const count = (s) => vars.filter((v) => v.state === s).length;
  const blocking = vars.filter((v) => v.required && ['missing', 'invalid'].includes(v.state)).length;
  return {
    env_file: { path: ENV_FILE(), found: file.found },
    groups,
    totals: { ok: count('ok'), missing: count('missing'), invalid: count('invalid'), restart: count('restart'), required: vars.filter((v) => v.required).length },
    ready: blocking === 0,
    restart_needed: count('restart') > 0
  };
};

/* ---------- database ---------- */

const enumValues = (columnType) => {
  const m = /^(enum|set)\((.*)\)$/i.exec(columnType || '');
  if (!m) return null;
  return m[2].split(/,(?=(?:[^']*'[^']*')*[^']*$)/).map((s) => s.trim().replace(/^'|'$/g, '').replace(/''/g, "'"));
};

/** Describe every table the plugin touches. Also returns the raw column info the AI step needs. */
const checkSchema = async () => {
  const cols = await all(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, EXTRA AS extra, GENERATION_EXPRESSION AS gen
       FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`
  );
  const uniques = await all(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1`
  );
  const byTable = new Map();
  cols.forEach((r) => {
    if (!byTable.has(r.t)) byTable.set(r.t, new Map());
    byTable.get(r.t).set(r.c, r);
  });
  const isUnique = (t, c) => uniques.some((u) => u.t === t && u.c === c);

  // the fixed native layout is only checked when it was chosen (ONDC_CONNECTOR=native)
  const native = getConnectorFiles().connectorChoice() === 'native';
  const tables = (native ? TABLES : []).map((spec) => {
    const have = byTable.get(spec.name);
    const out = { name: spec.name, purpose: spec.purpose, optional: Boolean(spec.optional), exists: Boolean(have), missing: [], missing_soft: [], problems: [] };
    if (!have) {
      out.ok = false;
      out.problems.push(spec.optional ? 'Table not found (only needed by the admin ONDC order-detail screen).' : 'Table not found.');
      out.missing = [...spec.hard];
      return out;
    }
    out.missing = spec.hard.filter((c) => !have.has(c));
    out.missing_soft = (spec.soft || []).filter((c) => !have.has(c));
    (spec.rules || []).forEach((rule) => {
      const col = have.get(rule.column);
      if (!col) return;
      if (rule.values) {
        const allowed = enumValues(col.type);
        const absent = allowed ? rule.values.filter((v) => !allowed.includes(v)) : [];
        if (absent.length) out.problems.push(`${rule.column} is ${col.type} and does not accept ${absent.map((v) => `'${v}'`).join(', ')}. ${rule.note}`);
      }
      if (rule.nullable && col.nullable !== 'YES') out.problems.push(`${rule.column} is NOT NULL. ${rule.note}`);
      if (rule.unique && !isUnique(spec.name, rule.column)) out.problems.push(`${rule.column} has no UNIQUE index. ${rule.note}`);
      if (rule.generated && !/GENERATED/i.test(col.extra || '') && !col.gen) out.problems.push(`${rule.column} is a plain column. ${rule.note}`);
    });
    out.ok = out.missing.length === 0 && out.problems.length === 0;
    return out;
  });

  // With ondc.mapping.json the site's own tables are read through the mapping: the mapping must validate,
  // and the native table list and products.ondc_* columns no longer apply.
  const mappingFile = getConnectorFiles().MAPPING_FILE;
  let mapping = null;
  if (fs.existsSync(mappingFile)) {
    try {
      const v = await validate(JSON.parse(fs.readFileSync(mappingFile, 'utf8')));
      mapping = { active: true, ok: v.ok, errors: v.errors, warnings: v.warnings };
    } catch (err) {
      mapping = { active: true, ok: false, errors: [{ path: '', message: `ondc.mapping.json: ${err.message}` }], warnings: [] };
    }
  }

  const plugin = {
    missing_tables: PLUGIN_TABLES.filter((t) => !byTable.has(t)),
    missing_columns: mapping || !native ? [] : PLUGIN_COLUMNS.filter(([t, c]) => !byTable.get(t)?.has(c)).map(([t, c]) => `${t}.${c}`),
    // ondcp_* tables that are there before the plugin ever ran: the install stops rather than use them
    conflicts: byTable.has(MIGRATIONS_TABLE) ? [] : PLUGIN_TABLES.filter((t) => byTable.has(t))
  };
  plugin.ok = !plugin.missing_tables.length && !plugin.missing_columns.length && !plugin.conflicts.length;

  const connector = mapping ? 'mapping' : native ? 'native' : 'none';
  const blocking = connector === 'native' ? tables.filter((t) => !t.optional && !t.ok) : [];
  return {
    database: (await all('SELECT DATABASE() AS db'))[0]?.db || null,
    tables,
    plugin,
    totals: { tables: tables.length, ok: tables.filter((t) => t.ok).length, blocking: blocking.length, optional_issues: tables.filter((t) => t.optional && !t.ok).length },
    connector,
    mapping,
    // 'none': not connected yet; the website's tables are not read or written until a mapping is saved
    ready: plugin.ok && (connector === 'mapping' ? mapping.ok : connector === 'native' && blocking.length === 0),
    // raw structure of every table that matters, for MetaConsole AI
    _structure: [...byTable.entries()].map(([t, m]) => ({ table: t, columns: [...m.values()].map((c) => `${c.c} ${c.type}${c.nullable === 'YES' ? ' NULL' : ' NOT NULL'}${c.extra ? ` ${c.extra}` : ''}`) }))
  };
};

module.exports = { checkEnv, checkSchema };
