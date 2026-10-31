/**
 * on_init — firm terms immediately before the order: billing captured, drop
 * location serviceable, quote locked, settlement details for payment.
 *
 * THE QUOTE IS ALWAYS OURS. It is recomputed from our own rows by the same
 * function /select used; the one in the request is only compared against.
 * Taking the buyer's figure would hand them the price: a request carrying
 * quote.price.value = "1.00" for a ₹2,290 order would be echoed back as agreed
 * terms, and ONDC holds the seller to what /init confirmed.
 *
 * The provider is OURS too (P1 / L1, as the catalogue publishes): the network
 * checks an order's provider and location ids against what the provider
 * advertises, and echoing the request's carried whatever ids it held.
 */
const { settings } = require('./config');
const ctx = require('./context');
const { PROVIDER_ID, LOCATION_ID, DELIVERY_FULFILLMENT_ID, normaliseGps, dropPincode, buildOrderCore } = require('./quote');
const { settlementDetails } = require('./settlement');
const { bppTermsTag, cancellationTerms } = require('./order');

/**
 * Settlement details for the order-stage callbacks, from the environment only.
 * Requires beneficiary and bank name as well as account + IFSC; [] otherwise.
 * The counterparty is the seller app: the BAP collects and settles to us.
 */
const orderSettlementDetails = () => {
  if (!settings.ONDC_SETTLEMENT_BENEFICIARY || !settings.ONDC_SETTLEMENT_BANK_NAME) return [];
  return settlementDetails().map((entry) => ({
    ...entry,
    settlement_counterparty: 'seller-app',
    settlement_phase: 'sale-amount',
  }));
};

/** The buyer's bap_terms list, if the order carries one. */
const incomingBapTerms = (order) => {
  for (const tag of (order && order.tags) || []) {
    if (tag && tag.code === 'bap_terms') return tag.list;
  }
  return null;
};

/** The buyer's end location, with gps reformatted and the address fields ONDC requires. */
const endLocation = (inboundLocation) => {
  const address = inboundLocation.address || {};
  return {
    // Reformatted, not echoed: ONDC wants four decimals on each half.
    gps: normaliseGps(inboundLocation.gps) || '0.0000,0.0000',
    address: {
      name: address.name || address.building || 'Delivery Address',
      building: address.building || '',
      locality: address.locality || '',
      city: address.city || '',
      state: address.state || '',
      country: address.country || 'IND',
      area_code: address.area_code || '000000',
    },
  };
};

/** { message, error } for on_init. */
const buildOnInit = async (order, inbound = null) => { // eslint-disable-line no-unused-vars
  const billing = { ...(order.billing || {}) };
  const quoteIn = order.quote || {};
  const paymentIn = order.payment || {};
  const provider = { id: PROVIDER_ID, locations: [{ id: LOCATION_ID }] };

  const { message: recomputed, error: quoteError, delivery } = await buildOrderCore(order);
  // A real problem refuses: item withdrawn, out of stock, not serviceable.
  if (quoteError) return { message: {}, error: quoteError };

  const quote = recomputed.quote || {};
  if (!quote.price || !(quote.breakup || []).length) {
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: '40000', message: 'Could not price this order' } };
  }
  const theirs = quoteIn.price?.value;
  if (theirs !== undefined && theirs !== null && String(theirs) !== quote.price.value) {
    console.log(`[ondc.init] buyer quoted ${theirs} but our price is ${quote.price.value}; sending ours`);
  }

  const pincode = dropPincode(order);
  if (!pincode) {
    console.log('[ondc.init] no delivery pincode found');
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: '30009', message: 'No delivery address provided' } };
  }
  // buildOrderCore already asked the courier; its answer is reused.
  if (!delivery || !delivery.serviceable) {
    const reason = delivery ? delivery.reason : 'unknown';
    console.log(`[ondc.init] serviceability failed for ${pincode}: ${reason}`);
    return { message: {}, error: { type: 'DOMAIN-ERROR', code: '30009', message: `Location ${pincode} not serviceable: ${reason}` } };
  }

  const stamp = ctx.nowIso();
  if (!('created_at' in billing)) billing.created_at = stamp;
  if (!('updated_at' in billing)) billing.updated_at = stamp;

  const inboundFulfillment = (order.fulfillments || [])[0] || {};
  const inboundEnd = inboundFulfillment.end || {};
  const inboundContact = inboundEnd.contact || {};
  const tatDays = delivery.tatDays;

  const endContact = {};
  const phone = inboundContact.phone || billing.phone;
  if (phone) endContact.phone = phone;
  if (inboundContact.email) endContact.email = inboundContact.email;

  const fulfillment = {
    id: inboundFulfillment.id || DELIVERY_FULFILLMENT_ID,
    type: inboundFulfillment.type || 'Delivery',
    tracking: inboundFulfillment.tracking ?? false,
    '@ondc/org/provider_name': settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID,
    '@ondc/org/category': settings.ONDC_DELIVERY_CATEGORY,
    '@ondc/org/TAT': tatDays ? `P${tatDays}D` : settings.ONDC_DELIVERY_TAT,
    state: { descriptor: { code: 'Serviceable' } },
    end: { location: endLocation(inboundEnd.location || {}), contact: endContact },
  };

  const details = orderSettlementDetails();
  if (!details.length) console.warn('[ondc.init] WARNING: no settlement details configured - the order may fail');

  const payment = {
    ...paymentIn,
    '@ondc/org/settlement_details': details,
    '@ondc/org/buyer_app_finder_fee_type': paymentIn['@ondc/org/buyer_app_finder_fee_type'] || 'percent',
    '@ondc/org/buyer_app_finder_fee_amount': paymentIn['@ondc/org/buyer_app_finder_fee_amount'] || '0.00',
  };
  // Echoed params never carry the buyer's figure as the amount: it is ours.
  if (paymentIn.params && typeof paymentIn.params === 'object') {
    payment.params = { ...paymentIn.params, currency: 'INR', amount: quote.price.value };
  }

  // The SAME terms the catalogue advertises, plus the buyer's own echoed back.
  const tags = [bppTermsTag()];
  const bapTerms = incomingBapTerms(order);
  if (bapTerms) tags.push({ code: 'bap_terms', list: bapTerms });

  // Our items: the ids, fulfillment ids and counts we priced.
  const items = (recomputed.items || order.items || []).map((item, idx) => ({
    ...item,
    id: item.id || `I${idx + 1}`,
    fulfillment_id: item.fulfillment_id || fulfillment.id,
  }));

  return {
    message: {
      order: {
        provider,
        items,
        billing,
        fulfillments: [fulfillment],
        quote,
        payment,
        cancellation_terms: cancellationTerms(),
        tags,
      },
    },
    error: null,
  };
};

module.exports = { buildOnInit, orderSettlementDetails, incomingBapTerms };
