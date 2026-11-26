/**
 * Workbench engine — plays ONDC's official flows against this node's own endpoints, acting as the buyer app.
 *
 * Payloads come from ONDC's flow files, run by ONDC's own engine in its sandbox. Each is signed and POSTed to
 * this server like a real buyer app's; the answer arrives at the session's callback address and is checked
 * against ONDC's rule file.
 *
 * Safety:
 *  - every test row carries the test buyer's id, and a test order never becomes a store order (no stock taken);
 *  - a payload may only name an order or issue that is new or already a test one;
 *  - the caller cannot change who the payload is from or where the answer goes.
 */
const { randomBytes, randomUUID } = require('crypto');
const axios = require('axios');
const { settings, isProduction } = require('../config');
const { one } = require('../db');
const signing = require('../signing');
const orderRepo = require('../orderRepo');
const identity = require('./identity');
const { checkPayload } = require('./rules');
const { WorkbenchError, loadFlow } = require('./specs');

const MAX_SESSIONS = 100;
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const GENERATE_TIMEOUT_MS = 20000;
const CALLBACK_WAIT_MS = 20000;
const ONDC_TTL_MS = 30000;
const PROTOCOL_PREFIX = '/api/ondc/v1.2.5';

const sessions = new Map();

const drop = (s) => { sessions.delete(s.id); identity.unregister({ id: s.id, bapUri: s.bapUri }); };
const prune = () => {
  for (const s of sessions.values()) if (!s.busy && Date.now() - Date.parse(s.created_at) > SESSION_TTL_MS) drop(s);
  for (const s of sessions.values()) {
    if (sessions.size < MAX_SESSIONS) break;
    if (!s.busy) drop(s);
  }
};

const now = () => new Date().toISOString();
const num = (v) => Number(v) || 0;

/** Flows for things this plugin does not sell. Reported as "not offered", never as passed. */
const NOT_OFFERED = { 'ONDC:RET16': ['SNP_Collecting_Payment_Flow', 'Purchase_Finance_Flow', 'Customization_Input_Text_Flow'] };
const isOffered = (domain, flowId) => !(NOT_OFFERED[domain] || []).includes(flowId);

/* ───────────── seller actions ───────────── */

// Replacement legs, self-pickup and buyer delivery have no action on this node.
const NO_ACTION = /_rep$|self_pick|ready_to_ship|_fin$|delivery_auth|unsolicited/;
const SELLER_ACTIONS = {
  on_search: [[/^on_search_inc$/, 'catalog_delta'], [/inc_disable/, 'store:disable'], [/inc_enable/, 'store:enable']],
  on_status: [
    [/rto_delivered/, 'state:RTO-Delivered'],
    [/rto_disposed/, 'state:RTO-Disposed'],
    [/pending|accepted/, 'state:Pending'],
    [/packed/, 'state:Packed'],
    [/agent_assigned/, 'state:Agent-assigned'],
    [/out_for_delivery/, 'state:Out-for-delivery'],
    [/order_delivered/, 'state:Order-delivered'],
    [/picked/, 'state:Order-picked-up'],
  ],
  on_update: [
    [/part_cancel/, 'part_cancel'],
    [/return_approved/, 'state:Return_Approved'],
    [/return_picked/, 'state:Return_Picked'],
    [/return_delivered/, 'state:Return_Delivered'],
  ],
  on_cancel: [[/rto/, 'state:RTO-Initiated'], [/./, 'cancel']],
  on_issue: [
    [/need_more_info/, 'issue:INFO_REQUESTED'],
    [/resolution/, 'issue:RESOLUTION_PROPOSED'],
    [/resolved/, 'issue:RESOLVED'],
    [/processing/, 'issue:PROCESSING'],
  ],
};

const sellerActionFor = (step) => {
  if (step.owner !== 'BPP' || !step.unsolicited || NO_ACTION.test(step.action_id)) return null;
  const hit = (SELLER_ACTIONS[step.api] || []).find(([re]) => re.test(step.action_id));
  return hit ? hit[1] : null;
};
const expectedState = (action) => (action && action.startsWith('state:') ? action.slice(6) : null);

/* ───────────── sessions ───────────── */

/** `origin` is where this server reaches itself, e.g. http://127.0.0.1:5002. */
const createSession = (domain, flowId, origin) => {
  if (isProduction()) throw new WorkbenchError(404, 'The Workbench is disabled on the production network');
  if (!settings.ONDC_ENABLED) throw new WorkbenchError(409, 'ONDC is off on this server. Set ONDC_ENABLED=true in the plugin .env and restart the backend.');
  if (!identity.testBapId()) throw new WorkbenchError(409, 'BPP_SUBSCRIBER_ID is not set in the plugin .env.');
  prune();
  const { info, config } = loadFlow(domain, flowId);
  const id = randomUUID();
  const token = randomBytes(24).toString('hex');
  const transactionId = randomUUID();
  const base = `${origin}${PROTOCOL_PREFIX}`;
  const bapUri = `${base}/workbench-buyer/${token}`;
  const pair = signing.generateKeys();
  config.transaction_data = {
    transaction_id: transactionId,
    latest_timestamp: new Date(0).toISOString(),
    bap_id: identity.testBapId(),
    bap_uri: bapUri,
    bpp_id: settings.BPP_SUBSCRIBER_ID,
    bpp_uri: settings.BPP_BASE_URI,
  };
  // ONDC marks one or two steps as an answer although no such request comes before them.
  config.steps.forEach((step, i) => {
    const prev = config.steps[i - 1];
    if (step.owner === 'BPP' && `on_${prev && prev.api}` !== step.api) step.unsolicited = true;
  });
  const session = {
    id,
    token,
    base,
    bapUri,
    privateKey: pair.signingPrivateKey,
    domain,
    flow_id: flowId,
    mandatory: info.tags.includes('MANDATORY'),
    transaction_id: transactionId,
    created_at: now(),
    busy: false,
    extra: [],
    config,
    history: [], // { step, payload } of every step that really happened, in order
    sentAt: new Map(),
    steps: config.steps.map((s) => ({
      action_id: s.action_id,
      api: s.api,
      owner: s.owner,
      unsolicited: Boolean(s.unsolicited),
      description: s.description || '',
      seller_action: sellerActionFor(s),
      status: 'pending',
      request: null,
      ack: null,
      callback: null,
      issues: [],
      checked: 0,
      not_checked: [],
      at: null,
    })),
  };
  sessions.set(id, session);
  identity.register({ id, publicKey: pair.signingPublicKey, bapUri });
  return session;
};

const getSession = (id) => {
  const s = sessions.get(String(id));
  if (!s) throw new WorkbenchError(404, 'Test session not found. It may have expired; start again.');
  return s;
};

const verdict = (s) => {
  if (s.busy) return 'running';
  if (s.steps.some((x) => x.status === 'failed')) return 'failed';
  return s.steps.every((x) => x.status === 'passed') ? 'passed' : 'incomplete';
};

const hide = (s, value) => JSON.parse(JSON.stringify(value).replaceAll(s.token, '<token>'));

/** The session without its callback token, key or engine internals. */
const view = (s) => hide(s, {
  id: s.id,
  domain: s.domain,
  flow_id: s.flow_id,
  mandatory: s.mandatory,
  transaction_id: s.transaction_id,
  created_at: s.created_at,
  verdict: verdict(s),
  current: s.steps.findIndex((x) => x.status === 'pending'),
  steps: s.steps,
  extra: s.extra,
});

const currentStep = (s, index) => {
  const state = s.steps[index];
  const step = s.config.steps[index];
  if (!state || !step) throw new WorkbenchError(404, 'Unknown step');
  if (s.steps.findIndex((x) => x.status === 'pending') !== index) throw new WorkbenchError(400, 'This is not the next step of the flow');
  return { state, step };
};

const exclusive = async (s, fn) => {
  if (s.busy) throw new WorkbenchError(409, 'This test is already running');
  s.busy = true;
  try { return await fn(); } finally { s.busy = false; }
};

/* ───────────── test data ───────────── */

const providersOf = async (domain) => {
  const catalog = await require('../catalog').buildCatalog({ domain });
  return catalog['bpp/providers'] || [];
};

const pickFromCatalog = async (domain, outOfStock, { quantity = 1, returnable = false } = {}) => {
  for (const p of await providersOf(domain)) {
    const items = (p.items || []).filter((i) => (num(i.quantity?.available?.count) > 0) !== outOfStock
      && (!returnable || i['@ondc/org/returnable']));
    // one that has the whole quantity first
    if (!outOfStock) items.sort((a, b) => (num(b.quantity?.available?.count) >= quantity) - (num(a.quantity?.available?.count) >= quantity));
    if (!items.length) continue;
    const loc = (p.locations || [])[0] || {};
    return { provider: String(p.id), location: String(loc.id || 'L1'), gps: String(loc.gps || ''), pincode: String(loc.address?.area_code || ''), items: items.slice(0, 2).map((i) => String(i.id)) };
  }
  return null;
};

/** Items a buyer app would see and could buy now. */
const countSellable = async (domain) => {
  const providers = await providersOf(domain);
  return providers.reduce((n, p) => n + (p.items || []).filter((i) => num(i.quantity?.available?.count) > 0).length, 0);
};

const schemaDefaults = (schema) => {
  const out = {};
  for (const [k, p] of Object.entries(schema?.properties || {})) {
    if (p?.default !== undefined) out[k] = structuredClone(p.default);
    else if (Array.isArray(p?.enum)) [out[k]] = p.enum;
  }
  return out;
};

/** Starting inputs for a step, filled from this site's own catalogue. */
const defaultInputs = async (s, index) => {
  const step = s.config.steps[index];
  if (!step) throw new WorkbenchError(404, 'Unknown step');
  const inputs = { ...(step.mock?.inputs?.sampleData || {}), ...schemaDefaults(step.mock?.inputs?.jsonSchema) };
  if (step.api === 'search') inputs.city_code ??= 'std:080';
  if (step.api === 'select') {
    const wantsOutOfStock = /out_of_stock/.test(s.config.steps[index + 1]?.action_id || '');
    const empty = wantsOutOfStock ? await pickFromCatalog(s.domain, true) : null;
    const partCancel = s.config.steps.some((x) => /part_cancel/.test(x.action_id));
    const returning = s.config.steps.some((x) => /^update_.*(reverse|return)/.test(x.action_id));
    const pick = empty || (await pickFromCatalog(s.domain, false, { quantity: partCancel ? 2 : 1, returnable: returning }));
    if (!pick && returning && (await pickFromCatalog(s.domain, false))) throw new WorkbenchError(400, `No returnable product on ONDC for ${s.domain}. This flow needs one product that is marked returnable, with a return window.`);
    if (!pick) throw new WorkbenchError(400, `No product can be bought on ONDC for ${s.domain}. Check the Catalogue page: a product must be publishable and in stock.`);
    const quantity = wantsOutOfStock && !empty ? 9999 : partCancel ? 2 : 1;
    inputs.city_code ??= 'std:080';
    inputs.provider = pick.provider;
    inputs.provider_location = pick.location;
    if (pick.gps) inputs.location_gps = pick.gps;
    if (pick.pincode) inputs.location_pin_code = pick.pincode;
    inputs.items = [{ itemId: pick.items[0], quantity, location: pick.location }];
  }
  return inputs;
};

/* ───────────── payloads ───────────── */

let runner = null;
/** Loaded on first use, so a server that never opens the Workbench never starts the sandbox. */
const loadRunner = () => {
  if (!runner) {
    let lib;
    try { lib = require('@ondc/automation-mock-runner'); } catch (err) {
      throw new WorkbenchError(503, `ONDC's test engine is not installed. In the backend run: npm install @ondc/automation-mock-runner@1.3.56 jsonpath@1.1.1 (${err.code || err.message})`);
    }
    // no network from inside the sandbox
    lib.MockRunner.initSharedRunner({ allowedFetchBaseUrls: [] });
    runner = lib.MockRunner;
  }
  return runner;
};

const timeout = (p, ms, message) => {
  let timer;
  return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new WorkbenchError(504, message)), ms); })]).finally(() => clearTimeout(timer));
};

/** Who the payload is from, and where the answer goes, are never the caller's choice. */
const lockContext = (s, step, payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new WorkbenchError(400, 'The payload must be a JSON object');
  const ctx = { ...(payload.context || {}), domain: s.domain, action: step.api, transaction_id: s.transaction_id, bap_id: identity.testBapId(), bap_uri: s.bapUri };
  ctx.timestamp = now();
  ctx.message_id = ctx.message_id || randomUUID();
  if (step.api !== 'search') { ctx.bpp_id = settings.BPP_SUBSCRIBER_ID; ctx.bpp_uri = settings.BPP_BASE_URI; }
  return { ...payload, context: ctx };
};

const generatePayload = async (s, index, inputs) => {
  const { step } = currentStep(s, index);
  if (step.owner !== 'BAP') throw new WorkbenchError(400, 'This step belongs to the seller');
  const MockRunner = loadRunner();
  // Only the steps that really happened: a skipped one would blank out saved data.
  const mock = new MockRunner({
    ...s.config,
    steps: [...s.history.map((h) => h.step), step],
    transaction_history: s.history.map((h) => ({ action_id: h.step.action_id, action: h.step.api, payload: h.payload, saved_info: {} })),
  }, true);
  mock.logger?.setLogLevel?.(0); // errors only: it would log every payload
  const out = await timeout(mock.runGeneratePayload(step.action_id, inputs), GENERATE_TIMEOUT_MS, 'ONDC engine took too long to build this payload');
  if (!out.success) throw new WorkbenchError(422, `ONDC engine could not build this payload: ${out.error?.message}`);

  const payload = lockContext(s, step, out.result);
  const order = payload.message?.order;
  // One flow ignores its inputs and keeps ONDC's sample product, which this shop does not sell.
  if (step.api === 'select' && order && inputs.provider && order.provider?.id !== inputs.provider) {
    order.provider = { ...order.provider, id: inputs.provider, locations: [{ id: inputs.provider_location }] };
    order.items = (inputs.items || []).map((i) => ({ id: i.itemId, quantity: { count: i.quantity }, location_id: i.location }));
    const end = order.fulfillments?.[0]?.end?.location;
    if (end && inputs.location_gps) end.gps = inputs.location_gps;
    if (end?.address && inputs.location_pin_code) end.address.area_code = inputs.location_pin_code;
  }
  // ONDC's flow uses a random order id and fixed issue ids; both could belong to a real one here.
  if (step.api === 'confirm' && order) order.id = `WB${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  if (step.api === 'issue' && payload.message?.issue) {
    const opened = s.history.find((h) => h.step.api === 'issue')?.payload?.message?.issue?.id;
    const old = payload.message.issue.id;
    const id = opened || `WB-ISSUE-${randomUUID()}`;
    if (old && old !== id) payload.message = JSON.parse(JSON.stringify(payload.message).replaceAll(JSON.stringify(old), JSON.stringify(id)));
    payload.message.issue.id = id;
  }
  return payload;
};

/** Refuses a payload naming an order or issue that is not a test one. */
const assertOnlyTestData = async (payload) => {
  const m = payload.message || {};
  const orderIds = new Set();
  const issueIds = new Set();
  const add = (set, v) => { if (typeof v === 'string' || typeof v === 'number') set.add(String(v)); };
  add(orderIds, m.order_id);
  add(orderIds, m.order?.id);
  add(orderIds, m.issue?.order_details?.id);
  for (const r of Array.isArray(m.ratings) ? m.ratings : []) add(orderIds, r?.id);
  for (const r of Array.isArray(m.issue?.refs) ? m.issue.refs : []) add(orderIds, r?.ref_id);
  for (const o of Array.isArray(m.orderbook?.orders) ? m.orderbook.orders : []) add(orderIds, o?.id);
  add(issueIds, m.issue?.id);
  add(issueIds, m.issue_id);

  for (const id of orderIds) {
    const order = await orderRepo.findOrder(id);
    if (order && !identity.isTestBap(order.bap_id)) throw new WorkbenchError(403, `Order ${id} is a real order. The Workbench will not touch it.`);
  }
  for (const id of issueIds) {
    const issue = await one('SELECT bap_id FROM ondcp_issues WHERE issue_id = ?', [id]);
    if (issue && !identity.isTestBap(issue.bap_id)) throw new WorkbenchError(403, `Issue ${id} is a real complaint. The Workbench will not touch it.`);
  }
};

/* ───────────── running a step ───────────── */

const sendBuyerStep = async (s, index, rawPayload) => {
  const { state, step } = currentStep(s, index);
  if (step.owner !== 'BAP') throw new WorkbenchError(400, 'This step belongs to the seller');
  const payload = lockContext(s, step, rawPayload);
  await assertOnlyTestData(payload);

  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const url = `${s.base}/${step.api}`;
  state.at = now();
  state.request = { method: 'POST', url, body: payload };
  s.sentAt.set(payload.context.message_id, Date.now());
  // Recorded before sending: the callback can beat the ACK back here.
  s.history.push({ step, payload });
  state.status = 'passed';

  const fail = (rule, message) => { state.status = 'failed'; state.issues.push({ layer: 'ack', rule, message }); };
  try {
    const res = await axios.post(url, body, {
      headers: { 'Content-Type': 'application/json', ...signing.signPayload(body, identity.testBapId(), s.id, s.privateKey) },
      timeout: 15000,
      transformRequest: [(d) => d],
      validateStatus: () => true,
      maxRedirects: 0,
      proxy: false,
    });
    state.ack = { status: res.status, body: res.data };
    if (res.status !== 200) fail('HTTP', `Server answered HTTP ${res.status}${res.data?.error?.message ? `: ${res.data.error.message}` : ''}`);
    else if (res.data?.message?.ack?.status !== 'ACK') fail('ACK', res.data?.error?.message || 'Server did not answer ACK');
  } catch (err) {
    state.ack = { error: err.code || 'no response' };
    fail('HTTP', `Server did not answer at ${s.base} (${err.code || err.message})`);
  }
};

const waitForStep = async (state, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (state.status !== 'pending') return true;
    await new Promise((r) => { setTimeout(r, 100); });
  }
  return state.status !== 'pending';
};

const awaitAnswer = async (s, index) => {
  const state = s.steps[index];
  const next = s.steps[index + 1];
  if (!state || !next || next.owner !== 'BPP' || next.unsolicited || state.status === 'failed') return;
  if (await waitForStep(next, CALLBACK_WAIT_MS)) return;
  next.status = 'failed';
  next.at = now();
  next.issues.push({ layer: 'sequence', rule: 'NO_CALLBACK', message: `${next.api} did not arrive within ${CALLBACK_WAIT_MS / 1000} seconds` });
};

/** Sends a buyer step, then waits for the answer when the flow expects one. */
const runBuyerStep = (s, index, payload) => exclusive(s, async () => {
  await sendBuyerStep(s, index, payload);
  await awaitAnswer(s, index);
});

/** Runs the same code the console's buttons run, on the test order only. */
const triggerSeller = async (s, action) => {
  const admin = require('../adminController');
  if (action === 'catalog_delta') {
    const incremental = require('../incremental');
    // the session opens only after the ACK, once the first catalogue is built
    for (let i = 0; i < 100 && !incremental.isOpen(s.transaction_id); i += 1) await new Promise((r) => { setTimeout(r, 100); });
    const sent = await incremental.pushDelta(s.transaction_id, { force: true });
    if (!sent) throw new WorkbenchError(422, 'No open incremental session with items');
    return;
  }
  if (action.startsWith('store:')) {
    // told on the test session only; the seller's real switch is not touched
    const incremental = require('../incremental');
    const session = incremental.openSessions().find((x) => x.transaction_id === s.transaction_id);
    if (!session) throw new WorkbenchError(422, 'No open incremental session');
    const catalog = await require('../catalog').buildCatalog({ domain: session.domain });
    const seller = catalog['bpp/providers'][0];
    if (!seller) throw new WorkbenchError(422, 'No seller in the catalogue');
    if (!(await incremental.pushProviderState([{ id: seller.id, open: action === 'store:enable' }], s.transaction_id))) throw new WorkbenchError(422, 'The store message was not sent');
    return;
  }
  if (action.startsWith('issue:')) {
    const row = await one('SELECT issue_id FROM ondcp_issues WHERE transaction_id = ? AND bap_id = ? ORDER BY created_at DESC LIMIT 1', [s.transaction_id, identity.testBapId()]);
    if (!row) throw new WorkbenchError(422, 'The test issue was not created');
    const name = action.slice(6);
    await admin.issueAction({
      params: { issueId: row.issue_id },
      body: {
        action: name,
        short_desc: 'Workbench test',
        ...(name === 'RESOLUTION_PROPOSED' ? { options: [{ code: 'REFUND', short_desc: 'Refund', refund_paise: 100 }, { code: 'REPLACEMENT', short_desc: 'Replacement' }] } : {}),
      },
    });
    return;
  }
  const order = await orderRepo.findOrderByTransaction(s.transaction_id);
  if (!order || !identity.isTestBap(order.bap_id)) throw new WorkbenchError(422, 'The test order was not created');
  const req = (body) => ({ params: { orderId: order.order_id }, body });
  if (action === 'cancel') await admin.sellerCancel(req({}));
  else if (action === 'part_cancel') await admin.cancelPartial(req({ item_id: (order.items || [])[0]?.id, quantity: 1 }));
  else {
    const result = await admin.updateStatus(req({ fulfillment_state: action.slice(6) }));
    if (result && result.sent === false && result.detail) throw new WorkbenchError(422, result.detail);
  }
};

const sellerStep = async (s, index) => {
  const { state } = currentStep(s, index);
  if (state.owner !== 'BPP') throw new WorkbenchError(400, 'This step belongs to the buyer');
  if (!state.seller_action) throw new WorkbenchError(400, 'This node has no action for this step. Skip it.');
  state.at = now();
  state.request = { seller_action: state.seller_action };
  const fail = (rule, message) => {
    if (state.status !== 'pending') return; // the callback did arrive and was judged on its own
    state.status = 'failed';
    state.issues.push({ layer: 'sequence', rule, message });
  };
  try { await triggerSeller(s, state.seller_action); } catch (err) { fail('SELLER_ACTION', err.message); return; }
  if (!(await waitForStep(state, CALLBACK_WAIT_MS))) fail('NO_CALLBACK', `${state.api} was not sent after the seller action`);
};
const runSellerStep = (s, index) => exclusive(s, () => sellerStep(s, index));

const skipStep = (s, index) => exclusive(s, async () => {
  const { state } = currentStep(s, index);
  state.status = state.owner === 'BPP' && state.unsolicited && !state.seller_action ? 'unsupported' : 'skipped';
  state.at = now();
});

/** Plays the rest of the flow. A failed buyer step or a missing answer ends it; later steps stay pending. */
const autoRun = (s) => exclusive(s, async () => {
  for (let i = 0; i < s.steps.length; i += 1) {
    const state = s.steps[i];
    if (state.status !== 'pending') continue;
    if (state.owner === 'BAP') {
      try {
        await sendBuyerStep(s, i, await generatePayload(s, i, await defaultInputs(s, i)));
      } catch (err) {
        state.status = 'failed';
        state.at = now();
        state.issues.push({ layer: 'sequence', rule: 'COULD_NOT_SEND', message: err.message });
      }
      if (state.status === 'failed') return;
      await awaitAnswer(s, i);
      const next = s.steps[i + 1];
      if (next && next.owner === 'BPP' && !next.unsolicited && !next.callback) return;
    } else if (state.seller_action) {
      await sellerStep(s, i);
      if (!state.callback) return;
    } else if (state.unsolicited) {
      state.status = 'unsupported';
      state.at = now();
    } else {
      state.status = 'failed';
      state.at = now();
      state.issues.push({ layer: 'sequence', rule: 'NO_CALLBACK', message: `${state.api} did not arrive` });
      return;
    }
  }
});

/* ───────────── callbacks ───────────── */

const amount = (v) => num(v).toFixed(2);

const matchingIssues = (s, step, payload) => {
  const out = [];
  const add = (rule, message, path) => out.push({ layer: 'matching', rule, message, path });
  const order = payload?.message?.order;
  if (!order) return out;

  const breakup = Array.isArray(order.quote?.breakup) ? order.quote.breakup : [];
  if (breakup.length) {
    const sum = breakup.reduce((n, b) => n + num(b?.price?.value), 0);
    if (Math.abs(sum - num(order.quote?.price?.value)) > 0.01) add('QUOTE_SUM', `Breakup adds up to ${sum.toFixed(2)}, total says ${amount(order.quote?.price?.value)}`, '$.message.order.quote.price.value');
  }
  const last = (api) => s.history.findLast((h) => h.step.api === api)?.payload;
  const before = { on_init: 'on_select', on_confirm: 'on_init' }[step.api];
  const prev = before ? last(before)?.message?.order : undefined;
  if (prev?.quote?.price && order.quote?.price && amount(prev.quote.price.value) !== amount(order.quote.price.value)) {
    add('QUOTE_CHANGED', `Total was ${amount(prev.quote.price.value)} in ${before}, is ${amount(order.quote.price.value)} here`, '$.message.order.quote.price.value');
  }
  const ids = (o) => (Array.isArray(o?.items) ? o.items : []).map((i) => String(i?.id)).sort().join(',');
  if (prev && ids(prev) !== ids(order)) add('ITEMS_CHANGED', `Items differ from ${before}`, '$.message.order.items');
  const confirmed = last('confirm')?.message?.order?.id;
  if (confirmed && order.id !== undefined && String(order.id) !== String(confirmed)) add('ORDER_ID', `Order id is ${order.id}, buyer confirmed ${confirmed}`, '$.message.order.id');
  return out;
};

/** An answer from this node, delivered to the test buyer. Returns false for an unknown session. */
const receiveCallback = (token, action, rawBody, payload, authorization, searchKind = '') => {
  const s = [...sessions.values()].find((x) => x.token === token);
  if (!s || payload?.context?.transaction_id !== s.transaction_id) return false;

  // The sequence check: only the next open step, when it is the seller's, can accept this answer.
  const index = s.steps.findIndex((x) => x.status === 'pending');
  const state = s.steps[index];
  const step = s.config.steps[index];
  // an incremental step is answered by a delta, not by the full catalogue that opens the session
  const wrongKind = state && state.seller_action === 'catalog_delta' && searchKind !== 'inc';
  if (!state || state.owner !== 'BPP' || step.api !== action || wrongKind) {
    s.extra.push({ action, payload, at: now() });
    return true;
  }

  const issues = [];
  const parsed = signing.parseAuthHeader(authorization);
  if (!parsed || !signing.verifySignature(rawBody, parsed, settings.BPP_SIGN_PUB_KEY)) issues.push({ layer: 'signature', rule: 'SIGNATURE', message: 'The callback is not signed correctly' });

  let result;
  try { result = checkPayload(s.domain, action, payload); } catch (err) { result = { issues: [], checked: 0, notChecked: [`rules: ${err.message}`] }; }
  issues.push(...result.issues, ...matchingIssues(s, step, payload));

  if (!step.unsolicited) {
    const request = s.history.findLast((h) => h.step.owner === 'BAP')?.payload;
    const id = request?.context?.message_id;
    if (id && payload.context.message_id !== id) issues.push({ layer: 'sequence', rule: 'MESSAGE_ID', message: 'message_id is not the one the buyer sent', path: '$.context.message_id' });
    const sent = id ? s.sentAt.get(id) : undefined;
    if (sent && Date.now() - sent > ONDC_TTL_MS) issues.push({ layer: 'sequence', rule: 'TTL', message: 'Answer came after 30 seconds' });
  }

  const expectsError = /out_of_stock/.test(step.action_id);
  if (expectsError && String(payload.error?.code ?? '') !== '40002') {
    issues.push({ layer: 'rule', rule: 'OUT_OF_STOCK', message: `Should carry error 40002 (out of stock), has ${payload.error?.code ?? 'no error'}`, path: '$.error.code' });
  } else if (!expectsError && payload.error) {
    issues.push({ layer: 'rule', rule: 'ERROR', message: `Server answered with an error: ${payload.error.code ?? ''} ${payload.error.message ?? ''}`, path: '$.error' });
  }
  const want = expectedState(state.seller_action);
  if (want) {
    const codes = (payload.message?.order?.fulfillments || []).map((f) => f?.state?.descriptor?.code);
    if (!codes.includes(want)) issues.push({ layer: 'sequence', rule: 'STATE', message: `No fulfillment is in state ${want} (found ${codes.join(', ') || 'none'})`, path: '$.message.order.fulfillments' });
  }

  state.callback = payload;
  state.at = now();
  state.issues.push(...issues);
  state.checked = result.checked;
  state.not_checked = result.notChecked;
  state.status = issues.length ? 'failed' : 'passed';
  s.history.push({ step, payload });
  return true;
};

module.exports = { createSession, getSession, verdict, view, hide, isOffered, countSellable, defaultInputs, generatePayload, runBuyerStep, runSellerStep, skipStep, autoRun, receiveCallback };
