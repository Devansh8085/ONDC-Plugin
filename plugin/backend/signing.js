/**
 * ONDC/Beckn request signing and verification.
 *
 * The contract is byte-exact and every deviation fails SILENTLY — a buyer app just
 * rejects the callback. The rules that look arbitrary are the ones that bite:
 *
 *   digest    BLAKE2b, 64-byte output, STANDARD base64, labelled literally
 *             "BLAKE-512=", over the RAW request bytes.
 *   string    exactly three lines joined by \n, no trailing newline:
 *                 (created): <int>
 *                 (expires): <int>
 *                 digest: BLAKE-512=<b64>
 *   signature pure Ed25519 over the UTF-8 bytes of that string, standard base64.
 *   header    Signature keyId="<sub>|<uk>|ed25519", algorithm="ed25519",
 *             created="<n>", expires="<n>", headers="(created) (expires) digest",
 *             signature="<b64>"   — comma + single space between parameters.
 *
 * The digest MUST be computed over the bytes as received (req.rawBody).
 * Re-serialising parsed JSON reorders keys and the digest never matches.
 */
const crypto = require('crypto');

// Outbound signature lifetime (reference implementation uses 40 minutes).
const SIGNATURE_TTL_SECONDS = 2400;
// Tolerance for clock drift when checking an inbound signature window.
const CLOCK_SKEW_SECONDS = 300;

// DER prefixes that wrap a raw 32-byte Ed25519 key for Node's KeyObject API.
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const toBuffer = (raw) => (Buffer.isBuffer(raw) ? raw : Buffer.from(typeof raw === 'string' ? raw : JSON.stringify(raw), 'utf8'));

/** `BLAKE-512=<standard base64>` over the raw bytes. */
const bodyDigest = (rawBody) => {
  const digest = crypto.createHash('blake2b512').update(toBuffer(rawBody)).digest('base64');
  return `BLAKE-512=${digest}`;
};

/** The three-line string that is actually signed. LF only, no trailing newline. */
const signingString = (created, expires, digest) =>
  `(created): ${created}\n(expires): ${expires}\ndigest: ${digest}`;

/**
 * Accept either a 32-byte seed or a 64-byte libsodium secret key (seed || public).
 * The ONDC portal hands out the 64-byte form; some tooling emits the bare seed.
 */
const privateKeyObject = (b64Key) => {
  let raw = Buffer.from(b64Key || '', 'base64');
  if (raw.length === 64) raw = raw.subarray(0, 32);
  else if (raw.length !== 32) {
    throw new Error(`Signing private key decodes to ${raw.length} bytes; expected a 32-byte seed or a 64-byte secret key`);
  }
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, raw]), format: 'der', type: 'pkcs8' });
};

const publicKeyObject = (b64Key) => {
  const raw = Buffer.from(b64Key || '', 'base64');
  if (raw.length !== 32) throw new Error(`Public key decodes to ${raw.length} bytes; expected 32`);
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
};

/** Headers for an outbound signed request: Authorization + Digest. */
const signPayload = (rawBody, subscriberId, uniqueKeyId, privateKeyB64) => {
  const created = Math.floor(Date.now() / 1000);
  const expires = created + SIGNATURE_TTL_SECONDS;
  const digest = bodyDigest(rawBody);
  const message = Buffer.from(signingString(created, expires, digest), 'utf8');
  const signature = crypto.sign(null, message, privateKeyObject(privateKeyB64)).toString('base64');

  const authorization =
    `Signature keyId="${subscriberId}|${uniqueKeyId}|ed25519", ` +
    'algorithm="ed25519", ' +
    `created="${created}", ` +
    `expires="${expires}", ` +
    'headers="(created) (expires) digest", ' +
    `signature="${signature}"`;
  return { Authorization: authorization, Digest: digest };
};

// Split on commas that begin a new `name="` parameter. A plain split breaks on
// base64, and `=` padding means each parameter splits at its FIRST `=` only.
const PARAM_SPLIT = /,(?=\s*[\w-]+=")/;

/** Parse a Beckn `Signature` Authorization header, or null if malformed. */
const parseAuthHeader = (header) => {
  if (!header || typeof header !== 'string') return null;
  const value = header.replace(/^\s*Signature\s+/i, '');
  const params = {};
  for (const part of value.split(PARAM_SPLIT)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    params[name] = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
  }

  const keyId = params.keyId || '';
  const signature = params.signature || '';
  if (!keyId || !signature) return null;

  const bits = keyId.split('|');
  if (bits.length < 2 || !bits[0] || !bits[1]) return null;

  const asInt = (name) => {
    const n = parseInt(params[name] || '0', 10);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    subscriberId: bits[0],
    uniqueKeyId: bits[1],
    algorithm: params.algorithm || null,
    created: asInt('created'),
    expires: asInt('expires'),
    signature,
  };
};

/**
 * Reject expired or future-dated signatures, or a captured request replays
 * forever. A zero means the sender omitted the field, so that check is skipped.
 */
const signatureWindowOk = (parsed, now = Math.floor(Date.now() / 1000)) => {
  if (parsed.expires && now > parsed.expires + CLOCK_SKEW_SECONDS) return [false, 'Signature has expired'];
  if (parsed.created && parsed.created > now + CLOCK_SKEW_SECONDS) return [false, 'Signature created in the future'];
  return [true, ''];
};

/**
 * Verify against the SENDER's public key over the digest of the raw bytes.
 * created/expires come from the inbound header — the sender signed those values.
 */
const verifySignature = (rawBody, parsed, publicKeyB64) => {
  try {
    const key = publicKeyObject(publicKeyB64);
    const message = Buffer.from(signingString(parsed.created, parsed.expires, bodyDigest(rawBody)), 'utf8');
    return crypto.verify(null, message, key, Buffer.from(parsed.signature, 'base64'));
  } catch {
    return false;
  }
};

/** Public half of a configured private key, so the console can flag a key mismatch. */
const derivePublicKey = (privateKeyB64) => {
  const pub = crypto.createPublicKey(privateKeyObject(privateKeyB64));
  return pub.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
};

/**
 * Fresh key material for registry onboarding: an Ed25519 signing pair and an
 * X25519 encryption pair. Private keys are emitted in the 64-byte libsodium form
 * for signing (what the ONDC portal expects) and as base64 DER for encryption.
 */
const generateKeys = () => {
  const sign = crypto.generateKeyPairSync('ed25519');
  const seed = sign.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const signPub = sign.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const enc = crypto.generateKeyPairSync('x25519');
  return {
    signingPrivateKey: Buffer.concat([seed, signPub]).toString('base64'),
    signingPublicKey: signPub.toString('base64'),
    encryptionPrivateKey: enc.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    encryptionPublicKey: enc.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
};

module.exports = {
  SIGNATURE_TTL_SECONDS,
  CLOCK_SKEW_SECONDS,
  bodyDigest,
  signingString,
  signPayload,
  parseAuthHeader,
  signatureWindowOk,
  verifySignature,
  derivePublicKey,
  generateKeys,
};
