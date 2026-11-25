/**
 * The bridge between the website's data and the ONDC builders. Every host-table read or write
 * the plugin does goes through getConnector(), which picks:
 *   mapping  when ondc.mapping.json sits next to the plugin (any schema, described in JSON)
 *   native   otherwise (the Chaapakhana schema, read directly)
 */
const fs = require('fs');
const path = require('path');

const MAPPING_FILE = path.join(__dirname, '..', 'ondc.mapping.json');

let cached = null;
// what the network uses is counted (usage.js)
const counted = (connector) => require('../usage').wrap(connector); // eslint-disable-line global-require

const getConnector = () => {
  if (cached) return cached;
  if (fs.existsSync(MAPPING_FILE)) {
    // eslint-disable-next-line global-require
    cached = counted(require('./mapping').create(JSON.parse(fs.readFileSync(MAPPING_FILE, 'utf8'))));
  } else {
    // eslint-disable-next-line global-require
    cached = counted(require('./native'));
  }
  return cached;
};

/** Drop the chosen connector so the next call re-reads ondc.mapping.json (after a save). */
const resetConnector = () => { cached = null; };

/** Use this connector until reset (tests and dry runs; nothing is written to disk). */
const useConnector = (connector) => { cached = connector; };

module.exports = { getConnector, resetConnector, useConnector, MAPPING_FILE };
