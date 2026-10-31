/**
 * Installer state in ondc_plugin_state (migration 002), plus a short cache of "is setup finished?"
 * for the gate that keeps the console locked until the Setup wizard is done.
 */
const { one, query, now } = require('../db');

// Until migration 002 has run there is no table: read that as "not set up".
const getState = async (key) => {
  try {
    const row = await one('SELECT value FROM ondc_plugin_state WHERE state_key = ?', [key]);
    return row ? row.value : null;
  } catch {
    return null;
  }
};

const setState = (key, value) => query(
  'INSERT INTO ondc_plugin_state (state_key, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
  [key, value]
);

const CACHE_MS = 30 * 1000;
let cached = null;
let cachedAt = 0;

/** true once an admin has pressed Finish in the Setup wizard. */
const isSetupComplete = async () => {
  if (cached !== null && Date.now() - cachedAt < CACHE_MS) return cached;
  cached = Boolean(await getState('completed_at'));
  cachedAt = Date.now();
  return cached;
};

const forget = () => { cached = null; };

const markComplete = async () => {
  await setState('completed_at', now());
  forget();
};

const reset = async () => {
  await query("DELETE FROM ondc_plugin_state WHERE state_key = 'completed_at'");
  forget();
};

module.exports = { getState, setState, isSetupComplete, markComplete, reset };
