/**
 * Issue and Grievance Management, IGM 2.0.0 — /issue, /on_issue, /issue_status.
 *
 * A buyer complains through their app; ONDC puts the seller on a clock. The
 * response window is the part that bites: it is measured by the network, not by
 * us, and a late reply counts against the node whether or not the complaint was
 * justified.
 *
 * 2.0.0 IS NOT 1.2.0 RESHAPED. It is a different conversation:
 *
 *  - `actions[]` is an append-only log with ITS OWN IDS. An INFO_PROVIDED points
 *    back at the INFO_REQUESTED it answers by `ref_id`, so two outstanding
 *    questions can be told apart and answered out of order. 1.2.0's
 *    `respondent_actions` had no ids and could not express that.
 *  - The seller PROPOSES resolution options and the buyer PICKS one. Resolving
 *    straight to a refund skips the step the buyer app is waiting on.
 *  - `refs`, `actors` and `descriptor` belong to the complaint, not to us. We
 *    ECHO what arrived and append only our own two actors, because a version we
 *    rebuilt would drift from the one the buyer app holds.
 *
 * What we never do is resolve a complaint automatically without a human having
 * offered the options. That is a decision for the seller, and an automatic
 * "resolved" closes a grievance nobody read. (ONDC_IGM_AUTO_RESOLVE only delivers
 * an option a human already offered and the buyer accepted.)
 *
 * Issues are plain objects (one ondcp_issues row, JSON columns parsed). Mutate and
 * call saveIssue(); every helper here that changes an issue saves it.
 */
const { settings, defaultDomain } = require('./config');
const ctx = require('./context');
const transport = require('./transport');
const orderRepo = require('./orderRepo');
const { query, one, all, json, toJson, rupees } = require('./db');

const { nowIso } = ctx;

const ERR_ISSUE_NOT_FOUND = '30007';
const ERR_INVALID_ISSUE = '30000';

// Our two actor ids, from config. Stable for the life of an issue, because every
// action we take is attributed to one of them and a buyer app resolves
// `action_by` against `actors[]`.
const NP_ID = settings.ONDC_IGM_NP_ID;
const GRO_ID = settings.ONDC_IGM_GRO_ID;

// IGM 2.0.0 sub-category codes start with their category: ITM02 is an ITEM
// complaint, FLM03 a FULFILLMENT one. The console groups by the category.
const CATEGORY_PREFIXES = {
  ITM: 'ITEM',
  FLM: 'FULFILLMENT',
  PMT: 'PAYMENT',
  ORD: 'ORDER',
  AGT: 'AGENT',
  TRX: 'TRANSACTION',
};

// Starting texts for an operator's reply. Overridable with ONDC_IGM_QUICK_REPLIES
// ("Label|Text;;Label|Text").
const DEFAULT_QUICK_REPLIES = [
  ['Apology', 'We are sorry for the trouble with your order. We are looking into this and will update you shortly.'],
  ['Ask for photos', 'Could you please share clear photos of the product and its packaging so we can assess the issue?'],
  ['Refund', 'We have approved a refund for this order. It will be credited to your original payment method.'],
  ['Replacement', 'We will send you a replacement. You will receive the tracking details once it is dispatched.'],
  ['Resolved', 'Your complaint has been resolved. Thank you for your patience.'],
];

// ONDC's issue statuses. The granularity lives here in 2.0.0, unlike 1.2.0 where
// `status` was only OPEN or CLOSED.
const ISSUE_STATUSES = ['OPEN', 'PROCESSING', 'RESOLVED', 'CLOSED'];

// ── small helpers ───────────────────────────────────────────────────────────

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Python truthiness: empty strings, lists and dicts are false. */
const truthy = (v) => {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return true;
};

const or = (...values) => {
  for (const v of values) if (truthy(v)) return v;
  return values[values.length - 1];
};

const log = (msg) => console.log(`[ondc.igm] ${msg}`);

const deadline = (hours) => new Date(Date.now() + hours * 3600 * 1000).toISOString();

/** "REFUND" -> "Refund", "NO-ACTION" -> "No-Action" (Python str.title()). */
const titleCase = (s) => String(s).toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_, p, c) => p + c.toUpperCase());

/** The provider id the catalogue publishes. Lazy: quote.js is written alongside. */
const providerId = () => {
  try {
    // eslint-disable-next-line global-require
    const quote = require('./quote');
    if (quote && quote.PROVIDER_ID) return quote.PROVIDER_ID;
  } catch {
    // fall through to the published default
  }
  return 'P1';
};

function quickReplies() {
  const raw = String(settings.ONDC_IGM_QUICK_REPLIES || '').trim();
  const pairs = [];
  for (const chunk of raw ? raw.split(';;') : []) {
    const at = chunk.indexOf('|');
    if (at < 0) continue;
    const label = chunk.slice(0, at).trim();
    const text = chunk.slice(at + 1).trim();
    if (label && text) pairs.push([label, text]);
  }
  return (pairs.length ? pairs : DEFAULT_QUICK_REPLIES).map(([label, text]) => ({ label, text }));
}

/** ITM02 -> ITEM. A code we do not recognise is its own category. */
function categoryOf(code) {
  if (!code) return null;
  return CATEGORY_PREFIXES[String(code).slice(0, 3).toUpperCase()] || String(code);
}

// ─────────────────────────────────────────────────────────────────────────────
// Repository: ondcp_issues / ondcp_issue_actions
// ─────────────────────────────────────────────────────────────────────────────

const ISSUE_JSON_COLUMNS = ['issue_images', 'item_ids', 'refs', 'actors', 'descriptor', 'resolutions', 'context'];
const ISSUE_COLUMNS = [
  'transaction_id', 'order_id', 'bap_id', 'category', 'sub_category', 'status', 'level', 'short_desc',
  'long_desc', 'complainant_name', 'complainant_phone', 'complainant_email', 'complainant_id', 'source_id',
  'issue_images', 'item_ids', 'refs', 'actors', 'descriptor', 'resolution', 'resolution_action', 'resolutions',
  'accepted_resolution_id', 'refund_amount_paise', 'last_action_id', 'expected_response_at',
  'expected_resolution_at', 'closed_at', 'bap_uri', 'context',
];
const ACTION_JSON_COLUMNS = ['updated_by', 'images', 'media', 'tags'];

const hydrateIssue = (row) => {
  if (!row) return null;
  const issue = { ...row };
  for (const col of ISSUE_JSON_COLUMNS) issue[col] = json(row[col], null);
  issue.refund_amount_paise = row.refund_amount_paise === null || row.refund_amount_paise === undefined
    ? null : Number(row.refund_amount_paise);
  return issue;
};

async function findIssue(issueId) {
  if (!issueId) return null;
  return hydrateIssue(await one('SELECT * FROM ondcp_issues WHERE issue_id = ?', [String(issueId)]));
}

/** Insert or update every column of an issue object. */
async function saveIssue(issue) {
  if (!issue.created_at) issue.created_at = nowIso();
  if (!issue.updated_at) issue.updated_at = nowIso();
  if (!issue.status) issue.status = 'OPEN';
  if (!issue.level) issue.level = 'ISSUE';
  const values = ISSUE_COLUMNS.map((col) => (ISSUE_JSON_COLUMNS.includes(col) ? toJson(issue[col]) : (issue[col] ?? null)));
  const cols = ['issue_id', ...ISSUE_COLUMNS, 'created_at', 'updated_at'];
  const updates = [...ISSUE_COLUMNS, 'updated_at'].map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
  await query(
    `INSERT INTO ondcp_issues (${cols.map((c) => `\`${c}\``).join(', ')})
     VALUES (${cols.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE ${updates}`,
    [issue.issue_id, ...values, issue.created_at, issue.updated_at],
  );
  return issue;
}

/** The whole action log for an issue, oldest first. */
async function listIssueActions(issueId) {
  const rows = await all('SELECT * FROM ondcp_issue_actions WHERE issue_id = ? ORDER BY id', [String(issueId || '')]);
  return rows.map((row) => {
    const out = { ...row };
    for (const col of ACTION_JSON_COLUMNS) out[col] = json(row[col], null);
    return out;
  });
}

/** Set fields and save. Never throws: a failed write is logged, not fatal. */
const setIssue = async (issue, values) => {
  try {
    Object.assign(issue, values);
    issue.updated_at = nowIso();
    await saveIssue(issue);
  } catch (err) {
    log(`could not update the issue: ${err.message}`);
  }
};

const advance = async (issue, status) => {
  if (ISSUE_STATUSES.includes(status)) await setIssue(issue, { status });
};

// ─────────────────────────────────────────────────────────────────────────────
// Who we are on the network
// ─────────────────────────────────────────────────────────────────────────────

const issueDomain = (issue) => (issue && isObj(issue.context) && issue.context.domain) || defaultDomain();

const orgName = (domain) => `${settings.BPP_SUBSCRIBER_ID}::${domain || defaultDomain()}`;

const groContact = () => ({
  phone: settings.ONDC_GRO_PHONE || settings.ONDC_SUPPORT_PHONE,
  email: settings.ONDC_GRO_EMAIL || settings.ONDC_SUPPORT_EMAIL,
});

const groName = () => settings.ONDC_GRO_NAME || settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID;

/**
 * The two actors we add to the buyer's list.
 *
 * ONDC wants a named human, not a department: a grievance officer is accountable
 * for the reply, and an unreachable one is a reply the buyer cannot follow up —
 * which the network scores against the node.
 */
const ourActors = (domain) => {
  const name = groName();
  const contact = groContact();
  if (!(name && contact.phone && contact.email)) {
    log(`respondent is incomplete — set ONDC_GRO_NAME / _EMAIL / _PHONE (name=${JSON.stringify(name)} contact=${JSON.stringify(contact)})`);
  }
  const info = { org: { name: orgName(domain) }, contact, person: { name } };
  return [
    { id: NP_ID, type: 'COUNTERPARTY_NP', info },
    { id: GRO_ID, type: 'COUNTERPARTY_NP_GRO', info },
  ];
};

/**
 * The complainant's actor id: the one they named, else their CONSUMER actor.
 *
 * Buyer actions are attributed to it in `action_by`, which the buyer app resolves
 * against `actors[]` — so it must be an id that is actually there.
 */
function buyerActorId(issue) {
  if (issue.complainant_id) return issue.complainant_id;
  for (const actor of Array.isArray(issue.actors) ? issue.actors : []) {
    if (isObj(actor) && actor.type === 'CONSUMER' && actor.id) return String(actor.id);
  }
  return null;
}

/**
 * The buyer's actors, with ours appended once. Theirs are echoed untouched — they
 * name the shopper and the buyer app, and we are not the source of truth for either.
 */
const mergeActors = (incoming, domain) => {
  const merged = (Array.isArray(incoming) ? incoming : []).filter(isObj);
  const known = new Set(merged.map((a) => a.id));
  return merged.concat(ourActors(domain).filter((a) => !known.has(a.id)));
};

// ─────────────────────────────────────────────────────────────────────────────
// The action log
// ─────────────────────────────────────────────────────────────────────────────

// Actions the BUYER takes. Recorded when they arrive; never minted by us.
const COMPLAINANT_ACTIONS = [
  'OPEN', 'INFO_PROVIDED', 'RESOLUTION_ACCEPTED', 'RESOLUTION_REJECTED',
  'ESCALATE', 'ESCALATED', 'CLOSED',
];

/**
 * Actions WE take, and what each one does to the issue.
 *
 * `status` is the wire value after the action. `needs` names what the operator
 * must supply, so the console cannot offer a button that would produce an
 * invalid message.
 */
const RESPONDENT_ACTIONS = {
  PROCESSING: {
    status: 'PROCESSING',
    label: 'Acknowledge and start work',
    default_desc: 'We are reviewing your complaint.',
    needs: null,
  },
  INFO_REQUESTED: {
    status: 'PROCESSING',
    label: 'Ask the buyer for more',
    default_desc: 'Please provide more detail so we can proceed.',
    // Each request is named, so a later INFO_PROVIDED can point at THIS one.
    needs: 'question',
  },
  RESOLUTION_PROPOSED: {
    status: 'PROCESSING',
    label: 'Offer resolution options',
    default_desc: 'PROVIDING RESOLUTION OPTIONS. PLEASE SELECT ONE',
    needs: 'options',
  },
  RESOLVED: {
    status: 'RESOLVED',
    label: 'Deliver the accepted resolution',
    default_desc: 'Resolved as agreed.',
    // Which option the buyer accepted. Not ours to choose.
    needs: 'accepted',
  },
  CASCADED: {
    status: 'PROCESSING',
    label: 'Pass to the logistics partner',
    default_desc: 'Referred to our delivery partner.',
    needs: null,
  },
};

const RESOLUTION_ACTION_SPEC = RESPONDENT_ACTIONS.RESOLUTION_PROPOSED;

// Resolution kinds we can offer. REFUND additionally carries an amount.
const RESOLUTION_CODES = ['REFUND', 'REPLACEMENT', 'RESOLVED_WITHOUT_ACTION', 'NO-ACTION'];

/**
 * Mint the next action id: A<n>, or A<n>_1 for a named question.
 *
 * Numbered past the HIGHEST id in the log, not into the first gap. Buyer apps
 * number their own actions in the same A1, A2… space, and a gap in ours is often
 * a number they have already used: filling it puts two different actions under
 * one id, and the buyer app then merges them. `reserved` adds ids seen in the
 * current message that are not stored (entries the buyer app attributes to us).
 */
const nextActionId = async (issueId, name = null, reserved = []) => {
  const rows = await all('SELECT action_id FROM ondcp_issue_actions WHERE issue_id = ?', [issueId]);
  let highest = 0;
  for (const value of [...rows.map((r) => r.action_id), ...(reserved || [])]) {
    const match = /^A(\d+)(?:_\d+)?$/.exec(String(value ?? ''));
    if (match) highest = Math.max(highest, parseInt(match[1], 10));
  }
  const base = highest + 1;
  return name === null || name === undefined ? `A${base}` : `A${base}_1`;
};

/**
 * Append one action. Resolves to its id, or null if it could not be stored.
 *
 * Best-effort for the same reason the rest of IGM is: failing to log our own
 * reply must not stop us sending it. A missing history line is recoverable where
 * a missed response deadline is not.
 */
async function recordAction(issue, code, {
  shortDesc = '', actor = 'SELLER', actionId = null, refId = null, refType = null, name = null,
  images = null, media = null, tags = null, actorName = null,
} = {}) {
  try {
    const newId = actionId || await nextActionId(issue.issue_id, name, [...(issue._foreignActionIds || [])]);
    await query(
      `INSERT INTO ondcp_issue_actions
         (issue_id, actor, action, action_id, ref_id, ref_type, name, short_desc, action_by, actor_name,
          images, media, tags, updated_by, cascaded_level, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
      [
        issue.issue_id, actor, code, newId, refId ?? null, refType ?? null, name ?? null,
        String(shortDesc || '').slice(0, 500) || null,
        actor === 'BUYER' ? buyerActorId(issue) : NP_ID,
        actorName || (actor === 'BUYER' ? null : groName()),
        truthy(images) ? toJson(images) : null,
        truthy(media) ? toJson(media) : null,
        truthy(tags) ? toJson(tags) : null,
        nowIso(),
      ],
    );
    issue.last_action_id = newId;
    await saveIssue(issue);
    return newId;
  } catch (err) {
    log(`could not record the ${code} action: ${err.message}`);
    return null;
  }
}

/**
 * The WHOLE log, oldest first, both sides of it.
 *
 * IGM reads actions[] as the complete record. Sending only our own half, or only
 * the latest entry, makes every reply look like the first one.
 */
const actionsBlock = async (issue) => {
  let rows = [];
  try {
    rows = await listIssueActions(issue.issue_id);
  } catch (err) {
    log(`could not read the action log: ${err.message}`);
  }
  const buyerId = buyerActorId(issue);
  return rows.map((row) => {
    const descriptor = { code: row.action };
    if (row.name) descriptor.name = row.name;
    if (row.short_desc) descriptor.short_desc = row.short_desc;
    if (truthy(row.images)) descriptor.images = row.images;
    if (truthy(row.media)) descriptor.media = row.media;

    const entry = {
      id: row.action_id || `A${row.id}`,
      descriptor,
      updated_at: row.created_at || nowIso(),
      action_by: row.action_by || (row.actor === 'SELLER' ? NP_ID : (buyerId || issue.bap_id || '')),
    };
    if (row.ref_id) entry.ref_id = row.ref_id;
    if (row.ref_type) entry.ref_type = row.ref_type;
    if (row.actor_name) entry.actor_details = { name: row.actor_name };
    if (truthy(row.tags)) entry.tags = row.tags;
    return entry;
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// The issue object
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The `issue` object, built entirely from what we have RECORDED.
 *
 * Nothing is passed in, so a /issue_status poll and an unsolicited push say the
 * same thing about the same complaint. Two code paths that disagreed about an
 * open grievance is the kind of thing IGM scores.
 */
async function buildIssue(issue) {
  const body = {
    id: issue.issue_id,
    status: ISSUE_STATUSES.includes(issue.status) ? issue.status : 'OPEN',
    level: issue.level || 'ISSUE',
    created_at: issue.created_at || nowIso(),
    updated_at: issue.updated_at || nowIso(),
    expected_response_time: { duration: settings.ONDC_IGM_RESPONSE_TIME },
    expected_resolution_time: { duration: settings.ONDC_IGM_RESOLUTION_TIME },
  };
  const refs = await refsFor(issue);
  if (refs.length) body.refs = refs;
  body.actors = truthy(issue.actors) ? issue.actors : ourActors(issueDomain(issue));
  if (issue.source_id) body.source_id = issue.source_id;
  if (issue.complainant_id) body.complainant_id = issue.complainant_id;
  body.respondent_ids = [NP_ID];
  // Only once we have actually offered something: naming a resolver before that
  // claims someone has taken the complaint on.
  if (truthy(issue.resolutions)) body.resolver_ids = [NP_ID];
  const descriptor = descriptorFor(issue);
  if (truthy(descriptor)) body.descriptor = descriptor;

  const actions = await actionsBlock(issue);
  if (actions.length) {
    body.actions = actions;
    body.last_action_id = issue.last_action_id || actions[actions.length - 1].id;
  }
  if (truthy(issue.resolutions)) body.resolutions = issue.resolutions;
  return body;
}

// What `refs[].ref_type` may be. The workbench rejects any other value.
const REF_TYPES = new Set([
  'ORDER', 'ITEM', 'FULFILLMENT', 'TRANSACTION_ID', 'MESSAGE_ID', 'PROVIDER',
  'COMPLAINT', 'ACTION', 'PAYMENT', 'CUSTOMER', 'AGENT',
]);

const safeFindOrder = async (orderId) => {
  try {
    return await orderRepo.findOrder(orderId);
  } catch {
    return null;
  }
};

/**
 * The issue's `refs`: every ref must carry a ref_id and a valid ref_type.
 *
 * The buyer app's own refs are echoed when they arrived. A complaint that came
 * without them (a 1.x-shaped one) still gets refs, built from what we stored
 * about it — its order, our provider, the fulfillment, the items and the
 * transaction — because the schema requires them and a reply without them is
 * rejected outright. Malformed entries are dropped rather than echoed into a
 * message that would fail validation.
 */
const refsFor = async (issue) => {
  const stored = Array.isArray(issue.refs) ? issue.refs : [];
  const echoed = stored.filter((r) => isObj(r) && r.ref_id && REF_TYPES.has(r.ref_type));
  if (stored.length && echoed.length !== stored.length) {
    log(`${issue.issue_id}: dropped ${stored.length - echoed.length} malformed ref(s)`);
  }
  if (echoed.length) return echoed;

  const order = issue.order_id ? await safeFindOrder(issue.order_id) : null;
  const built = [];
  if (issue.order_id) built.push({ ref_id: String(issue.order_id), ref_type: 'ORDER' });
  built.push({ ref_id: (order && order.provider_id) || providerId(), ref_type: 'PROVIDER' });
  if (order && order.fulfillment_id) built.push({ ref_id: String(order.fulfillment_id), ref_type: 'FULFILLMENT' });
  for (const itemId of await complaintItemIds(issue)) built.push({ ref_id: itemId, ref_type: 'ITEM' });
  if (issue.transaction_id) built.push({ ref_id: String(issue.transaction_id), ref_type: 'TRANSACTION_ID' });
  return built;
};

/**
 * The complaint in the buyer's words: echoed, or rebuilt from what we stored.
 *
 * A 1.x-shaped complaint has no 2.0.0 descriptor, but we did store its code, text
 * and images; sending those keeps the reply valid without inventing any.
 */
const descriptorFor = (issue) => {
  if (truthy(issue.descriptor)) return issue.descriptor;
  const code = issue.sub_category || issue.category;
  if (!(code || issue.short_desc)) return null;
  const built = {};
  if (code) built.code = String(code);
  if (issue.short_desc) built.short_desc = issue.short_desc;
  if (issue.long_desc) built.long_desc = issue.long_desc;
  if (truthy(issue.issue_images)) built.images = issue.issue_images.filter(Boolean).map((url) => ({ url }));
  return built;
};

/**
 * The on_issue `message`.
 *
 * `update_target` tells the buyer app what this message changed. Every reply we
 * send appends to the log, so the path is constant — stating it is how the buyer
 * app merges rather than replaces.
 */
const issueMessage = async (issue) => ({
  update_target: [{ path: 'issue.actions', action: 'APPENDED' }],
  issue: await buildIssue(issue),
});

// ─────────────────────────────────────────────────────────────────────────────
// Inbound: /issue
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Record whatever the buyer just did, and answer -- or deliberately not.
 *
 * A null message means NO callback: the router sends nothing. That is the right
 * answer to a closure, which the contract follows with on_update/on_status rather
 * than with another on_issue.
 *
 * The SAME endpoint carries the complaint, the answers to our questions, the
 * acceptance of a resolution, and the closure. What it is depends on the last
 * entry in the actions[] they sent, so that is what decides our reply — not the
 * assumption that /issue always means a new complaint.
 */
async function buildOnIssue(message, inbound) {
  const raw = isObj(message?.issue) ? message.issue : {};
  const context = inbound || {};
  const issueId = String(raw.id || '').trim();
  if (!issueId) {
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: ERR_INVALID_ISSUE, message: 'Issue id is missing' } };
  }

  let issue;
  let fresh;
  try {
    issue = await findIssue(issueId);
    fresh = issue === null;
    if (fresh) issue = { issue_id: issueId, created_at: raw.created_at || nowIso(), status: 'OPEN', level: 'ISSUE' };
    await absorb(issue, raw, context);
    await saveIssue(issue);
  } catch (err) {
    log(`could not record the issue: ${err.message}`);
    return { message: {}, error: { type: 'CORE-ERROR', code: '50000', message: 'Could not record the issue' } };
  }

  // Every id in the buyer's log, ours or theirs, is off limits for new ones.
  issue._foreignActionIds = new Set(
    (Array.isArray(raw.actions) ? raw.actions : []).filter((a) => isObj(a) && a.id).map((a) => String(a.id)),
  );
  const newActions = await absorbActions(issue, raw);
  let latest = newActions.length ? newActions[newActions.length - 1] : null;
  if (latest === null && reaccepts(issue, raw)) {
    // The same acceptance again, after we replaced the options it answered (a
    // rejection or escalation round). Its id is one we have seen, but the choice
    // it makes is new: the offer it accepts is.
    latest = 'RESOLUTION_ACCEPTED';
  }

  if (fresh || latest === 'OPEN') {
    log(`complaint ${issueId} opened (${(issue.descriptor || {}).code})`);
    await advance(issue, 'PROCESSING');
    await recordAction(issue, 'PROCESSING', { shortDesc: settings.ONDC_IGM_ACK_TEXT });
  } else if (latest === 'INFO_PROVIDED') {
    // Acknowledged, not resolved: a human still has to read what they sent.
    await advance(issue, 'PROCESSING');
    await recordAction(issue, 'PROCESSING', { shortDesc: settings.ONDC_IGM_INFO_ACK_TEXT });
  } else if (latest === 'RESOLUTION_ACCEPTED') {
    // The buyer picked one. We record WHICH, because the resolution we then
    // deliver has to be that one and not whichever we would have preferred. Then
    // we deliver it: the options were a human decision already, and the
    // contract's next step is our RESOLVED, not another wait.
    if (await rememberAcceptance(issue, raw) && settings.ONDC_IGM_AUTO_RESOLVE) {
      const { ok, detail } = await applyAction(issue, 'RESOLVED', '');
      if (!ok) log(`${issueId}: could not deliver the accepted resolution: ${detail}`);
    } else if (!truthy(issue.resolutions)) {
      // Accepted before anything was offered: nothing to deliver yet.
      await advance(issue, 'PROCESSING');
      await recordAction(issue, 'PROCESSING', { shortDesc: settings.ONDC_IGM_INFO_ACK_TEXT });
    }
  } else if (latest === 'RESOLUTION_REJECTED') {
    // Back to us for a better offer. The rejected options are withdrawn so the
    // next proposal is a fresh choice, not a list they already refused.
    await setIssue(issue, { resolutions: null, accepted_resolution_id: null, status: 'PROCESSING' });
    await recordAction(issue, 'PROCESSING', { shortDesc: settings.ONDC_IGM_REJECT_ACK_TEXT });
  } else if (latest === 'ESCALATE' || latest === 'ESCALATED') {
    // Raised to a grievance (`level` came with it). Same as a rejection for what
    // happens next: a new offer, from a higher level of review.
    await setIssue(issue, { resolutions: null, accepted_resolution_id: null, status: 'PROCESSING' });
    await recordAction(issue, 'PROCESSING', { shortDesc: settings.ONDC_IGM_ESCALATE_ACK_TEXT });
  } else if (latest === 'CLOSED') {
    await advance(issue, 'CLOSED');
    if (!issue.closed_at) await setIssue(issue, { closed_at: nowIso() });
    log(`complaint ${issueId} closed by the buyer`);
    // NO on_issue: answering the close with one puts a message between the
    // closure and the settlement that the buyer app is not waiting for, and it
    // lands out of sequence. What follows a closure is the ORDER's word:
    // on_update when the outcome changes the order, on_status when it does not.
    await pushAfterClosure(issue);
    return { message: null, error: null };
  }

  return { message: await issueMessage(issue), error: null };
}

/**
 * Complaint categories whose outcome changes the order itself (a refund or a
 * replacement of what was ordered, bought or delivered). Their closure is
 * followed by on_update — the workbench's IGM Rejection flow (ORD02 + REFUND)
 * waits for it and logs an on_status there out of sequence. Everything else
 * (payment, agent, transaction complaints) leaves the order as it was, so the
 * closure is followed by on_status — which is what the "no action" flow
 * (PMT002 + REFUND) waits for, and an on_update there is out of sequence.
 */
const ORDER_CHANGING_CATEGORIES = new Set(['ITEM', 'FULFILLMENT', 'ORDER']);

/** Whether this complaint's agreed outcome amends the order. */
function closureChangesOrder(issue) {
  if (!issue.resolution_action || ['NO-ACTION', 'RESOLVED_WITHOUT_ACTION'].includes(issue.resolution_action)) return false;
  const category = categoryOf(issue.sub_category) || String(issue.category || '').toUpperCase();
  return ORDER_CHANGING_CATEGORIES.has(category);
}

/** The order message that follows a buyer's closure: on_update or on_status. */
async function pushAfterClosure(issue) {
  if (closureChangesOrder(issue)) return pushOnUpdateForIssue(issue);
  return pushOnStatusForIssue(issue);
}

/**
 * Restate the order's current state after a closure that changed nothing on it.
 *
 * force: true — the state itself has usually not moved since the last on_status,
 * and an unforced push would decline to repeat it.
 */
async function pushOnStatusForIssue(issue) {
  if (!issue.order_id) {
    log(`${issue.issue_id}: no order linked; no on_status`);
    return false;
  }
  try {
    // Lazy: push.js requires lifecycle, which requires this module.
    // eslint-disable-next-line global-require
    const pusher = require('./push');
    const order = await orderRepo.findOrder(issue.order_id);
    if (!order) {
      log(`${issue.issue_id}: order ${issue.order_id} is unknown; no on_status`);
      return false;
    }
    const sent = Boolean(await pusher.pushOnStatus(order, { force: true }));
    log(`${issue.issue_id}: on_status for ${issue.order_id} ${sent ? 'sent' : 'not accepted'}`);
    return sent;
  } catch (err) {
    log(`${issue.issue_id}: could not push on_status: ${err.message}`);
    return false;
  }
}

/**
 * Tell the buyer app the closed complaint's outcome is being actioned.
 *
 * The step after a closure in every 2.0.0 flow: the complaint is settled, and
 * on_update is where the order reflects it. Sent only when there IS an outcome to
 * report -- an issue closed with nothing agreed has nothing to settle, and an
 * on_update for it would announce a change nobody made.
 *
 * Never throws: the complaint is closed either way, and the console can resend.
 */
async function pushOnUpdateForIssue(issue, requireResolution = true) {
  // The automatic send waits for an agreed outcome. An operator pressing the
  // button may send it regardless: on_update carries the order's current state,
  // which is true whether or not anything was agreed.
  if (requireResolution && !issue.resolution_action) {
    log(`${issue.issue_id}: closed with no resolution; no on_update`);
    return false;
  }
  if (!issue.order_id) {
    log(`${issue.issue_id}: no order linked; no on_update`);
    return false;
  }
  try {
    // eslint-disable-next-line global-require
    const pusher = require('./push');
    const order = await orderRepo.findOrder(issue.order_id);
    if (!order) {
      log(`${issue.issue_id}: order ${issue.order_id} is unknown; no on_update`);
      return false;
    }
    const sent = Boolean(await pusher.pushOnUpdate(order));
    log(`${issue.issue_id}: on_update for ${issue.order_id} (${issue.resolution_action}) ${sent ? 'sent' : 'not accepted'}`);
    return sent;
  } catch (err) {
    log(`${issue.issue_id}: could not push on_update: ${err.message}`);
    return false;
  }
}

/** Image urls from either [{url}] (2.0.0) or ["https://..."] (1.x). */
const imageUrls = (images) => {
  const out = [];
  for (const img of Array.isArray(images) ? images : []) {
    const url = isObj(img) ? img.url : img;
    if (typeof url === 'string' && url.trim()) out.push(url.trim());
  }
  return out;
};

/**
 * Take the parts of the complaint that are the buyer app's to define.
 *
 * Echoed rather than rebuilt: refs name their order and items, actors name real
 * people, and descriptor is the complaint in their words. A version we
 * reconstructed would drift from the one they hold, and IGM compares them.
 *
 * A complaint in the older 1.x shape (`description`, `order_details`,
 * `complainant_info`) is read too, field for field, so a buyer app or test tool
 * that has not moved to 2.0.0 does not arrive as a blank issue. Only what we
 * STORE is filled from it; nothing is invented for the wire.
 *
 * Whatever the complaint leaves out about the buyer is taken from the order it is
 * about, which recorded who bought it.
 */
const absorb = async (issue, raw, context) => {
  const descriptor = isObj(raw.descriptor) ? raw.descriptor : {};
  const refs = Array.isArray(raw.refs) ? raw.refs : null;
  const domain = context.domain || issueDomain(issue);

  // Escalation moves `level` (ISSUE -> GRIEVANCE -> DISPUTE); only the
  // complainant can escalate, so it is always theirs to set.
  issue.level = raw.level || issue.level || 'ISSUE';
  if (refs !== null) {
    issue.refs = refs;
    for (const ref of refs) {
      if (isObj(ref) && ref.ref_type === 'ORDER' && ref.ref_id) issue.order_id = String(ref.ref_id);
    }
    issue.item_ids = refs.filter((r) => isObj(r) && r.ref_type === 'ITEM' && r.ref_id).map((r) => String(r.ref_id));
  }
  if (truthy(raw.actors)) issue.actors = mergeActors(raw.actors, domain);
  else if (!truthy(issue.actors)) issue.actors = ourActors(domain);
  issue.source_id = raw.source_id || issue.source_id || null;
  issue.complainant_id = raw.complainant_id || issue.complainant_id || null;
  if (truthy(descriptor)) {
    issue.descriptor = descriptor;
    const { code } = descriptor;
    issue.sub_category = code || issue.sub_category || null;
    issue.category = categoryOf(code) || issue.category || null;
    issue.short_desc = descriptor.short_desc || issue.short_desc || null;
    issue.long_desc = descriptor.long_desc || issue.long_desc || null;
    issue.issue_images = or(imageUrls(descriptor.images), issue.issue_images ?? null);
  }

  // The complainant's own contact, for the console. Read from actors rather than
  // from a flat field, because 2.0.0 has no flat field.
  for (const actor of Array.isArray(issue.actors) ? issue.actors : []) {
    if (isObj(actor) && actor.type === 'CONSUMER') {
      const info = actor.info || {};
      issue.complainant_name = (info.person || {}).name || issue.complainant_name || null;
      const contact = info.contact || {};
      issue.complainant_phone = contact.phone || issue.complainant_phone || null;
      issue.complainant_email = contact.email || issue.complainant_email || null;
      issue.complainant_id = issue.complainant_id || actor.id || null;
    }
  }

  absorbLegacy(issue, raw);

  issue.transaction_id = context.transaction_id || issue.transaction_id || null;
  issue.bap_id = context.bap_id || issue.bap_id || null;
  // The reply channel. Without it an operator's decision reaches nobody.
  issue.bap_uri = context.bap_uri || issue.bap_uri || null;
  issue.context = truthy(context) ? { ...context } : (issue.context ?? null);
  await fillFromOrder(issue);
  // The response and resolution clocks start when we first hear of it.
  if (!issue.expected_response_at) {
    issue.expected_response_at = deadline(settings.ONDC_IGM_RESPONSE_HOURS);
    issue.expected_resolution_at = deadline(settings.ONDC_IGM_RESOLUTION_HOURS);
  }
  issue.updated_at = nowIso();
};

/** Read a 1.x-shaped complaint. Fills only what 2.0.0 fields left empty. */
const absorbLegacy = (issue, raw) => {
  const description = isObj(raw.description) ? raw.description : {};
  if (truthy(description)) {
    issue.short_desc = issue.short_desc || description.short_desc || null;
    issue.long_desc = issue.long_desc || description.long_desc || null;
    issue.issue_images = or(issue.issue_images ?? null, imageUrls(description.images), null);
  }

  if (raw.category && !issue.category) issue.category = String(raw.category);
  if (raw.sub_category && !issue.sub_category) issue.sub_category = String(raw.sub_category);

  const order = isObj(raw.order_details) ? raw.order_details : {};
  if (truthy(order)) {
    if (order.id && !issue.order_id) issue.order_id = String(order.id);
    if (!truthy(issue.item_ids)) {
      const ids = (Array.isArray(order.items) ? order.items : []).filter((i) => isObj(i) && i.id).map((i) => String(i.id));
      issue.item_ids = or(ids, issue.item_ids ?? null);
    }
  }

  const info = isObj(raw.complainant_info) ? raw.complainant_info : {};
  if (truthy(info)) {
    const contact = info.contact || {};
    issue.complainant_name = issue.complainant_name || (info.person || {}).name || null;
    issue.complainant_phone = issue.complainant_phone || contact.phone || null;
    issue.complainant_email = issue.complainant_email || contact.email || null;
  }
};

/** Who bought it, from the order the complaint is about, where it says nothing. */
const fillFromOrder = async (issue) => {
  if (!issue.order_id || (issue.complainant_name && issue.complainant_phone && issue.complainant_email)) return;
  let order;
  try {
    order = await orderRepo.findOrder(issue.order_id);
  } catch (err) {
    log(`could not read order ${issue.order_id}: ${err.message}`);
    return;
  }
  if (!order) return;
  const billing = isObj(order.billing) ? order.billing : {};
  issue.complainant_name = issue.complainant_name || order.buyer_name || billing.name || null;
  issue.complainant_phone = issue.complainant_phone || order.buyer_phone || billing.phone || null;
  issue.complainant_email = issue.complainant_email || order.buyer_email || billing.email || null;
};

/** The items the complaint is about: the ones it named, else the whole order's. */
async function complaintItemIds(issue) {
  if (truthy(issue.item_ids)) return issue.item_ids.map(String);
  if (!issue.order_id) return [];
  const order = await safeFindOrder(issue.order_id);
  const lines = order && Array.isArray(order.items) ? order.items : [];
  return lines.filter((line) => isObj(line) && line.id).map((line) => String(line.id));
}

/**
 * Store the buyer's actions we have not seen, newest last.
 *
 * Matched on the action's OWN id, which is what makes 2.0.0 re-sendable: the
 * buyer app repeats the whole log on every call, and only the entries we have
 * never seen are new.
 *
 * Only the BUYER's earlier actions count as seen, and by id AND code. The two
 * sides mint ids independently, so a buyer's CLOSED "A9" can share its id with
 * our own CASCADED "A9"; matching on the id alone dropped that closure, and the
 * complaint was answered with an on_issue instead of being closed.
 */
const absorbActions = async (issue, raw) => {
  const incoming = raw.actions;
  if (!Array.isArray(incoming)) return [];
  const key = (id, code) => `${id}\u0000${code}`;
  let seen;
  try {
    const rows = await all(
      "SELECT action_id, action FROM ondcp_issue_actions WHERE issue_id = ? AND actor = 'BUYER'",
      [issue.issue_id],
    );
    seen = new Set(rows.map((r) => key(r.action_id, r.action)));
  } catch {
    seen = new Set();
  }

  const added = [];
  for (const entry of incoming) {
    if (!isObj(entry)) continue;
    const actionId = String(entry.id || '').trim();
    const descriptor = isObj(entry.descriptor) ? entry.descriptor : {};
    const code = String(descriptor.code || '').trim();
    if (!actionId || seen.has(key(actionId, code)) || !COMPLAINANT_ACTIONS.includes(code)) continue;
    await recordAction(issue, code, {
      shortDesc: descriptor.short_desc || '',
      actor: 'BUYER',
      actionId,
      refId: entry.ref_id ?? null,
      refType: entry.ref_type ?? null,
      name: descriptor.name ?? null,
      images: descriptor.images ?? null,
      media: descriptor.media ?? null,
      // CLOSURE_DETAILS (the buyer's rating on close) rides in here.
      tags: entry.tags ?? null,
      actorName: (entry.actor_details || {}).name ?? null,
    });
    seen.add(key(actionId, code));
    added.push(code);
  }
  return added;
};

/**
 * Whether a log with nothing new still ends in an acceptance we owe a reply to.
 *
 * True only while options are on offer that nobody has accepted yet — the state a
 * fresh proposal leaves — so a plain resend of an already-answered acceptance
 * stays a no-op.
 */
const reaccepts = (issue, raw) => {
  if (['RESOLVED', 'CLOSED'].includes(issue.status) || !truthy(issue.resolutions) || issue.accepted_resolution_id) return false;
  const actions = Array.isArray(raw.actions) ? raw.actions : [];
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const entry = actions[i];
    if (!isObj(entry)) continue;
    const code = String((entry.descriptor || {}).code || '');
    if (COMPLAINANT_ACTIONS.includes(code)) return code === 'RESOLUTION_ACCEPTED';
  }
  return false;
};

/**
 * Which option the buyer accepted. Resolves to whether one could be matched.
 *
 * Taken from the RESOLUTION_ACCEPTED action's ref_id. We deliver THAT one: a buyer
 * who accepted a replacement and received a refund was not resolved.
 */
const rememberAcceptance = async (issue, raw) => {
  const actions = Array.isArray(raw.actions) ? raw.actions : [];
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const entry = actions[i];
    if (!isObj(entry)) continue;
    if ((entry.descriptor || {}).code === 'RESOLUTION_ACCEPTED') {
      const chosen = matchResolution(issue, entry.ref_id);
      if (chosen) {
        await setIssue(issue, { accepted_resolution_id: chosen });
        log(`${issue.issue_id}: buyer accepted resolution ${chosen} (sent ${JSON.stringify(entry.ref_id ?? null)})`);
        return true;
      }
      log(`${issue.issue_id}: accepted ${JSON.stringify(entry.ref_id ?? null)}, which matches no option on offer`);
      return false;
    }
  }
  return false;
};

/**
 * The id of the offered option a buyer's ref_id means.
 *
 * Exact id first, then the same number with our R prefix ("1" -> "R1"). When the
 * ref matches nothing and exactly one option was offered, that option: there was
 * only one thing the buyer could have accepted. Several options and an unknown
 * ref is genuinely ambiguous, and stays unmatched.
 */
function matchResolution(issue, ref) {
  const options = (Array.isArray(issue.resolutions) ? issue.resolutions : [])
    .filter((r) => isObj(r) && (r.descriptor || {}).code !== 'PARENT');
  const ids = options.filter((r) => r.id).map((r) => String(r.id));
  const wanted = String(ref ?? '').trim();
  if (ids.includes(wanted)) return wanted;
  if (wanted && ids.includes(`R${wanted}`)) return `R${wanted}`;
  if (ids.length === 1) return ids[0];
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Inbound: /issue_status
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Where a recorded complaint stands.
 *
 * The same body an unsolicited push carries, for the same reason: a poll and a
 * push that disagreed about one open complaint is its own failure.
 */
async function buildOnIssueStatus(message, _inbound) {
  const msg = message || {};
  const issueId = String(msg.issue_id || (isObj(msg.issue) ? msg.issue.id : '') || '').trim();
  const issue = issueId ? await findIssue(issueId) : null;
  if (!issue) {
    return {
      message: {},
      error: {
        type: 'DOMAIN-ERROR',
        code: ERR_ISSUE_NOT_FOUND,
        message: issueId ? `No such issue: ${issueId}` : 'Issue id is missing',
      },
    };
  }
  return { message: await issueMessage(issue), error: null };
}

// ─────────────────────────────────────────────────────────────────────────────
// The operator's decisions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Offer the buyer a choice, and record the tree we offered. Resolves to {ok, detail}.
 *
 * IGM models this as a PARENT resolution (R_PARENT) with the real options hanging
 * off it (R1, R2, …), each carrying the item it applies to and — for a refund —
 * the amount. The buyer accepts one BY ID, so the ids have to be ours and persist.
 *
 * `options`: [{ code, short_desc, refund_paise }].
 */
async function proposeResolutions(issue, options, headline = '') {
  if (!Array.isArray(options) || !options.length) return { ok: false, detail: 'At least one resolution option is needed' };

  const parent = {
    id: 'R_PARENT',
    descriptor: {
      code: 'PARENT',
      short_desc: String(headline || '').trim() || RESOLUTION_ACTION_SPEC.default_desc,
    },
    updated_at: nowIso(),
    proposed_by: NP_ID,
  };
  const tree = [parent];
  const itemIds = await complaintItemIds(issue);
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index] || {};
    const code = String(option.code || '').trim().toUpperCase();
    if (!RESOLUTION_CODES.includes(code)) return { ok: false, detail: `Unsupported resolution: ${code || '(blank)'}` };
    const detail = itemIds.map((itemId) => ({ descriptor: { code: 'ITEM' }, value: String(itemId) }));
    if (code === 'REFUND') {
      const paise = Math.trunc(Number(option.refund_paise || 0));
      if (!Number.isFinite(paise) || paise <= 0) return { ok: false, detail: 'A refund option needs an amount' };
      detail.push({ descriptor: { code: 'REFUND_AMOUNT' }, value: rupees(paise) });
    }
    const entry = {
      id: `R${index + 1}`,
      ref_id: 'R_PARENT',
      ref_type: 'PARENT',
      descriptor: {
        code,
        short_desc: String(option.short_desc || '').trim() || titleCase(code),
      },
      updated_at: nowIso(),
      proposed_by: NP_ID,
    };
    if (detail.length) entry.tags = [{ descriptor: { code: 'RESOLUTION_DETAILS' }, list: detail }];
    tree.push(entry);
  }

  // A new offer replaces the last one entirely: whatever was accepted (or
  // delivered) against the old options no longer answers this one.
  await setIssue(issue, { resolutions: tree, status: 'PROCESSING', accepted_resolution_id: null });
  await recordAction(issue, 'RESOLUTION_PROPOSED', {
    shortDesc: parent.descriptor.short_desc,
    refId: 'R_PARENT',
    refType: 'RESOLUTIONS',
  });
  return { ok: true, detail: `Offered ${options.length} option(s)` };
}

/**
 * The amount off a REFUND option, in paise. Read back from the option we
 * published rather than from whatever the console sent with the resolve, because
 * the buyer accepted THAT figure.
 */
const refundPaise = (resolution) => {
  if ((resolution.descriptor || {}).code !== 'REFUND') return null;
  for (const tag of resolution.tags || []) {
    for (const row of (tag && tag.list) || []) {
      if ((row.descriptor || {}).code === 'REFUND_AMOUNT') {
        const n = Number(row.value || 0);
        return Number.isFinite(n) ? Math.round(n * 100) : null;
      }
    }
  }
  return null;
};

/** INFO001, INFO002, … — one per question we have asked. */
const nextQuestionName = async (issue) => {
  let asked = 0;
  try {
    const row = await one(
      "SELECT COUNT(*) AS n FROM ondcp_issue_actions WHERE issue_id = ? AND action = 'INFO_REQUESTED'",
      [issue.issue_id],
    );
    asked = Number(row?.n || 0);
  } catch {
    asked = 0;
  }
  return `INFO${String(asked + 1).padStart(3, '0')}`;
};

/**
 * Record an operator's decision. Resolves to {ok, detail}.
 *
 * Does NOT send: pushOnIssue does, and the caller decides whether to. Separated so
 * that a buyer app we cannot reach never rolls back a decision the seller has
 * made and recorded.
 */
async function applyAction(issue, action, shortDesc = '', { questionName = '', options = null } = {}) {
  const spec = RESPONDENT_ACTIONS[action];
  if (!spec) return { ok: false, detail: `Unknown action: ${action}` };
  if (issue.status === 'CLOSED') {
    // Closing is the complainant's move in 2.0.0, and so is reopening. A seller
    // who could reopen a grievance could also restart its clock.
    return { ok: false, detail: 'This issue is closed; only the buyer can reopen it' };
  }

  const desc = String(shortDesc || '').trim() || spec.default_desc;

  if (action === 'RESOLUTION_PROPOSED') return proposeResolutions(issue, options || [], desc);

  if (action === 'RESOLVED') {
    if (issue.status === 'RESOLVED' && issue.resolution_action) {
      // Delivered already (on acceptance); a second RESOLVED would put two
      // deliveries of one option in the log.
      return { ok: true, detail: `Already resolved as ${issue.resolution_action}` };
    }
    if (!truthy(issue.resolutions)) return { ok: false, detail: 'Offer resolution options before resolving' };
    if (!issue.accepted_resolution_id) return { ok: false, detail: 'The buyer has not accepted a resolution yet' };
    const chosen = issue.resolutions.find((r) => isObj(r) && r.id === issue.accepted_resolution_id);
    if (!chosen) return { ok: false, detail: `No such resolution: ${issue.accepted_resolution_id}` };
    const code = (chosen.descriptor || {}).code || null;
    await setIssue(issue, {
      status: 'RESOLVED', resolution: desc, resolution_action: code, refund_amount_paise: refundPaise(chosen),
    });
    await recordAction(issue, 'RESOLVED', {
      shortDesc: desc, refId: issue.accepted_resolution_id, refType: 'RESOLUTIONS', name: code,
    });
    log(`${issue.issue_id}: resolved as ${code}`);
    return { ok: true, detail: desc };
  }

  if (action === 'INFO_REQUESTED') {
    // Named so the buyer's answer can point back at THIS question. Without a name
    // two outstanding requests are indistinguishable.
    const name = String(questionName || '').trim() || await nextQuestionName(issue);
    await advance(issue, spec.status);
    await recordAction(issue, 'INFO_REQUESTED', { shortDesc: desc, name });
    return { ok: true, detail: desc };
  }

  await advance(issue, spec.status);
  await recordAction(issue, action, { shortDesc: desc });
  log(`${issue.issue_id}: ${action}`);
  return { ok: true, detail: desc };
}

/**
 * Send the issue's current state to the buyer app, unsolicited.
 *
 * Resolves to whether we were able to SEND it — not whether the buyer app
 * accepted it. postCallback records the reply in the protocol log, which is where
 * the console shows it; claiming acceptance here would be a guess.
 */
async function pushOnIssue(issue) {
  if (!issue.bap_uri || !truthy(issue.context)) {
    log(`${issue.issue_id}: no reply channel recorded, cannot push`);
    return false;
  }
  let payload;
  try {
    payload = {
      context: ctx.unsolicitedContext(issue.context, 'on_issue'),
      message: await issueMessage(issue),
    };
  } catch (err) {
    log(`could not build on_issue for ${issue.issue_id}: ${err.message}`);
    return false;
  }
  await transport.postCallback(issue.bap_uri, 'on_issue', payload);
  return true;
}

module.exports = {
  // the GRO the network is told about, so the console shows the same one
  ourActors,
  groName,
  ERR_ISSUE_NOT_FOUND,
  ERR_INVALID_ISSUE,
  NP_ID,
  GRO_ID,
  CATEGORY_PREFIXES,
  ISSUE_STATUSES,
  COMPLAINANT_ACTIONS,
  RESPONDENT_ACTIONS,
  RESOLUTION_CODES,
  REF_TYPES,
  ORDER_CHANGING_CATEGORIES,
  quickReplies,
  categoryOf,
  buyerActorId,
  recordAction,
  buildIssue,
  buildOnIssue,
  closureChangesOrder,
  pushAfterClosure,
  pushOnStatusForIssue,
  pushOnUpdateForIssue,
  complaintItemIds,
  matchResolution,
  buildOnIssueStatus,
  proposeResolutions,
  applyAction,
  pushOnIssue,
  findIssue,
  saveIssue,
  listIssueActions,
};
