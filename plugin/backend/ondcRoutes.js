const express = require('express');
const subscribe = require('./subscribe');
const protocolRoutes = require('./protocolRoutes');

// Mounted at /api/ondc/v1.2.5 (and reached as the bare root on the preprod./prod.
// subscriber hosts, see the host rewrite in server.js).
const router = express.Router();
router.use(subscribe);       // /ondc-site-verification.html, /on_subscribe
router.use(protocolRoutes);  // /search, /select, /init, /confirm, /status, ...

module.exports = router;
