/**
 * ONDC operator API — everything the seller's ONDC console reads and acts on.
 * Port of the earlier ONDC node's app/routers/ondc.py; response shapes are kept field for
 * field so the console port can call this unchanged (mounted at /api/ondc-admin).
 *
 * HONESTY RULE: nothing here invents data. Counts are real queries, node identity
 * comes from the environment and reads as `null` when unset, and a failure returns
 * an error rather than a plausible-looking zero. A dashboard that shows a confident
 * number for a node that is not actually configured is worse than one that shows
 * nothing.
 *
 * ISN, not MSN: one seller, who is also the network participant. There is no
 * provider list — the provider is us.
 *
 * The protocol modules (catalog, lifecycle, push, igm, ...) are required lazily,
 * inside the handlers, so a module that fails to load breaks only the screens that
 * need it, never the whole console.
 */
const { settings, isProduction, placeholdersActive } = require('./config');
const signing = require('./signing');
const observability = require('./observability');
const orderRepo = require('./orderRepo');
const { pool, json, now, toPaise, query, one, all } = require('./db');
const { getConnector } = require('./connector');

// ─────────────────────────────────────────────────────────────────────────────
// Plumbing
// ─────────────────────────────────────────────────────────────────────────────

/** An error with an HTTP status. `detail` is what FastAPI put in {"detail": ...}. */
class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

/** Same error body as the earlier ONDC node ({detail}), plus the site's {success, message}. */
const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent && out !== undefined) res.json(out);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error(`[ondc.admin] ${req.method} ${req.originalUrl} failed: ${err.stack || err.message}`);
    if (!res.headersSent) {
      const detail = err instanceof HttpError ? err.detail : 'internal_error';
      res.status(status).json({ success: false, detail, message: detail });
    }
  }
};

/**
 * Lazily require a sibling ONDC module. Resolves to null when the module itself
 * does not exist yet; any other load failure (a syntax error, a missing
 * dependency inside it) is thrown so it surfaces instead of being masked.
 */
const optional = (name) => {
  try {
    return require(`./${name}`);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(`./${name}'`)) return null;
    throw err;
  }
};

/** Same, but a missing module is a 503 the operator can read. */
const need = (name) => {
  const mod = optional(name);
  if (!mod) throw new HttpError(503, `ondc_module_unavailable: ${name}`);
  return mod;
};

/** A function off a module, or a 503 naming exactly what is missing. */
const fnOf = (mod, name, label) => {
  if (!mod || typeof mod[name] !== 'function') throw new HttpError(503, `ondc_function_unavailable: ${label}.${name}`);
  return mod[name].bind(mod);
};

/** Python tuples come back from the JS ports as objects; accept either form. */
const pair = (result, first, second) => {
  if (Array.isArray(result)) return { [first]: result[0], [second]: result[1] };
  return result || {};
};

/** A push resolves to a boolean in the port; tolerate { sent } too. */
const wasSent = (result) => (result && typeof result === 'object' ? Boolean(result.sent) : Boolean(result));

const bool = (v) => Boolean(v && Number(v) !== 0 && v !== '0' && v !== 'false');
const str = (v) => (v === null || v === undefined ? null : String(v));
const intParam = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
};
const truthyParam = (value) => ['1', 'true', 'yes'].includes(String(value || '').toLowerCase());

/**
 * Cutoff for a "last N days" filter, or null for no limit. `created_at` is an
 * ISO-8601 UTC string, which sorts lexicographically in chronological order, so
 * a plain string comparison is a correct range filter and uses the index.
 */
const sinceIso = (days) => {
  const n = parseInt(days, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(Date.now() - n * 86400000).toISOString();
};

const chunks = (list, size = 500) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/** Run `fn(conn)` in one transaction. */
const inTransaction = async (fn) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
};

const findOrderOr404 = async (orderId) => {
  const order = await orderRepo.findOrder(orderId);
  if (!order) throw new HttpError(404, 'order_not_found');
  return order;
};

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle vocabulary. Read from ./lifecycle when it is loaded so the console
// and the state machine cannot drift; the copies below are ONDC's fixed
// vocabulary, used only while that module is absent.
// ─────────────────────────────────────────────────────────────────────────────
const FALLBACK_FULFILMENT_FLOW = ['Pending', 'Packed', 'Agent-assigned', 'Order-picked-up', 'Out-for-delivery', 'Order-delivered'];
const FALLBACK_RETURN_STATES = ['Return_Initiated', 'Return_Approved', 'Return_Picked', 'Return_Delivered', 'Return_Rejected'];
const FALLBACK_TERMINAL_STATES = ['Cancelled', 'RTO-Initiated', 'RTO-Delivered', 'RTO-Disposed'];
const FALLBACK_RETURN_FLOW = ['Return_Initiated', 'Return_Approved', 'Return_Picked', 'Return_Delivered'];
const FALLBACK_RETURN_TERMINAL = ['Return_Delivered', 'Return_Rejected'];
const FALLBACK_ORDER_STATE = {
  Pending: 'Created',
  Packed: 'In-progress',
  'Agent-assigned': 'In-progress',
  'Order-picked-up': 'In-progress',
  'Out-for-delivery': 'In-progress',
  'Order-delivered': 'Completed',
  Return_Initiated: 'In-progress',
  Return_Approved: 'In-progress',
  Return_Picked: 'In-progress',
  Return_Delivered: 'In-progress',
  Return_Rejected: 'Completed',
  // RTO states must use ONDC's hyphenated format.
  'RTO-Initiated': 'In-progress',
  'RTO-Delivered': 'Cancelled',
  'RTO-Disposed': 'Cancelled',
  Cancelled: 'Cancelled',
};
const PICKED_UP_STATES = ['Order-picked-up', 'Out-for-delivery', 'Order-delivered'];

const vocab = () => {
  const lc = optional('lifecycle') || {};
  const asList = (v, fb) => (Array.isArray(v) && v.length ? [...v] : fb);
  const flow = asList(lc.ONDC_FULFILMENT_FLOW, FALLBACK_FULFILMENT_FLOW);
  const returnStates = asList(lc.ONDC_RETURN_STATES, FALLBACK_RETURN_STATES);
  const terminal = asList(lc.ONDC_TERMINAL_STATES, FALLBACK_TERMINAL_STATES);
  return {
    FULFILMENT_FLOW: flow,
    FULFILMENT_STATES: asList(lc.ONDC_FULFILMENT_STATES, [...flow, ...returnStates, ...terminal]),
    RETURN_FLOW: asList(lc.ONDC_RETURN_FLOW, FALLBACK_RETURN_FLOW),
    RETURN_TERMINAL: asList(lc.ONDC_RETURN_TERMINAL, FALLBACK_RETURN_TERMINAL),
    ORDER_STATE: lc.ORDER_STATE || lc._ORDER_STATE || lc.ONDC_ORDER_STATE || FALLBACK_ORDER_STATE,
  };
};

/** Record the handover the first time a state implies it; never moves once set. */
const stampPickup = (order, state) => {
  const lc = optional('lifecycle');
  if (lc && typeof lc.stampPickup === 'function') return lc.stampPickup(order, state);
  if (PICKED_UP_STATES.includes(state) && !order.picked_up_at) order.picked_up_at = now();
  return undefined;
};

// ─────────────────────────────────────────────────────────────────────────────
// Node status & readiness
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Node identity straight from the environment — null when unset. Deliberately
 * no defaults: an unconfigured value must render as "Not configured", never as a
 * placeholder the operator mistakes for real. Never a secret value.
 */
const node = () => {
  const v = (x) => x || null;
  return {
    enabled: Boolean(settings.ONDC_ENABLED),
    environment: settings.ONDC_ENVIRONMENT,
    // The earlier node served one domain; this one serves several (RET12 + RET16).
    domain: settings.ONDC_DOMAINS.join(','),
    domains: [...settings.ONDC_DOMAINS],
    core_version: settings.ONDC_CORE_VERSION,
    subscriber_id: v(settings.BPP_SUBSCRIBER_ID),
    base_uri: v(settings.BPP_BASE_URI),
    unique_key_id: v(settings.BPP_UNIQUE_KEY_ID),
    registry_url: v(settings.ONDC_REGISTRY_URL),
    seller_name: v(settings.ONDC_SELLER_NAME),
    seller_code: v(settings.ONDC_SELLER_CODE),
    seller_city: v(settings.ONDC_SELLER_CITY),
    support_email: v(settings.ONDC_SUPPORT_EMAIL),
    support_phone: v(settings.ONDC_SUPPORT_PHONE),
  };
};

/**
 * True only when the configured public key really is the private key's half.
 * A keypair whose halves disagree produces callbacks every buyer app rejects.
 */
const checkSigningKeys = () => {
  const priv = settings.BPP_SIGN_PRIV_KEY;
  const pub = settings.BPP_SIGN_PUB_KEY;
  if (!priv || !pub) return [false, 'Set BPP_SIGN_PRIV_KEY / BPP_SIGN_PUB_KEY.'];
  const pubBytes = Buffer.from(pub, 'base64');
  if (pubBytes.length !== 32) {
    return [false, `Public key decodes to ${pubBytes.length} bytes, expected 32 — it looks truncated or duplicated.`];
  }
  let derived;
  try {
    derived = signing.derivePublicKey(priv);
  } catch (err) {
    return [false, `Private key is unusable: ${err.message}`];
  }
  if (!Buffer.from(derived, 'base64').equals(pubBytes)) {
    return [false, 'Private and public key do not match — callbacks would be rejected by buyer apps.'];
  }
  return [true, 'Keypair verified.'];
};

const settlementState = () => {
  const mod = optional('settlement');
  if (mod && typeof mod.settlementConfigured === 'function' && typeof mod.missingSettlementFields === 'function') {
    return { configured: Boolean(mod.settlementConfigured()), missing: mod.missingSettlementFields() || [] };
  }
  // Same rule as settlement.js: account number + IFSC is the minimum to be paid.
  const required = {
    ONDC_SETTLEMENT_BENEFICIARY: settings.ONDC_SETTLEMENT_BENEFICIARY,
    ONDC_SETTLEMENT_ACCOUNT_NO: settings.ONDC_SETTLEMENT_ACCOUNT_NO,
    ONDC_SETTLEMENT_IFSC: settings.ONDC_SETTLEMENT_IFSC,
    ONDC_SETTLEMENT_BANK_NAME: settings.ONDC_SETTLEMENT_BANK_NAME,
  };
  return {
    configured: Boolean(settings.ONDC_SETTLEMENT_ACCOUNT_NO && settings.ONDC_SETTLEMENT_IFSC),
    missing: Object.keys(required).filter((k) => !required[k]),
  };
};

/**
 * Configuration state plus the preflight checks that gate going live. Each check
 * is something that silently breaks the integration if wrong:
 *   - a non-HTTPS or missing callback URL cannot receive network traffic
 *   - a signing keypair whose halves disagree produces callbacks every BAP rejects
 *   - a registry pointed at the wrong environment makes every lookup miss
 *   - an empty catalogue means on_search answers with nothing
 */
const status = async () => {
  const n = node();
  const checks = [];
  const add = (key, label, ok, detail) => checks.push({ key, label, ok: Boolean(ok), detail });

  add('subscriber', 'Subscriber ID', n.subscriber_id,
    n.subscriber_id || 'Set BPP_SUBSCRIBER_ID — this is the identity the registry knows.');

  add('callback', 'Callback URL', Boolean(n.base_uri && n.base_uri.startsWith('https://')),
    n.base_uri || 'Set BPP_BASE_URI. Must be public HTTPS; buyer apps append the action to it.');

  add('key_id', 'Unique key ID', n.unique_key_id,
    n.unique_key_id || 'Set BPP_UNIQUE_KEY_ID — buyer apps look you up as subscriber|key|ed25519.');

  const [signOk, signDetail] = checkSigningKeys();
  add('signing', 'Signing keypair', signOk, signDetail);

  const encOk = Boolean(settings.BPP_ENC_PRIV_KEY && settings.BPP_ENC_PUB_KEY);
  add('encryption', 'Encryption keypair', encOk,
    encOk ? 'Present' : 'Set BPP_ENC_PRIV_KEY / BPP_ENC_PUB_KEY — required for the registry challenge.');

  // STAGING, PRE-PRODUCTION and PRODUCTION are separate registries.
  let registryOk = Boolean(n.registry_url);
  let registryDetail = n.registry_url || 'Set ONDC_REGISTRY_URL.';
  const url = (n.registry_url || '').toLowerCase();
  const wrongRegistry = (n.environment === 'preprod' && url.includes('staging'))
    || (isProduction() && (url.includes('staging') || url.includes('preprod')));
  if (registryOk && wrongRegistry) {
    registryOk = false;
    registryDetail = `${n.registry_url} is not the registry for a node running as '${n.environment}'. `
      + 'Signature lookups will miss and every signed request will be rejected.';
  }
  add('registry', 'Registry endpoint', registryOk, registryDetail);

  // Not needed for /search or /select, but an order cannot be confirmed without
  // it: @ondc/org/settlement_details is how the network pays us.
  const settlement = settlementState();
  const acct = settings.ONDC_SETTLEMENT_ACCOUNT_NO || '';
  add('settlement', 'Settlement account', settlement.configured,
    settlement.configured
      ? `Paid into ${settings.ONDC_SETTLEMENT_BANK_NAME || 'the configured account'} ····${acct.slice(-4)} (${settings.ONDC_SETTLEMENT_IFSC})`
      : `Set ${settlement.missing.join(', ')} — the network cannot pay you without them.`);

  // ONDC gates onboarding on pushing our own transaction log to the network.
  const no = observability.describe();
  add('observability', 'Network observability', no.enabled,
    no.enabled
      ? `Pushing to ${no.endpoint} (token ${no.token_hint})`
      : 'Set ONDC_NO_ENABLED=true and ONDC_NO_TOKEN — generate the token in the NP portal. '
        + 'It lasts ten days in preprod, and prod needs its own.');

  // without the site's order.updated line, buyer apps never hear that an order moved on
  const [lastEvent, linkedOrders] = await Promise.all([
    require('./install/state').getState('last_order_event').catch(() => null), // eslint-disable-line global-require
    one('SELECT COUNT(*) AS n FROM ondcp_orders WHERE local_order_id IS NOT NULL').then((r) => Number(r?.n || 0)).catch(() => 0),
  ]);
  add('order_events', 'Order updates from your website', Boolean(lastEvent) || linkedOrders === 0,
    lastEvent ? `Last update received ${lastEvent}`
      : linkedOrders ? `${linkedOrders} ONDC order(s), but your website has never told the plugin about a status change. Add the order line from ONDC-NEXT-STEPS.md (src/plugins/ondc), or buyer apps never learn that an order was packed, shipped or delivered.`
        : 'Nothing yet: checked once the first ONDC order arrives. Make sure the order line from ONDC-NEXT-STEPS.md is in place.');

  let publishable = 0;
  let catalogDetail;
  try {
    const { rows } = await catalogRows();
    publishable = rows.filter((r) => r.publishable).length;
    const ph = placeholdersActive() ? ' (placeholder values in use — not real catalogue data)' : '';
    catalogDetail = publishable
      ? `${publishable} product(s) ready to publish${ph}`
      : 'No product passes the ONDC field checks — see the Catalogue tab.';
  } catch (err) {
    console.error(`[ondc.admin] catalogue check failed: ${err.message}`);
    catalogDetail = `Could not read the catalogue: ${err.message}`;
  }
  add('catalog', 'Publishable catalogue', publishable > 0, catalogDetail);

  return { node: n, checks, ready: checks.every((c) => c.ok) };
};

// ─────────────────────────────────────────────────────────────────────────────
// Catalogue readiness
//
// The ONDC item is the VARIANT (item id = sku), but the operator offers or
// withholds a PRODUCT, so the console works per product, as the earlier ONDC node's did.
// Loading, field resolution and the readiness check all come from catalog.js —
// the same code on_search runs — so the console can never show a catalogue that
// differs from what buyer apps actually receive.
// ─────────────────────────────────────────────────────────────────────────────

/** Lowest active selling price in paise; the base price when no variant is priced. */
const lowestPricePaise = (p) => {
  const prices = (p.variants || []).filter((v) => bool(v.is_active)).map((v) => toPaise(v.final_price)).filter((x) => x > 0);
  if (prices.length) return Math.min(...prices);
  const base = toPaise(p.base_price);
  return base > 0 ? base : null;
};

/** Every storefront-live product annotated with readiness. */
const catalogRows = async () => {
  const catalogMod = need('catalog');
  const usePlaceholders = placeholdersActive();
  // domain null: every storefront-live product, whatever its domain; the console
  // must also SHOW what the operator has switched off, hence includeDisabled.
  const products = (await fnOf(catalogMod, 'loadCatalogProducts', 'catalog')({ domain: null, includeDisabled: true })) || [];
  const rows = [];
  for (const p of products) {
    let issues;
    let placed = [];
    if (typeof catalogMod.productIssues === 'function') {
      ({ issues, placed } = catalogMod.productIssues(p, usePlaceholders));
    } else {
      issues = fnOf(catalogMod, 'productMissingFields', 'catalog')(p);
    }
    issues = [...(issues || [])];
    // on_search is built per served domain; a product outside them never publishes.
    if (p.ondc_domain && !settings.ONDC_DOMAINS.includes(p.ondc_domain)) issues.push(`Domain ${p.ondc_domain} is not served by this node`);
    const fields = typeof catalogMod.ondcItemFields === 'function' ? catalogMod.ondcItemFields(p) : {};
    // Before the migration adds the column every product reads as withheld, which is true.
    const enabled = bool(p.ondc_enabled);
    rows.push({
      product: p,
      fields: { ...fields, price_paise: lowestPricePaise(p) },
      issues,
      placed: placed || [],
      enabled,
      // "Publishable" means it would actually reach a buyer app: complete AND offered.
      publishable: issues.length === 0 && enabled,
    });
  }
  return { rows, usePlaceholders };
};

const catalogCounts = (rows) => ({
  publishable: rows.filter((r) => r.publishable).length,
  blocked: rows.filter((r) => r.enabled && r.issues.length).length,
  disabled: rows.filter((r) => !r.enabled).length,
});

/**
 * The live storefront catalogue, annotated with ONDC readiness. Reads `products`
 * directly — there is no separate ONDC catalogue copy to drift out of date.
 */
const catalog = async (req) => {
  const only = ['all', 'publishable', 'blocked', 'disabled'].includes(req.query.only) ? req.query.only : 'all';
  const { rows, usePlaceholders } = await catalogRows();

  const items = [];
  for (const r of rows) {
    if (only === 'publishable' && !r.publishable) continue;
    if (only === 'blocked' && (r.publishable || !r.enabled)) continue;
    if (only === 'disabled' && r.enabled) continue;
    const p = r.product;
    items.push({
      id: String(p.id),
      name: p.title,
      sku: r.fields.sku,
      category_id: r.fields.category_id === null ? null : String(r.fields.category_id),
      price_paise: r.fields.price_paise,
      // Units available across the product's active variants (each variant is an ONDC item).
      stock: (p.variants || []).length
        ? p.variants.filter((v) => bool(v.is_active)).reduce((sum, v) => sum + Number(v.stock || 0), 0) : null,
      returnable: bool(p.is_returnable),
      cancellable: bool(p.is_cancellable),
      time_to_ship: r.fields.time_to_ship,
      publishable: r.publishable,
      issues: r.issues,
      placeholders: r.placed,
      ondc_enabled: r.enabled,
    });
  }

  let note = null;
  if (usePlaceholders) {
    note = `Placeholder values are filling missing fields (GST ${settings.ONDC_DEFAULT_GST_RATE}%, `
      + `${settings.ONDC_DEFAULT_WEIGHT_GRAMS}g, category '${settings.ONDC_DEFAULT_CATEGORY_ID}'). `
      + 'They are applied at publish time only and never saved to the product. '
      + 'Disable ONDC_PLACEHOLDER_CATALOG before production.';
  } else if (settings.ONDC_PLACEHOLDER_CATALOG) {
    note = 'ONDC_PLACEHOLDER_CATALOG is set but ignored because this node runs as production.';
  }

  const counts = catalogCounts(rows);
  return {
    total: rows.length,
    publishable: counts.publishable,
    blocked: counts.blocked,
    disabled: counts.disabled,
    placeholders_active: usePlaceholders,
    placeholder_note: note,
    items,
  };
};

/**
 * Offer or withhold one product on the network. Touches `ondc_enabled` ONLY —
 * withdrawing a product from ONDC must never pull it from the website.
 */
const toggleProduct = async (req) => {
  const productId = parseInt(req.params.productId, 10);
  if (!Number.isFinite(productId)) throw new HttpError(404, 'product_not_found');
  if (typeof req.body?.ondc_enabled !== 'boolean') throw new HttpError(422, 'ondc_enabled must be a boolean');
  const p = await getConnector().productDomain(productId);
  if (!p) throw new HttpError(404, 'product_not_found');
  // A product in a domain this node does not serve is never on the network, so a
  // flag set here would read as "offered" while on_search withheld it.
  if (p.ondc_domain && !settings.ONDC_DOMAINS.includes(p.ondc_domain)) throw new HttpError(400, 'not_an_ondc_product');
  await getConnector().setProductOndcEnabled(productId, req.body.ondc_enabled);
  return { updated: 1 };
};

/** Same, for a selection — 73 products one at a time is not a workflow. */
const bulkToggle = async (req) => {
  const body = req.body || {};
  if (typeof body.ondc_enabled !== 'boolean') throw new HttpError(422, 'ondc_enabled must be a boolean');
  const ids = (Array.isArray(body.product_ids) ? body.product_ids : []).map((x) => parseInt(x, 10)).filter(Number.isFinite);
  if (!ids.length) return { updated: 0 };
  // matched rows, not changed rows: a product already in the asked state still counts.
  return { updated: await getConnector().setProductsOndcEnabled(ids, body.ondc_enabled, settings.ONDC_DOMAINS) };
};

// ─────────────────────────────────────────────────────────────────────────────
// Stats
// ─────────────────────────────────────────────────────────────────────────────

const count = async (sql, params = []) => Number((await one(sql, params))?.n || 0);

/** Headline numbers. Every one is a real COUNT/SUM — zero means zero. */
const stats = async () => {
  const since = new Date(Date.now() - 24 * 3600000).toISOString();
  const openStates = ['Created', 'Accepted', 'In-progress', 'Packed', 'Order-picked-up'];
  const { rows } = await catalogRows();
  const counts = catalogCounts(rows);
  return {
    transactions_total: await count('SELECT COUNT(*) AS n FROM ondcp_transactions'),
    transactions_24h: await count('SELECT COUNT(*) AS n FROM ondcp_transactions WHERE created_at >= ?', [since]),
    nack_24h: await count("SELECT COUNT(*) AS n FROM ondcp_transactions WHERE created_at >= ? AND status = 'NACK'", [since]),
    messages_total: await count('SELECT COUNT(*) AS n FROM ondcp_messages'),
    orders_total: await count('SELECT COUNT(*) AS n FROM ondcp_orders'),
    orders_open: await count('SELECT COUNT(*) AS n FROM ondcp_orders WHERE state IN (?)', [openStates]),
    revenue_paise: await count("SELECT COALESCE(SUM(total_paise), 0) AS n FROM ondcp_orders WHERE state NOT IN ('Cancelled', 'Returned')"),
    issues_open: await count("SELECT COUNT(*) AS n FROM ondcp_issues WHERE status = 'OPEN'"),
    settlements_pending: await count("SELECT COUNT(*) AS n FROM ondcp_settlements WHERE status = 'PENDING'"),
    buyer_apps: await count('SELECT COUNT(*) AS n FROM ondcp_bap_controls'),
    catalog_publishable: counts.publishable,
    catalog_blocked: counts.blocked,
    catalog_disabled: counts.disabled,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Protocol traffic
// ─────────────────────────────────────────────────────────────────────────────

/**
 * WHERE clause shared by the list, the counts and the delete, so what you see
 * deleted is exactly what you were looking at.
 */
const transactionFilters = (q) => {
  const where = [];
  const params = [];
  for (const col of ['action', 'status', 'bap_id', 'domain']) {
    if (q[col]) {
      where.push(`${col} = ?`);
      params.push(String(q[col]));
    }
  }
  if (q.search) {
    where.push('transaction_id LIKE ?');
    params.push(`%${q.search}%`);
  }
  const since = sinceIso(q.days);
  if (since) {
    where.push('created_at >= ?');
    params.push(since);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
};

const txnShape = (r) => ({
  transaction_id: r.transaction_id,
  message_id: r.message_id ?? null,
  bap_id: r.bap_id ?? null,
  domain: r.domain,
  action: r.action ?? null,
  status: r.status,
  error_code: r.error_code ?? null,
  error_message: r.error_message ?? null,
  created_at: r.created_at,
});

/**
 * One page of protocol traffic, with the outcome of each callback. Paged in SQL:
 * the gateway sends continuous /search traffic and this table reaches tens of
 * thousands of rows within days.
 */
const transactions = async (req) => {
  const limit = intParam(req.query.limit, 50, 1, 500);
  const offset = intParam(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const f = transactionFilters(req.query);
  const total = await count(`SELECT COUNT(*) AS n FROM ondcp_transactions ${f.sql}`, f.params);
  const rows = await all(
    `SELECT * FROM ondcp_transactions ${f.sql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...f.params, limit, offset],
  );

  // Keyed by (transaction, callback action), NOT by transaction alone: one
  // transaction_id carries the whole conversation, and keying by transaction
  // made the newest callback win every row.
  const outcomes = new Map();
  if (rows.length) {
    const msgs = await all(
      `SELECT transaction_id, action, http_status, response_ack, response_error FROM ondcp_messages
        WHERE transaction_id IN (?) AND direction = 'BPP' ORDER BY id`,
      [rows.map((r) => r.transaction_id)],
    );
    for (const m of msgs) outcomes.set(`${m.transaction_id}\u0000${m.action || ''}`, m); // latest of THAT action
  }

  return {
    rows: rows.map((r) => {
      // Only the reply to THIS step; borrowing another step's reply makes an
      // unanswered call look answered.
      const m = outcomes.get(`${r.transaction_id}\u0000on_${r.action || ''}`);
      return {
        ...txnShape(r),
        callback_action: m ? m.action : null,
        callback_http: m && m.http_status !== null ? Number(m.http_status) : null,
        // What the BUYER replied. Not inferred from HTTP status: ONDC answers 200 to a NACK too.
        buyer_ack: m ? m.response_ack ?? null : null,
        buyer_error: m ? m.response_error ?? null : null,
      };
    }),
    total,
  };
};

const protocolEndpoints = () => {
  try {
    return require('./protocolRoutes').PROTOCOL_ENDPOINTS || null;
  } catch (err) {
    console.warn(`[ondc.admin] protocol router could not load: ${err.message}`);
    return null;
  }
};

/**
 * Traffic volume per Beckn action — the tab badges. Every action the node exposes
 * appears, including silent ones: "no traffic yet" and "this endpoint does not
 * exist" must not look identical.
 */
const actionCounts = async (req) => {
  const since = sinceIso(req.query.days);
  const rows = await all(
    `SELECT action, COUNT(*) AS total,
            SUM(CASE WHEN status = 'ACK' THEN 1 ELSE 0 END) AS ack,
            SUM(CASE WHEN status = 'NACK' THEN 1 ELSE 0 END) AS nack
       FROM ondcp_transactions ${since ? 'WHERE created_at >= ?' : ''} GROUP BY action`,
    since ? [since] : [],
  );
  const counts = new Map(rows.map((r) => [r.action || '', {
    action: r.action || '', total: Number(r.total || 0), ack: Number(r.ack || 0), nack: Number(r.nack || 0),
  }]));
  const endpoints = protocolEndpoints();
  if (!endpoints) return [...counts.values()];
  return endpoints.map((e) => counts.get(e.action) || { action: e.action, total: 0, ack: 0, nack: 0 });
};

/**
 * Delete exactly the transactions the current filter is showing. Messages go with
 * their transaction — an orphaned payload trail is unreadable.
 */
const deleteTransactions = async (req) => {
  const f = transactionFilters(req.query);
  const ids = (await all(`SELECT transaction_id FROM ondcp_transactions ${f.sql}`, f.params)).map((r) => r.transaction_id);
  if (!ids.length) return { deleted_messages: 0, deleted_transactions: 0 };
  // Chunked: one IN () with tens of thousands of ids exceeds max_allowed_packet.
  const deletedMessages = await inTransaction(async (conn) => {
    let n = 0;
    for (const chunk of chunks(ids)) {
      const [m] = await conn.query('DELETE FROM ondcp_messages WHERE transaction_id IN (?)', [chunk]);
      n += Number(m.affectedRows || 0);
      await conn.query('DELETE FROM ondcp_transactions WHERE transaction_id IN (?)', [chunk]);
    }
    return n;
  });
  return { deleted_messages: deletedMessages, deleted_transactions: ids.length };
};

const messageShape = (r) => ({
  id: Number(r.id),
  message_id: r.message_id ?? null,
  action: r.action,
  direction: r.direction,
  http_status: r.http_status === null || r.http_status === undefined ? null : Number(r.http_status),
  payload: json(r.payload, null),
  created_at: r.created_at,
});

/** Full request/response trail for one transaction — the debugging view. */
const transactionMessages = async (req) => {
  const rows = await all('SELECT * FROM ondcp_messages WHERE transaction_id = ? ORDER BY id', [req.params.transactionId]);
  return rows.map(messageShape);
};

/**
 * Every inbound and outbound Beckn message. Answers "show me every on_search we
 * sent that the buyer rejected", which is the question you have when the network
 * says the catalogue is wrong and the node believes it is fine.
 */
const messages = async (req) => {
  const q = req.query;
  const limit = intParam(q.limit, 50, 1, 500);
  const offset = intParam(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const where = [];
  const params = [];
  if (q.action) { where.push('action = ?'); params.push(String(q.action)); }
  if (q.direction) {
    if (!['BAP', 'BPP'].includes(q.direction)) throw new HttpError(422, 'direction must be BAP or BPP');
    where.push('direction = ?'); params.push(q.direction);
  }
  if (q.search) { where.push('transaction_id LIKE ?'); params.push(`%${q.search}%`); }
  const since = sinceIso(q.days);
  if (since) { where.push('created_at >= ?'); params.push(since); }
  if (q.bap_id) {
    // bap_id lives on the transaction, not the message.
    where.push('transaction_id IN (SELECT transaction_id FROM ondcp_transactions WHERE bap_id = ?)');
    params.push(String(q.bap_id));
  }
  const sql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await count(`SELECT COUNT(*) AS n FROM ondcp_messages ${sql}`, params);
  const rows = await all(`SELECT * FROM ondcp_messages ${sql} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);

  const baps = new Map();
  if (rows.length) {
    const txns = await all('SELECT transaction_id, bap_id FROM ondcp_transactions WHERE transaction_id IN (?)',
      [[...new Set(rows.map((r) => r.transaction_id))]]);
    for (const t of txns) baps.set(t.transaction_id, t.bap_id);
  }
  return {
    rows: rows.map((r) => ({
      ...messageShape(r),
      transaction_id: r.transaction_id,
      bap_id: baps.get(r.transaction_id) ?? null,
      response_ack: r.response_ack ?? null,
      response_error: r.response_error ?? null,
    })),
    total,
  };
};

/**
 * Delete ONE stored payload. Scoped to the message, not the transaction: clearing
 * a 400 KB on_search body usually means keeping the /search that provoked it.
 */
const deleteMessage = async (req) => {
  const id = parseInt(req.params.messageId, 10);
  if (!Number.isFinite(id)) throw new HttpError(404, 'message_not_found');
  const [result] = await query('DELETE FROM ondcp_messages WHERE id = ?', [id]);
  const n = Number(result.affectedRows || 0);
  if (!n) throw new HttpError(404, 'message_not_found');
  return { deleted: n };
};

/** Delete a selection. POST rather than DELETE-with-a-body: proxies drop those. */
const deleteMessages = async (req) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map((x) => parseInt(x, 10)).filter(Number.isFinite);
  if (!ids.length) return { deleted: 0 };
  let total = 0;
  for (const chunk of chunks(ids)) {
    const [result] = await query('DELETE FROM ondcp_messages WHERE id IN (?)', [chunk]);
    total += Number(result.affectedRows || 0);
  }
  return { deleted: total };
};

// ─────────────────────────────────────────────────────────────────────────────
// Maintenance — keeping the protocol log from filling the disk
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The ONDC tables an operator may clear. An ALLOWLIST, not a free-text table
 * name: the SQL is built from this key, so nothing outside the map is reachable.
 * `destructive` separates the protocol LOG (refilled by the gateway within hours)
 * from BUSINESS RECORDS (the only evidence of what was agreed with a buyer).
 */
const MAINTENANCE_TABLES = {
  ondcp_messages: {
    label: 'Message payloads',
    destructive: false,
    note: 'Full JSON of every request and response. The largest table by far — this is what fills the disk.',
  },
  ondcp_transactions: {
    label: 'Transactions',
    destructive: false,
    note: 'One row per protocol exchange. Clearing this takes the payloads with it, because an orphaned trail cannot be read.',
  },
  ondcp_catalog_rejections: {
    label: 'Catalogue rejections',
    destructive: false,
    note: 'Why the network refused an item. Safe to clear once fixed.',
  },
  ondcp_bap_controls: {
    label: 'Buyer app controls',
    destructive: true,
    note: 'Rebuilds itself as buyer apps call in, BUT clearing it also UNBLOCKS every buyer app you have blocked.',
  },
  ondcp_orders: {
    label: 'ONDC orders',
    destructive: true,
    note: 'Real orders placed by real buyers. Cannot be recovered, and cannot be reconstructed from the network.',
  },
  ondcp_issues: {
    label: 'IGM issues',
    destructive: true,
    note: 'Buyer complaints and their response clocks. ONDC holds sellers to these; deleting the row does not stop the clock.',
  },
  ondcp_settlements: {
    label: 'Settlements',
    destructive: true,
    note: 'Reconciliation records — the money trail.',
  },
};

/** Row count per ONDC table, so the operator can see what is actually growing. */
const maintenanceTables = async () => {
  const out = [];
  for (const [table, meta] of Object.entries(MAINTENANCE_TABLES)) {
    let rows = 0;
    try {
      rows = await count(`SELECT COUNT(*) AS n FROM \`${table}\``);
    } catch {
      rows = 0; // table not built yet on a fresh database
    }
    out.push({ table, label: meta.label, rows, destructive: meta.destructive, note: meta.note });
  }
  return out;
};

/**
 * Clear the tables the operator explicitly named. DELETE FROM rather than
 * TRUNCATE: TRUNCATE commits implicitly in MySQL, so a half-finished multi-table
 * clear could not be rolled back. DELETE also reports a row count.
 */
const truncateTables = async (req) => {
  const body = req.body || {};
  // Must be the literal "DELETE": an action that cannot be undone is not one click away.
  if (body.confirm !== 'DELETE') throw new HttpError(400, 'confirmation_required');
  const tables = Array.isArray(body.tables) ? body.tables.map(String) : [];
  const unknown = tables.filter((t) => !Object.prototype.hasOwnProperty.call(MAINTENANCE_TABLES, t));
  if (unknown.length) throw new HttpError(400, `unknown_table: ${unknown.join(', ')}`);

  // Clearing the LOG is routine housekeeping; clearing BUSINESS RECORDS destroys
  // the only evidence of what was agreed with a buyer, so that stays with admin.
  const records = tables.filter((t) => MAINTENANCE_TABLES[t].destructive);
  if (records.length && !require('./host').isAdmin(req)) {
    throw new HttpError(403, `admin_required_for_business_records: ${records.join(', ')}`);
  }

  const targets = [...tables];
  if (targets.includes('ondcp_transactions') && !targets.includes('ondcp_messages')) targets.unshift('ondcp_messages');

  const cleared = await inTransaction(async (conn) => {
    const out = {};
    for (const table of targets) {
      try {
        const [result] = await conn.query(`DELETE FROM \`${table}\``);
        out[table] = Number(result.affectedRows || 0);
      } catch (err) {
        throw new HttpError(500, `could not clear ${table}`);
      }
    }
    return out;
  });
  console.log(`[ondc.maintenance] cleared ${JSON.stringify(cleared)}`);
  return { cleared, total: Object.values(cleared).reduce((a, b) => a + b, 0) };
};

/**
 * Items the network refused, and why. A catalogue rejection NACKs the whole
 * on_search, so one bad row silences the entire catalogue.
 */
const catalogRejections = async (req) => {
  const limit = intParam(req.query.limit, 100, 1, 500);
  const where = [];
  const params = [];
  if (req.query.resolved !== undefined && req.query.resolved !== '') {
    where.push('resolved = ?');
    params.push(truthyParam(req.query.resolved) ? 1 : 0);
  }
  const rows = await all(
    `SELECT * FROM ondcp_catalog_rejections ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    [...params, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    product_id: r.product_id ?? null,
    item_id: r.item_id ?? null,
    bap_id: r.bap_id ?? null,
    reason: r.reason,
    resolved: bool(r.resolved),
    created_at: r.created_at,
  }));
};

/**
 * Which Beckn endpoints this node implements. Read from the SAME list the routes
 * are built from (protocolRoutes.PROTOCOL_ENDPOINTS), so it cannot claim an
 * endpoint is live when no route exists.
 */
const endpoints = async () => {
  const list = protocolEndpoints();
  if (!list) throw new HttpError(503, 'protocol_router_unavailable');
  const seen = new Map((await all(
    'SELECT action, COUNT(*) AS total, MAX(created_at) AS last_at FROM ondcp_transactions GROUP BY action',
  )).map((r) => [r.action, r]));
  const base = (settings.BPP_BASE_URI || '').replace(/\/+$/, '');
  return list.map((e) => {
    const s = seen.get(e.action);
    return {
      action: e.action,
      url: base ? `${base}/${e.action}` : `/${e.action}`,
      callback: e.callback ?? null,
      state: e.state,
      summary: e.summary,
      received: s ? Number(s.total) : 0,
      last_at: s ? s.last_at || null : null,
    };
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// Orders
// ─────────────────────────────────────────────────────────────────────────────

const orderShape = (o) => ({
  order_id: o.order_id,
  transaction_id: o.transaction_id,
  local_order_id: str(o.local_order_id),
  bap_id: o.bap_id ?? null,
  state: o.state,
  fulfillment_state: o.fulfillment_state ?? null,
  total_paise: Number(o.total_paise || 0),
  payment_status: o.payment_status ?? null,
  buyer_name: o.buyer_name ?? null,
  created_at: o.created_at,
});

const orders = async (req) => {
  const limit = intParam(req.query.limit, 100, 1, 500);
  const rows = await orderRepo.listOrders({ limit, offset: 0, state: req.query.state || null });
  return rows.map(orderShape);
};

/**
 * Push an unsolicited on_status. Retail flows expect the SELLER to volunteer
 * progress; this is the manual trigger for orders despatched by hand and for
 * certification runs. `force` resends even when the state has not moved.
 */
const pushStatus = async (req) => {
  const lifecycle = need('lifecycle');
  const push = need('push');
  const order = await findOrderOr404(req.params.orderId);
  if (!order.bap_uri) throw new HttpError(400, 'no_bap_uri_recorded');
  const state = await fnOf(lifecycle, 'fulfilmentState', 'lifecycle')(order);
  const sent = wasSent(await fnOf(push, 'pushOnStatus', 'push')(order, { force: truthyParam(req.query.force) }));
  let detail;
  if (sent) detail = `on_status sent: ${state}`;
  else if (order.pushed_state === state) detail = `not sent — already reported ${order.pushed_state || 'nothing'}`;
  else detail = 'the buyer app did not accept it';
  return { sent, state: state ?? null, detail };
};

/**
 * Send on_update restating the order as it now stands: the amendment snapshot
 * when there is one, the live order body otherwise. Never an invented change.
 */
const pushUpdate = async (req) => {
  const lifecycle = need('lifecycle');
  const push = need('push');
  const order = await findOrderOr404(req.params.orderId);
  const amended = Boolean((order.amendments || {}).last_order);
  const sent = wasSent(await fnOf(push, 'pushOnUpdate', 'push')(order));
  const state = await fnOf(lifecycle, 'fulfilmentState', 'lifecycle')(order);
  let detail;
  if (sent) detail = amended ? 'on_update sent: the recorded amendment' : 'on_update sent: the order as it stands';
  else if (!order.bap_uri) detail = 'no buyer app address on this order';
  else detail = 'the buyer app did not accept it';
  return { sent, state: state ?? null, detail };
};

/**
 * The returns on this order and where each one stands. Read from the order's
 * amendments: a return is an amendment to a finished order.
 */
const orderReturns = async (req) => {
  const { RETURN_FLOW, RETURN_TERMINAL } = vocab();
  const order = await findOrderOr404(req.params.orderId);
  const out = [];
  for (const row of (order.amendments || {}).returns || []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const state = String(row.state || 'Return_Initiated');
    const following = RETURN_TERMINAL.includes(state) || !RETURN_FLOW.includes(state)
      ? [] : RETURN_FLOW.slice(RETURN_FLOW.indexOf(state) + 1);
    out.push({
      id: String(row.id || ''),
      item_id: row.item_id ?? null,
      quantity: row.quantity === undefined || row.quantity === null ? null : String(row.quantity),
      reason_id: row.reason_id ?? null,
      state,
      updated_at: row.updated_at ?? null,
      next_states: following,
    });
  }
  return out;
};

/** push.pushReturnState → { sent, detail } whatever form the port returns. */
const pushReturnState = async (order, returnId, state) => {
  const push = need('push');
  const result = pair(await fnOf(push, 'pushReturnState', 'push')(order, returnId, state), 'sent', 'detail');
  return { sent: wasSent(result.sent), detail: String(result.detail || '') };
};

/**
 * Move a return forward and push the unsolicited on_update. Nobody polls for
 * this, so a state recorded and not sent is a state the buyer never learns.
 */
const advanceReturn = async (req) => {
  const order = await findOrderOr404(req.params.orderId);
  const state = String(req.body?.state || '');
  if (!state) throw new HttpError(422, 'state is required');
  const { sent, detail } = await pushReturnState(order, req.params.returnId, state);
  if (!sent && !detail.includes('on_update sent') && !detail.includes('did not accept') && !detail.includes('no buyer app address')) {
    // A refusal from the state machine, not a delivery failure.
    throw new HttpError(409, detail);
  }
  return { sent, state, detail };
};

/** Approve / pick / deliver: the same push with the state fixed. */
const returnStep = (state) => async (req) => {
  const order = await findOrderOr404(req.params.orderId);
  const returnId = req.body?.return_id;
  if (!returnId) throw new HttpError(422, 'return_id is required');
  const { sent, detail } = await pushReturnState(order, String(returnId), state);
  return { sent, state, detail };
};

/** lifecycle.partCancel → throws 409 with the refusal, as the Python did. */
const partCancel = async (order, itemId, quantity, reasonId) => {
  const lifecycle = need('lifecycle');
  const result = pair(await fnOf(lifecycle, 'partCancel', 'lifecycle')(order, itemId, quantity, reasonId), 'message', 'error');
  if (result.error) throw new HttpError(409, result.error.message || String(result.error));
};

/**
 * Cancel as the SELLER and tell the buyer app. The shopper learns of it only
 * because we push, so this is the only notice they get. With item_id set it is a
 * part-cancel announced with on_update.
 */
const sellerCancel = async (req) => {
  const push = need('push');
  const order = await findOrderOr404(req.params.orderId);
  const body = req.body || {};
  const reasonId = String(body.reason_id || '011'); // 011 = seller cannot fulfil
  if (body.item_id) {
    const quantity = parseInt(body.quantity, 10) || 1;
    await partCancel(order, String(body.item_id), quantity, reasonId);
    const sent = wasSent(await fnOf(push, 'pushOnUpdate', 'push')(order));
    return {
      sent,
      state: 'Accepted',
      detail: sent ? 'on_update sent' : 'part cancel recorded, but the buyer app did not accept the notice',
    };
  }
  const sent = wasSent(await fnOf(push, 'pushOnCancel', 'push')(order, reasonId));
  return {
    sent,
    state: 'Cancelled',
    detail: sent ? 'on_cancel sent' : 'cancelled locally, but the buyer app did not accept the notice',
  };
};

/** Part-cancel one item from the console: the seller cancellation flow's on_update step. */
const cancelPartial = async (req) => {
  const push = need('push');
  const order = await findOrderOr404(req.params.orderId);
  const body = req.body || {};
  if (!body.item_id) throw new HttpError(400, 'item_id is required for partial cancellation');
  const itemId = String(body.item_id);
  const quantity = body.quantity === undefined ? 1 : body.quantity;
  const reasonId = String(body.reason_id || '011');
  await partCancel(order, itemId, parseInt(quantity, 10) || 1, reasonId);
  // The UNSOLICITED on_update of the cancellation flow.
  const sent = wasSent(await fnOf(push, 'pushOnUpdate', 'push')(order));
  return {
    sent,
    state: 'Accepted',
    detail: sent ? `on_update sent: ${itemId} cancelled (qty=${quantity})` : 'partial cancel recorded but buyer app did not accept',
  };
};

const activeReturn = (returns, terminal, { latest = false } = {}) => {
  const list = latest ? [...returns].reverse() : returns;
  return list.find((r) => r && typeof r === 'object' && !terminal.includes(r.state)) || null;
};

/**
 * Move the order on and tell the buyer app. Delegates to push rather than
 * assembling the callback here: a hand-rolled version reused the stored /confirm
 * context verbatim (so the push carried action "confirm"), hardcoded a provider id
 * whose hyphen fails ONDC's id regex, and never recorded the outbound message.
 * Return states travel by on_update, delivery states by on_status.
 */
const updateStatus = async (req) => {
  const push = need('push');
  const { FULFILMENT_STATES, RETURN_TERMINAL, ORDER_STATE } = vocab();
  const order = await findOrderOr404(req.params.orderId);
  const fs = req.body?.fulfillment_state;
  if (!fs) throw new HttpError(400, 'fulfillment_state is required');
  if (!FULFILMENT_STATES.includes(fs)) throw new HttpError(400, `unsupported fulfilment state: ${fs}`);

  if (fs.startsWith('Return')) {
    const amendments = { ...(order.amendments || {}) };
    const returns = Array.isArray(amendments.returns) ? amendments.returns : [];

    if (fs !== 'Return_Initiated') {
      const active = activeReturn(returns, RETURN_TERMINAL, { latest: true });
      if (!active) return { sent: false, state: fs, detail: 'No active return to advance' };
      // pushReturnState advances the return AND pushes on_update.
      const { sent, detail } = await pushReturnState(order, String(active.id || 'R1'), fs);
      return { sent, state: fs, detail };
    }

    const active = activeReturn(returns, RETURN_TERMINAL);
    if (active) {
      return { sent: false, state: fs, detail: `Return already active in state ${active.state}; complete it first` };
    }
    amendments.returns = [...returns, {
      id: `R${returns.length + 1}`,
      state: 'Return_Initiated',
      updated_at: now(),
      tags: [{ code: 'return_request', list: [] }],
    }];
    order.amendments = amendments;
    order.fulfillment_state = fs;
    try {
      await orderRepo.saveOrder(order);
    } catch (err) {
      console.error(`[ondc.admin] could not record return state: ${err.message}`);
      throw new HttpError(500, 'could not record return state');
    }
    const sent = wasSent(await fnOf(push, 'pushOnUpdate', 'push')(order));
    return { sent, state: fs, detail: sent ? `on_update sent: ${fs}` : 'buyer app did not accept' };
  }

  // RTO: it starts as a cancellation (on_cancel), and its end is told by on_status
  if (fs === 'RTO-Initiated') {
    const { sent, detail } = await fnOf(push, 'pushRto', 'push')(order);
    return { sent, state: fs, detail };
  }
  if (fs.startsWith('RTO-')) {
    const lifecycle = need('lifecycle');
    const rto = lifecycle.rtoOf(order);
    if (!rto) return { sent: false, state: fs, detail: 'No RTO has started on this order' };
    if (rto.state !== 'RTO-Initiated' && rto.state !== fs) return { sent: false, state: fs, detail: `The RTO already ended: ${rto.state}` };
    await lifecycle.setRtoState(order, fs);
    const sent = wasSent(await fnOf(push, 'pushOnStatus', 'push')(order, { force: true }));
    return { sent, state: fs, detail: sent ? `on_status sent: ${fs}` : 'state recorded, but the buyer app did not accept the notice' };
  }
  if (need('lifecycle').rtoOf(order)) return { sent: false, state: fs, detail: 'The parcel is on its way back; only the RTO can be moved on' };

  // Delivery states: on_status.
  try {
    order.fulfillment_state = fs;
    order.state = ORDER_STATE[fs] || order.state;
    // Stamped once: the return window runs from it.
    if (fs === 'Order-delivered' && !order.delivered_at) order.delivered_at = now();
    // The handover, which ONDC requires from Order-picked-up onwards. Same helper
    // as the protocol path, so operator- and courier-driven steps agree.
    await stampPickup(order, fs);
    await orderRepo.saveOrder(order);
  } catch (err) {
    console.error(`[ondc.admin] could not record the state: ${err.message}`);
    throw new HttpError(500, 'could not record the state');
  }
  // force: the operator asked explicitly, and a certification run replays steps.
  const sent = wasSent(await fnOf(push, 'pushOnStatus', 'push')(order, { force: true }));
  let detail;
  if (sent) detail = `on_status sent: ${fs}`;
  else if (order.bap_uri) detail = 'state recorded, but the buyer app did not accept the notice';
  else detail = 'state recorded; no buyer app address on this order';
  return { sent, state: fs, detail };
};

/** Resend the current state, without changing it. */
const requestStatusUpdate = async (req) => {
  const push = need('push');
  const order = await findOrderOr404(req.params.orderId);
  const state = order.fulfillment_state || 'Pending';
  const sent = wasSent(await fnOf(push, 'pushOnStatus', 'push')(order, { force: true }));
  let detail;
  if (sent) detail = `on_status resent: ${state}`;
  else if (order.bap_uri) detail = 'the buyer app did not accept it';
  else detail = 'no buyer app address on this order';
  return { sent, state, detail };
};

const PRICE_KEYS = ['mode', 'base_paise', 'gst_paise', 'goods_paise', 'shipping_paise'];
const LINE_KEYS = ['sku', 'product_slug', 'image_url', 'list_price_paise', 'line_paise', 'shipping_paise', 'product_total_paise'];
const LOGISTICS_KEYS = ['type', 'awb', 'courier', 'tracking_url', 'provider', 'pickup_id', 'payment_mode', 'pickup_date', 'pickup_time', 'pickup_status'];
const VIEW_KEYS = ['buyer_name', 'buyer_phone', 'buyer_email', 'shipping_address', 'seller_name', 'store_name', 'category', 'subcategory'];

const nulls = (src, keys) => Object.fromEntries(keys.map((k) => [k, src?.[k] ?? null]));

/** The order view, coerced to exactly OndcOrderViewOut (missing → null / []). */
const shapeView = (view, order) => {
  const v = view || {};
  const price = v.price || {};
  const logistics = v.logistics || {};
  return {
    ...nulls(v, VIEW_KEYS),
    price: { ...nulls(price, PRICE_KEYS), grand_paise: Number(price.grand_paise ?? order.total_paise ?? 0), ttl: price.ttl ?? null },
    lines: (v.lines || []).map((l) => ({
      item_id: String(l.item_id ?? ''),
      name: String(l.name ?? l.item_id ?? ''),
      ...nulls(l, LINE_KEYS),
      quantity: Number(l.quantity || 0),
    })),
    logistics: {
      ...nulls(logistics, LOGISTICS_KEYS),
      timeline: (logistics.timeline || []).map((t) => ({
        status: String(t.status ?? ''), location: t.location ?? null, instructions: t.instructions ?? null, at: t.at ?? null,
      })),
    },
    status_history: (v.status_history || []).map((h) => ({ label: String(h.label ?? ''), detail: h.detail ?? null, at: h.at ?? null })),
  };
};

/** Everything the order page needs, in one call. */
const orderDetail = async (req) => {
  const { FULFILMENT_FLOW, RETURN_FLOW, RETURN_TERMINAL } = vocab();
  const order = await orderRepo.findOrder(req.params.orderId);
  if (!order) throw new HttpError(404, 'Order not found');

  // With an active return the next steps are the return's; otherwise delivery's.
  const returns = (order.amendments || {}).returns || [];
  const active = activeReturn(returns, RETURN_TERMINAL);
  let availableStates;
  if (active) {
    const idx = RETURN_FLOW.indexOf(active.state || 'Return_Initiated');
    availableStates = idx >= 0 ? RETURN_FLOW.slice(idx + 1) : [];
  } else {
    const current = order.fulfillment_state || 'Pending';
    const idx = FULFILMENT_FLOW.indexOf(current);
    availableStates = idx >= 0 ? FULFILMENT_FLOW.slice(idx + 1) : [];
    if (current === 'Order-delivered') availableStates.push('Return_Initiated');
  }

  const canCancel = !['Cancelled', 'Completed', 'Closed'].includes(order.state);
  const cancellableItems = canCancel && Array.isArray(order.items)
    ? order.items.filter((i) => i && typeof i === 'object' && i.id)
      .map((i) => ({ id: i.id, quantity: (i.quantity && typeof i.quantity === 'object' ? i.quantity.count : undefined) ?? 1 }))
    : [];

  const orderView = need('orderView');
  const view = await fnOf(orderView, 'buildOrderView', 'orderView')(order);

  return {
    order_id: order.order_id,
    local_order_id: str(order.local_order_id),
    transaction_id: order.transaction_id ?? null,
    bap_id: order.bap_id ?? null,
    state: order.state,
    fulfillment_state: order.fulfillment_state ?? null,
    total_paise: Number(order.total_paise || 0),
    currency: order.currency,
    payment_status: order.payment_status ?? null,
    buyer_name: order.buyer_name ?? null,
    buyer_phone: order.buyer_phone ?? null,
    buyer_email: order.buyer_email ?? null,
    items: order.items ?? null,
    quote: order.quote ?? null,
    payment: order.payment ?? null,
    billing: order.billing ?? null,
    shipping_address: order.shipping_address ?? null,
    bap_uri: order.bap_uri ?? null,
    pushed_state: order.pushed_state ?? null,
    delivered_at: order.delivered_at ?? null,
    cancellation_reason_id: order.cancellation_reason_id ?? null,
    // the order page's returns workbench reads these (the rest of the amendment log stays server-side)
    amendments: { returns: (order.amendments || {}).returns || [] },
    created_at: order.created_at,
    updated_at: order.updated_at,
    view: shapeView(view, order),
    available_states: availableStates,
    can_cancel: canCancel,
    cancellable_items: cancellableItems,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Buyer apps
// ─────────────────────────────────────────────────────────────────────────────

const bapShape = (r) => ({
  bap_id: r.bap_id,
  bap_uri: r.bap_uri ?? null,
  is_blocked: bool(r.is_blocked),
  reason: r.reason ?? null,
  terms_accepted: bool(r.terms_accepted),
  last_seen_at: r.last_seen_at,
});

const buyerApps = async () => {
  const [rows, txns, orderRows] = await Promise.all([
    all('SELECT * FROM ondcp_bap_controls ORDER BY last_seen_at DESC'),
    all('SELECT bap_id, COUNT(*) AS n FROM ondcp_transactions WHERE bap_id IS NOT NULL GROUP BY bap_id'),
    all('SELECT bap_id, COUNT(*) AS n FROM ondcp_orders WHERE bap_id IS NOT NULL GROUP BY bap_id'),
  ]);
  const counts = (list) => new Map(list.map((r) => [r.bap_id, Number(r.n)]));
  const t = counts(txns);
  const o = counts(orderRows);
  const { isTestBap } = require('./workbench/identity'); // eslint-disable-line global-require
  return rows.map((r) => {
    const test = isTestBap(r.bap_id);
    // the test buyer's address carries its session token
    return { ...bapShape(r), ...(test ? { bap_uri: null } : {}), transactions: t.get(r.bap_id) || 0, orders: o.get(r.bap_id) || 0, is_test: test };
  });
};

/** Block or unblock a buyer app. Creates the row if we have not seen it yet. */
const blockBuyerApp = async (req) => {
  const body = req.body || {};
  const bapId = String(body.bap_id || '').trim();
  if (!bapId) throw new HttpError(422, 'bap_id is required');
  if (bapId.length > 128 || /\s/.test(bapId)) throw new HttpError(422, 'bap_id is not valid');
  if (typeof body.is_blocked !== 'boolean') throw new HttpError(422, 'is_blocked must be a boolean');
  // Blocking is a safety switch any ONDC operator may pull; lifting it is an admin decision.
  if (!body.is_blocked && !require('./host').isAdmin(req)) throw new HttpError(403, 'Only an admin can unblock a buyer app.');
  const ts = now();
  await query(
    `INSERT INTO ondcp_bap_controls (bap_id, is_blocked, reason, first_seen_at, last_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE is_blocked = VALUES(is_blocked), reason = VALUES(reason), updated_at = VALUES(updated_at)`,
    [bapId, body.is_blocked ? 1 : 0, body.reason ? String(body.reason).slice(0, 255) : null, ts, ts, ts],
  );
  // audit trail: who blocked or unblocked which buyer app, and why (last 200, in the plugin's state table)
  try {
    // eslint-disable-next-line global-require
    const { getState, setState } = require('./install/state');
    const log = json(await getState('bap_audit'), []) || [];
    log.push({ at: ts, bap_id: bapId, action: body.is_blocked ? 'block' : 'unblock', reason: body.reason ?? null, by: req.user?.id ?? null, role: req.user?.role ?? null });
    await setState('bap_audit', JSON.stringify(log.slice(-200)));
  } catch (err) {
    console.warn(`[ondc.admin] could not record the buyer-app audit entry: ${err.message}`);
  }
  console.log(`[ondc.admin] buyer app ${bapId} ${body.is_blocked ? 'blocked' : 'unblocked'} by user ${req.user?.id ?? '?'}`);
  return bapShape(await one('SELECT * FROM ondcp_bap_controls WHERE bap_id = ?', [bapId]));
};

// ─────────────────────────────────────────────────────────────────────────────
// IGM issues
// ─────────────────────────────────────────────────────────────────────────────

const ISSUE_JSON = ['issue_images', 'item_ids', 'refs', 'actors', 'descriptor', 'resolutions', 'context'];

const hydrateIssue = (row) => {
  if (!row) return null;
  const issue = { ...row };
  for (const col of ISSUE_JSON) issue[col] = json(row[col], null);
  return issue;
};

/** The issue as igm.js hands it around when loaded; a plain hydrated row otherwise. */
const findIssue = async (issueId) => {
  const igm = optional('igm');
  if (igm && typeof igm.findIssue === 'function') return igm.findIssue(issueId);
  return hydrateIssue(await one('SELECT * FROM ondcp_issues WHERE issue_id = ?', [issueId]));
};

const findIssueOr404 = async (issueId) => {
  const issue = await findIssue(issueId);
  if (!issue) throw new HttpError(404, 'issue_not_found');
  return issue;
};

/** Map(order id → seller name) for these orders. */
const sellersOf = async (orderIds) => {
  const providers = require('./providers'); // eslint-disable-line global-require
  const ids = [...new Set(orderIds.filter(Boolean))];
  if (!ids.length) return new Map();
  if (!providers.isMulti()) return new Map(ids.map((id) => [id, providers.single().name]));
  const names = new Map((await providers.list().catch(() => [])).map((p) => [p.id, p.name]));
  const rows = await all('SELECT order_id, provider_id FROM ondcp_orders WHERE order_id IN (?)', [ids]);
  return new Map(rows.map((r) => [r.order_id, names.get(r.provider_id) || r.provider_id || null]));
};

const issueShape = (i) => ({
  issue_id: i.issue_id,
  level: i.level ?? null,
  order_id: i.order_id ?? null,
  bap_id: i.bap_id ?? null,
  category: i.category ?? null,
  sub_category: i.sub_category ?? null,
  status: i.status,
  short_desc: i.short_desc ?? null,
  complainant_name: i.complainant_name ?? null,
  resolution_action: i.resolution_action ?? null,
  expected_response_at: i.expected_response_at ?? null,
  created_at: i.created_at,
});

const issues = async (req) => {
  const limit = intParam(req.query.limit, 100, 1, 500);
  const rows = req.query.status
    ? await all('SELECT * FROM ondcp_issues WHERE status = ? ORDER BY created_at DESC LIMIT ?', [String(req.query.status), limit])
    : await all('SELECT * FROM ondcp_issues ORDER BY created_at DESC LIMIT ?', [limit]);
  const sellers = await sellersOf(rows.map((r) => r.order_id));
  return rows.map((r) => ({ ...issueShape(r), seller: sellers.get(r.order_id) ?? null }));
};

// What we tell the network about ourselves on a complaint. igm.js is the source
// when it is loaded; the copies here only keep the console readable without it.
const FALLBACK_RESPONDENT_ACTIONS = {
  PROCESSING: { status: 'PROCESSING', label: 'Acknowledge and start work', default_desc: 'We are reviewing your complaint.', needs: null },
  INFO_REQUESTED: { status: 'PROCESSING', label: 'Ask the buyer for more', default_desc: 'Please provide more detail so we can proceed.', needs: 'question' },
  RESOLUTION_PROPOSED: { status: 'PROCESSING', label: 'Offer resolution options', default_desc: 'PROVIDING RESOLUTION OPTIONS. PLEASE SELECT ONE', needs: 'options' },
  RESOLVED: { status: 'RESOLVED', label: 'Deliver the accepted resolution', default_desc: 'Resolved as agreed.', needs: 'accepted' },
  CASCADED: { status: 'PROCESSING', label: 'Pass to the logistics partner', default_desc: 'Referred to our delivery partner.', needs: null },
};
const FALLBACK_RESOLUTION_CODES = ['REFUND', 'REPLACEMENT', 'RESOLVED_WITHOUT_ACTION', 'NO-ACTION'];
const FALLBACK_QUICK_REPLIES = [
  ['Apology', 'We are sorry for the trouble with your order. We are looking into this and will update you shortly.'],
  ['Ask for photos', 'Could you please share clear photos of the product and its packaging so we can assess the issue?'],
  ['Refund', 'We have approved a refund for this order. It will be credited to your original payment method.'],
  ['Replacement', 'We will send you a replacement. You will receive the tracking details once it is dispatched.'],
  ['Resolved', 'Your complaint has been resolved. Thank you for your patience.'],
];

const groName = () => {
  const igm = optional('igm');
  for (const fn of ['groName', '_groName']) if (igm && typeof igm[fn] === 'function') return igm[fn]();
  return settings.ONDC_GRO_NAME || settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID;
};

const quickReplies = () => {
  const igm = optional('igm');
  if (igm && typeof igm.quickReplies === 'function') return igm.quickReplies();
  const raw = (settings.ONDC_IGM_QUICK_REPLIES || '').trim();
  const pairs = [];
  for (const chunk of raw ? raw.split(';;') : []) {
    const at = chunk.indexOf('|');
    if (at < 0) continue;
    const label = chunk.slice(0, at).trim();
    const text = chunk.slice(at + 1).trim();
    if (label && text) pairs.push([label, text]);
  }
  return (pairs.length ? pairs : FALLBACK_QUICK_REPLIES).map(([label, text]) => ({ label, text }));
};

/** Our two actors (NP and GRO), exactly as on_issue names them. */
const ourActors = (issue) => {
  const domain = issue?.context?.domain || settings.ONDC_DOMAINS[0];
  const igm = optional('igm');
  for (const fn of ['ourActors', '_ourActors']) if (igm && typeof igm[fn] === 'function') return igm[fn](domain) || [];
  // igm.js keeps ourActors private; this mirrors it (same env values, same ids).
  const contact = {
    phone: settings.ONDC_GRO_PHONE || settings.ONDC_SUPPORT_PHONE,
    email: settings.ONDC_GRO_EMAIL || settings.ONDC_SUPPORT_EMAIL,
  };
  const info = { org: { name: `${settings.BPP_SUBSCRIBER_ID}::${domain}` }, contact, person: { name: groName() } };
  return [
    { id: settings.ONDC_IGM_NP_ID, type: 'COUNTERPARTY_NP', info },
    { id: settings.ONDC_IGM_GRO_ID, type: 'COUNTERPARTY_NP_GRO', info },
  ];
};

const party = (actor) => {
  const info = actor.info || {};
  const contact = info.contact || {};
  return {
    id: actor.id ?? null,
    type: actor.type ?? null,
    name: (info.person || {}).name ?? null,
    org: (info.org || {}).name ?? null,
    email: contact.email ?? null,
    phone: contact.phone ?? null,
  };
};

/** item id → unit price in paise, as quoted on the order. */
const unitPricesFromQuote = (quote) => {
  const out = {};
  const breakup = quote && typeof quote === 'object' ? quote.breakup || [] : [];
  for (const line of breakup) {
    if (!line || line['@ondc/org/title_type'] !== 'item') continue;
    const itemId = String(line['@ondc/org/item_id'] || '');
    const unit = line.item?.price?.value;
    const n = Number(unit);
    if (itemId && unit !== undefined && unit !== null && Number.isFinite(n)) out[itemId] = Math.trunc(n * 100);
  }
  return out;
};

const publicImage = (url) => {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  return `${settings.ONDC_PUBLIC_ASSET_BASE}/${String(url).replace(/^\/+/, '')}`;
};

/**
 * The variant behind a published item id (item id = sku). Not gated on whether
 * the product is still listed: a complaint is about what was sold, and an item
 * withdrawn since is exactly the kind that gets one.
 */
const variantForItem = async (itemId) => {
  if (!itemId) return null;
  return getConnector().variantSummaryBySku(itemId);
};

/**
 * The complained-about items, with picture and price. Quantity and price come
 * from the ORDER, not live product rows: the complaint is about what was sold.
 * Never a placeholder image — a stand-in on a damage complaint would show the
 * operator something the buyer never received.
 */
const issueItems = async (issue, order) => {
  if (!order) return [];
  const wanted = new Set((issue.item_ids || []).map(String));
  const sold = unitPricesFromQuote(order.quote);
  const out = [];
  for (const line of order.items || []) {
    if (!line || typeof line !== 'object') continue;
    const itemId = String(line.id || '');
    // No item_ids on the issue means the complaint is about the whole order.
    if (wanted.size && !wanted.has(itemId)) continue;
    const quantity = parseInt((line.quantity && typeof line.quantity === 'object' ? line.quantity.count : line.quantity) || 1, 10) || 1;
    const product = await variantForItem(itemId);
    let price = parseInt(line.price_paise || 0, 10) || sold[itemId] || 0;
    if (!price && product) price = toPaise(product.final_price || product.base_price); // product columns are rupees
    out.push({
      id: itemId,
      name: (product && product.title) || line.name || line.descriptor?.name || itemId,
      image: product ? publicImage(product.image_url) : null,
      quantity,
      price_paise: price,
    });
  }
  return out;
};

const listIssueActions = async (issueId) => {
  const igm = optional('igm');
  if (igm && typeof igm.listIssueActions === 'function') return (await igm.listIssueActions(issueId)) || [];
  return all('SELECT * FROM ondcp_issue_actions WHERE issue_id = ? ORDER BY id', [issueId]);
};

/**
 * Everything about one complaint, in one call. Joined here rather than left to
 * the browser: an operator on a response clock should not wait on three round
 * trips to see what was bought.
 */
const issueDetail = async (req) => {
  const issue = await findIssueOr404(req.params.issueId);
  const order = issue.order_id ? await orderRepo.findOrder(issue.order_id) : null;
  const actions = await listIssueActions(issue.issue_id);

  // The buyer's actors as they sent them, then ours from the same function
  // on_issue uses, so the console shows the GRO the network was told about.
  const ours = ourActors(issue);
  const oursIds = new Set(ours.map((a) => a.id));
  const theirs = (Array.isArray(issue.actors) ? issue.actors : []).filter((a) => a && typeof a === 'object' && !oursIds.has(a.id));
  const gro = ours.find((a) => a.type === 'COUNTERPARTY_NP_GRO') || null;
  const descriptor = issue.descriptor && typeof issue.descriptor === 'object' ? issue.descriptor : {};

  return {
    ...issueShape(issue),
    seller: (await sellersOf([issue.order_id])).get(issue.order_id) ?? null,
    long_desc: issue.long_desc ?? null,
    complainant_phone: issue.complainant_phone ?? null,
    complainant_email: issue.complainant_email ?? null,
    issue_images: (Array.isArray(issue.issue_images) ? issue.issue_images : []).filter(Boolean).map(String),
    resolution: issue.resolution ?? null,
    refund_amount_paise: issue.refund_amount_paise === null || issue.refund_amount_paise === undefined ? null : Number(issue.refund_amount_paise),
    level: issue.level ?? null,
    resolutions: Array.isArray(issue.resolutions) ? issue.resolutions : [],
    accepted_resolution_id: issue.accepted_resolution_id ?? null,
    expected_resolution_at: issue.expected_resolution_at ?? null,
    closed_at: issue.closed_at ?? null,
    updated_at: issue.updated_at ?? null,
    transaction_id: issue.transaction_id ?? null,
    // Said plainly, because the buttons are disabled on the strength of it.
    can_reply: Boolean(issue.bap_uri && issue.context),
    order_total_paise: order ? Number(order.total_paise || 0) : null,
    order_state: order ? order.state : null,
    fulfillment_state: order ? order.fulfillment_state ?? null : null,
    buyer_name: order ? order.buyer_name ?? null : issue.complainant_name ?? null,
    items: await issueItems(issue, order),
    actions: actions.map((a) => ({
      actor: a.actor,
      action: a.action,
      short_desc: a.short_desc ?? null,
      created_at: a.created_at,
      action_id: a.action_id ?? null,
      ref_id: a.ref_id ?? null,
      name: a.name ?? null,
      images: (json(a.images, []) || []).filter((img) => img && typeof img === 'object' && img.url).map((img) => img.url),
    })),
    issue_code: descriptor.code || issue.sub_category || null,
    gro: gro ? party(gro) : null,
    parties: [...theirs, ...ours].map(party),
  };
};

/**
 * The decisions an operator may take, and what each puts on the network. Served
 * rather than hardcoded in the UI so the buttons cannot drift from the state
 * machine that actually runs.
 */
const issueActionsMeta = async () => {
  const igm = optional('igm') || {};
  const respondent = igm.RESPONDENT_ACTIONS || FALLBACK_RESPONDENT_ACTIONS;
  const codes = igm.RESOLUTION_CODES || FALLBACK_RESOLUTION_CODES;
  return [
    ...Object.entries(respondent).map(([key, spec]) => ({
      action: key,
      label: spec.label,
      status: spec.status,
      needs: spec.needs ?? null,
      default_desc: spec.default_desc ?? spec.defaultDesc ?? '',
    })),
    { action: '__resolution_codes__', label: '', status: '', needs: null, default_desc: '', codes: [...codes] },
    { action: '__quick_replies__', label: groName() || '', status: '', needs: null, default_desc: '', replies: quickReplies() },
  ];
};

/**
 * Record a decision and tell the buyer app. Separate on purpose: the decision is
 * committed first, the push follows. A buyer app that is down must not be able
 * to roll back something already decided — the operator resends instead.
 */
const issueAction = async (req) => {
  const igm = need('igm');
  const issue = await findIssueOr404(req.params.issueId);
  const body = req.body || {};
  if (!body.action) throw new HttpError(422, 'action is required');
  const options = (Array.isArray(body.options) ? body.options : []).map((o) => ({
    code: String(o?.code || ''),
    short_desc: String(o?.short_desc || ''),
    refund_paise: parseInt(o?.refund_paise || 0, 10) || 0,
  }));
  const result = pair(
    await fnOf(igm, 'applyAction', 'igm')(issue, String(body.action), String(body.short_desc || ''), {
      questionName: String(body.question_name || ''),
      options,
    }),
    'ok', 'detail',
  );
  const detail = String(result.detail || '');
  if (!result.ok) throw new HttpError(400, detail);
  const sent = wasSent(await fnOf(igm, 'pushOnIssue', 'igm')(issue));
  return {
    ok: true,
    sent,
    status: issue.status,
    detail: sent ? detail : `${detail} (recorded, but the buyer app could not be reached)`,
  };
};

/**
 * Send on_update for the order this complaint is about — the step after a
 * closure. Fires by itself when the buyer closes a resolved complaint; this is
 * the manual equivalent.
 */
const issuePushUpdate = async (req) => {
  const igm = need('igm');
  const issue = await findIssueOr404(req.params.issueId);
  // requireResolution = false: the operator may send it regardless of an agreed outcome.
  const sent = wasSent(await fnOf(igm, 'pushOnUpdateForIssue', 'igm')(issue, false));
  const orderKnown = Boolean(issue.order_id) && Boolean(await orderRepo.findOrder(issue.order_id));
  let detail;
  if (sent) detail = `on_update sent for order ${issue.order_id}`;
  else if (!issue.order_id) detail = 'no order is linked to this complaint';
  else if (!orderKnown) detail = `order ${issue.order_id} is not one of ours`;
  else detail = 'the buyer app could not be reached';
  return { ok: true, sent, status: issue.status, detail };
};

/** Resend the current state, changing nothing. */
const issueResend = async (req) => {
  const igm = need('igm');
  const issue = await findIssueOr404(req.params.issueId);
  const sent = wasSent(await fnOf(igm, 'pushOnIssue', 'igm')(issue));
  return { ok: true, sent, status: issue.status, detail: sent ? 'on_issue resent' : 'the buyer app could not be reached' };
};

// ─────────────────────────────────────────────────────────────────────────────
// Settlements and log maintenance
// ─────────────────────────────────────────────────────────────────────────────

const settlements = async (req) => {
  const limit = intParam(req.query.limit, 100, 1, 500);
  const rows = await all('SELECT * FROM ondcp_settlements ORDER BY created_at DESC LIMIT ?', [limit]);
  return rows.map((r) => ({
    id: Number(r.id),
    order_id: r.order_id,
    amount_paise: Number(r.amount_paise || 0),
    status: r.status,
    settlement_reference: r.settlement_reference ?? null,
    settled_at: r.settled_at ?? null,
    created_at: r.created_at,
  }));
};

/**
 * Purge protocol logs older than N days (0 clears everything). Admin only, and
 * scoped to the two LOG tables: orders, issues and settlements are business
 * records and are never touched here.
 */
const purgeLogs = async (req) => {
  const days = intParam(req.query.older_than_days, 30, 0, 3650);
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  return inTransaction(async (conn) => {
    const [m] = await conn.query('DELETE FROM ondcp_messages WHERE created_at < ?', [cutoff]);
    const [t] = await conn.query('DELETE FROM ondcp_transactions WHERE created_at < ?', [cutoff]);
    return { deleted_messages: Number(m.affectedRows || 0), deleted_transactions: Number(t.affectedRows || 0) };
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// Incremental catalogue refresh. Sessions live in memory, not the database: a
// session belongs to a running process and a restart genuinely ends it.
// ─────────────────────────────────────────────────────────────────────────────

const sessionOpen = async (incremental, transactionId) => {
  if (typeof incremental.isOpen === 'function') return Boolean(await incremental.isOpen(transactionId));
  const sessions = (await fnOf(incremental, 'openSessions', 'incremental')()) || [];
  return sessions.some((s) => s.transaction_id === transactionId || s.transactionId === transactionId);
};

const incrementalSessions = async () => {
  const incremental = need('incremental');
  const sessions = (await fnOf(incremental, 'openSessions', 'incremental')()) || [];
  return sessions.map((s) => ({
    transaction_id: s.transaction_id ?? s.transactionId,
    bap_id: s.bap_id ?? s.bapId ?? null,
    items_tracked: Number(s.items_tracked ?? s.itemsTracked ?? 0),
  }));
};

/**
 * Push this session's delta now instead of waiting for the next tick. `full=true`
 * sends the whole catalogue, for a tester who wants a push without editing a product.
 */
const incrementalPush = async (req) => {
  const incremental = need('incremental');
  const txn = req.params.transactionId;
  if (!(await sessionOpen(incremental, txn))) throw new HttpError(404, 'no_open_session');
  const pushed = Number((await fnOf(incremental, 'pushDelta', 'incremental')(txn, { force: truthyParam(req.query.full) })) || 0);
  return { pushed, detail: pushed ? `pushed ${pushed} item(s)` : 'nothing has changed since the last push' };
};

/** Close a session from our side, for a buyer app that went away without "stop". */
const incrementalStop = async (req) => {
  const incremental = need('incremental');
  const txn = req.params.transactionId;
  const wasOpen = await sessionOpen(incremental, txn);
  await fnOf(incremental, 'stop', 'incremental')(txn);
  return { pushed: 0, detail: wasOpen ? 'session closed' : 'no such session' };
};

// ─────────────────────────────────────────────────────────────────────────────
// Invoice
// ─────────────────────────────────────────────────────────────────────────────

const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * HTML invoice from the agreed quote — for an ONDC order with no linked store
 * order (or when the PDF renderer is unavailable). Seller identity comes from
 * the store's own settings or env; never an invented GSTIN.
 */
const quoteInvoiceHtml = async (order) => {
  let seller = {};
  try {
    seller = await require('./host').invoicePdf.invoiceSeller();
  } catch { /* fall back to env */ }
  const sellerName = seller.legal_name || settings.ONDC_SELLER_NAME || '';
  const sellerGst = seller.gstin || settings.ONDC_SELLER_GST || '';
  const sellerAddress = (seller.address_lines || []).join(', ') || settings.ONDC_SELLER_ADDRESS || '';

  const quote = order.quote || {};
  const total = quote.price?.value || (Number(order.total_paise || 0) / 100).toFixed(2);
  const currency = quote.price?.currency || 'INR';
  const rows = (quote.breakup || []).map((b) => {
    const type = b['@ondc/org/title_type'] || '';
    const qty = type === 'item' ? (b['@ondc/org/item_quantity'] || {}).count ?? 1 : 1;
    const value = b.price?.value ?? '0.00';
    const td = 'padding:8px;border-bottom:1px solid #e5e7eb;';
    return `<tr><td style="${td}">${escapeHtml(b.title || 'Item')} (${escapeHtml(type)})</td>`
      + `<td style="${td}text-align:center;">${escapeHtml(qty)}</td>`
      + `<td style="${td}text-align:right;">${escapeHtml(currency)} ${escapeHtml(value)}</td></tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Tax Invoice - ${escapeHtml(order.order_id)}</title>
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; margin: 40px; color: #1f2937; }
        .header { border-bottom: 2px solid #059669; padding-bottom: 16px; margin-bottom: 24px; }
        .title { font-size: 24px; font-weight: bold; color: #065f46; }
        table { width: 100%; border-collapse: collapse; margin-top: 16px; }
        th { background: #f3f4f6; padding: 10px; text-align: left; font-size: 13px; text-transform: uppercase; }
        .total { font-size: 18px; font-weight: bold; text-align: right; padding-top: 16px; }
    </style>
</head>
<body>
    <div class="header">
        <div class="title">TAX INVOICE</div>
        <p><strong>${escapeHtml(sellerName)}</strong><br>${escapeHtml(sellerAddress)}<br>GSTIN: ${escapeHtml(sellerGst || 'not configured')}</p>
        <p><strong>Order ID:</strong> ${escapeHtml(order.order_id)}<br><strong>Transaction ID:</strong> ${escapeHtml(order.transaction_id)}<br><strong>Date:</strong> ${escapeHtml(String(order.created_at || '').slice(0, 10))}</p>
    </div>
    <table>
        <thead>
            <tr><th>Description</th><th style="text-align:center;">Qty</th><th style="text-align:right;">Amount</th></tr>
        </thead>
        <tbody>
            ${rows}
        </tbody>
    </table>
    <div class="total">Total: ${escapeHtml(currency)} ${escapeHtml(total)}</div>
</body>
</html>`;
};

/**
 * The order's tax invoice. When the ONDC order is linked to a store order, the
 * store's own GST invoice PDF is served (one invoice design, one numbering);
 * otherwise an HTML invoice built from the agreed quote.
 */
const invoice = async (req, res) => {
  const order = await orderRepo.findOrder(req.params.orderId);
  if (!order) throw new HttpError(404, 'Order not found');

  if (order.local_order_id) {
    try {
      const { invoicePdf } = require('./host').invoicePdf;
      const pdf = await invoicePdf(order.local_order_id);
      if (pdf) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${pdf.filename}"`);
        res.send(pdf.buffer);
        return undefined;
      }
    } catch (err) {
      console.warn(`[ondc.admin] invoice PDF for ${order.order_id} failed, serving HTML: ${err.message}`);
    }
  }
  res.status(200).type('html').send(await quoteInvoiceHtml(order));
  return undefined;
};

/**
 * How much of the catalogue can reach ONDC, and what holds the rest back. Data, not structure:
 * the setup wizards show it on their Finish step as a warning (it never blocks setup).
 */
const catalogReadiness = async () => {
  const { rows } = await catalogRows();
  const offered = rows.filter((r) => r.enabled);
  const reasons = {};
  offered.filter((r) => r.issues.length).forEach((r) => r.issues.forEach((i) => { reasons[i] = (reasons[i] || 0) + 1; }));
  return {
    offered: offered.length,
    publishable: offered.filter((r) => r.publishable).length,
    held: offered.filter((r) => r.issues.length).length,
    reasons: Object.entries(reasons).sort((x, y) => y[1] - x[1]).map(([reason, count]) => ({ reason, count })),
  };
};

/**
 * MetaConsole AI fixes for product data that holds items back (install/catalogFix.js). Admin only:
 * the draft sends catalogue text to an AI provider, and apply writes ONDC overrides for products.
 */
const adminOnly = (req) => { if (!require('./host').isAdmin(req)) throw new HttpError(403, 'Only an admin can run MetaConsole AI fixes.'); };
const catalogFixDraft = async (req) => {
  adminOnly(req);
  const { provider, api_key: apiKey, model } = req.body || {};
  try {
    return await require('./install/catalogFix').draft({ provider, apiKey, model }); // eslint-disable-line global-require
  } catch (err) {
    throw new HttpError(err.status || 502, err.message);
  }
};
const catalogFixApply = async (req) => {
  adminOnly(req);
  const saved = await require('./install/catalogFix').apply(req.body || {}, req.user?.id ?? null); // eslint-disable-line global-require
  return { saved, readiness: await catalogReadiness() };
};

/** Health check page: install, configuration, go-live, catalogue and network in one report (health.js). */
const health = () => require('./health').report({ status, catalogRows }); // eslint-disable-line global-require
/** The switch's live map: website tables ↔ bridge operations ↔ ONDC calls (bridge.js). */
const bridge = () => require('./bridge').bridge({ catalogRows }); // eslint-disable-line global-require

/* ───────────── uninstall (Settings) ───────────── */

const publicPlan = (p) => {
  const { root, ...rest } = p;
  return rest;
};

/** What uninstalling would remove. Nothing is changed. */
const uninstallPlan = async () => publicPlan(await require('./install/removal').plan(pool)); // eslint-disable-line global-require

/**
 * Remove the plugin: a backup first (data, settings, mapping), then its tables; its code and folders a moment after
 * this answer is sent, because removing them restarts the backend and reloads the admin panel.
 */
const uninstall = async (req) => {
  if ((req.body || {}).confirm !== 'REMOVE') throw new HttpError(400, 'Type REMOVE to confirm.');
  const removal = require('./install/removal'); // eslint-disable-line global-require
  const p = await removal.plan(pool);
  if (p.blockers.length) throw new HttpError(409, p.blockers.join(' '));
  const path = require('path'); // eslint-disable-line global-require
  const fs = require('fs'); // eslint-disable-line global-require
  const dir = await removal.backup(pool, p);
  const data = await removal.removeData(pool, p);
  const lines = [];
  const log = (line) => { lines.push(line); console.log(`[ondc.uninstall] ${line}`); };
  log(`data saved to ${dir}; removed ${data.tables} table(s) and ${data.views} view(s)`);
  setTimeout(() => {
    try {
      const { notes } = removal.removeCode(p, { log });
      notes.forEach((n) => log(`note: ${n}`));
      log('done: restart your backend and admin panel');
    } catch (err) {
      log(`code not fully removed: ${err.message}`);
    }
    try { fs.writeFileSync(path.join(dir, 'REMOVED.txt'), `${lines.join('\n')}\n`); } catch { /* the log above has it */ }
  }, 1500);
  return {
    removed: { tables: data.tables, views: data.views, rows: p.data.rows },
    code: { files: p.code.edited.length, generated: p.code.created.length, folders: p.code.folders.length, setup_folder: Boolean(p.code.setup && !p.code.setup.keep) },
    backup: path.relative(p.root, dir).split(path.sep).join('/'),
    packages: p.code.packages,
  };
};

module.exports = {
  uninstallPlan,
  uninstall,
  HttpError,
  wrap,
  MAINTENANCE_TABLES,
  status,
  health,
  catalogReadiness,
  catalogFixDraft,
  catalogFixApply,
  bridge,
  catalog,
  toggleProduct,
  bulkToggle,
  stats,
  transactions,
  actionCounts,
  deleteTransactions,
  transactionMessages,
  messages,
  deleteMessage,
  deleteMessages,
  maintenanceTables,
  truncateTables,
  catalogRejections,
  endpoints,
  orders,
  orderDetail,
  pushStatus,
  pushUpdate,
  orderReturns,
  advanceReturn,
  returnStep,
  sellerCancel,
  cancelPartial,
  updateStatus,
  requestStatusUpdate,
  invoice,
  buyerApps,
  blockBuyerApp,
  issues,
  issueDetail,
  issueActionsMeta,
  issueAction,
  issuePushUpdate,
  issueResend,
  settlements,
  purgeLogs,
  incrementalSessions,
  incrementalPush,
  incrementalStop,
};
