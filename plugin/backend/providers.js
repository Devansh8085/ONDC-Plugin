/**
 * Providers — the sellers this node offers on ONDC.
 *
 *   single  one provider (P1 / L1), described by SELLER_* in the plugin .env. The default.
 *   multi   a multi-vendor site: ondc.mapping.json has a "providers" section, and every seller in it is its own
 *           ONDC provider with its own name, address and contact. A seller is OFF until someone turns it on.
 *
 *   providers: {
 *     table, key, productKey,          the sellers table, its key, and the products column that points at it
 *     filter?, fields,                 as for products (dsl.js); fields: name, phone, email, logo, pan, street,
 *                                      locality, city, state, pincode, gps  or  latitude + longitude,
 *                                      description, opens, closes (HHMM or HH:MM)
 *     joins?: [{ table, column, parent, filter?, orderBy?, required?, fields }]
 *                                      more tables: rows whose `column` equals the seller's `parent` column
 *   }
 *
 * One order is always from one provider: buyer apps build carts per provider, and quote.js refuses a mix.
 */
const { createHash } = require('crypto');
const { settings } = require('./config');
const { pool } = require('./db');
const { getConnector } = require('./connector');
const { notWebsite } = require('./tables');

const SINGLE_ID = 'P1';
const CACHE_MS = 10000;

const text = (v) => String(v ?? '').trim();

/** ONDC allows 36 characters, and in some domains no hyphen; anything else is hashed. */
const idOf = (key) => {
  const k = String(key);
  return `P${/^[A-Za-z0-9_]{1,35}$/.test(k) ? k : createHash('sha1').update(k).digest('hex').slice(0, 20)}`;
};
const locationIdOf = (id) => `L${String(id || SINGLE_ID).slice(1)}`;

/** Does this site have its sellers mapped? Synchronous: read from the mapping, not the database. */
const isMulti = (connector = getConnector()) => Boolean(connector.hasProviders);

/** The one provider described by the environment. */
const single = () => ({
  key: null,
  id: SINGLE_ID,
  location_id: locationIdOf(SINGLE_ID),
  name: settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID,
  phone: settings.ONDC_SUPPORT_PHONE,
  email: settings.ONDC_SUPPORT_EMAIL,
  logo: text(settings.ONDC_SELLER_LOGO_URL) || text(settings.ONDC_DEFAULT_IMAGE_URL),
  pan: settings.ONDC_SELLER_PAN,
  gps: settings.ONDC_SELLER_GPS,
  street: settings.ONDC_SELLER_STREET,
  locality: settings.ONDC_SELLER_LOCALITY,
  city: settings.ONDC_SELLER_CITY_NAME,
  state: settings.ONDC_SELLER_STATE,
  pincode: settings.ONDC_SELLER_PINCODE,
  active: true,
  issues: [],
});

const gpsOf = (row) => {
  const raw = text(row.gps);
  const [lat, lng] = raw ? raw.split(',').map((x) => Number(x.trim() || NaN)) : [row.latitude, row.longitude].map((x) => (text(x) === '' ? NaN : Number(x)));
  return Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? `${lat.toFixed(6)},${lng.toFixed(6)}` : '';
};

/** A seller row as a provider. Contact and logo fall back to the node's; an address is never borrowed. */
/** { opens, closes } as HHMM, only when both are real times and the shop does not stay open past midnight. */
const hoursOf = (row) => {
  const clock = (v) => {
    const hit = /^(\d{1,2}):?(\d{2})(:\d{2})?$/.exec(text(v));
    return hit && Number(hit[1]) < 24 && Number(hit[2]) < 60 ? hit[1].padStart(2, '0') + hit[2] : '';
  };
  const opens = clock(row.opens);
  const closes = clock(row.closes);
  return opens && closes && opens < closes ? { opens, closes } : { opens: '', closes: '' };
};

const shape = (row, active) => {
  const node = single();
  const p = {
    key: String(row.key),
    id: idOf(row.key),
    location_id: locationIdOf(idOf(row.key)),
    name: text(row.name),
    phone: text(row.phone) || text(node.phone),
    email: text(row.email) || text(node.email),
    logo: /^https:\/\//i.test(text(row.logo)) ? text(row.logo) : node.logo,
    pan: text(row.pan).toUpperCase(),
    gps: gpsOf(row),
    street: text(row.street),
    locality: text(row.locality) || text(row.street),
    city: text(row.city),
    state: text(row.state),
    pincode: text(row.pincode),
    description: text(row.description).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000),
    ...hoursOf(row),
    active,
  };
  p.issues = [
    !p.name && 'Name missing', !p.gps && 'Map location missing', !p.city && 'City missing', !p.state && 'State missing',
    !/^\d{6}$/.test(p.pincode) && 'Pincode missing or not 6 digits', !p.locality && 'Address missing',
  ].filter(Boolean);
  return p;
};

let cache = null; // { connector, at, list }
const invalidate = () => { cache = null; require('./catalog').invalidateCatalog(); };

/** Every mapped seller, on or off. [] on a single-provider site. */
const list = async (connector = getConnector()) => {
  if (!isMulti(connector)) return [];
  if (cache && cache.connector === connector && Date.now() - cache.at < CACHE_MS) return cache.list;
  const [rows, [on]] = await Promise.all([connector.listProviders(), pool.query('SELECT provider_key FROM ondcp_providers WHERE is_active = 1')]);
  const active = new Set(on.map((r) => String(r.provider_key)));
  const out = rows.map((r) => shape(r, active.has(String(r.key))));
  cache = { connector, at: Date.now(), list: out };
  return out;
};

/** Can this provider's items be published and ordered now? */
const usable = (p) => Boolean(p && p.active && !p.issues.length);

/** Give each product its provider; null when a multi-vendor product has none that is mapped. */
const attach = async (products, connector = getConnector()) => {
  if (!isMulti(connector)) return;
  const byKey = new Map((await list(connector)).map((p) => [p.key, p]));
  for (const p of products) p.provider = byKey.get(String(p.provider_key)) || null;
};

/** Why this product's seller holds it back; [] on a single-provider site. */
const productProblems = (product) => {
  if (product.provider === undefined) return [];
  if (!product.provider) return ['Seller not found or not approved'];
  if (!product.provider.active) return ['Seller is off (Providers page)'];
  return product.provider.issues.length ? [`Seller details: ${product.provider.issues.join(', ')}`] : [];
};

/** The provider of a stored ONDC order. It may have been turned off or removed since; its ids still hold. */
const forOrder = async (order) => {
  const id = (order && order.provider_id) || SINGLE_ID;
  if (!isMulti()) return { ...single(), id, location_id: locationIdOf(id) };
  const hit = (await list().catch(() => [])).find((p) => p.id === id);
  return hit || { ...single(), id, location_id: locationIdOf(id) };
};

/** The { id, locations } block an order carries. */
const ref = (id) => ({ id: id || SINGLE_ID, locations: [{ id: locationIdOf(id) }] });

/** Turn sellers on or off; unknown keys are ignored. Returns how many were changed. */
const setActive = async (keys, active) => {
  invalidate();
  const known = new Set((await list()).map((p) => p.key));
  const wanted = [...new Set(keys.map(String))].filter((k) => known.has(k));
  for (const k of wanted) {
    await pool.query('INSERT INTO ondcp_providers (provider_key, is_active) VALUES (?, ?) ON DUPLICATE KEY UPDATE is_active = VALUES(is_active)', [k, active ? 1 : 0]);
  }
  const before = new Map((await list()).map((p) => [p.key, usable(p)]));
  invalidate();
  // open incremental sessions hear of a seller that came or went; nobody waits for it
  const changed = (await list()).filter((p) => wanted.includes(p.key) && before.get(p.key) !== usable(p)).map((p) => ({ id: p.id, open: usable(p) }));
  if (changed.length) require('./incremental').pushProviderState(changed).catch((err) => console.error(`[ondc.providers] seller state not pushed: ${err.message}`));
  return wanted.length;
};

/* ───────────── setup: find the sellers table ───────────── */

const ENUM = /^enum\((.*)\)$/i;
const enumValues = (type) => { const m = ENUM.exec(type || ''); return m ? [...m[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'")) : null; };

const FIELD_NAMES = {
  name: /^(store|shop|seller|vendor|business|company|display)?_?name$/i,
  phone: /^(support_|contact_|store_)?(phone|mobile)(_number)?$/i,
  email: /^(support_|contact_|store_)?email$/i,
  logo: /^(logo|store_logo|store_photo|logo_url|image|photo)$/i,
  pan: /^pan(_number|_no)?$/i,
  street: /^(address_?line_?1|address1|street|address)$/i,
  locality: /^(locality|address_?line_?2|address2|area)$/i,
  city: /^(city|city_name)$/i,
  state: /^(state|state_name)$/i,
  pincode: /^(pincode|pin_code|postal_code|zip|zipcode|zip_code)$/i,
  gps: /^gps$/i,
  latitude: /^(lat|latitude)$/i,
  longitude: /^(lng|lon|long|longitude)$/i,
  description: /^((store|shop|seller|vendor)_)?description$/i,
  opens: /^open(ing|s)?_?(time|at)$/i,
  closes: /^clos(e|ing|es)?_?(time|at)$/i,
};
const fieldsIn = (cols, skip = {}) => {
  const out = {};
  for (const [name, re] of Object.entries(FIELD_NAMES)) {
    const hit = !skip[name] && [...cols.keys()].find((c) => re.test(c));
    if (hit) out[name] = hit;
  }
  return out;
};
const filterIn = (cols) => {
  const out = [];
  if (cols.has('is_active')) out.push({ column: 'is_active', equals: 1 });
  for (const c of ['approval_status', 'status']) {
    const ok = cols.has(c) && (enumValues(cols.get(c).columnType) || []).find((v) => /^(approved|active|verified)$/i.test(v));
    if (ok) { out.push({ column: c, equals: ok }); break; }
  }
  if (cols.has('deleted_at')) out.push({ column: 'deleted_at', isNull: true });
  return out;
};

/** A "providers" section worked out from the table structure alone, or null. The admin reviews it before saving. */
const suggest = (mapping, schema) => {
  const products = schema.get(mapping.products.table);
  if (!products) return null;
  const link = [...products.keys()].find((c) => /^(store|seller|vendor|shop|merchant|provider|supplier)_id$/i.test(c));
  if (!link) return null;
  const word = link.replace(/_id$/i, '').toLowerCase();
  const table = [`${word}s`, word, `${word}_profiles`, `tbl_${word}s`].find((t) => schema.has(t) && schema.get(t).has('id'));
  if (!table) return null;
  const cols = schema.get(table);
  const fields = fieldsIn(cols);
  const section = { table, key: 'id', productKey: link, filter: filterIn(cols), fields, joins: [] };
  // the seller's address, when it is kept in a table of its own
  if (!fields.pincode) {
    const place = [...schema].find(([t, c]) => t !== mapping.products.table && !notWebsite(t) && !/^order/.test(t) && c.has(link) && [...c.keys()].some((x) => FIELD_NAMES.pincode.test(x)) && [...c.keys()].some((x) => FIELD_NAMES.city.test(x)));
    if (place) section.joins.push({ table: place[0], column: link, parent: 'id', filter: filterIn(place[1]), orderBy: place[1].has('id') ? 'id' : undefined, required: false, fields: fieldsIn(place[1], { ...fields, name: 1 }) });
  }
  // the owner's approval and tax details
  const owner = [...cols.keys()].find((c) => /^((seller|owner|vendor)_)?user_id$/i.test(c));
  const profile = owner && [...schema].find(([t, c]) => t !== table && /(seller|vendor|store|shop)/i.test(t) && c.has('user_id') && (c.has('approval_status') || c.has('pan')));
  if (profile) {
    const filter = filterIn(profile[1]);
    section.joins.push({ table: profile[0], column: 'user_id', parent: owner, filter, required: filter.length > 0, fields: profile[1].has('pan') ? { pan: 'pan' } : {} });
  }
  return section;
};

module.exports = { SINGLE_ID, isMulti, single, list, usable, attach, productProblems, forOrder, ref, locationIdOf, setActive, invalidate, suggest, enumValues, shape };
