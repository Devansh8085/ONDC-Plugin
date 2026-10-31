/**
 * The expression language of ondc.mapping.json: how one canonical field is read from a site row.
 * Compiled to SQL, but never by pasting text — identifiers must match /^[A-Za-z0-9_]+$/ and be a
 * real column of the entity's table, and every literal becomes a ? parameter.
 *
 *   "name"                                  a column
 *   { "col": "name" }                       same
 *   { "const": 5 }                          a fixed value
 *   { "concat": [expr, expr, …] }           text joined (NULLs skipped)
 *   { "coalesce": [expr, expr, …] }         first non-NULL
 *   { "multiply": [expr, expr] }            a × b
 *   { "divide": [expr, expr] }              a ÷ b, e.g. paise → rupees: { "divide": ["price_paise", 100] }
 *   { "json": ["attrs", "$.fabric"] }       a value inside a JSON column
 *   { "map": [expr, { "Stoles": "Scarves & Stoles" }, default?] }
 *                                           translate values (e.g. the site's category names → ONDC categories)
 *
 * A bare number is a constant, so { "divide": ["price_paise", 100] } needs no { "const": 100 }.
 */
const IDENT = /^[A-Za-z0-9_]+$/;
const JSON_PATH = /^\$(\.[A-Za-z0-9_]+|\[\d+\])*$/;
const OPS = ['col', 'const', 'concat', 'coalesce', 'multiply', 'divide', 'json', 'map'];
const MAX_MAP = 500;

class MappingError extends Error {}

const ident = (name) => {
  if (typeof name !== 'string' || !IDENT.test(name)) throw new MappingError(`"${name}" is not a valid column or table name`);
  return `\`${name}\``;
};

/**
 * expr → { sql, params, columns } against table alias `alias`. `hasColumn(name)` says whether the
 * table has that column; an unknown one throws, so a typo never reaches the database.
 */
const compile = (expr, alias, hasColumn) => {
  const columns = new Set();
  const walk = (e) => {
    if (typeof e === 'number' || typeof e === 'boolean' || e === null) return { sql: '?', params: [e] };
    if (typeof e === 'string') return walk({ col: e });
    if (typeof e !== 'object' || Array.isArray(e)) throw new MappingError(`cannot read ${JSON.stringify(e)} as an expression`);
    const keys = Object.keys(e);
    if (keys.length !== 1 || !OPS.includes(keys[0])) throw new MappingError(`expected one of ${OPS.join(', ')}, got ${JSON.stringify(e)}`);
    const [op] = keys;
    const arg = e[op];
    if (op === 'col') {
      if (hasColumn && !hasColumn(arg)) throw new MappingError(`column "${arg}" does not exist`);
      columns.add(arg);
      return { sql: `${alias}.${ident(arg)}`, params: [] };
    }
    if (op === 'const') {
      if (arg !== null && typeof arg === 'object') throw new MappingError('const takes a plain value');
      return { sql: '?', params: [arg] };
    }
    if (op === 'json') {
      if (!Array.isArray(arg) || arg.length !== 2 || !JSON_PATH.test(String(arg[1]))) {
        throw new MappingError('json takes ["column", "$.path"]');
      }
      const inner = walk({ col: arg[0] });
      return { sql: `JSON_UNQUOTE(JSON_EXTRACT(${inner.sql}, ?))`, params: [...inner.params, arg[1]] };
    }
    if (op === 'map') {
      const [inner, table, fallback] = Array.isArray(arg) ? arg : [];
      if (!table || typeof table !== 'object' || Array.isArray(table)) throw new MappingError('map takes [expression, { "site value": "result" }, default?]');
      const pairs = Object.entries(table);
      if (!pairs.length || pairs.length > MAX_MAP) throw new MappingError(`map needs 1–${MAX_MAP} entries`);
      const value = walk(inner);
      const other = fallback === undefined ? { sql: 'NULL', params: [] } : walk(fallback);
      return {
        sql: `(CASE ${value.sql} ${pairs.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${other.sql} END)`,
        params: [...value.params, ...pairs.flat(), ...other.params],
      };
    }
    if (!Array.isArray(arg) || !arg.length) throw new MappingError(`${op} takes a list`);
    if ((op === 'multiply' || op === 'divide') && arg.length !== 2) throw new MappingError(`${op} takes exactly two values`);
    const parts = arg.map(walk);
    const params = parts.flatMap((p) => p.params);
    const list = parts.map((p) => p.sql);
    if (op === 'concat') return { sql: `CONCAT_WS('', ${list.join(', ')})`, params };
    if (op === 'coalesce') return { sql: `COALESCE(${list.join(', ')})`, params };
    if (op === 'multiply') return { sql: `(${list[0]} * ${list[1]})`, params };
    return { sql: `(${list[0]} / NULLIF(${list[1]}, 0))`, params };
  };
  const out = walk(expr);
  return { ...out, columns: [...columns] };
};

/** The plain column an expression is, or null when it is anything else (writes need a column). */
const plainColumn = (expr) => {
  if (typeof expr === 'string') return expr;
  if (expr && typeof expr === 'object' && !Array.isArray(expr) && Object.keys(expr).length === 1 && typeof expr.col === 'string') return expr.col;
  return null;
};

/**
 * A filter list → SQL. Each entry is one condition on a column of the entity's own table:
 *   { "column": "state", "equals": "live" } · { "column": "state", "in": ["live", "sale"] }
 *   { "column": "deleted_at", "isNull": true } · { "column": "stock", "notNull": true }
 */
const where = (filters, alias, hasColumn) => {
  const sql = [];
  const params = [];
  for (const f of filters || []) {
    if (!f || typeof f !== 'object') throw new MappingError('a filter is an object');
    if (hasColumn && !hasColumn(f.column)) throw new MappingError(`filter column "${f.column}" does not exist`);
    const col = `${alias}.${ident(f.column)}`;
    if ('equals' in f) {
      sql.push(`${col} = ?`);
      params.push(f.equals);
    } else if (Array.isArray(f.in) && f.in.length) {
      sql.push(`${col} IN (?)`);
      params.push(f.in);
    } else if (f.isNull) {
      sql.push(`${col} IS NULL`);
    } else if (f.notNull) {
      sql.push(`${col} IS NOT NULL`);
    } else {
      throw new MappingError(`filter on "${f.column}" needs equals, in, isNull or notNull`);
    }
  }
  return { sql, params };
};

module.exports = { compile, where, ident, plainColumn, MappingError };
