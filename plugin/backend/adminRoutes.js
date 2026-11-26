/**
 * ONDC operator API — the console's backend. Mounted at /api/ondc-admin.
 *
 * Paths match the earlier ONDC node's /api/ondc/* operator router one for one, so a port of
 * its ONDC console only changes the prefix. Logic lives in adminController.js.
 *
 * Every route is staff with the 'ondc' permission. Destructive operations on
 * BUSINESS RECORDS (DELETE /logs, truncating orders/issues/settlements) are
 * admin-only on top: a seller clearing the protocol trail would erase the
 * evidence for any network dispute against them.
 *
 * Order matters below where Express would otherwise match a literal segment as a
 * parameter (/issues/meta/actions before /issues/:issueId).
 */
const express = require('express');
const host = require('./host');
const { requireAuth, requireRole } = host.auth;
const { requirePermission } = host.permissions;
const c = require('./adminController');
const { isSetupComplete } = require('./install/state');

const router = express.Router();
const w = c.wrap;

router.use(requireAuth, requirePermission('ondc'));

// Node status & catalogue readiness (also shown on the Setup wizard, so it stays open while setup is pending)
router.get('/status', w(c.status));

// Settings → Uninstall: admin only, open while setup is pending too (removing a half-finished install)
router.get('/uninstall', requireRole('admin'), w(c.uninstallPlan));
router.post('/uninstall', requireRole('admin'), w(c.uninstall));

// Everything else is locked until an admin finishes the Setup wizard (/api/ondc-admin/install).
// Only this console is locked; the protocol endpoints the network calls are never gated.
router.use(async (req, res, next) => {
  try {
    if (await isSetupComplete()) return next();
    return res.status(409).json({ success: false, code: 'setup_required', message: 'Finish the ONDC Setup wizard first (Admin → ONDC network → Setup wizard).' });
  } catch (err) {
    return next(err);
  }
});

// Health check: is the installed plugin working, and what is left to do
router.get('/health', w(c.health));
router.get('/health/bridge', w(c.bridge));
router.get('/health/bridge/live', w((req) => require('./liveMap').live(req)));
// MetaConsole AI: draft and apply fixes for product data that holds items back (admin only)
router.post('/health/catalog-fix/draft', w(c.catalogFixDraft));
router.post('/health/catalog-fix/apply', w(c.catalogFixApply));

// Providers: the sellers offered on ONDC
router.use('/providers', require('./providersController').router());

// Mapping improvements: what the site's tables offer that the mapping does not use yet (admin only)
router.use('/mapping-advice', require('./install/advice').router());

// Transaction Logs page: one row per transaction
router.use('/txn-logs', require('./transactionLogs').router());
// Buyer app analytics (read-only)
router.use('/buyer-analytics', require('./buyerAnalytics').router);

// API Logs page: one row per message
router.use('/api-logs', require('./apiLogs').router());

// BPP terms: ours, and what buyer apps sent
router.use('/terms', require('./termsController').router());

// Workbench: ONDC's official test flows, run against this node
router.use('/workbench', require('./workbench/routes').adminRouter());

router.get('/catalog', w(c.catalog));
router.post('/catalog/bulk-toggle', w(c.bulkToggle));
router.patch('/catalog/:productId', w(c.toggleProduct));
router.get('/stats', w(c.stats));

// Protocol traffic
router.get('/transactions', w(c.transactions));
router.delete('/transactions', w(c.deleteTransactions));
router.get('/transactions/:transactionId/messages', w(c.transactionMessages));
router.get('/actions', w(c.actionCounts));
router.get('/messages', w(c.messages));
router.post('/messages/delete', w(c.deleteMessages));
router.delete('/messages/:messageId', w(c.deleteMessage));

// Maintenance
router.get('/maintenance/tables', w(c.maintenanceTables));
router.post('/maintenance/truncate', w(c.truncateTables));
router.delete('/logs', requireRole('admin'), w(c.purgeLogs));
router.get('/catalog-rejections', w(c.catalogRejections));
router.get('/endpoints', w(c.endpoints));

// Orders
router.get('/orders', w(c.orders));
router.get('/orders/:orderId', w(c.orderDetail));
router.get('/orders/:orderId/invoice', w(c.invoice));
router.post('/orders/:orderId/push-status', w(c.pushStatus));
router.post('/orders/:orderId/push-update', w(c.pushUpdate));
router.post('/orders/:orderId/update-status', w(c.updateStatus));
router.post('/orders/:orderId/request-status-update', w(c.requestStatusUpdate));
router.post('/orders/:orderId/cancel', w(c.sellerCancel));
router.post('/orders/:orderId/cancel-partial', w(c.cancelPartial));
router.get('/orders/:orderId/returns', w(c.orderReturns));
router.post('/orders/:orderId/returns/:returnId/state', w(c.advanceReturn));
router.post('/orders/:orderId/return-approve', w(c.returnStep('Return_Approved')));
router.post('/orders/:orderId/return-pick', w(c.returnStep('Return_Picked')));
router.post('/orders/:orderId/return-deliver', w(c.returnStep('Return_Delivered')));

// Buyer apps
router.get('/buyer-apps', w(c.buyerApps));
router.post('/buyer-apps/block', w(c.blockBuyerApp));

// IGM issues
router.get('/issues', w(c.issues));
router.get('/issues/meta/actions', w(c.issueActionsMeta));
router.get('/issues/:issueId', w(c.issueDetail));
router.post('/issues/:issueId/action', w(c.issueAction));
router.post('/issues/:issueId/push-update', w(c.issuePushUpdate));
router.post('/issues/:issueId/resend', w(c.issueResend));

// Settlements
router.get('/settlements', w(c.settlements));

// Incremental catalogue refresh
router.get('/incremental/sessions', w(c.incrementalSessions));
router.post('/incremental/:transactionId/push', w(c.incrementalPush));
router.delete('/incremental/:transactionId', w(c.incrementalStop));

module.exports = router;
