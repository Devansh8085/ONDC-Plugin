/**
 * The "workflow brain" behind the Health check page: what the MetaConsole Switch (the data
 * connector) manages between this website and the ONDC network, described from the live
 * connector — never a hard-coded picture.
 *
 *   website  the site's own tables the switch reads or writes, with row counts and the fields used
 *            (native: the standard tables and the columns the plugin's SQL uses; mapping: whatever
 *            ondc.mapping.json points at, field by field)
 *   switch   the bridge operations (catalogue sync, quote & stock, order writing, status sync,
 *            restock, tracking)
 *   ondc     the network calls each operation serves, with message counts for the last 7 days
 *   links    who feeds whom, and the direction data flows ('out' = website → ONDC, 'in' = ONDC → website)
 *
 * Read-only: COUNT(*) on tables that exist, plus the plugin's own message log.
 */
const { all, pool } = require('./db');
const { getConnector } = require('./connector');
const { loadSchema, variantsOf } = require('./connector/mapping');
const { TABLES } = require('./install/schemaSpec');

// canonical entities, in the order they are drawn on the website side
const ENTITIES = [
  ['sellers', 'Sellers'], ['products', 'Products'], ['categories', 'Categories'], ['images', 'Product images'], ['variants', 'Variants (SKUs)'],
  ['stock', 'Stock'], ['ledger', 'Stock ledger'], ['orders', 'Orders'], ['orderLines', 'Order lines'],
  ['statusHistory', 'Order status history'], ['shipments', 'Shipments & tracking']
];

// the native (standard) layout: entity → its table(s)
const NATIVE = {
  products: ['products'], categories: ['categories'], images: ['product_images'], variants: ['product_variants'],
  stock: ['inventory_stock', 'warehouses'], ledger: ['inventory_transactions'], orders: ['orders'], orderLines: ['order_items'],
  statusHistory: ['order_status_history'], shipments: ['logistics_shipments', 'shipment_events', 'logistics_pickups']
};

const SWITCH = [
  { id: 'catalog', label: 'Catalogue sync', op: 'listCatalog', dir: 'out',
    does: 'Reads published products with their variants, stock, images and categories, and turns them into ONDC catalogue items.' },
  { id: 'quote', label: 'Quote & stock', op: 'quoteVariants', dir: 'out',
    does: 'Prices the items a buyer selects and checks live stock, so the quote matches the catalogue.' },
  { id: 'order', label: 'Order writer', op: 'createOrder', dir: 'in',
    does: 'Writes a confirmed ONDC order into your own order tables in one transaction, takes the stock and records the sale. A retry never creates a second order.' },
  { id: 'status', label: 'Status sync', op: 'setOrderStatus · addStatusHistory', dir: 'both',
    does: 'Mirrors status changes both ways: your packing / shipping updates go to the buyer app, ONDC cancellations and updates come back to your order.' },
  { id: 'restock', label: 'Restock on cancel', op: 'restockOrder', dir: 'in',
    does: 'Puts back exactly the stock a cancelled ONDC order took, once.' },
  { id: 'tracking', label: 'Tracking', op: 'getShipment · getShipmentEvents', dir: 'out',
    does: 'Reads courier records so buyers see the AWB, tracking link and delivery state.' },
  { id: 'desk', label: 'Complaints, ratings and payments', op: 'igm · feedback · settlement', dir: 'both',
    does: 'Handled by the plugin in its own tables: buyer complaints (IGM), ratings and settlement. Nothing on your website is read or written.' }
];

const ONDC = [
  { id: 'search', label: 'Catalogue', calls: ['search', 'on_search', 'catalog_rejection'], carries: 'Items, prices, stock counts, images, categories, seller details' },
  { id: 'select', label: 'Quote', calls: ['select', 'on_select', 'init', 'on_init'], carries: 'Price breakup, tax, delivery charge, availability' },
  { id: 'confirm', label: 'New order', calls: ['confirm', 'on_confirm'], carries: 'Buyer, address, items, payment, settlement terms' },
  { id: 'status', label: 'Order status', calls: ['status', 'on_status', 'track', 'on_track'], carries: 'Fulfilment state, AWB, tracking URL, timestamps' },
  { id: 'cancel', label: 'Cancel & update', calls: ['cancel', 'on_cancel', 'update', 'on_update'], carries: 'Cancellations, part-cancels, returns, refunds' },
  { id: 'issue', label: 'Complaints', calls: ['issue', 'on_issue', 'issue_status', 'on_issue_status'], carries: 'Buyer complaints (IGM) and our answers' },
  { id: 'feedback', label: 'Ratings and support', calls: ['rating', 'on_rating', 'support', 'on_support', 'get_feedback_categories', 'on_get_feedback_categories', 'get_feedback_form', 'on_get_feedback_form', 'get_rating_categories', 'on_get_rating_categories'], carries: 'Ratings, reviews and support requests' },
  { id: 'settle', label: 'Settlement', calls: ['settle', 'on_settle', 'report', 'on_report', 'recon', 'on_recon', 'receiver_recon', 'on_receiver_recon'], carries: 'Settlement and reconciliation (RSF)' }
];

// [entity, switch op, direction] and [switch op, ondc node]
const SITE_LINKS = [
  ['sellers', 'catalog', 'out'], ['products', 'catalog', 'out'], ['categories', 'catalog', 'out'], ['images', 'catalog', 'out'], ['variants', 'catalog', 'out'], ['stock', 'catalog', 'out'],
  ['variants', 'quote', 'out'], ['stock', 'quote', 'out'], ['products', 'quote', 'out'],
  ['products', 'order', 'out'], ['variants', 'order', 'out'], ['products', 'status', 'out'],
  ['orders', 'order', 'in'], ['orderLines', 'order', 'in'], ['stock', 'order', 'in'], ['ledger', 'order', 'in'], ['statusHistory', 'order', 'in'],
  ['orders', 'status', 'both'], ['statusHistory', 'status', 'in'],
  ['stock', 'restock', 'in'], ['ledger', 'restock', 'in'],
  ['shipments', 'tracking', 'out'], ['orders', 'tracking', 'out']
];
const NET_LINKS = [
  ['catalog', 'search', 'out'], ['quote', 'select', 'out'], ['order', 'confirm', 'in'],
  ['status', 'status', 'both'], ['status', 'cancel', 'in'], ['restock', 'cancel', 'in'], ['tracking', 'status', 'out'],
  ['desk', 'issue', 'both'], ['desk', 'feedback', 'both'], ['desk', 'settle', 'both']
];

/** A mapping expression in words: "price_paise ÷ 100", "fixed: Days", "attrs → $.fabric". */
const describe = (e) => {
  if (e === undefined || e === null) return '';
  if (typeof e === 'string') return e;
  if (typeof e === 'number' || typeof e === 'boolean') return String(e);
  if (typeof e.col === 'string') return e.col;
  if ('const' in e) return `fixed: ${e.const}`;
  if (e.divide) return `${describe(e.divide[0])} ÷ ${describe(e.divide[1])}`;
  if (e.multiply) return `${describe(e.multiply[0])} × ${describe(e.multiply[1])}`;
  if (e.json) return `${e.json[0]} → ${e.json[1]}`;
  if (e.map) return `${describe(e.map[0])} (translated)`;
  if (e.coalesce) return `first of ${e.coalesce.map(describe).join(', ')}`;
  if (e.concat) return e.concat.map(describe).join(' + ');
  return JSON.stringify(e);
};

const fieldsFrom = (obj = {}) => Object.entries(obj).map(([canonical, e]) => ({ canonical, source: describe(e) }));

/** entity → { tables, fields } from ondc.mapping.json */
const fromMapping = (m) => {
  const v = variantsOf(m);
  const st = v.stock || null;
  const stockFields = !st ? [] : 'fixed' in st ? [{ canonical: 'stock', source: `fixed: ${st.fixed}` }]
    : [{ canonical: 'stock', source: st.table ? `${st.table}.${describe(st.column)}` : describe(st.column) }];
  const out = {
    sellers: m.providers?.table ? { tables: [m.providers.table, ...(m.providers.joins || []).map((j) => j.table)], fields: [...fieldsFrom(m.providers.fields), ...(m.providers.joins || []).flatMap((j) => fieldsFrom(j.fields))] } : null,
    products: {
      tables: [...new Set([m.products.table, ...(m.products.joins || []).map((j) => j.table).filter((x) => x !== m.categories?.table), ...(m.attributes?.table ? [m.attributes.table] : []), ...((m.products.serviceable || {}).lists || []).map((l) => l.table)])],
      fields: [...fieldsFrom(m.products.fields), ...(m.products.joins || []).flatMap((j) => fieldsFrom(j.fields))]
    },
    variants: { tables: [v.table, ...(v.images?.table ? [v.images.table] : [])], fields: fieldsFrom(v.fields), note: m.variants?.table ? null : 'Each product row is its own variant' },
    stock: { tables: st && st.table ? [st.table] : st && !('fixed' in st) ? [v.table] : [], fields: stockFields },
    images: m.images?.table ? { tables: [m.images.table], fields: [{ canonical: 'image_url', source: describe(m.images.url) }] }
      : m.products.fields?.image_url ? { tables: [m.products.table], fields: [{ canonical: 'image_url', source: describe(m.products.fields.image_url) }] } : null,
    categories: m.categories?.table ? { tables: [m.categories.table], fields: fieldsFrom(m.categories.fields) } : null,
    // without a mapped ledger the connector keeps its stock moves in ondcp_order_links alone
    ledger: st && st.ledger && st.ledger.table
      ? { tables: [st.ledger.table], fields: Object.entries(st.ledger.columns || {}).map(([canonical, source]) => ({ canonical, source: describe(source) })) } : null,
    orders: m.orders?.table ? { tables: [m.orders.table], fields: fieldsFrom(m.orders.columns) } : null,
    orderLines: m.orderLines?.table ? { tables: [m.orderLines.table], fields: fieldsFrom(m.orderLines.columns) } : null,
    statusHistory: m.statusHistory?.table ? { tables: [m.statusHistory.table], fields: fieldsFrom(m.statusHistory.columns) } : null,
    shipments: m.shipments?.table ? { tables: [m.shipments.table], fields: fieldsFrom(m.shipments.fields) } : null
  };
  return out;
};

/** entity → { tables, fields } for the standard layout: the columns the plugin's SQL uses that exist */
const fromNative = (schema) => {
  const out = {};
  for (const [entity, tables] of Object.entries(NATIVE)) {
    const present = tables.filter((t) => schema.has(t));
    if (!present.length) { out[entity] = null; continue; }
    const fields = [];
    for (const t of present) {
      const spec = TABLES.find((x) => x.name === t);
      const cols = spec ? [...spec.hard, ...(spec.soft || [])] : [];
      cols.filter((c) => schema.get(t).has(c)).forEach((c) => fields.push({ canonical: c, source: present.length > 1 ? `${t}.${c}` : c }));
    }
    out[entity] = { tables: present, fields };
  }
  return out;
};

// what each plugin-owned table is for, in plain words
const PLUGIN_TABLE_PURPOSE = {
  ondcp_orders: 'ONDC order record (buyer app, quote, state)',
  ondcp_transactions: 'One row per ONDC conversation',
  ondcp_messages: 'Every signed request and callback (Request Monitor)',
  ondcp_bap_controls: 'Buyer apps seen, and which are blocked',
  ondcp_issues: 'Buyer complaints (IGM)',
  ondcp_issue_actions: 'Complaint history',
  ondcp_ratings: 'Ratings from buyers',
  ondcp_settlements: 'Money owed by the network',
  ondcp_catalog_rejections: 'Items buyer apps rejected',
  ondcp_state: 'Setup state',
  ondcp_product_settings: 'ONDC on/off per product (mapped sites)',
  ondcp_order_links: 'ONDC order → your order, with the stock it took (mapped sites)',
  ondcp_switch_usage: 'How much ONDC uses each part, per hour',
  ondcp_providers: 'Which sellers are on (multi-vendor sites)'
};

const SOFT_LABEL = (t, cols) => `${t}: ${cols.slice(0, 6).join(', ')}${cols.length > 6 ? ` +${cols.length - 6} more` : ''}`;

/**
 * The website story behind the map: what the site already had, what was added for ONDC, what is
 * still missing, and what the switch is doing right now — all from live data.
 */
const story = async ({ connector, website, schema, catalogRows }) => {
  // eslint-disable-next-line global-require
  const { checkSchema } = require('./install/checks');
  // eslint-disable-next-line global-require
  const { getState } = require('./install/state');
  // eslint-disable-next-line global-require
  const { PLUGIN_TABLES, PLUGIN_COLUMNS } = require('./install/schemaSpec');
  const check = await checkSchema();

  const had = website.filter((w) => w.connected).map((w) => ({
    label: w.label,
    tables: w.tables,
    detail: `${w.rows === null ? '?' : w.rows.toLocaleString('en-IN')} rows · ${w.fields.length} field(s) used`
  }));

  const added = [];
  if (connector.name === 'native') {
    const cols = PLUGIN_COLUMNS.filter(([t, c]) => schema.get(t)?.has(c)).map(([t, c]) => `${t}.${c}`);
    if (cols.length) added.push({ label: 'ONDC columns on your products', items: cols, detail: 'Turn a product on or off for ONDC, and keep per-product ONDC attributes. Your website ignores them.' });
  } else if (connector.name === 'none') {
    added.push({ label: 'Not connected yet', items: [], detail: 'The plugin has not read or written any of your tables. Connect them in ONDC → Setup (data mapping).' });
  } else {
    added.push({ label: 'Data mapping', items: [...new Set(website.filter((w) => w.connected).flatMap((w) => w.tables))], detail: 'ondc.mapping.json tells the switch where your data lives. Your tables were not changed.' });
  }
  const own = PLUGIN_TABLES.filter((t) => schema.has(t));
  added.push({ label: `${own.length} plugin table(s)`, items: own.map((t) => `${t} — ${PLUGIN_TABLE_PURPOSE[t] || 'plugin data'}`), detail: 'The plugin keeps its own ONDC records here, next to your tables.' });
  let fixes = [];
  try { fixes = JSON.parse((await getState('schema_fixes')) || '[]').filter((f) => f.ok); } catch { fixes = []; }
  if (fixes.length) added.push({ label: `${fixes.length} MetaConsole AI fix(es)`, items: fixes.slice(-8).map((f) => f.sql), detail: 'Additive SQL you approved in the Setup wizard.' });

  const missing = [];
  const notConnected = website.filter((w) => !w.connected && !(w.id === 'ledger' && connector.name === 'mapping'));
  if (notConnected.length) {
    missing.push({ label: 'Not connected', items: notConnected.map((w) => w.label), detail: 'The switch skips these parts of the flow.', tone: 'warn' });
  }
  if (connector.name === 'native') {
    const soft = check.tables.filter((t) => t.exists && t.missing_soft.length);
    if (soft.length) {
      missing.push({ label: 'Optional fields your tables do not have', items: soft.map((t) => SOFT_LABEL(t.name, t.missing_soft)), detail: 'Not needed to work: the switch uses a fallback or leaves them out of the catalogue.', tone: 'info' });
    }
  } else if (check.mapping && check.mapping.warnings.length) {
    missing.push({ label: 'Mapping notes', items: check.mapping.warnings.map((w) => `${w.path}: ${w.message}`), detail: 'The switch uses a fallback for these.', tone: 'info' });
  }

  const rows = await catalogRows().then((r) => r.rows).catch(() => []);
  const offered = rows.filter((r) => r.enabled);
  const publishable = offered.filter((r) => r.publishable);
  const reasons = {};
  offered.filter((r) => r.issues.length).forEach((r) => r.issues.forEach((i) => { reasons[i] = (reasons[i] || 0) + 1; }));
  const reasonList = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
  if (reasonList.length) {
    missing.push({ label: 'Product data needed for ONDC', items: reasonList.map(([r, k]) => `${r} — ${k} product(s)`), detail: 'Products missing these are held back from the network until filled in (product form: ONDC section, box size, weight, photos).', tone: 'warn' });
  }

  // what the switch is doing, per operation, with live numbers
  const skus = offered.reduce((s, r) => s + (r.product.variants || []).filter((v) => Number(v.is_active)).length, 0);
  const units = offered.reduce((s, r) => s + (r.product.variants || []).reduce((u, v) => u + (Number(v.stock) || 0), 0), 0);
  const [[orders]] = await pool.query('SELECT COUNT(*) AS n, SUM(local_order_id IS NOT NULL) AS linked FROM ondcp_orders').catch(() => [[{ n: 0, linked: 0 }]]);
  let restocked = 0;
  if (connector.name === 'native') {
    const [[r]] = await pool.query("SELECT COUNT(DISTINCT reference_order_id) AS n FROM inventory_transactions WHERE transaction_type = 'return_restock' AND notes LIKE 'ONDC order %'").catch(() => [[{ n: 0 }]]);
    restocked = Number(r.n || 0);
  } else {
    const [[r]] = await pool.query('SELECT COUNT(*) AS n FROM ondcp_order_links WHERE restocked_at IS NOT NULL').catch(() => [[{ n: 0 }]]);
    restocked = Number(r.n || 0);
  }
  let tracked = 0;
  if (connector.name === 'native' && schema.has('logistics_shipments')) {
    const [[r]] = await pool.query('SELECT COUNT(*) AS n FROM logistics_shipments s JOIN ondcp_orders o ON o.local_order_id = s.order_id').catch(() => [[{ n: 0 }]]);
    tracked = Number(r.n || 0);
  }
  const linked = Number(orders.linked || 0);
  const doing = {
    catalog: `Publishing ${publishable.length} of ${offered.length} ONDC-enabled product(s) to buyer apps${offered.length - publishable.length ? `; ${offered.length - publishable.length} held back for missing data` : ''}.`,
    quote: `Answers price and stock checks from ${skus} live SKU(s) holding ${units.toLocaleString('en-IN')} unit(s).`,
    order: linked ? `${linked} ONDC order(s) written into your own orders, with their lines and stock.` : 'No ONDC order yet. Each one will appear in your Orders, with its lines and stock taken.',
    status: linked ? `Keeping ${linked} order(s) in step with the buyer apps, both ways.` : 'Ready: your status changes will be sent to buyer apps, and their cancellations applied to your orders.',
    restock: restocked ? `Restored stock for ${restocked} cancelled ONDC order(s).` : 'Ready: when an ONDC order is cancelled, its stock goes back on the shelf once.',
    tracking: website.find((w) => w.id === 'shipments')?.connected
      ? (tracked ? `Sharing courier tracking for ${tracked} ONDC order(s).` : 'Ready: once an ONDC order ships, buyers see its AWB and tracking.')
      : 'Not connected: buyers will not see courier tracking.',
    desk: 'Answered by the plugin itself, from its own records.'
  };

  return { had, added, missing, doing, counts: { offered: offered.length, publishable: publishable.length, orders: Number(orders.n || 0), linked } };
};

/** Which website tables hold each part. Not connected yet: none. */
const partsOf = (connector, schema) => {
  if (connector.name === 'mapping') return fromMapping(connector.mapping);
  if (connector.name === 'native') return fromNative(schema);
  return {};
};

/** The existing tables the connector reads or writes. */
const tablesInUse = async (connector, schema = null) => {
  const s = schema || await loadSchema(pool);
  const byEntity = partsOf(connector, s);
  return [...new Set(Object.values(byEntity).filter(Boolean).flatMap((e) => e.tables).filter((t) => t && s.has(t)))];
};

const bridge = async ({ catalogRows } = {}) => {
  const connector = getConnector();
  const schema = await loadSchema(pool);
  const byEntity = partsOf(connector, schema);

  // rows per table (only tables that exist, so every name in the query is a real table)
  const tables = [...new Set(Object.values(byEntity).filter(Boolean).flatMap((e) => e.tables).filter((t) => t && schema.has(t)))];
  const rows = {};
  for (const t of tables) {
    // eslint-disable-next-line no-await-in-loop
    const [[r]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${t.replace(/`/g, '')}\``).catch(() => [[{ n: null }]]);
    rows[t] = r.n === null ? null : Number(r.n);
  }

  // a single-seller site has no sellers part to connect
  const website = ENTITIES.filter(([id]) => id !== 'sellers' || byEntity.sellers).map(([id, label]) => {
    const e = byEntity[id];
    const connected = Boolean(e && e.tables.length && e.tables.every((t) => schema.has(t)));
    return {
      id, label, connected,
      tables: e ? e.tables : [],
      rows: e && e.tables[0] in rows ? rows[e.tables[0]] : null,
      fields: e ? e.fields : [],
      note: e?.note || (connected ? null : id === 'ledger' && connector.name === 'mapping'
        ? 'Kept by the plugin itself (ondcp_order_links): every stock move an order makes, so a cancel restores exactly that'
        : 'Not connected: the switch skips this part')
    };
  });

  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const counts = Object.fromEntries((await all(
    'SELECT action, COUNT(*) AS n FROM ondcp_messages WHERE created_at >= ? GROUP BY action', [since],
  ).catch(() => [])).map((r) => [r.action, Number(r.n)]));
  const ondc = ONDC.map((n) => ({ ...n, messages_7d: n.calls.reduce((s, c) => s + (counts[c] || 0), 0) }));

  const connectedIds = new Set(website.filter((w) => w.connected).map((w) => w.id));
  const links = [
    ...SITE_LINKS.filter(([from]) => website.some((w) => w.id === from)).map(([from, to, dir]) => ({ from: `web:${from}`, to: `sw:${to}`, dir, active: connectedIds.has(from) })),
    ...NET_LINKS.map(([from, to, dir]) => ({ from: `sw:${from}`, to: `ondc:${to}`, dir, active: true }))
  ];

  const tale = catalogRows ? await story({ connector, website, schema, catalogRows }) : null;
  const sw = SWITCH.map((s) => ({ ...s, now: tale ? tale.doing[s.id] : null }));

  return { connector: connector.name, website, switch: sw, ondc, links, story: tale };
};

module.exports = { bridge, tablesInUse };
