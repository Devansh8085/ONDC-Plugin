/**
 * BPP terms — the seller-side terms sent to buyer apps in the bpp_terms tag.
 *
 * Saved from the console into ondc_plugin_state and laid over the .env values when the plugin starts; without
 * a saved value the .env one is used. An order keeps the terms it was confirmed with (order.js), so a change
 * here applies to new orders only. The tax numbers are not edited here: they come from the plugin .env, or
 * from the seller on a multi-vendor site.
 */
const { settings } = require('./config');
const { json } = require('./db');
const { getState, setState } = require('./install/state');

const STATE_KEY = 'bpp_terms';
const LOG_KEY = 'bpp_terms_log';
const MAX_AMOUNT = 1e9;

const amount = (label) => (v) => {
  if (!/^\d+(\.\d{1,2})?$/.test(v) || Number(v) > MAX_AMOUNT) throw new Error(`${label} must be a number with up to 2 decimals`);
  return v;
};
const oneOf = (label, list) => (v) => { if (!list.includes(v)) throw new Error(`${label} must be one of: ${list.join(', ')}`); return v; };

/** field → { setting it overrides, clean(value) }. Blank clears the saved value: back to the .env one. */
const FIELDS = {
  np_type: { setting: 'ONDC_NP_TYPE', clean: oneOf('Participant type', ['ISN', 'MSN']) },
  max_liability: { setting: 'ONDC_MAX_LIABILITY', clean: amount('Maximum liability') },
  max_liability_cap: { setting: 'ONDC_MAX_LIABILITY_CAP', clean: amount('Maximum liability cap') },
  mandatory_arbitration: { setting: 'ONDC_MANDATORY_ARBITRATION', clean: oneOf('Mandatory arbitration', ['true', 'false']) },
  court_jurisdiction: { setting: 'ONDC_COURT_JURISDICTION', clean: (v) => { if (v.length > 100 || /[<>\r\n]/.test(v)) throw new Error('Court jurisdiction is too long or has characters that are not allowed'); return v; } },
  delay_interest: { setting: 'ONDC_DELAY_INTEREST', clean: amount('Delay interest') },
};

const fromEnv = Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, settings[f.setting] || '']));
let saved = {};

const apply = (values) => {
  saved = {};
  for (const [k, f] of Object.entries(FIELDS)) {
    if (values && typeof values[k] === 'string' && values[k] !== '') {
      try { saved[k] = f.clean(values[k]); } catch (err) { console.warn(`[ondc.terms] saved ${k} ignored: ${err.message}`); }
    }
    settings[f.setting] = saved[k] || fromEnv[k];
  }
};

/** Read the saved terms. Called when the plugin starts and whenever the page is opened. */
const load = async () => { apply(json(await getState(STATE_KEY), {})); };

/** Validate and save. Returns the list of what changed. */
const save = async (input, by) => {
  const next = {};
  for (const [k, f] of Object.entries(FIELDS)) {
    const v = String(input[k] ?? '').trim();
    if (v) next[k] = f.clean(v);
  }
  if (next.max_liability_cap && !next.max_liability && !fromEnv.max_liability) throw new Error('A liability cap needs a maximum liability');
  await load(); // compare with what is stored now, not with what this page was opened with
  const changes = Object.keys(FIELDS).filter((k) => (next[k] || '') !== (saved[k] || '')).map((k) => ({ field: k, from: settings[FIELDS[k].setting] || '', to: next[k] || fromEnv[k] }));
  if (!changes.length) return [];
  await setState(STATE_KEY, JSON.stringify(next));
  apply(next);
  const log = json(await getState(LOG_KEY), []) || [];
  log.push({ at: new Date().toISOString(), by, changes });
  await setState(LOG_KEY, JSON.stringify(log.slice(-50)));
  return changes;
};

const view = async () => ({
  values: Object.fromEntries(Object.keys(FIELDS).map((k) => [k, saved[k] || ''])),
  defaults: fromEnv,
  log: (json(await getState(LOG_KEY), []) || []).slice(-10).reverse(),
});

/** The terms list of an order body, without the two declarations that are not per-order terms. */
const ofOrderBody = (body) => ((body?.tags || []).find((t) => t && t.code === 'bpp_terms')?.list || []).filter((e) => !['np_type', 'accept_bap_terms'].includes(e.code));

module.exports = { load, save, view, ofOrderBody };
