/**
 * ONDC plugin manifest — plain data, read by src/plugins/index.js when the server starts.
 * No requires here: the host's permission list reads this file while it is itself loading.
 */
module.exports = {
  key: 'ondc',
  name: 'ONDC network (Beckn 1.2.5 seller node)',

  // Added to Staff & roles. Every /api/ondc-admin route needs it; admins always have it.
  permissions: [
    { key: 'ondc', group: 'ONDC', label: 'ONDC network', desc: 'ONDC dashboard and ONDC orders' }
  ],

  // SQL files in ./migrations, applied once each in name order (see src/plugins/index.js)
  migrations: 'migrations',

  // How: records in ondcp_migrations, old ondc_* tables renamed, an install that would meet a website table stopped
  migrator: 'install/migrate.js'
};
