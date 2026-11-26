/**
 * The plugin's own tables. All of them start with `ondcp_`, so they never meet a table the website already has
 * (many sites have their own ondc_orders, ondc_data, …). The plugin never creates or changes a table without
 * this prefix: the website's tables are only read or written through the mapping the admin saved.
 *
 * Plain data, no requires: the loader and the setup wizard read this file too.
 */
const PREFIX = 'ondcp_';

/** Where each table's records of applied migrations are kept. */
const MIGRATIONS_TABLE = 'ondcp_migrations';

/**
 * name → { was: name before 2026-11 (ondc_*), has: columns only the plugin's table has }.
 * `has` tells an old plugin table from a website's own table of the same old name.
 */
const TABLES = {
  ondcp_transactions: { was: 'ondc_transactions', has: ['transaction_id', 'bap_uri', 'action', 'error_message'] },
  ondcp_messages: { was: 'ondc_messages', has: ['message_id', 'direction', 'response_ack', 'payload'] },
  ondcp_bap_controls: { was: 'ondc_bap_controls', has: ['bap_id', 'is_blocked', 'terms_accepted'] },
  ondcp_orders: { was: 'ondc_orders', has: ['order_id', 'local_order_id', 'total_paise', 'pushed_state'] },
  ondcp_issues: { was: 'ondc_issues', has: ['issue_id', 'complainant_name', 'expected_resolution_at'] },
  ondcp_issue_actions: { was: 'ondc_issue_actions', has: ['issue_id', 'action_id', 'cascaded_level'] },
  ondcp_ratings: { was: 'ondc_ratings', has: ['rating_category', 'subject_id', 'value'] },
  ondcp_settlements: { was: 'ondc_settlements', has: ['amount_paise', 'claimed_paise', 'recon_accord'] },
  ondcp_catalog_rejections: { was: 'ondc_catalog_rejections', has: ['item_id', 'bap_id', 'resolved'] },
  ondcp_state: { was: 'ondc_plugin_state', has: ['state_key', 'value'] },
  ondcp_product_settings: { was: 'ondc_product_settings', has: ['product_key', 'ondc_enabled', 'ondc_metadata'] },
  ondcp_order_links: { was: 'ondc_order_links', has: ['channel_order_id', 'local_order_id', 'stock_moves'] },
  ondcp_providers: { was: 'ondc_plugin_providers', has: ['provider_key', 'is_active'] },
  ondcp_switch_usage: { was: 'ondc_switch_usage', has: ['hour', 'op', 'part', 'rows_written'] },
};

const NAMES = Object.keys(TABLES);

/** Is this one of the plugin's own tables (or a view the setup made for the mapping)? */
const isOwn = (name) => String(name || '').toLowerCase().startsWith(PREFIX);

/** A table that holds the plugin's or the loader's records, never the website's data (views stay mappable). */
const notWebsite = (name) => NAMES.includes(name) || name === MIGRATIONS_TABLE || name === 'plugin_migrations';

module.exports = { PREFIX, MIGRATIONS_TABLE, TABLES, NAMES, isOwn, notWebsite };
