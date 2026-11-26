/**
 * The bridge between the website's data and the ONDC builders. Every host-table read or write
 * the plugin does goes through getConnector(), which picks:
 *   mapping  when ondc.mapping.json sits next to the plugin (any schema, described in JSON)
 *   native   only when ONDC_CONNECTOR=native (one fixed schema, read and written directly)
 *   none     otherwise: the website is not connected yet, and none of its tables is read or written
 */
const fs = require('fs');
const path = require('path');

const MAPPING_FILE = path.join(__dirname, '..', 'ondc.mapping.json');

let cached = null;
// eslint-disable-next-line global-require
const connectorChoice = () => String(require('../config').settings.ONDC_CONNECTOR || '').trim().toLowerCase();
// what the network uses is counted (usage.js)
const counted = (connector) => require('../usage').wrap(connector); // eslint-disable-line global-require

const getConnector = () => {
  if (cached) return cached;
  if (fs.existsSync(MAPPING_FILE)) {
    // eslint-disable-next-line global-require
    cached = counted(require('./mapping').create(JSON.parse(fs.readFileSync(MAPPING_FILE, 'utf8'))));
  } else if (connectorChoice() === 'native') {
    // eslint-disable-next-line global-require
    cached = counted(require('./native'));
  } else {
    // eslint-disable-next-line global-require
    cached = counted(require('./none'));
  }
  return cached;
};

/** Drop the chosen connector so the next call re-reads ondc.mapping.json (after a save). */
const resetConnector = () => { cached = null; };

/** Use this connector until reset (tests and dry runs; nothing is written to disk). */
const useConnector = (connector) => { cached = connector; };

module.exports = { getConnector, resetConnector, useConnector, connectorChoice, MAPPING_FILE };
