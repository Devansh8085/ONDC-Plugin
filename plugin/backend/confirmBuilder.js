/**
 * on_confirm — the order is placed and the seller committed.
 *
 * THE QUOTE IS ALWAYS OURS, recomputed from our own rows; the request's is only
 * compared against. /confirm creates a real order and the payment amount is taken
 * from this quote — accepting the buyer's figure would let a buyer app confirm a
 * ₹2,290 order at one rupee and hold us to it.
 *
 * The ORDER ID is the buyer app's, echoed. ONDC has the BAP mint it at /confirm
 * and every later /status, /track and /cancel addresses the order by it; minting
 * our own orphans them, and made a retried /confirm produce several orders.
 *
 * Persisting is the router's job (order.persist) once this resolves without error.
 */
const { randomUUID } = require('crypto');
const { settings } = require('./config');
const ctx = require('./context');
const { PROVIDER_ID, LOCATION_ID, DELIVERY_FULFILLMENT_ID, normaliseGps, dropPincode, buildOrderCore } = require('./quote');
const { bppTermsTag, cancellationTerms, ERR_SETTLEMENT_MISSING } = require('./order');
const { orderSettlementDetails, incomingBapTerms } = require('./initBuilder');

/** { message, error } for on_confirm. */
const buildOnConfirm = async (order, inbound = null) => { // eslint-disable-line no-unused-vars
  const quoteIn = order.quote || {};
  const paymentIn = order.payment || {};
  const billing = order.billing || {};
  const provider = { id: PROVIDER_ID, locations: [{ id: LOCATION_ID }] };

  const pincode = dropPincode(order);
  if (!pincode) {
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: '30009', message: 'No delivery address provided' } };
  }

  // One courier call: buildOrderCore asks, and its answer is checked first so a
  // serviceability refusal takes precedence over an item problem.
  const { message: recomputed, error: quoteError, delivery } = await buildOrderCore(order);
  if (delivery && !delivery.serviceable) {
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: '30009', message: `Location ${pincode} not serviceable: ${delivery.reason}` } };
  }
  if (quoteError) return { message: {}, error: quoteError };

  const quote = recomputed.quote || {};
  if (!quote.price || !(quote.breakup || []).length) {
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: '40000', message: 'Could not price this order' } };
  }
  const theirs = quoteIn.price?.value;
  if (theirs !== undefined && theirs !== null && String(theirs) !== quote.price.value) {
    console.log(`[ondc.confirm] buyer quoted ${theirs} but our price is ${quote.price.value}; sending ours`);
  }
  if (!quote.ttl) quote.ttl = settings.ONDC_QUOTE_TTL || 'P1D';

  // Settlement: the buyer app echoes what on_init sent; ours from the environment
  // otherwise. Never a placeholder account — that is a real bank instruction.
  const settlement = Array.isArray(paymentIn['@ondc/org/settlement_details']) && paymentIn['@ondc/org/settlement_details'].length
    ? paymentIn['@ondc/org/settlement_details']
    : orderSettlementDetails();
  if (!settlement.length) {
    console.log('[ondc.confirm] refusing /confirm: settlement account is not configured');
    return {
      message: {},
      error: { type: 'DOMAIN-ERROR', code: ERR_SETTLEMENT_MISSING, message: 'Seller settlement account is not configured' },
    };
  }

  const inboundFulfillment = (order.fulfillments || [])[0] || {};
  const inboundEnd = inboundFulfillment.end || {};
  const inboundLocation = inboundEnd.location || {};
  const inboundAddress = inboundLocation.address || {};
  const inboundContact = inboundEnd.contact || {};
  const tatDays = delivery ? delivery.tatDays : null;

  const startContact = {};
  if (settings.ONDC_SUPPORT_PHONE) startContact.phone = settings.ONDC_SUPPORT_PHONE;
  if (settings.ONDC_SUPPORT_EMAIL) startContact.email = settings.ONDC_SUPPORT_EMAIL;

  const endContact = {};
  const endPhone = inboundContact.phone || billing.phone;
  const endEmail = inboundContact.email || billing.email;
  if (endPhone) endContact.phone = endPhone;
  if (endEmail) endContact.email = endEmail;

  const fulfillment = {
    id: inboundFulfillment.id || DELIVERY_FULFILLMENT_ID,
    '@ondc/org/provider_name': settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID,
    state: { descriptor: { code: 'Pending' } },
    type: inboundFulfillment.type || 'Delivery',
    tracking: inboundFulfillment.tracking ?? settings.ONDC_TRACKING_ENABLED,
    '@ondc/org/TAT': tatDays ? `PT${tatDays * 24}H` : settings.ONDC_DELIVERY_TAT,
    start: {
      location: {
        id: LOCATION_ID,
        descriptor: { name: settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID },
        gps: normaliseGps(settings.ONDC_SELLER_GPS) || settings.ONDC_SELLER_GPS,
        address: {
          locality: settings.ONDC_SELLER_LOCALITY,
          city: settings.ONDC_SELLER_CITY_NAME,
          area_code: settings.ONDC_SELLER_PINCODE,
          state: settings.ONDC_SELLER_STATE,
        },
      },
      contact: startContact,
    },
    end: {
      location: {
        gps: normaliseGps(inboundLocation.gps) || '0.0000,0.0000',
        address: {
          name: inboundAddress.name || inboundAddress.building || 'Delivery Address',
          building: inboundAddress.building || '',
          locality: inboundAddress.locality || '',
          city: inboundAddress.city || '',
          state: inboundAddress.state || '',
          country: inboundAddress.country || 'IND',
          area_code: inboundAddress.area_code || '000000',
        },
      },
      person: { name: billing.name || 'Buyer' },
      contact: endContact,
    },
  };

  // Our items: the ids, fulfillment ids and counts we priced.
  const items = (recomputed.items || []).map((item, idx) => ({
    ...item,
    id: item.id || `I${idx + 1}`,
    fulfillment_id: item.fulfillment_id || fulfillment.id,
  }));

  // The amount is OUR total. The buyer's payment reference is echoed when sent —
  // it is how the settlement agency reconciles; a fresh id per retry would strand
  // the payment against a reference nobody else holds.
  const paramsIn = paymentIn.params || {};
  if (paramsIn.amount !== undefined && String(paramsIn.amount) !== quote.price.value) {
    console.log(`[ondc.confirm] buyer payment amount ${paramsIn.amount} differs from our total ${quote.price.value}; sending ours`);
  }
  const payment = {
    ...paymentIn,
    params: {
      ...paramsIn,
      currency: 'INR',
      transaction_id: paramsIn.transaction_id || `TXN${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      amount: quote.price.value,
    },
    // Not assumed paid: the buyer app says PAID when it has collected.
    status: paymentIn.status || 'NOT-PAID',
    type: paymentIn.type || 'ON-ORDER',
    collected_by: paymentIn.collected_by || 'BAP',
    '@ondc/org/buyer_app_finder_fee_type': paymentIn['@ondc/org/buyer_app_finder_fee_type'] || 'percent',
    '@ondc/org/buyer_app_finder_fee_amount': paymentIn['@ondc/org/buyer_app_finder_fee_amount'] || '0.00',
    '@ondc/org/settlement_basis': paymentIn['@ondc/org/settlement_basis'] || settings.ONDC_SETTLEMENT_BASIS,
    '@ondc/org/settlement_window': paymentIn['@ondc/org/settlement_window'] || settings.ONDC_SETTLEMENT_WINDOW,
    '@ondc/org/withholding_amount': paymentIn['@ondc/org/withholding_amount'] || settings.ONDC_WITHHOLDING_AMOUNT,
    '@ondc/org/settlement_details': settlement,
  };
  if (paymentIn.uri && !paymentIn.tl_method) payment.tl_method = 'http/get';

  const billingAddress = billing.address || {};
  const stamp = ctx.nowIso();
  const billingOut = {
    ...billing,
    address: {
      ...billingAddress,
      name: billingAddress.name || billing.name || 'Home',
      locality: billingAddress.locality || '',
      city: billingAddress.city || '',
      country: billingAddress.country || 'IND',
    },
  };
  if (!('created_at' in billingOut)) billingOut.created_at = stamp;
  if (!('updated_at' in billingOut)) billingOut.updated_at = stamp;

  // The SAME terms the catalogue advertises and on_init committed to.
  const tags = [bppTermsTag()];
  const bapTerms = incomingBapTerms(order);
  if (bapTerms) {
    tags.push({ code: 'bap_terms', list: bapTerms });
  } else {
    const taxNumber = String(billing.tax_number || '').trim();
    const list = [];
    const staticTerms = `${settings.ONDC_PUBLIC_ASSET_BASE}/terms`;
    if (staticTerms) list.push({ code: 'static_terms', value: staticTerms });
    if (taxNumber) list.push({ code: 'tax_number', value: taxNumber });
    tags.push({ code: 'bap_terms', list });
  }

  // Only a request that genuinely carries no id falls back to a generated one.
  const confirmedOrderId = String(order.id || '').trim()
    || `CHP${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

  return {
    message: {
      order: {
        id: confirmedOrderId,
        state: 'Accepted',
        provider,
        items,
        billing: billingOut,
        fulfillments: [fulfillment],
        quote,
        payment,
        cancellation_terms: cancellationTerms(),
        tags,
        created_at: stamp,
        updated_at: stamp,
      },
    },
    error: null,
  };
};

module.exports = { buildOnConfirm };
