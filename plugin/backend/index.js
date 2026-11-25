/**
 * ONDC plugin entry point, called once by src/plugins/index.js with the Express app.
 *
 * Mounts:
 *   /api/ondc/v1.2.5/*   the Beckn protocol endpoints the network calls (search, select, init, ...)
 *   /api/ondc/v1.2.5/workbench-buyer/*  the Workbench's test buyer (never in production)
 *   /api/ondc-admin/install/*  the setup wizard API (env check, schema check, MetaConsole AI)
 *   /api/ondc-admin/*    the operator console API behind Admin → ONDC network
 *
 * Subscriber hosts: the network calls the node on its own host name (preprod.<site>, prod.<site>)
 * at the root, e.g. https://prod.example.com/search. Requests to a host starting with one of
 * ONDC_SUBSCRIBER_HOST_PREFIXES (default "preprod.,prod.") are rewritten onto the protocol prefix.
 *
 * Listens for:
 *   order.updated { orderId, channel }   status changed or shipment booked: tell the buyer app
 */
const ondcRoutes = require('./ondcRoutes');
const adminRoutes = require('./adminRoutes');

const PROTOCOL_PREFIX = '/api/ondc/v1.2.5';

const hostPrefixes = () => (process.env.ONDC_SUBSCRIBER_HOST_PREFIXES || 'preprod.,prod.')
  .split(',').map((p) => p.trim()).filter(Boolean);

const register = (app, { on, migrate }) => {
  // terms saved from the console, laid over the .env ones
  require('./terms').load().catch((err) => console.warn(`[ondc] saved terms not loaded: ${err.message}`));

  const prefixes = hostPrefixes();
  app.use((req, res, next) => {
    const host = req.headers.host || '';
    if (prefixes.some((p) => host.startsWith(p)) && !req.url.startsWith(PROTOCOL_PREFIX) && !req.url.startsWith('/api/health')) {
      req.url = `${PROTOCOL_PREFIX}${req.url}`;
    }
    next();
  });

  app.use(`${PROTOCOL_PREFIX}/workbench-buyer`, require('./workbench/routes').buyerRouter());
  app.use(PROTOCOL_PREFIX, ondcRoutes);
  // setup wizard first: its routes are admin-only, the console's need the ondc permission
  app.use('/api/ondc-admin/install', require('./install/routes')({ migrate }));
  app.use('/api/ondc-admin', adminRoutes);

  // A local order moved on (admin, shipment booked, courier scan). push.js dedupes on the last state sent.
  on('order.updated', ({ orderId, channel }) => {
    if (channel && channel !== 'ondc_isn') return undefined;
    return require('./push').pushStatusForLocalOrder(orderId);
  });

  return { routes: [PROTOCOL_PREFIX, '/api/ondc-admin'] };
};

module.exports = { register };
