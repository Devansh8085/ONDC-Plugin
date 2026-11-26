import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './host';
import { trackLoading } from './components/OndcLoader';

/*
 * ONDC operator console API — the admin side of the ONDC node, mounted at /api/ondc-admin/*.
 * (The PROTOCOL endpoints the network calls live elsewhere; nothing here touches them.)
 *
 * Every read is live state. Nothing falls back to placeholder data on error: these figures sit
 * next to destructive actions and a go-live checklist, so a made-up number is worse than an error.
 *
 * No react-query in this app, so this file carries two tiny hooks with the same shape the
 * console was written against: useOndcQuery (data / isLoading / isFetching / isError / refetch,
 * optional polling) and useOndcMutation (mutate / mutateAsync / isPending / data / error / variables).
 * Any successful mutation refreshes every mounted ONDC query, like invalidating the 'ondc' key.
 */

const BASE = '/ondc-admin';
const enc = encodeURIComponent;

// Responses are the bare JSON body; tolerate a { success, data } envelope too.
const unwrap = (res) => {
  const body = res?.data;
  if (body && typeof body === 'object' && !Array.isArray(body) && body.success === true && 'data' in body) return body.data;
  return body;
};

// ONDC calls can wait on a buyer app round trip — give them longer than the app-wide 10 s.
const TIMEOUT = 45000;
const get = (path) => trackLoading(api.get(`${BASE}${path}`, { timeout: TIMEOUT }).then(unwrap));
const post = (path, body = {}) => api.post(`${BASE}${path}`, body, { timeout: TIMEOUT }).then(unwrap);
const patch = (path, body = {}) => api.patch(`${BASE}${path}`, body, { timeout: TIMEOUT }).then(unwrap);
const del = (path) => api.delete(`${BASE}${path}`, { timeout: TIMEOUT }).then(unwrap);

/** Readable message out of an axios error (FastAPI-style `detail` or Express-style `message`). */
export const ondcErrorMessage = (err, fallback = 'Request failed') => {
  const d = err?.response?.data;
  if (d) {
    if (typeof d === 'string') return d;
    if (typeof d.detail === 'string') return d.detail;
    if (Array.isArray(d.detail)) return d.detail.map((x) => x?.msg || JSON.stringify(x)).join('; ');
    if (d.detail && typeof d.detail === 'object') return d.detail.message || JSON.stringify(d.detail);
    if (d.message) return d.message;
    if (d.error) return typeof d.error === 'string' ? d.error : d.error.message || fallback;
  }
  return err?.message || fallback;
};

// ── Query string helpers ─────────────────────────────────────────────────────

/** Serialises filters identically for the list, the counts and the delete, so
 *  "delete what I am looking at" really does delete what you are looking at. */
export function ondcTrafficQuery(f = {}) {
  const qs = new URLSearchParams();
  if (f.action) qs.set('action', f.action);
  if (f.status) qs.set('status', f.status);
  if (f.bap_id) qs.set('bap_id', f.bap_id);
  if (f.domain) qs.set('domain', f.domain);
  if (f.search) qs.set('search', f.search);
  if (f.days) qs.set('days', String(f.days));
  if (f.limit !== undefined) qs.set('limit', String(f.limit));
  if (f.offset) qs.set('offset', String(f.offset));
  return qs.toString();
}

const messageLogQuery = (f = {}) => {
  const qs = new URLSearchParams();
  if (f.action) qs.set('action', f.action);
  if (f.direction) qs.set('direction', f.direction);
  if (f.bap_id) qs.set('bap_id', f.bap_id);
  if (f.search) qs.set('search', f.search);
  if (f.days) qs.set('days', String(f.days));
  if (f.limit !== undefined) qs.set('limit', String(f.limit));
  if (f.offset) qs.set('offset', String(f.offset));
  return qs.toString();
};

// ── Setup wizard (admin only) ────────────────────────────────────────────────

// An AI answer can take a few minutes; everything else in the wizard is quick.
const AI_TIMEOUT = 10 * 60 * 1000;

export const ondcInstallApi = {
  state: () => get('/install/state'),
  env: () => get('/install/env'),
  template: (generateKeys = false) => post('/install/env/template', { generate_keys: generateKeys }),
  schema: () => get('/install/schema'),
  /** How many products can reach ONDC, and why the rest are held back (product data, never blocks setup) */
  catalog: () => get('/install/catalog'),
  /** MetaConsole Switch: analyse the website (MetaConsole AI can take minutes), then connect it part by part */
  switchAnalyse: (body = {}) => api.post(`${BASE}/install/switch/analyse`, body, { timeout: AI_TIMEOUT }).then(unwrap),
  switchConnect: (body) => post('/install/switch/connect', body),
  migrate: () => post('/install/migrate'),
  /** AI status check from the plugin .env */
  aiStatus: () => get('/install/ai/status'),
  /** Propose additive SQL using the key configured in the plugin's .env (or optional body overrides) */
  propose: (body = {}) => api.post(`${BASE}/install/ai/propose`, body, { timeout: AI_TIMEOUT }).then(unwrap),
  /** Check available models if applicable */
  models: (body = {}) => post('/install/ai/models', body),
  checkSql: (statements) => post('/install/sql/check', { statements }),
  applySql: (statements) => post('/install/sql/apply', { statements }),
  complete: () => post('/install/complete'),
  reset: () => post('/install/reset')
};

/** Data mapping (ondc.mapping.json): connect a site whose tables differ, without changing them. */
export const ondcMappingApi = {
  state: () => get('/install/mapping'),
  validate: (mapping) => post('/install/mapping/validate', { mapping }),
  preview: (mapping) => post('/install/mapping/preview', { mapping }),
  dryRun: (mapping) => post('/install/mapping/dry-run', { mapping }),
  draft: (body = {}) => api.post(`${BASE}/install/mapping/draft`, body, { timeout: AI_TIMEOUT }).then(unwrap),
  save: (mapping) => post('/install/mapping/save', { mapping }),
  remove: () => post('/install/mapping/remove')
};

const listQuery = (params) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  return qs;
};

/** Transaction logs: one row per transaction. */
export const ondcTxnLogsApi = {
  list: (params) => get(`/txn-logs?${listQuery(params)}`),
  get: (id) => get(`/txn-logs/${enc(id)}`),
  remove: (body) => post('/txn-logs/delete', body)
};

/** Buyer app analytics (read-only): every buyer app's funnel and sales, and one app in detail. */
export const ondcBuyerAnalyticsApi = {
  list: (params) => get(`/buyer-analytics?${listQuery(params)}`),
  detail: (bapId, params) => get(`/buyer-analytics/${enc(bapId)}?${listQuery(params)}`)
};

/** API logs: the list has no payloads; one message has. */
export const ondcLogsApi = {
  list: (params) => get(`/api-logs?${listQuery(params)}`),
  get: (id) => get(`/api-logs/${enc(id)}`)
};

/** The live map's heartbeat. Not counted as page loading: it never stops. */
export const ondcLiveApi = {
  get: ({ after, probe }) => api.get(`${BASE}/health/bridge/live?${listQuery({ after: after || '', probe: probe ? '1' : '' })}`, { timeout: 15000 }).then(unwrap)
};

/** Mapping improvements found in the site's tables (admin). */
export const ondcAdviceApi = { get: () => get('/mapping-advice'), apply: (ids) => post('/mapping-advice', { ids }) };

/** BPP terms: the terms we send, and the ones buyer apps sent. */
export const ondcTermsApi = { get: () => get('/terms'), save: (values) => post('/terms', { values }) };

/** Providers: the sellers offered on ONDC. */
export const ondcProvidersApi = {
  list: () => get('/providers'),
  setActive: (keys, active) => post('/providers/active', { keys, active }),
  setup: () => get('/providers/setup'),
  preview: (providers) => post('/providers/setup/preview', { providers }),
  save: (providers) => post('/providers/setup', { providers })
};

/** Workbench: ONDC's official test flows. A step can wait on an answer for 20 s, so these get the long timeout. */
const wb = (path, body = {}) => api.post(`${BASE}/workbench${path}`, body, { timeout: 120000 }).then(unwrap);
export const ondcWorkbenchApi = {
  info: () => get('/workbench'),
  start: (domain, flowId) => wb('/sessions', { domain, flow_id: flowId }),
  session: (id) => get(`/workbench/sessions/${enc(id)}`),
  auto: (id) => wb(`/sessions/${enc(id)}/auto`),
  build: (id, index, inputs) => wb(`/sessions/${enc(id)}/steps/${index}/payload`, { inputs }),
  send: (id, index, payload) => wb(`/sessions/${enc(id)}/steps/${index}/send`, { payload }),
  seller: (id, index) => wb(`/sessions/${enc(id)}/steps/${index}/seller`),
  skip: (id, index) => wb(`/sessions/${enc(id)}/steps/${index}/skip`),
  runs: () => get('/workbench/runs'),
  startRun: (domain) => wb('/runs', { domain }),
  official: () => get('/workbench/official'),
  officialTxn: (id) => get(`/workbench/official/${enc(id)}`),
  testData: () => get('/workbench/test-data'),
  deleteTestData: () => del('/workbench/test-data')
};

// ── Plain request functions ──────────────────────────────────────────────────

export const ondcAdminApi = {
  status: () => get('/status'),
  health: () => get('/health'),
  bridge: () => get('/health/bridge'),
  // MetaConsole AI: fixes for product data that holds items back (admin only; the draft can take minutes)
  catalogFixDraft: (body = {}) => api.post(`${BASE}/health/catalog-fix/draft`, body, { timeout: AI_TIMEOUT }).then(unwrap),
  catalogFixApply: (body) => post('/health/catalog-fix/apply', body),
  stats: () => get('/stats'),
  catalog: (only = 'all') => get(`/catalog?only=${enc(only)}`),
  toggleProduct: ({ productId, enabled }) => patch(`/catalog/${enc(productId)}`, { ondc_enabled: enabled }),
  bulkToggleProducts: ({ productIds, enabled }) => post('/catalog/bulk-toggle', { product_ids: productIds, ondc_enabled: enabled }),

  transactions: (filters = {}) => get(`/transactions?${ondcTrafficQuery(filters)}`),
  /** Paging params describe the VIEW, not the selection — they are dropped before deleting. */
  deleteTransactions: (filters = {}) => {
    const { limit: _l, offset: _o, ...selection } = filters;
    return del(`/transactions?${ondcTrafficQuery(selection)}`);
  },
  transactionMessages: (transactionId) => get(`/transactions/${enc(transactionId)}/messages`),
  actionCounts: (days) => get(`/actions?${days ? `days=${days}` : ''}`),
  messageLog: (filters = {}) => get(`/messages?${messageLogQuery(filters)}`),
  deleteMessage: (id) => del(`/messages/${id}`),
  /** POST, not DELETE-with-a-body: proxies drop those. */
  deleteMessages: (ids) => post('/messages/delete', { ids }),
  endpoints: () => get('/endpoints'),
  rejections: (resolved) => get(`/catalog-rejections?${resolved === undefined ? '' : `resolved=${resolved}`}`),
  purgeLogs: (olderThanDays) => del(`/logs?older_than_days=${olderThanDays}`),
  maintenanceTables: () => get('/maintenance/tables'),
  truncateTables: (body) => post('/maintenance/truncate', body),
  /** Settings → Uninstall: what would go, then remove it (admin only, typed REMOVE). */
  uninstallPlan: () => get('/uninstall'),
  uninstall: () => post('/uninstall', { confirm: 'REMOVE' }),

  orders: () => get('/orders'),
  order: (orderId) => get(`/orders/${enc(orderId)}`),
  updateOrderStatus: (orderId, fulfillmentState) => post(`/orders/${enc(orderId)}/update-status`, { fulfillment_state: fulfillmentState }),
  pushOrderStatus: (orderId, force = false) => post(`/orders/${enc(orderId)}/push-status?force=${force}`, {}),
  pushOrderUpdate: (orderId) => post(`/orders/${enc(orderId)}/push-update`, {}),
  cancelOrder: (orderId, reasonId) => post(`/orders/${enc(orderId)}/cancel`, { reason_id: reasonId }),
  cancelPartial: (orderId, data) => post(`/orders/${enc(orderId)}/cancel-partial`, data),
  orderReturns: (orderId) => get(`/orders/${enc(orderId)}/returns`),
  advanceReturn: (orderId, { returnId, state }) => post(`/orders/${enc(orderId)}/returns/${enc(returnId)}/state`, { state }),
  approveReturn: (orderId, { return_id, item_ids }) => post(`/orders/${enc(orderId)}/return-approve`, { return_id, item_ids }),
  pickReturn: (orderId, { return_id, item_ids }) => post(`/orders/${enc(orderId)}/return-pick`, { return_id, item_ids }),
  deliverReturn: (orderId, { return_id, item_ids }) => post(`/orders/${enc(orderId)}/return-deliver`, { return_id, item_ids }),

  buyerApps: () => get('/buyer-apps'),
  blockBuyerApp: (body) => post('/buyer-apps/block', body),

  issues: () => get('/issues?limit=500'),
  issue: (issueId) => get(`/issues/${enc(issueId)}`),
  issueActionOptions: () => get('/issues/meta/actions'),
  issueAction: (issueId, vars) => post(`/issues/${enc(issueId)}/action`, {
    action: vars.action,
    short_desc: vars.short_desc,
    question_name: vars.question_name ?? '',
    options: vars.options ?? []
  }),
  pushIssueUpdate: (issueId) => post(`/issues/${enc(issueId)}/push-update`, {}),
  resendIssue: (issueId) => post(`/issues/${enc(issueId)}/resend`, {}),

  settlements: () => get('/settlements'),

  incrementalSessions: () => get('/incremental/sessions'),
  pushIncremental: ({ transactionId, full }) => post(`/incremental/${enc(transactionId)}/push?full=${full}`, {}),
  stopIncremental: (transactionId) => del(`/incremental/${enc(transactionId)}`)
};

// ── Tiny query / mutation hooks ──────────────────────────────────────────────

// Every mounted query listens here; a successful mutation (or invalidateOndc()) refetches them all.
const listeners = new Set();
export const invalidateOndc = () => listeners.forEach((fn) => fn());

/**
 * useOndcQuery(key, fetcher, { enabled, refetchInterval, keepPrevious })
 * `key` is any string that identifies the request — it changes → the query refetches.
 */
export function useOndcQuery(key, fetcher, { enabled = true, refetchInterval, keepPrevious = false } = {}) {
  const [state, setState] = useState({ data: undefined, error: null, status: enabled ? 'loading' : 'idle', fetching: enabled });
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seq = useRef(0);
  const alive = useRef(true);

  const run = useCallback(() => {
    const id = ++seq.current;
    setState((s) => ({ ...s, fetching: true, status: s.status === 'success' ? 'success' : 'loading' }));
    return Promise.resolve()
      .then(() => fetcherRef.current())
      .then((data) => {
        if (alive.current && id === seq.current) setState({ data, error: null, status: 'success', fetching: false, updatedAt: Date.now() });
        return data;
      })
      .catch((error) => {
        if (alive.current && id === seq.current) setState((s) => ({ ...s, error, status: 'error', fetching: false }));
      });
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // (Re)load when the key changes
  useEffect(() => {
    if (!enabled) return undefined;
    if (!keepPrevious) setState({ data: undefined, error: null, status: 'loading', fetching: true });
    run();
    return undefined;
  }, [key, enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // Refresh after any ONDC write
  useEffect(() => {
    if (!enabled) return undefined;
    const fn = () => { run(); };
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, [enabled, run]);

  // Polling
  useEffect(() => {
    if (!enabled || !refetchInterval) return undefined;
    const t = setInterval(() => { if (!document.hidden) run(); }, refetchInterval);
    return () => clearInterval(t);
  }, [enabled, refetchInterval, run]);

  return {
    data: state.data,
    error: state.error,
    dataUpdatedAt: state.updatedAt || 0,
    isLoading: state.status === 'loading' && state.data === undefined,
    isFetching: state.fetching,
    isError: state.status === 'error',
    isSuccess: state.status === 'success',
    refetch: run
  };
}

/** useOndcMutation(fn, { invalidate = true }) — fn receives the variables passed to mutate(). */
export function useOndcMutation(fn, { invalidate = true } = {}) {
  const [state, setState] = useState({ status: 'idle', data: undefined, error: null, variables: undefined });
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const mutateAsync = useCallback(async (variables, opts = {}) => {
    setState({ status: 'pending', data: undefined, error: null, variables });
    try {
      const data = await fnRef.current(variables);
      setState({ status: 'success', data, error: null, variables });
      if (invalidate) invalidateOndc();
      opts.onSuccess?.(data, variables);
      opts.onSettled?.(data, null, variables);
      return data;
    } catch (error) {
      setState({ status: 'error', data: undefined, error, variables });
      opts.onError?.(error, variables);
      opts.onSettled?.(undefined, error, variables);
      throw error;
    }
  }, [invalidate]);

  const mutate = useCallback((variables, opts) => { mutateAsync(variables, opts).catch(() => {}); }, [mutateAsync]);
  const reset = useCallback(() => setState({ status: 'idle', data: undefined, error: null, variables: undefined }), []);

  return {
    mutate,
    mutateAsync,
    reset,
    data: state.data,
    error: state.error,
    variables: state.variables,
    isPending: state.status === 'pending',
    isError: state.status === 'error',
    isSuccess: state.status === 'success'
  };
}

// ── Named hooks (one per endpoint, same names as the source console) ─────────

export const useOndcStatus = () => useOndcQuery('status', ondcAdminApi.status);
// Health check page: install, configuration, go-live, catalogue and network in one report
export const useOndcHealth = () => useOndcQuery('health', ondcAdminApi.health);
// the switch's live map (website tables ↔ bridge operations ↔ ONDC calls); traffic counts move, so refresh now and then
export const useOndcBridge = (opts = {}) => useOndcQuery('bridge', ondcAdminApi.bridge, { refetchInterval: 60000, ...opts });
// Protocol traffic moves constantly; a stale count on an ops screen misleads.
export const useOndcStats = () => useOndcQuery('stats', ondcAdminApi.stats, { refetchInterval: 30000 });
export const useOndcCatalog = (only = 'all') => useOndcQuery(`catalog:${only}`, () => ondcAdminApi.catalog(only), { keepPrevious: true });
export const useOndcTransactions = (filters = {}) => {
  const key = ondcTrafficQuery(filters);
  return useOndcQuery(`tx:${key}`, () => ondcAdminApi.transactions(filters), { keepPrevious: true });
};
export const useOndcActionCounts = (days) => useOndcQuery(`actions:${days || ''}`, () => ondcAdminApi.actionCounts(days));
export const useOndcMessageLog = (filters = {}) => {
  const key = messageLogQuery(filters);
  return useOndcQuery(`msglog:${key}`, () => ondcAdminApi.messageLog(filters), { keepPrevious: true });
};
export const useOndcEndpoints = () => useOndcQuery('endpoints', ondcAdminApi.endpoints);
export const useOndcRejections = (resolved) => useOndcQuery(`rej:${resolved}`, () => ondcAdminApi.rejections(resolved));
export const useOndcMessages = (transactionId) =>
  useOndcQuery(`msgs:${transactionId || ''}`, () => ondcAdminApi.transactionMessages(transactionId), { enabled: Boolean(transactionId) });
export const useOndcOrders = () => useOndcQuery('orders', ondcAdminApi.orders);
export const useOndcBuyerApps = () => useOndcQuery('baps', ondcAdminApi.buyerApps);
/** `refetchMs` polls while the page is open: buyer replies arrive by callback, not push. */
export const useOndcIssue = (issueId, refetchMs) =>
  useOndcQuery(`issue:${issueId || ''}`, () => ondcAdminApi.issue(issueId), { enabled: Boolean(issueId), refetchInterval: refetchMs });
export const useOndcIssueActionOptions = () => useOndcQuery('issue-actions', ondcAdminApi.issueActionOptions);
export const useOndcIssues = (refetchMs) => useOndcQuery('issues', ondcAdminApi.issues, { refetchInterval: refetchMs });
export const useOndcSettlements = () => useOndcQuery('settlements', ondcAdminApi.settlements);
export const useOndcMaintenanceTables = () => useOndcQuery('maintenance', ondcAdminApi.maintenanceTables);
export const useOndcOrder = (orderId) =>
  useOndcQuery(`order:${orderId || ''}`, () => ondcAdminApi.order(orderId), { enabled: Boolean(orderId) });
export const useOndcOrderReturns = (orderId) =>
  useOndcQuery(`returns:${orderId || ''}`, () => ondcAdminApi.orderReturns(orderId), { enabled: Boolean(orderId) });
/** Held in the backend's memory and opened by buyer apps at any moment — polled. */
export const useOndcIncrementalSessions = () => useOndcQuery('incremental', ondcAdminApi.incrementalSessions, { refetchInterval: 15000 });

export const useToggleOndcProduct = () => useOndcMutation(ondcAdminApi.toggleProduct);
export const useBulkToggleOndcProducts = () => useOndcMutation(ondcAdminApi.bulkToggleProducts);
export const useBlockBuyerApp = () => useOndcMutation(ondcAdminApi.blockBuyerApp);
export const usePurgeOndcLogs = () => useOndcMutation(ondcAdminApi.purgeLogs);
export const useTruncateOndcTables = () => useOndcMutation(ondcAdminApi.truncateTables);
export const useDeleteOndcTransactions = () => useOndcMutation(ondcAdminApi.deleteTransactions);
export const useDeleteOndcMessage = () => useOndcMutation(ondcAdminApi.deleteMessage);
export const useDeleteOndcMessages = () => useOndcMutation(ondcAdminApi.deleteMessages);
export const useOndcIssueAction = (issueId) => useOndcMutation((vars) => ondcAdminApi.issueAction(issueId, vars));
export const usePushOndcIssueUpdate = (issueId) => useOndcMutation(() => ondcAdminApi.pushIssueUpdate(issueId));
export const useResendOndcIssue = (issueId) => useOndcMutation(() => ondcAdminApi.resendIssue(issueId));
export const useUpdateOndcOrderStatus = (orderId) => useOndcMutation((state) => ondcAdminApi.updateOrderStatus(orderId, state));
export const usePushOndcOrderStatus = (orderId) => useOndcMutation((force) => ondcAdminApi.pushOrderStatus(orderId, Boolean(force)));
export const usePushOndcOrderUpdate = (orderId) => useOndcMutation(() => ondcAdminApi.pushOrderUpdate(orderId));
export const useCancelOndcOrderAsSeller = (orderId) => useOndcMutation((reasonId) => ondcAdminApi.cancelOrder(orderId, reasonId));
export const useCancelPartialOndcOrder = (orderId) => useOndcMutation((data) => ondcAdminApi.cancelPartial(orderId, data));
export const useAdvanceOndcReturn = (orderId) => useOndcMutation((vars) => ondcAdminApi.advanceReturn(orderId, vars));
export const useApproveOndcReturn = (orderId) => useOndcMutation((vars) => ondcAdminApi.approveReturn(orderId, vars));
export const usePickOndcReturn = (orderId) => useOndcMutation((vars) => ondcAdminApi.pickReturn(orderId, vars));
export const useDeliverOndcReturn = (orderId) => useOndcMutation((vars) => ondcAdminApi.deliverReturn(orderId, vars));
export const usePushOndcIncremental = () => useOndcMutation(ondcAdminApi.pushIncremental);
export const useStopOndcIncremental = () => useOndcMutation(ondcAdminApi.stopIncremental);

// ── Constants & formatting ───────────────────────────────────────────────────

/** ONDC's fulfilment states in the order a parcel passes through them. */
export const ONDC_FULFILMENT_FLOW = ['Pending', 'Packed', 'Agent-assigned', 'Order-picked-up', 'Out-for-delivery', 'Order-delivered'];

/** What the order state becomes at each step — ONDC's own mapping. */
export const ONDC_ORDER_STATE_FOR = {
  Pending: 'Created',
  Packed: 'In-progress',
  'Agent-assigned': 'In-progress',
  'Order-picked-up': 'In-progress',
  'Out-for-delivery': 'In-progress',
  'Order-delivered': 'Completed',
  Cancelled: 'Cancelled'
};

/** Paise → ₹ display. ONDC amounts from the console API are in paise. */
export function formatPaise(paise) {
  const v = (paise ?? 0) / 100;
  return `₹${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
