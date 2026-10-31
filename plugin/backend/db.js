/**
 * Small helpers shared by every ONDC module.
 *
 * JSON columns: MySQL 8 hands mysql2 a parsed object, but MariaDB (local XAMPP)
 * stores JSON as LONGTEXT and hands back a string. Read every JSON column through
 * `json()` and write through `toJson()` so both engines behave the same.
 */
const { db: pool } = require('./host');

const json = (value, fallback = null) => {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const toJson = (value) => (value === undefined || value === null ? null : JSON.stringify(value));

/** ISO-8601 UTC, the format every ONDC table stores its timestamps in. */
const now = () => new Date().toISOString();

/** Rupees (DECIMAL from MySQL, string or number) -> integer paise. */
const toPaise = (rupees) => Math.round(Number(rupees || 0) * 100);

/** Integer paise -> "123.45", the only money format ONDC accepts. */
const rupees = (paise) => (Number(paise || 0) / 100).toFixed(2);

const query = (sql, params) => pool.query(sql, params);

/** First row or null. */
const one = async (sql, params) => {
  const [rows] = await pool.query(sql, params);
  return rows[0] || null;
};

const all = async (sql, params) => {
  const [rows] = await pool.query(sql, params);
  return rows;
};

module.exports = { pool, json, toJson, now, toPaise, rupees, query, one, all };
