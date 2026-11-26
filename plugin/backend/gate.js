/**
 * Who may call the protocol endpoints — the questions every request must pass after
 * its signature checks out (ported from the earlier ONDC node app/ondc/transport.py):
 *
 *   insecureAllowed  may this request skip signature checks at all?
 *   identityProblem  is the signer the buyer app the context names, and not us?
 *   contextProblem   does the context ask for THIS endpoint, with a callback
 *                    address we are willing to POST to?
 *
 * A valid signature alone proves little: any registered participant can sign,
 * and what it signs is up to it. Without these checks a participant could name
 * another buyer app in bap_id and read or cancel that app's orders, make us POST
 * signed callbacks to internal addresses, or name OUR OWN endpoint as bap_uri —
 * our signed callback then arrives back here, verifies, and answers itself forever.
 */
const net = require('net');
const { settings, isProduction } = require('./config');
const workbench = require('./workbench/identity');

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
const KEY_ID = /keyId="([^"|]+)\|/;

/**
 * Four conditions, all required: the caller asked (?insecure=1), the operator opted in
 * (ONDC_ALLOW_INSECURE), the environment is not production, and the request comes from
 * this machine. Behind a reverse proxy every request arrives from the proxy, so even a
 * flag switched on by mistake cannot open the public endpoints.
 */
const insecureAllowed = (req) => {
  if (req.query.insecure !== '1') return false;
  if (!settings.ONDC_ALLOW_INSECURE) return false;
  if (isProduction()) return false;
  const remote = String(req.socket?.remoteAddress || '');
  return LOOPBACK.has(remote);
};

/** null when the Authorization signer is context.bap_id (and not this node); otherwise why not. */
const identityProblem = (req, inbound) => {
  const auth = req.get('authorization') || '';
  if (!auth) return null; // only reachable through the local insecure bypass: no signer to compare
  const match = KEY_ID.exec(auth);
  if (!match) return 'Malformed Authorization header';
  const signer = match[1].trim().toLowerCase();
  const self = String(settings.BPP_SUBSCRIBER_ID || '').trim().toLowerCase();
  if (self && signer === self) return "Request is signed with this node's own key";
  const bapId = String(inbound?.bap_id || '').trim().toLowerCase();
  if (bapId && signer !== bapId) return `Signed by ${match[1]}, but context.bap_id is ${inbound.bap_id}`;
  return null;
};

const hostOf = (value) => {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
};

const ownHosts = () => {
  const hosts = new Set();
  [settings.BPP_BASE_URI, settings.ONDC_PUBLIC_ASSET_BASE, process.env.FRONTEND_URL].forEach((v) => {
    const h = hostOf(v || '');
    if (h) hosts.add(h);
  });
  if (settings.BPP_SUBSCRIBER_ID) hosts.add(String(settings.BPP_SUBSCRIBER_ID).trim().toLowerCase());
  return hosts;
};

/** This node, the site, or any subdomain of either. */
const isOurs = (host) => [...ownHosts()].some((own) => host === own || host.endsWith(`.${own}`));

/** Loopback, private, link-local and other non-public literal addresses. */
const privateAddress = (host) => {
  if (LOOPBACK.has(host) || host.endsWith('.localhost')) return true;
  const ip = host.replace(/^\[|\]$/g, '');
  const kind = net.isIP(ip);
  if (kind === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (kind === 6) {
    const v = ip.toLowerCase();
    return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:');
  }
  return false;
};

/** null when we may POST callbacks to bap_uri; otherwise why not. */
const bapUriProblem = (bapUri) => {
  let url;
  try {
    url = new URL(String(bapUri || ''));
  } catch {
    return 'bap_uri is not a valid URL';
  }
  const host = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || !host) return 'bap_uri must be an http(s) URL';
  // a query or fragment would swallow the "/on_search" we append
  if (url.search || url.hash || url.username || url.password) return 'bap_uri must not carry a query, fragment or credentials';
  if (privateAddress(host)) return 'bap_uri must be a public address';
  if (isOurs(host)) return 'bap_uri points at this node';
  return null;
};

/** The action this request was sent to: the last segment of the path. */
const endpointAction = (req) => String(req.path || '').replace(/\/+$/, '').split('/').pop();

/**
 * [message, path] when the context cannot be answered at this endpoint; else null.
 * context.action must name the endpoint: our own "on_search" arriving at /search is
 * otherwise indistinguishable from a search, and answering it is how a loop starts.
 */
const contextProblem = (req, inbound) => {
  const expected = endpointAction(req);
  const action = String(inbound?.action || '');
  if (action !== expected) return [`context.action '${action}' does not match the /${expected} endpoint`, 'context.action'];
  // a running Workbench session's own address on this machine, for the test buyer only
  if (workbench.isTestBap(inbound?.bap_id) && workbench.isCallbackAddress(inbound?.bap_uri)) return null;
  const problem = bapUriProblem(inbound?.bap_uri);
  if (problem) return [problem, 'context.bap_uri'];
  return null;
};

module.exports = { insecureAllowed, identityProblem, contextProblem, bapUriProblem, endpointAction };
