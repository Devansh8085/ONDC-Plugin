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
 * the ONDC host are rewritten onto the protocol prefix: BPP_SUBSCRIBER_ID, or the hosts starting with
 * ONDC_SUBSCRIBER_HOST_PREFIXES when you set it (e.g. "preprod.,prod."). Your other hosts are never touched.
 *
 * Listens for:
 *   order.updated { orderId, channel }   status changed or shipment booked: tell the buyer app
 */
const ondcRoutes = require('./ondcRoutes');
const adminRoutes = require('./adminRoutes');

const PROTOCOL_PREFIX = '/api/ondc/v1.2.5';

/** Is this request for the ONDC host? */
const ondcHost = () => {
  const set = process.env.ONDC_SUBSCRIBER_HOST_PREFIXES;
  if (set) {
    const prefixes = set.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
    return (name) => prefixes.some((p) => name.startsWith(p));
  }
  const id = String(process.env.BPP_SUBSCRIBER_ID || '').trim().toLowerCase();
  return (name) => Boolean(id) && name === id;
};

const register = (app, { on, migrate }) => {
  // terms saved from the console, laid over the .env ones
  require('./terms').load().catch((err) => console.warn(`[ondc] saved terms not loaded: ${err.message}`));

  const isOndcHost = ondcHost();
  app.use((req, res, next) => {
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (isOndcHost(host) && !req.url.startsWith(PROTOCOL_PREFIX) && !req.url.startsWith('/api/health')) {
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
    // the console shows whether your site sends these at all (status: "Order updates from your website")
    require('./install/state').setState('last_order_event', new Date().toISOString()).catch(() => {});
    if (channel && channel !== 'ondc_isn') return undefined;
    return require('./push').pushStatusForLocalOrder(orderId);
  });

  return { routes: [PROTOCOL_PREFIX, '/api/ondc-admin'] };
};

module.exports = { register };
