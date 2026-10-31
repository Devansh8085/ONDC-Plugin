/**
 * Generate ONDC key material for registry onboarding.
 *
 *   node src/plugins/ondc/scripts/keys.js
 *
 * Prints an Ed25519 signing pair and an X25519 encryption pair in the formats the
 * ONDC portal and this node expect. Paste them into backend/.env and register the
 * PUBLIC keys with the ONDC registry. Never commit the private keys.
 */
const { generateKeys } = require('../signing');

const keys = generateKeys();
console.log('# ONDC keys — paste into backend/.env (public keys go to the ONDC portal)');
console.log(`BPP_SIGN_PRIV_KEY=${keys.signingPrivateKey}`);
console.log(`BPP_SIGN_PUB_KEY=${keys.signingPublicKey}`);
console.log(`BPP_ENC_PRIV_KEY=${keys.encryptionPrivateKey}`);
console.log(`BPP_ENC_PUB_KEY=${keys.encryptionPublicKey}`);
