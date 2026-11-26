/**
 * BPP terms page API — mounted at /api/ondc-admin/terms (staff with the ondc permission).
 *   GET  /        our terms, what is sent, and the terms each buyer app last sent us
 *   POST /        save our terms (admin)
 */
const express = require('express');
const host = require('./host');
const { settings } = require('./config');
const { all, json } = require('./db');
const terms = require('./terms');
const providers = require('./providers');

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[ondc.terms] ${req.method}: ${err.stack || err.message}`);
    res.status(status).json({ success: false, message: err.status ? err.message : 'Internal error' });
  }
};

const listOf = (order) => {
  for (const tags of [order?.tags, order?.payment?.tags]) {
    const tag = (Array.isArray(tags) ? tags : []).find((t) => t && t.code === 'bap_terms');
    if (tag && Array.isArray(tag.list)) return tag.list.filter((e) => e && e.code).map((e) => ({ code: String(e.code).slice(0, 64), value: String(e.value ?? '').slice(0, 500) }));
  }
  return null;
};

/** The latest bap_terms of every buyer app, from its recent /init and /confirm calls. */
const buyerTerms = async () => {
  const rows = await all(
    `SELECT m.payload, m.action, m.created_at, t.bap_id
       FROM ondcp_messages m JOIN ondcp_transactions t ON t.transaction_id = m.transaction_id
      WHERE m.direction = 'BAP' AND m.action IN ('init', 'confirm') AND t.bap_id IS NOT NULL
      ORDER BY m.id DESC LIMIT 500`,
  );
  const { isTestBap } = require('./workbench/identity');
  const out = new Map();
  for (const r of rows) {
    if (out.has(r.bap_id)) continue;
    const list = listOf(json(r.payload, {})?.message?.order);
    if (!list) continue;
    const accept = list.find((e) => e.code === 'accept_bpp_terms');
    out.set(r.bap_id, { bap_id: r.bap_id, action: r.action, at: r.created_at, accepts: accept ? accept.value : null, list, is_test: isTestBap(r.bap_id) });
  }
  return [...out.values()];
};

const view = async () => {
  await terms.load();
  const multi = providers.isMulti();
  const catalog = require('./catalog');
  return {
    ...(await terms.view()),
    auto_np_type: multi ? 'MSN' : 'ISN',
    multi,
    tax_number: settings.ONDC_SELLER_GST || null,
    provider_tax_number: settings.ONDC_SELLER_PAN || null,
    sent: catalog.bppTermsTag().list,
    buyers: await buyerTerms(),
  };
};

const save = async (req) => {
  try {
    await terms.save(req.body?.values && typeof req.body.values === 'object' ? req.body.values : {}, req.user?.id ?? null);
  } catch (err) {
    throw err.code ? err : Object.assign(err, { status: 422 });
  }
  return view();
};

const router = () => {
  const r = express.Router();
  r.get('/', wrap(view));
  r.post('/', host.auth.requireRole('admin'), wrap(save));
  return r;
};

module.exports = { router };
