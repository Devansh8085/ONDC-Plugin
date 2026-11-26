/**
 * Registry onboarding: the two endpoints the ONDC registry calls while it
 * subscribes this node. (the earlier ONDC node served these from its Caddy config; here
 * they live in Express so the node is self-contained.)
 *
 *   GET  /ondc-site-verification.html
 *        A page carrying <meta name="ondc-site-verification" content="SIGNED">,
 *        where SIGNED is the request_id we sent to /subscribe, signed with our
 *        Ed25519 key (pure Ed25519 over the UTF-8 request_id, base64).
 *
 *   POST /on_subscribe   { subscriber_id, challenge }
 *        The challenge is AES-256-ECB encrypted with the X25519 shared secret
 *        between our encryption private key and the REGISTRY's encryption public
 *        key. We answer { answer: <decrypted plaintext> }.
 *
 * Both need: BPP_SIGN_PRIV_KEY, BPP_ENC_PRIV_KEY, ONDC_SITE_VERIFICATION_REQUEST_ID
 * and ONDC_REGISTRY_ENC_PUBLIC_KEY (the registry's key for the environment you are
 * subscribing in — copy it from the ONDC onboarding docs).
 */
const crypto = require('crypto');
const express = require('express');
const { settings } = require('./config');

const router = express.Router();

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Accept base64 DER (what ONDC's key utility prints) or a raw 32-byte key. */
const x25519Private = (b64) => {
  const raw = Buffer.from(b64 || '', 'base64');
  const der = raw.length === 32 ? Buffer.concat([PKCS8_X25519_PREFIX, raw]) : raw;
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
};
const x25519Public = (b64) => {
  const raw = Buffer.from(b64 || '', 'base64');
  const der = raw.length === 32 ? Buffer.concat([SPKI_X25519_PREFIX, raw]) : raw;
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
};

const decryptChallenge = (challengeB64) => {
  const sharedKey = crypto.diffieHellman({
    privateKey: x25519Private(settings.BPP_ENC_PRIV_KEY),
    publicKey: x25519Public(process.env.ONDC_REGISTRY_ENC_PUBLIC_KEY || ''),
  });
  const decipher = crypto.createDecipheriv('aes-256-ecb', sharedKey, null);
  return Buffer.concat([decipher.update(Buffer.from(challengeB64, 'base64')), decipher.final()]).toString('utf8');
};

const signRequestId = (requestId) => {
  let seed = Buffer.from(settings.BPP_SIGN_PRIV_KEY || '', 'base64');
  if (seed.length === 64) seed = seed.subarray(0, 32);
  const key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  return crypto.sign(null, Buffer.from(requestId, 'utf8'), key).toString('base64');
};

router.get('/ondc-site-verification.html', (req, res) => {
  const requestId = settings.ONDC_SITE_VERIFICATION_REQUEST_ID;
  if (!requestId || !settings.BPP_SIGN_PRIV_KEY) {
    return res.status(503).type('text/plain').send('ONDC site verification is not configured (ONDC_SITE_VERIFICATION_REQUEST_ID / BPP_SIGN_PRIV_KEY).');
  }
  let signed;
  try {
    signed = signRequestId(requestId);
  } catch (err) {
    return res.status(500).type('text/plain').send(`Could not sign request id: ${err.message}`);
  }
  res.type('html').send(
    `<!DOCTYPE html>\n<html>\n<head>\n<meta name="ondc-site-verification" content="${signed}" />\n</head>\n<body>\nONDC Site Verification Page\n</body>\n</html>\n`,
  );
});

router.post('/on_subscribe', (req, res) => {
  const { challenge } = req.body || {};
  if (!challenge) return res.status(400).json({ error: 'challenge is required' });
  if (!settings.BPP_ENC_PRIV_KEY || !process.env.ONDC_REGISTRY_ENC_PUBLIC_KEY) {
    console.error('[ondc.subscribe] BPP_ENC_PRIV_KEY or ONDC_REGISTRY_ENC_PUBLIC_KEY missing — cannot answer the challenge');
    return res.status(503).json({ error: 'Encryption keys are not configured' });
  }
  try {
    const answer = decryptChallenge(challenge);
    console.log(`[ondc.subscribe] answered on_subscribe challenge for ${req.body.subscriber_id || 'unknown subscriber'}`);
    return res.status(200).json({ answer });
  } catch (err) {
    console.error(`[ondc.subscribe] could not decrypt challenge: ${err.message}`);
    return res.status(400).json({ error: 'Could not decrypt challenge' });
  }
});

module.exports = router;
module.exports.decryptChallenge = decryptChallenge;
module.exports.signRequestId = signRequestId;
