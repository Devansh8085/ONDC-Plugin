/**
 * Who the Workbench's test buyer is, and what it may do.
 *
 * Each test session signs with its own throw-away key and receives callbacks on its own address. Both live
 * only in this process's memory, so nothing outside it can act as the test buyer, and the rest of the plugin
 * treats its requests like any buyer app's (signature, identity, context and blocklist checks all run).
 * Nothing here works on the production network.
 */
const { settings, isProduction } = require('../config');

/** The buyer app id every test row carries; "delete test data" matches on it. */
const testBapId = () => (settings.BPP_SUBSCRIBER_ID ? `workbench.${settings.BPP_SUBSCRIBER_ID}` : '');

const isTestBap = (bapId) => Boolean(bapId) && !isProduction() && bapId === testBapId();

const keys = new Map(); // session id -> base64 public key
const callbacks = new Set(); // callback addresses of live sessions

const register = ({ id, publicKey, bapUri }) => { keys.set(id, publicKey); callbacks.add(bapUri); };
const unregister = ({ id, bapUri }) => { keys.delete(id); callbacks.delete(bapUri); };

/** undefined when the subscriber is not the test buyer; its key, or null, when it is. */
const signingKey = (subscriberId, uniqueKeyId) => (isTestBap(subscriberId) ? keys.get(uniqueKeyId) || null : undefined);

const isCallbackAddress = (bapUri) => !isProduction() && callbacks.has(String(bapUri || ''));

module.exports = { testBapId, isTestBap, register, unregister, signingKey, isCallbackAddress };
