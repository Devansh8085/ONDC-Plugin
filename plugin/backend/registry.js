/**
 * ONDC registry lookup — fetching a counterparty's signing key.
 *
 * An inbound signature is checked against the SENDER's public key, which only the
 * registry knows. Two things fail silently here:
 *   * the lookup is ITSELF signed with our key, so a node without a signing key
 *     cannot verify anybody;
 *   * staging, pre-prod and prod are separate registries. Pointing at the wrong
 *     one makes every lookup miss and fail-closed verification rejects all traffic.
 *
 * Results are cached because the lookup sits inside the request path and the
 * network holds the ACK to a TTL.
 */
const axios = require('axios');
const { settings } = require('./config');
const signing = require('./signing');
const workbench = require('./workbench/identity');

const LOOKUP_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 600 * 1000;

const cache = new Map(); // "<sub>|<uk>" -> { key, expiresAt }

const cacheGet = (cacheKey) => {
  const hit = cache.get(cacheKey);
  return hit && hit.expiresAt > Date.now() ? hit.key : null;
};

/** POST a signed JSON body to the registry and return the parsed array. */
const postSigned = async (url, body) => {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const headers = { 'Content-Type': 'application/json' };
  // Sign when we can. An unsigned lookup is still worth trying: some registry
  // deployments accept it, and failing here would mask the real cause.
  if (settings.BPP_SIGN_PRIV_KEY && settings.BPP_SUBSCRIBER_ID && settings.BPP_UNIQUE_KEY_ID) {
    try {
      Object.assign(headers, signing.signPayload(raw, settings.BPP_SUBSCRIBER_ID, settings.BPP_UNIQUE_KEY_ID, settings.BPP_SIGN_PRIV_KEY));
    } catch (err) {
      console.warn(`[ondc.registry] could not sign lookup: ${err.message}`);
    }
  }

  try {
    const response = await axios.post(url, raw, {
      headers,
      timeout: LOOKUP_TIMEOUT_MS,
      transformRequest: [(data) => data],
      validateStatus: () => true,
    });
    if (response.status !== 200) {
      console.warn(`[ondc.registry] lookup HTTP ${response.status}: ${JSON.stringify(response.data).slice(0, 200)}`);
      return null;
    }
    return Array.isArray(response.data) ? response.data : null;
  } catch (err) {
    console.warn(`[ondc.registry] lookup transport error: ${err.message}`);
    return null;
  }
};

/** Prefer the exact key id; fall back to any key for that subscriber. */
const pickKey = (entries, uniqueKeyId, subscriberId) => {
  for (const e of entries) {
    if (!e || typeof e !== 'object' || !e.signing_public_key) continue;
    if (uniqueKeyId && (e.ukId === uniqueKeyId || e.unique_key_id === uniqueKeyId)) return e.signing_public_key;
  }
  for (const e of entries) {
    if (e && e.subscriber_id === subscriberId && e.signing_public_key) return e.signing_public_key;
  }
  return null;
};

/**
 * The sender's base64 Ed25519 signing key, or null. Null means "cannot verify"
 * and the caller must reject — never fall through to accepting.
 */
const lookupSigningKey = async (subscriberId, uniqueKeyId, { bypassCache = false } = {}) => {
  // the Workbench's test buyer is known to this process only; the registry never hears of it
  const testKey = workbench.signingKey(subscriberId, uniqueKeyId);
  if (testKey !== undefined) return testKey;

  const cacheKey = `${subscriberId}|${uniqueKeyId}`;
  if (!bypassCache) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const url = settings.ONDC_REGISTRY_URL;
  if (!url) {
    console.warn('[ondc.registry] ONDC_REGISTRY_URL is not set — cannot verify any signature');
    return null;
  }

  const body = { subscriber_id: subscriberId, ukId: uniqueKeyId, country: 'IND' };
  let entries = await postSigned(url, body);
  // Some registry deployments only match when the participant type is given.
  if (!entries || !entries.length) entries = await postSigned(url, { ...body, type: 'BAP' });
  if (!entries || !entries.length) {
    // Serve a stale key rather than dropping live traffic over a blip. The
    // signature still has to verify against it, so this cannot admit a forgery.
    const stale = cache.get(cacheKey);
    if (stale) {
      console.warn(`[ondc.registry] lookup failed for ${cacheKey}; using stale cached key`);
      return stale.key;
    }
    return null;
  }

  const key = pickKey(entries, uniqueKeyId, subscriberId);
  if (key) cache.set(cacheKey, { key, expiresAt: Date.now() + CACHE_TTL_MS });
  return key;
};

/**
 * Verify one inbound signature. Returns [ok, reasonWhenNotOk]. Fails CLOSED at
 * every branch. On a mismatch it retries once with a fresh key (the counterparty
 * may have rotated inside our cache window), but only if the fresh key differs.
 */
const verifyInbound = async (rawBody, authHeader) => {
  const parsed = signing.parseAuthHeader(authHeader);
  if (!parsed) return [false, 'Malformed Authorization header'];

  const [windowOk, why] = signing.signatureWindowOk(parsed);
  if (!windowOk) return [false, why];

  const key = await lookupSigningKey(parsed.subscriberId, parsed.uniqueKeyId);
  if (!key) return [false, `Subscriber not found in registry: ${parsed.subscriberId}`];

  if (signing.verifySignature(rawBody, parsed, key)) return [true, ''];

  const fresh = await lookupSigningKey(parsed.subscriberId, parsed.uniqueKeyId, { bypassCache: true });
  if (fresh && fresh !== key && signing.verifySignature(rawBody, parsed, fresh)) return [true, ''];

  return [false, 'Signature verification failed'];
};

module.exports = { lookupSigningKey, verifyInbound };
