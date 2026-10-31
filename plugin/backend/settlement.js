/**
 * Payment and settlement terms — the money half of on_init, on_confirm and on_status.
 *
 * `@ondc/org/settlement_details` is a real bank instruction: it tells the buyer
 * app's settlement agency which account to pay sale proceeds into. Two rules:
 *
 *  - Nothing is invented. Every bank field comes from the environment with NO
 *    default. A plausible-but-wrong account number is worse than a missing one,
 *    because the first gets paid to somebody else.
 *  - The block is built in ONE place. These fields appear in on_init, on_confirm
 *    and RSF; copies drift, and a drift between the terms quoted at /init and the
 *    terms recorded at /confirm is a dispute.
 *
 * The buyer app's finder fee is ECHOED from the request wherever the request
 * carries it: it is the buyer app's own commission, and overriding it with our
 * default would be us setting someone else's fee.
 */
const { settings } = require('./config');

/**
 * True when we can actually be paid. Account number and IFSC are the minimum: a
 * beneficiary name alone does not identify an account.
 */
const settlementConfigured = () => Boolean(settings.ONDC_SETTLEMENT_ACCOUNT_NO && settings.ONDC_SETTLEMENT_IFSC);

/** Which env values are still unset — drives the console readiness check. */
const missingSettlementFields = () => {
  const required = {
    ONDC_SETTLEMENT_BENEFICIARY: settings.ONDC_SETTLEMENT_BENEFICIARY,
    ONDC_SETTLEMENT_ACCOUNT_NO: settings.ONDC_SETTLEMENT_ACCOUNT_NO,
    ONDC_SETTLEMENT_IFSC: settings.ONDC_SETTLEMENT_IFSC,
    ONDC_SETTLEMENT_BANK_NAME: settings.ONDC_SETTLEMENT_BANK_NAME,
  };
  return Object.entries(required).filter(([, value]) => !value).map(([name]) => name);
};

/**
 * `@ondc/org/settlement_details`, or [] when unconfigured. Empty rather than
 * partial: a block naming a beneficiary with no account number says who to pay
 * and not where — a validation failure at best, misrouted money at worst.
 */
const settlementDetails = () => {
  if (!settlementConfigured()) return [];
  const entry = {
    settlement_counterparty: settings.ONDC_SETTLEMENT_COUNTERPARTY,
    settlement_phase: settings.ONDC_SETTLEMENT_PHASE,
    settlement_type: settings.ONDC_SETTLEMENT_TYPE,
    beneficiary_name: settings.ONDC_SETTLEMENT_BENEFICIARY,
    settlement_bank_account_no: settings.ONDC_SETTLEMENT_ACCOUNT_NO,
    settlement_ifsc_code: settings.ONDC_SETTLEMENT_IFSC,
  };
  if (settings.ONDC_SETTLEMENT_BANK_NAME) entry.bank_name = settings.ONDC_SETTLEMENT_BANK_NAME;
  if (settings.ONDC_SETTLEMENT_BRANCH) entry.branch_name = settings.ONDC_SETTLEMENT_BRANCH;
  // A UPI address belongs here only on a UPI instruction; on NEFT it fails validation.
  if (settings.ONDC_SETTLEMENT_UPI && String(settings.ONDC_SETTLEMENT_TYPE).toLowerCase() === 'upi') {
    entry.upi_address = settings.ONDC_SETTLEMENT_UPI;
  }
  return [entry];
};

/**
 * [type, amount] for the buyer app's commission: echoed when the request carries
 * it, configured values only as a fallback for a request that omits it.
 */
const finderFee = (inboundPayment) => {
  const feeType = inboundPayment['@ondc/org/buyer_app_finder_fee_type'];
  const feeAmount = inboundPayment['@ondc/org/buyer_app_finder_fee_amount'];
  return [
    feeType ? String(feeType) : settings.ONDC_BUYER_FINDER_FEE_TYPE,
    feeAmount !== undefined && feeAmount !== null ? String(feeAmount) : settings.ONDC_BUYER_FINDER_FEE_AMOUNT,
  ];
};

/**
 * The `payment` object for on_init / on_confirm / on_status.
 *
 * `totalValue` and `status` are supplied only once the order exists — at /init
 * nothing is paid yet, so `params` and `status` are omitted rather than sent as
 * zero, which would read as a completed payment of nothing.
 */
const paymentBlock = (inboundPayment = null, { totalValue = null, status = null } = {}) => {
  const inbound = inboundPayment || {};
  const [feeType, feeAmount] = finderFee(inbound);

  const block = {
    // Echoed: the buyer app decides when and how it collects.
    type: inbound.type || 'ON-ORDER',
    collected_by: inbound.collected_by || 'BAP',
    '@ondc/org/buyer_app_finder_fee_type': feeType,
    '@ondc/org/buyer_app_finder_fee_amount': feeAmount,
    '@ondc/org/settlement_window': settings.ONDC_SETTLEMENT_WINDOW,
    '@ondc/org/settlement_basis': settings.ONDC_SETTLEMENT_BASIS,
    '@ondc/org/withholding_amount': settings.ONDC_WITHHOLDING_AMOUNT,
  };

  const details = settlementDetails();
  if (details.length) block['@ondc/org/settlement_details'] = details;

  if (totalValue !== null && totalValue !== undefined) {
    const params = { amount: totalValue, currency: 'INR' };
    const transactionId = (inbound.params || {}).transaction_id;
    if (transactionId) params.transaction_id = String(transactionId);
    block.params = params;
  }
  if (status !== null && status !== undefined) block.status = status;
  return block;
};

module.exports = { settlementConfigured, missingSettlementFields, settlementDetails, paymentBlock };
