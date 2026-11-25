/**
 * The ONDC plugin's bridge to the website it is installed in.
 *
 * This is the ONLY file in the plugin that knows where the host keeps things. Every
 * other plugin file reaches the host through here, never through '../../...'. To install
 * the plugin on another website, copy the folder and fix the paths below if needed.
 *
 * Everything is resolved lazily (getters), so a host module that itself requires the
 * plugin loader doesn't form a load-time cycle.
 *
 * Required — the plugin will not start without them:
 *   db           mysql2/promise pool
 *   auth         { requireAuth, requireRole }  Express middleware
 *   permissions  { requirePermission(...keys) }  "role has ANY of these permissions"
 *
 * Optional — null when the host doesn't have them; the plugin degrades instead of failing:
 *   delhivery    { checkServiceability(pin), expectedTat({ originPin, destPin }), trackingUrl(waybill) }
 *                without it: serviceability answers ONDC_SERVICEABILITY_FALLBACK, default TAT
 *   logistics    { originPincode(pool), classify(status) }
 *                without it: seller pincode from ONDC_SELLER_PINCODE, raw courier status
 *   invoicePdf   { invoiceSeller(), invoicePdf(localOrderId) }
 *                without it: invoice seller details from ONDC_SELLER_* env, no PDF download
 */

/** require() a host module, or null when the host doesn't have it (a broken module still throws). */
const optional = (path) => {
  try {
    return require(path);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && err.message.includes(path)) return null;
    throw err;
  }
};

module.exports = {
  get db() { return require('../../config/db'); },
  get auth() { return require('../../middleware/authMiddleware'); },
  get permissions() { return require('../../services/permissions'); },

  /** May this request run setup and destructive actions? (after requireAuth) */
  get isAdmin() { return (req) => req.user?.role === 'admin'; },

  get delhivery() { return optional('../../services/delhivery'); },
  get logistics() { return optional('../../services/logistics'); },
  get invoicePdf() { return optional('../../services/invoicePdf'); }
};
