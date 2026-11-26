/**
 * Every environment variable the ONDC plugin reads, grouped the way the installer shows them.
 * The single source for both the .env template the installer hands out and the env check.
 *
 *   name      variable name (aliases: older names config.js also accepts)
 *   required  the node cannot go live without it
 *   secret    never echo the value back, not even partly
 *   example   value written into the template (blank = must be filled in)
 *   hint      one line shown beside it
 *   check     (value) => error string | null, for values that are present
 */
const isHttps = (v) => (/^https:\/\/[^\s/]+/i.test(v) ? null : 'Must be a public https:// URL.');
const isEmail = (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'Not a valid email address.');
const isPhone = (v) => (/^\+?[0-9]{10,13}$/.test(v.replace(/[\s-]/g, '')) ? null : 'Expected a 10–13 digit phone number.');
const isBase64 = (bytes) => (v) => {
  const n = Buffer.from(v, 'base64').length;
  return bytes.includes(n) ? null : `Decodes to ${n} bytes; expected ${bytes.join(' or ')}. It looks truncated or pasted twice.`;
};
const oneOf = (list) => (v) => (list.includes(v.toLowerCase()) ? null : `Use one of: ${list.join(', ')}.`);
const isFlag = oneOf(['true', 'false', '1', '0', 'yes', 'no']);

const GROUPS = [
  {
    key: 'identity',
    title: 'Node identity',
    note: 'Who this node is on the network. The subscriber id and callback URL must match what you register with ONDC.',
    vars: [
      { name: 'ONDC_ENABLED', example: 'false', hint: 'Set to true only once every check passes.', check: isFlag },
      { name: 'ONDC_ENVIRONMENT', required: true, example: 'preprod', hint: 'staging | preprod | prod', check: oneOf(['staging', 'preprod', 'prod', 'production']) },
      { name: 'BPP_SUBSCRIBER_ID', aliases: ['ONDC_BPP_ID'], required: true, hint: 'e.g. preprod.yourstore.com' },
      { name: 'BPP_BASE_URI', aliases: ['ONDC_BPP_URI'], required: true, hint: 'e.g. https://preprod.yourstore.com', check: isHttps },
      { name: 'BPP_UNIQUE_KEY_ID', required: true, hint: 'The ukId issued when you subscribe.' },
      { name: 'ONDC_REGISTRY_URL', aliases: ['REGISTRY_LOOKUP_URL'], required: true, example: 'https://preprod.registry.ondc.org/v2.0/lookup', check: isHttps },
      { name: 'ONDC_REGISTRY_ENC_PUBLIC_KEY', hint: 'ONDC’s X25519 public key for this environment (from the onboarding docs).' },
      { name: 'ONDC_SITE_VERIFICATION_REQUEST_ID', hint: 'Shown on /ondc-site-verification.html while subscribing.' },
      { name: 'ONDC_DOMAINS', example: 'ONDC:RET12,ONDC:RET16', hint: 'Retail domains you sell in, comma-separated.' },
      { name: 'ONDC_CONNECTOR', example: '', hint: "Leave empty: your site is connected through the data mapping. 'native' only for a site built with the plugin's fixed table layout." },
      { name: 'ONDC_SUBSCRIBER_HOST_PREFIXES', example: '', hint: 'Leave empty: only your BPP_SUBSCRIBER_ID host answers ONDC at its root. Or host prefixes, e.g. preprod.,prod.' },
      { name: 'ONDC_ROLE_FIELD', example: 'user.role', hint: 'Where your login puts the user role on the request, e.g. user.role, user.roles or user.isAdmin.' },
      { name: 'ONDC_ALLOW_INSECURE', example: 'false', hint: 'Local testing only: lets ?insecure=1 skip signatures from this machine. Never on a public node.', check: isFlag }
    ]
  },
  {
    key: 'keys',
    title: 'Signing & encryption keys',
    note: 'Generate them with the button below (or node src/plugins/ondc/scripts/keys.js). Register the PUBLIC keys with ONDC; never share the private ones.',
    vars: [
      { name: 'BPP_SIGN_PRIV_KEY', aliases: ['ONDC_SIGNING_PRIVATE_KEY'], required: true, secret: true, hint: 'Ed25519 private key, base64.', check: isBase64([32, 64]) },
      { name: 'BPP_SIGN_PUB_KEY', aliases: ['ONDC_SIGNING_PUBLIC_KEY'], required: true, hint: 'Ed25519 public key, base64.', check: isBase64([32]) },
      { name: 'BPP_ENC_PRIV_KEY', aliases: ['ONDC_ENCRYPTION_PRIVATE_KEY'], required: true, secret: true, hint: 'X25519 private key, base64 DER.' },
      { name: 'BPP_ENC_PUB_KEY', aliases: ['ONDC_ENCRYPTION_PUBLIC_KEY'], required: true, hint: 'X25519 public key, base64 DER.' }
    ]
  },
  {
    key: 'seller',
    title: 'Seller of record',
    note: 'Published in every catalogue and invoice.',
    vars: [
      { name: 'SELLER_NAME', required: true, hint: 'Registered business name.' },
      { name: 'SELLER_CODE', hint: 'Short provider code, e.g. YOURSTORE.' },
      { name: 'SELLER_CITY', required: true, hint: 'ONDC city code: std:<STD code>, e.g. std:011 for Delhi.', check: (v) => (/^std:\d{2,5}$/.test(v) ? null : 'Expected std:<STD code>, e.g. std:011.') },
      { name: 'SELLER_GST', required: true, hint: '15-character GSTIN.', check: (v) => (/^[0-9A-Z]{15}$/.test(v.toUpperCase()) ? null : 'A GSTIN has 15 characters.') },
      { name: 'SELLER_PAN', hint: '10-character PAN.' },
      { name: 'SELLER_SUPPORT_EMAIL', required: true, check: isEmail },
      { name: 'SELLER_SUPPORT_PHONE', required: true, check: isPhone },
      { name: 'SELLER_ADDRESS', hint: 'Full address line for invoices.' },
      { name: 'SELLER_LOCALITY' },
      { name: 'SELLER_STREET' },
      { name: 'SELLER_CITY_NAME', required: true },
      { name: 'SELLER_PINCODE', required: true, check: (v) => (/^\d{6}$/.test(v) ? null : 'A pincode has 6 digits.') },
      { name: 'SELLER_STATE', required: true },
      { name: 'SELLER_GPS', required: true, hint: 'lat,long of the store, e.g. 23.2156,77.4304', check: (v) => (/^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?$/.test(v) ? null : 'Expected "lat,long".') },
      { name: 'SELLER_RADIUS_KM', example: '30' },
      { name: 'SELLER_LOGO_URL', hint: 'Public https URL of your logo.' },
      { name: 'ONDC_PUBLIC_ASSET_BASE', required: true, hint: 'Your site, e.g. https://yourstore.com — turns /uploads/... into full image URLs.', check: isHttps }
    ]
  },
  {
    key: 'settlement',
    title: 'Settlement (how the network pays you)',
    note: 'Needed before an order can be confirmed. Never use placeholder values — they are real bank instructions.',
    vars: [
      { name: 'ONDC_SETTLEMENT_BENEFICIARY', required: true },
      { name: 'ONDC_SETTLEMENT_ACCOUNT_NO', required: true, secret: true },
      { name: 'ONDC_SETTLEMENT_IFSC', required: true, check: (v) => (/^[A-Z]{4}0[A-Z0-9]{6}$/.test(v.toUpperCase()) ? null : 'An IFSC looks like ABCD0123456.') },
      { name: 'ONDC_SETTLEMENT_BANK_NAME', required: true },
      { name: 'ONDC_SETTLEMENT_BRANCH' },
      { name: 'ONDC_SETTLEMENT_UPI' }
    ]
  },
  {
    key: 'igm',
    title: 'Grievance officer (IGM)',
    note: 'ONDC requires a named person to answer buyer complaints.',
    vars: [
      { name: 'ONDC_GRO_NAME', required: true },
      { name: 'ONDC_GRO_EMAIL', required: true, check: isEmail },
      { name: 'ONDC_GRO_PHONE', required: true, check: isPhone },
      { name: 'ONDC_IGM_RESPONSE_HOURS', example: '24' },
      { name: 'ONDC_IGM_RESOLUTION_HOURS', example: '72' }
    ]
  },
  {
    key: 'observability',
    title: 'Network observability',
    note: 'ONDC gates onboarding on pushing your transaction log. Generate the token in the NP portal.',
    vars: [
      { name: 'ONDC_NO_ENABLED', example: 'false', check: isFlag },
      { name: 'ONDC_NO_TOKEN', secret: true, hint: 'Lasts ten days in preprod; prod needs its own.' }
    ]
  }
];

const ALL = GROUPS.flatMap((g) => g.vars);

/** The .env block the installer hands out. `values` fills chosen variables (e.g. freshly generated keys). */
const template = (values = {}) => {
  const lines = ['# ─── ONDC plugin dedicated environment ─────────────────────────────────────────', '# Save to backend/src/plugins/ondc/.env and restart the backend.', ''];
  GROUPS.forEach((g) => {
    lines.push(`# ${g.title}${g.vars.some((v) => v.required) ? ' (* = required)' : ''}`);
    g.vars.forEach((v) => {
      const value = values[v.name] ?? v.example ?? '';
      const note = [v.required ? '*' : '', v.hint || ''].filter(Boolean).join(' ');
      // dotenv only treats "#" as a comment after whitespace, so a long value still gets two spaces before it
      const entry = `${v.name}=${value}`;
      lines.push(note ? `${entry.length >= 46 ? `${entry}  ` : entry.padEnd(48)}# ${note}` : entry);
    });
    lines.push('');
  });
  return lines.join('\n');
};

module.exports = { GROUPS, ALL, template };
