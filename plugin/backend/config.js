/**
 * ONDC settings, read once from the environment.
 *
 * The website participates as an ISN: it is both the network participant and the
 * only seller, so the provider is us, configured here rather than in a table.
 *
 * Identity values (subscriber id, keys, settlement account) have NO defaults on
 * purpose: a placeholder would be advertised to live buyer apps as this node's
 * real identity. Missing values show up in the admin readiness check instead.
 *
 * Variable names follow the the earlier ONDC node node (BPP_*, SELLER_*, ONDC_*). The older
 * names (ONDC_BPP_ID, ONDC_SIGNING_PRIVATE_KEY, ...) are accepted as
 * fallbacks so an existing .env keeps working.
 */
require('./env');

const env = (name, fallback = '') => {
  const value = process.env[name];
  return value === undefined || String(value).trim() === '' ? fallback : String(value).trim();
};
const envAny = (names, fallback = '') => {
  for (const name of names) {
    const value = env(name);
    if (value) return value;
  }
  return fallback;
};
const flag = (name, fallback = false) => {
  const value = env(name);
  if (!value) return fallback;
  return ['1', 'true', 'yes'].includes(value.toLowerCase());
};
const int = (name, fallback) => {
  const n = parseInt(env(name), 10);
  return Number.isFinite(n) ? n : fallback;
};
const num = (name, fallback) => {
  const n = parseFloat(env(name));
  return Number.isFinite(n) ? n : fallback;
};
const isoHours = (hours) => (hours % 24 === 0 ? `P${hours / 24}D` : `PT${hours}H`);

// Key id: the old ONDC_KEY_ID was the whole "<sub>|<uk>|ed25519" triple; we only
// want the middle part.
const legacyKeyId = () => {
  const raw = env('ONDC_KEY_ID');
  if (!raw) return '';
  const bits = raw.split('|');
  return bits.length >= 2 ? bits[1] : raw;
};

const IGM_RESPONSE_HOURS = int('ONDC_IGM_RESPONSE_HOURS', 24);
const IGM_RESOLUTION_HOURS = int('ONDC_IGM_RESOLUTION_HOURS', 72);

const settings = {
  // ── Identity ──────────────────────────────────────────────────────────────
  ONDC_ENABLED: flag('ONDC_ENABLED', false),
  BPP_SUBSCRIBER_ID: envAny(['BPP_SUBSCRIBER_ID', 'ONDC_BPP_ID']),
  // Public HTTPS callback base. Buyer apps APPEND the action to this.
  BPP_BASE_URI: envAny(['BPP_BASE_URI', 'ONDC_BPP_URI']).replace(/\/+$/, ''),
  BPP_UNIQUE_KEY_ID: env('BPP_UNIQUE_KEY_ID') || legacyKeyId(),
  BPP_SIGN_PRIV_KEY: envAny(['BPP_SIGN_PRIV_KEY', 'ONDC_SIGNING_PRIVATE_KEY']),
  BPP_SIGN_PUB_KEY: envAny(['BPP_SIGN_PUB_KEY', 'ONDC_SIGNING_PUBLIC_KEY']),
  BPP_ENC_PRIV_KEY: envAny(['BPP_ENC_PRIV_KEY', 'ONDC_ENCRYPTION_PRIVATE_KEY']),
  BPP_ENC_PUB_KEY: envAny(['BPP_ENC_PUB_KEY', 'ONDC_ENCRYPTION_PUBLIC_KEY']),
  // STAGING, PRE-PRODUCTION and PRODUCTION are separate registries. Pointing at the
  // wrong one makes every lookup miss, which looks like "no traffic arriving".
  ONDC_REGISTRY_URL: envAny(['ONDC_REGISTRY_URL', 'REGISTRY_LOOKUP_URL']).replace(/\/+$/, ''),
  ONDC_ENVIRONMENT: env('ONDC_ENVIRONMENT', 'preprod').toLowerCase(),
  // Shown on /ondc-site-verification.html for registry subscription.
  ONDC_SITE_VERIFICATION_REQUEST_ID: env('ONDC_SITE_VERIFICATION_REQUEST_ID'),
  // Default domains: fashion (RET12) and home decor (RET16). The first entry is
  // the default for anything that needs a single domain.
  ONDC_DOMAINS: env('ONDC_DOMAINS', env('ONDC_DOMAIN', 'ONDC:RET12,ONDC:RET16'))
    .split(',').map((d) => d.trim()).filter(Boolean),
  ONDC_CORE_VERSION: env('ONDC_CORE_VERSION', '1.2.5'),

  // ── Seller of record ──────────────────────────────────────────────────────
  ONDC_SELLER_NAME: env('SELLER_NAME'),
  ONDC_SELLER_CODE: env('SELLER_CODE'),
  ONDC_SELLER_CITY: env('SELLER_CITY'),
  ONDC_SELLER_GST: env('SELLER_GST'),
  ONDC_SELLER_PAN: env('SELLER_PAN'),
  ONDC_SUPPORT_EMAIL: env('SELLER_SUPPORT_EMAIL'),
  ONDC_SUPPORT_PHONE: env('SELLER_SUPPORT_PHONE'),
  ONDC_SELLER_ADDRESS: env('SELLER_ADDRESS'),
  ONDC_SELLER_LOCALITY: env('SELLER_LOCALITY'),
  ONDC_SELLER_STREET: env('SELLER_STREET'),
  ONDC_SELLER_CITY_NAME: env('SELLER_CITY_NAME'),
  ONDC_SELLER_PINCODE: env('SELLER_PINCODE'),
  ONDC_SELLER_STATE: env('SELLER_STATE'),
  ONDC_SELLER_GPS: env('SELLER_GPS'),
  ONDC_SELLER_RADIUS_KM: env('SELLER_RADIUS_KM', '30'),
  ONDC_SELLER_LOGO_URL: env('SELLER_LOGO_URL'),
  ONDC_STORE_OPEN: env('ONDC_STORE_OPEN', '0000'),
  ONDC_STORE_CLOSE: env('ONDC_STORE_CLOSE', '2359'),
  ONDC_STORE_UTC_OFFSET: env('ONDC_STORE_UTC_OFFSET', '+05:30'),

  // ── Catalogue ─────────────────────────────────────────────────────────────
  // Placeholders are applied at publish time only, never written to products,
  // and refused outright in prod (see placeholdersActive()).
  ONDC_PLACEHOLDER_CATALOG: flag('ONDC_PLACEHOLDER_CATALOG', false),
  // ?insecure=1 (skip signature checks) also needs this, a non-production environment and a loopback caller
  ONDC_ALLOW_INSECURE: flag('ONDC_ALLOW_INSECURE', false),
  ONDC_TEST_CATALOG_REJECTION: flag('ONDC_TEST_CATALOG_REJECTION', false),
  ONDC_TEST_OUT_OF_STOCK: flag('ONDC_TEST_OUT_OF_STOCK', false),
  ONDC_TEST_OUT_OF_STOCK_ITEM: env('ONDC_TEST_OUT_OF_STOCK_ITEM'),
  ONDC_TEST_VARIANT_FLOW: flag('ONDC_TEST_VARIANT_FLOW', false),
  ONDC_DEFAULT_CATEGORY_ID: env('ONDC_DEFAULT_CATEGORY_ID', 'Home Decor'),
  ONDC_DEFAULT_GST_RATE: int('ONDC_DEFAULT_GST_RATE', 5),
  ONDC_DEFAULT_WEIGHT_GRAMS: int('ONDC_DEFAULT_WEIGHT_GRAMS', 500),
  ONDC_DEFAULT_LENGTH_CM: num('ONDC_DEFAULT_LENGTH_CM', 30),
  ONDC_DEFAULT_WIDTH_CM: num('ONDC_DEFAULT_WIDTH_CM', 25),
  ONDC_DEFAULT_HEIGHT_CM: num('ONDC_DEFAULT_HEIGHT_CM', 5),
  ONDC_DEFAULT_TIME_TO_SHIP: env('ONDC_DEFAULT_TIME_TO_SHIP', 'PT48H'),
  ONDC_DEFAULT_RETURN_WINDOW: env('ONDC_DEFAULT_RETURN_WINDOW', 'P7D'),
  ONDC_DEFAULT_IMAGE_URL: env('ONDC_DEFAULT_IMAGE_URL'),
  // Turns a relative /uploads/... image path into an absolute URL buyer apps can load.
  ONDC_PUBLIC_ASSET_BASE: env('ONDC_PUBLIC_ASSET_BASE', env('FRONTEND_URL')).replace(/\/+$/, ''),

  // ── Quoting ───────────────────────────────────────────────────────────────
  // Charges are held in paise and converted to rupees once, at the edge.
  ONDC_DELIVERY_CHARGE_PAISE: int('ONDC_DELIVERY_CHARGE_PAISE', 0),
  ONDC_PACKING_CHARGE_PAISE: int('ONDC_PACKING_CHARGE_PAISE', 0),
  ONDC_QUOTE_TTL: env('ONDC_QUOTE_TTL', 'P1D'),
  ONDC_DELIVERY_TAT: env('ONDC_DELIVERY_TAT', 'P5D'),
  ONDC_DELIVERY_CATEGORY: env('ONDC_DELIVERY_CATEGORY', 'Standard Delivery'),
  ONDC_FULFILLMENT_MODES: env('ONDC_FULFILLMENT_MODES', 'Delivery'),
  ONDC_ITEMS_CANCELLABLE: flag('ONDC_ITEMS_CANCELLABLE', true),
  ONDC_CANCELLATION_FEE_PACKED: env('ONDC_CANCELLATION_FEE_PACKED', '0.00'),
  ONDC_SERVICEABILITY_CHECK: flag('ONDC_SERVICEABILITY_CHECK', true),
  ONDC_SERVICEABILITY_FALLBACK: flag('ONDC_SERVICEABILITY_FALLBACK', true),
  ONDC_TRACKING_ENABLED: flag('ONDC_TRACKING_ENABLED', false),
  // 'native' reads and writes one fixed schema directly; otherwise the website is reached only through ondc.mapping.json
  ONDC_CONNECTOR: env('ONDC_CONNECTOR', ''),
  ONDC_INCREMENTAL_INTERVAL_SECONDS: int('ONDC_INCREMENTAL_INTERVAL_SECONDS', 60),

  // ── Network observability ─────────────────────────────────────────────────
  ONDC_NO_ENABLED: flag('ONDC_NO_ENABLED', false),
  ONDC_NO_ENDPOINT: env('ONDC_NO_ENDPOINT', 'https://analytics-api-pre-prod.aws.ondc.org/v1/api/push-txn-logs'),
  ONDC_NO_TOKEN: env('ONDC_NO_TOKEN'),

  // ── Settlement (RSF). No defaults: a placeholder account is a real bank
  //    instruction published to a live network.
  ONDC_SETTLEMENT_BENEFICIARY: env('ONDC_SETTLEMENT_BENEFICIARY'),
  ONDC_SETTLEMENT_ACCOUNT_NO: env('ONDC_SETTLEMENT_ACCOUNT_NO'),
  ONDC_SETTLEMENT_IFSC: env('ONDC_SETTLEMENT_IFSC'),
  ONDC_SETTLEMENT_BANK_NAME: env('ONDC_SETTLEMENT_BANK_NAME'),
  ONDC_SETTLEMENT_BRANCH: env('ONDC_SETTLEMENT_BRANCH'),
  ONDC_SETTLEMENT_UPI: env('ONDC_SETTLEMENT_UPI'),
  ONDC_SETTLEMENT_TYPE: env('ONDC_SETTLEMENT_TYPE', 'neft'),
  ONDC_SETTLEMENT_COUNTERPARTY: env('ONDC_SETTLEMENT_COUNTERPARTY', 'buyer-app'),
  ONDC_SETTLEMENT_PHASE: env('ONDC_SETTLEMENT_PHASE', 'sale-amount'),
  ONDC_SETTLEMENT_WINDOW: env('ONDC_SETTLEMENT_WINDOW', 'P7D'),
  ONDC_SETTLEMENT_BASIS: env('ONDC_SETTLEMENT_BASIS', 'delivery'),
  ONDC_WITHHOLDING_AMOUNT: env('ONDC_WITHHOLDING_AMOUNT', '0.00'),
  ONDC_BUYER_FINDER_FEE_TYPE: env('ONDC_BUYER_FINDER_FEE_TYPE', 'percent'),
  ONDC_BUYER_FINDER_FEE_AMOUNT: env('ONDC_BUYER_FINDER_FEE_AMOUNT', '3'),

  // ── bpp_terms (from the signed seller agreement; omitted while unset) ──────
  // ISN or MSN; blank = by whether sellers are mapped (providers.js)
  ONDC_NP_TYPE: env('ONDC_NP_TYPE').toUpperCase(),
  ONDC_MAX_LIABILITY: env('ONDC_MAX_LIABILITY'),
  ONDC_MAX_LIABILITY_CAP: env('ONDC_MAX_LIABILITY_CAP'),
  ONDC_DELAY_INTEREST: env('ONDC_DELAY_INTEREST'),
  ONDC_MANDATORY_ARBITRATION: env('ONDC_MANDATORY_ARBITRATION'),
  ONDC_COURT_JURISDICTION: env('ONDC_COURT_JURISDICTION'),

  // ── Grievance officer (IGM) ───────────────────────────────────────────────
  ONDC_GRO_NAME: env('ONDC_GRO_NAME'),
  ONDC_GRO_EMAIL: env('ONDC_GRO_EMAIL'),
  ONDC_GRO_PHONE: env('ONDC_GRO_PHONE'),
  ONDC_IGM_RESPONSE_HOURS: IGM_RESPONSE_HOURS,
  ONDC_IGM_RESOLUTION_HOURS: IGM_RESOLUTION_HOURS,
  ONDC_IGM_RESPONSE_TIME: env('ONDC_IGM_RESPONSE_TIME', isoHours(IGM_RESPONSE_HOURS)),
  ONDC_IGM_RESOLUTION_TIME: env('ONDC_IGM_RESOLUTION_TIME', isoHours(IGM_RESOLUTION_HOURS)),
  ONDC_IGM_NP_ID: env('ONDC_IGM_NP_ID', 'NP2'),
  ONDC_IGM_GRO_ID: env('ONDC_IGM_GRO_ID', 'NP2-GRO'),
  ONDC_IGM_ACK_TEXT: env('ONDC_IGM_ACK_TEXT', 'Your complaint has been received and is being reviewed.'),
  ONDC_IGM_INFO_ACK_TEXT: env('ONDC_IGM_INFO_ACK_TEXT', 'Reviewing the information you provided.'),
  ONDC_IGM_REJECT_ACK_TEXT: env('ONDC_IGM_REJECT_ACK_TEXT', 'We are reviewing your response and will offer another resolution.'),
  ONDC_IGM_ESCALATE_ACK_TEXT: env('ONDC_IGM_ESCALATE_ACK_TEXT', 'Your grievance has been escalated and is being reviewed.'),
  ONDC_IGM_AUTO_RESOLVE: flag('ONDC_IGM_AUTO_RESOLVE', true),
  ONDC_IGM_QUICK_REPLIES: env('ONDC_IGM_QUICK_REPLIES'),
};

const isProduction = () => ['prod', 'production'].includes(settings.ONDC_ENVIRONMENT);

/** Placeholder catalogue values are never allowed on the production network. */
const placeholdersActive = () => settings.ONDC_PLACEHOLDER_CATALOG && !isProduction();

const defaultDomain = () => settings.ONDC_DOMAINS[0] || 'ONDC:RET12';

module.exports = { settings, isProduction, placeholdersActive, defaultDomain };
