/**
 * ONDC Network Observability — pushing our transaction log to the network.
 *
 *     POST <ONDC_NO_ENDPOINT>   Authorization: Bearer <token from the NP portal>
 *     { "type": "<action>" | "<action>_response", "data": { context, message } }
 *
 * PII is masked before sending, except geography (city, area_code, pincode,
 * state, country), which is what the network dashboard is for.
 *
 * Fire-and-forget: telemetry must never slow down or fail a protocol exchange.
 */
const axios = require('axios');
const { settings } = require('./config');
const workbench = require('./workbench/identity');

const TIMEOUT_MS = 10000;
const PII_KEYS = new Set(['name', 'phone', 'email', 'person', 'contact', 'building', 'locality', 'street', 'door', 'ward', 'gps', 'landmark']);
const KEEP_KEYS = new Set(['city', 'area_code', 'pincode', 'state', 'country']);
const MASK = '****';

const enabled = () => Boolean(settings.ONDC_NO_ENABLED && settings.ONDC_NO_TOKEN && settings.ONDC_NO_ENDPOINT);

/** Mask by FIELD NAME, not value. KEEP_KEYS wins so address.city survives. */
const mask = (value, key = '') => {
  if (KEEP_KEYS.has(key)) return value;
  if (Array.isArray(value)) return value.map((v) => mask(v, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v, k)]));
  }
  if (PII_KEYS.has(key) && ['string', 'number'].includes(typeof value)) return MASK;
  return value;
};

const anonymise = (payload) => mask(payload || {});

const logType = (action, isResponse) => {
  const cleaned = String(action || '').trim();
  return isResponse ? `${cleaned}_response` : cleaned;
};

/** Send one entry in the background. Never throws. */
const push = (action, payload, { isResponse = false } = {}) => {
  if (!enabled() || !action || !payload) return;
  // Workbench tests are not network traffic; ONDC must never see them
  if (workbench.isTestBap(payload.context?.bap_id)) return;
  const entryType = logType(action, isResponse);
  setImmediate(async () => {
    try {
      const response = await axios.post(
        settings.ONDC_NO_ENDPOINT,
        { type: entryType, data: anonymise(payload) },
        {
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.ONDC_NO_TOKEN}` },
          timeout: TIMEOUT_MS,
          validateStatus: () => true,
        },
      );
      if (response.status >= 400) {
        // Said out loud: the token expires on its own schedule.
        console.warn(`[ondc.observability] ${entryType} rejected: HTTP ${response.status} ${JSON.stringify(response.data).slice(0, 300)}`);
      }
    } catch (err) {
      console.warn(`[ondc.observability] ${entryType} could not be sent: ${err.message}`);
    }
  });
};

/** What the console shows. Never the token itself. */
const describe = () => {
  const token = settings.ONDC_NO_TOKEN || '';
  return {
    enabled: enabled(),
    endpoint: settings.ONDC_NO_ENDPOINT || null,
    token_present: Boolean(token),
    token_hint: token.length > 6 ? `…${token.slice(-6)}` : null,
  };
};

module.exports = { enabled, anonymise, logType, push, describe };
