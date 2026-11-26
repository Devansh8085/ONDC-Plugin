/**
 * The only SQL the installer will ever run on the website's database — whoever wrote it
 * (MetaConsole AI or a person pasting into the box). Additive changes, and only to the plugin's own
 * objects (names starting with ondcp_, see ../tables.js). The website's tables are never changed:
 *
 *   ALTER TABLE ondcp_t ADD [COLUMN] ... / ADD INDEX|KEY|UNIQUE ...   new columns and indexes
 *   CREATE TABLE IF NOT EXISTS ondcp_t ...                             a missing table
 *   CREATE [OR REPLACE] VIEW ondcp_v AS SELECT ...                     a read-only view over the website's data
 *
 * Anything that removes, rewrites or moves existing data or structure is refused, as is any
 * statement that hides a second one. The server re-checks on apply; it never trusts the browser.
 */
const { isOwn, PREFIX } = require('../tables');

const FORBIDDEN = [
  /\bDROP\b/i, /\bDELETE\b/i, /\bTRUNCATE\b/i, /\bUPDATE\b/i, /\bINSERT\b/i, /\bREPLACE\s+INTO\b/i,
  /\bRENAME\b/i, /\bGRANT\b/i, /\bREVOKE\b/i, /\bINTO\s+(OUT|DUMP)FILE\b/i, /\bLOAD\s+DATA\b/i,
  /\bMODIFY\b/i, /\bCHANGE\b/i, /\bCREATE\s+(USER|TRIGGER|PROCEDURE|FUNCTION|EVENT|DATABASE|SCHEMA)\b/i,
  /\bSET\s+(GLOBAL|PASSWORD)\b/i, /\bSHUTDOWN\b/i, /\bKILL\b/i, /\bALTER\s+(USER|DATABASE|SCHEMA)\b/i,
  /\bDEFINER\s*=/i, /\bSQL\s+SECURITY\b/i
];

// the object's name is the last group
const ALLOWED = [
  { kind: 'add', re: /^ALTER\s+TABLE\s+`?([A-Za-z0-9_]+)`?\s+ADD\s+(COLUMN\s+|INDEX\s+|KEY\s+|UNIQUE\s+|`?[A-Za-z0-9_]+`?\s)/i, name: 1 },
  { kind: 'table', re: /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+`?([A-Za-z0-9_]+)`?\s*\(/i, name: 1 },
  { kind: 'view', re: /^CREATE\s+(OR\s+REPLACE\s+)?VIEW\s+`?([A-Za-z0-9_]+)`?(\s*\([^)]*\))?\s+AS\s+SELECT\s/i, name: 2 }
];

// Strip trailing semicolons and whitespace; comments are not allowed at all (they can hide text).
const normalise = (sql) => String(sql || '').trim().replace(/;+\s*$/, '').trim();

/** { ok, kind, sql, reason } for one statement. */
const check = (raw) => {
  const sql = normalise(raw);
  if (!sql) return { ok: false, sql, reason: 'Empty statement.' };
  if (sql.length > 8000) return { ok: false, sql, reason: 'Statement is too long to review safely.' };
  if (/--|#|\/\*/.test(sql.replace(/'[^']*'/g, "''"))) return { ok: false, sql, reason: 'Comments are not allowed inside statements.' };
  if (sql.replace(/'[^']*'/g, "''").includes(';')) return { ok: false, sql, reason: 'One statement at a time.' };
  // column defaults like `updated_at … ON UPDATE CURRENT_TIMESTAMP` are fine; string literals can't hide keywords
  const scan = sql.replace(/'[^']*'/g, "''").replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(\(\d*\))?/gi, '');
  const bad = FORBIDDEN.find((re) => re.test(scan));
  if (bad) return { ok: false, sql, reason: `Not allowed: ${scan.match(bad)[0].toUpperCase()}. The installer only adds columns, indexes, tables and views.` };
  const allowed = ALLOWED.find((a) => a.re.test(sql));
  if (!allowed) return { ok: false, sql, reason: 'Only ALTER TABLE … ADD, CREATE TABLE IF NOT EXISTS and CREATE VIEW … AS SELECT are allowed.' };
  const name = sql.match(allowed.re)[allowed.name];
  if (!isOwn(name)) {
    return { ok: false, sql, reason: `${name} is not one of the plugin's own tables or views (their names start with ${PREFIX}). The plugin never changes your website's tables: map them instead, or make a view named ${PREFIX}… over them.` };
  }
  // ALTER TABLE … ADD … , DROP … in one statement
  if (allowed.kind === 'add' && /,\s*(DROP|MODIFY|CHANGE|RENAME|ALTER)\b/i.test(sql)) return { ok: false, sql, reason: 'Only ADD clauses are allowed in ALTER TABLE.' };
  return { ok: true, kind: allowed.kind, sql };
};

module.exports = { check };
