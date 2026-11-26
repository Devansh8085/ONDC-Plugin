/**
 * Applies the plugin's migrations/*.sql, each once, recorded in ondcp_migrations.
 * Used by the server's plugin loader and by the setup wizard, so both follow the same rules.
 *
 * Before that, two checks keep the website safe:
 *   - An install from before 2026-11 had its tables named ondc_* (records in the loader's plugin_migrations).
 *     They are renamed to ondcp_* in one RENAME TABLE, but only a table that really is the plugin's
 *     (it has the plugin's columns, see tables.js). A website's own table with an old name is left alone.
 *   - On a new install, an ondcp_* table that the plugin did not make stops the install, naming it.
 *     Nothing is created or changed then.
 *
 * Every migration file is safe to run again, so after the rename they all run once more on the renamed
 * tables; that also fills in a table the old install never had.
 */
const { TABLES, NAMES, MIGRATIONS_TABLE } = require('../tables');

const LEGACY_RECORDS = 'plugin_migrations';

const tablesNow = async (conn) => {
  const [rows] = await conn.query('SELECT TABLE_NAME AS t FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()');
  return new Set(rows.map((r) => r.t));
};

const columnsOf = async (conn, table) => {
  const [rows] = await conn.query('SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
  return new Set(rows.map((r) => r.c));
};

/** What the rename would do. { renames: [[from, to]], left: [{ table, why }] } */
const planRename = async (conn, have = null) => {
  const tables = have || await tablesNow(conn);
  const renames = [];
  const left = [];
  for (const name of NAMES) {
    const { was, has } = TABLES[name];
    if (!tables.has(was)) continue;
    if (tables.has(name)) { left.push({ table: was, why: `${name} is there already` }); continue; }
    // eslint-disable-next-line no-await-in-loop
    const cols = await columnsOf(conn, was);
    if (has.every((c) => cols.has(c))) renames.push([was, name]);
    else left.push({ table: was, why: "it is not the plugin's table (the website's own, kept as it is)" });
  }
  return { renames, left };
};

/** Did an install from before the ondcp_ names run here? */
const oldInstall = async (conn, key, tables) => {
  if (!tables.has(LEGACY_RECORDS)) return false;
  const [rows] = await conn.query(`SELECT COUNT(*) AS n FROM \`${LEGACY_RECORDS}\` WHERE plugin = ?`, [key]);
  return Number(rows[0].n) > 0;
};

/** ondcp_* tables the plugin did not make (a new install only). */
const strangers = (tables) => NAMES.filter((t) => tables.has(t));

class InstallBlocked extends Error {}

/**
 * Bring the database up to date. Resolves to { applied: [files], renamed: [[from, to]], left: [...] }.
 * `statements(sql)` splits a file into statements (the loader's splitter).
 */
const run = async (conn, { files, read, key, statements, log = () => {} }) => {
  const out = { applied: [], renamed: [], left: [] };
  let tables = await tablesNow(conn);

  if (!tables.has(MIGRATIONS_TABLE)) {
    if (await oldInstall(conn, key, tables)) {
      const { renames, left } = await planRename(conn, tables);
      if (renames.length) {
        await conn.query(`RENAME TABLE ${renames.map(([a, b]) => `\`${a}\` TO \`${b}\``).join(', ')}`);
        log(`renamed ${renames.length} tables to the ondcp_ names`);
      }
      for (const l of left) log(`left ${l.table}: ${l.why}`);
      out.renamed = renames;
      out.left = left;
      tables = await tablesNow(conn);
    } else {
      const found = strangers(tables);
      if (found.length) {
        throw new InstallBlocked(`These tables are already in the database and were not made by the ONDC plugin: ${found.join(', ')}. `
          + 'Nothing was changed. Rename or remove them, then run the setup again.');
      }
    }
  }

  await conn.query(`CREATE TABLE IF NOT EXISTS \`${MIGRATIONS_TABLE}\` (
      plugin VARCHAR(64) NOT NULL, file VARCHAR(191) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (plugin, file))`);
  const [done] = await conn.query(`SELECT file FROM \`${MIGRATIONS_TABLE}\` WHERE plugin = ?`, [key]);
  const applied = new Set(done.map((r) => r.file));
  for (const file of files) {
    if (applied.has(file)) continue;
    // eslint-disable-next-line no-await-in-loop
    for (const sql of statements(read(file))) await conn.query(sql);
    // eslint-disable-next-line no-await-in-loop
    await conn.query(`INSERT INTO \`${MIGRATIONS_TABLE}\` (plugin, file) VALUES (?, ?)`, [key, file]);
    log(`applied ${file}`);
    out.applied.push(file);
  }
  return out;
};

module.exports = { run, planRename, strangers, tablesNow, InstallBlocked, LEGACY_RECORDS };
