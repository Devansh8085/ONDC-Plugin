/**
 * What the ONDC plugin needs from the WEBSITE's own database, taken from the SQL the plugin runs.
 *
 *   hard   named in the plugin's SQL — missing means the query fails (order confirm rolls back,
 *          on_search errors). The installer will not pass without these.
 *   soft   read through SELECT * — missing means a placeholder value or a catalogue warning,
 *          never an error. Reported, not required.
 *   rules  extra conditions on existing columns (ENUM values the plugin writes, nullability,
 *          uniqueness, generated columns).
 *
 * Tables marked optional only power the admin ONDC order-detail screen, not the protocol.
 * The plugin's own tables (ondc_*) come from ../migrations and are checked separately.
 * A site connected through ondc.mapping.json is checked against its mapping instead (connector/validate.js).
 */
const ORDER_STATUSES = ['pending', 'confirmed', 'processing_at_workshop', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'returned'];

const TABLES = [
  {
    name: 'products',
    purpose: 'Catalogue: one ONDC provider item group per product.',
    hard: ['id', 'title', 'category_id', 'is_published', 'hsn_code', 'tax_rate_percent', 'base_price', 'compare_at_price', 'ondc_domain'],
    soft: ['ondc_category', 'slug', 'description', 'short_description', 'product_description', 'time_to_ship', 'time_unit', 'time_to_ship_hours',
      'return_window_days', 'is_returnable', 'is_cancellable', 'package_weight', 'package_length', 'package_width', 'package_height',
      'product_weight', 'product_length', 'product_width', 'product_height', 'material', 'fabric', 'gender', 'size_chart_url',
      'manufacturing_date', 'rating_average', 'packer_name', 'packer_address', 'manufacturer_name', 'manufacturer_address',
      'country_of_origin', 'created_at', 'updated_at'],
    rules: [{ column: 'ondc_domain', note: 'Must exist before the plugin migration runs (it adds ondc_enabled AFTER ondc_domain).' }]
  },
  {
    name: 'product_variants',
    purpose: 'The ONDC item is the variant; its sku is the item id.',
    hard: ['id', 'product_id', 'sku', 'variant_name', 'final_price', 'is_active'],
    soft: ['size', 'color_name', 'color_hex', 'weight_in_grams', 'dimensions_cm', 'barcode_ean', 'updated_at']
  },
  {
    name: 'product_images',
    purpose: 'Item images in on_search.',
    hard: ['id', 'product_id', 'image_url', 'is_primary', 'sort_order']
  },
  {
    name: 'categories',
    purpose: 'ONDC category codes and labels.',
    hard: ['id', 'name', 'slug', 'ondc_category_code', 'parent_id']
  },
  {
    name: 'inventory_stock',
    purpose: 'Stock published to buyer apps and decremented on confirm.',
    hard: ['variant_id', 'warehouse_id', 'quantity_on_hand', 'quantity_available', 'updated_at'],
    rules: [{ column: 'quantity_available', generated: true, note: 'Must be a GENERATED column (quantity_on_hand − reserved). The plugin writes quantity_on_hand and publishes quantity_available; a plain column would never change.' }]
  },
  {
    name: 'warehouses',
    purpose: 'Which stock rows count, and where sales are taken from.',
    hard: ['id', 'is_active', 'is_primary']
  },
  {
    name: 'inventory_transactions',
    purpose: 'Stock ledger for ONDC sales and return restocks.',
    hard: ['id', 'warehouse_id', 'variant_id', 'transaction_type', 'quantity_delta', 'balance_after', 'reference_order_id', 'notes'],
    rules: [{ column: 'transaction_type', values: ['ondc_sale', 'return_restock'], note: 'The plugin writes these values.' }]
  },
  {
    name: 'orders',
    purpose: 'Every ONDC order is also a normal store order.',
    hard: ['id', 'order_number', 'user_id', 'channel', 'channel_order_id', 'subtotal_amount', 'tax_amount', 'shipping_fee', 'discount_amount',
      'total_amount', 'currency', 'status', 'payment_status', 'payment_gateway', 'customer_name', 'customer_email', 'customer_phone',
      'shipping_address_json', 'billing_address_json'],
    soft: ['tracking_number', 'tracking_url', 'delhivery_status', 'shipped_at', 'delivered_at', 'logistics_carrier'],
    rules: [
      { column: 'order_number', unique: true, note: 'Must be UNIQUE: the plugin retries on a duplicate.' },
      { column: 'user_id', nullable: true, note: 'Must allow NULL: ONDC buyers have no account on this site.' },
      { column: 'channel', values: ['ondc_isn'], note: 'The plugin writes ondc_isn.' },
      { column: 'status', values: ORDER_STATUSES, note: 'The plugin reads and writes these statuses.' },
      { column: 'payment_status', values: ['paid', 'unpaid'], note: 'The plugin writes these values.' },
      { column: 'payment_gateway', values: ['ondc_bap_collected'], note: 'The plugin writes this value.' }
    ]
  },
  {
    name: 'order_items',
    purpose: 'Lines of the store order created on confirm.',
    hard: ['order_id', 'product_id', 'variant_id', 'product_title', 'variant_name', 'sku', 'unit_price', 'quantity', 'tax_rate', 'tax_amount', 'total_price', 'hsn_code']
  },
  {
    name: 'order_status_history',
    purpose: 'Status trail of the store order.',
    hard: ['order_id', 'status', 'comment'],
    rules: [{ column: 'status', values: ORDER_STATUSES, note: 'Must accept every orders.status value.' }]
  },
  {
    name: 'logistics_shipments',
    optional: true,
    purpose: 'Courier state → ONDC fulfilment state and tracking (admin order detail needs it).',
    hard: ['order_id'],
    soft: ['waybill', 'status_bucket', 'last_status', 'payment_mode', 'pickup_name']
  },
  {
    name: 'logistics_pickups',
    optional: true,
    purpose: 'Pickup info on the admin ONDC order-detail screen.',
    hard: ['order_ids', 'created_at'],
    soft: ['id', 'delhivery_ref', 'pickup_date', 'pickup_time', 'status']
  },
  {
    name: 'shipment_events',
    optional: true,
    purpose: 'Tracking timeline on the admin ONDC order-detail screen.',
    hard: ['order_id', 'event_time', 'id'],
    soft: ['status', 'location', 'instructions', 'created_at']
  }
];

/** Tables and columns the plugin's own migrations create. */
const PLUGIN_TABLES = ['ondc_transactions', 'ondc_messages', 'ondc_bap_controls', 'ondc_orders', 'ondc_issues', 'ondc_issue_actions', 'ondc_ratings', 'ondc_settlements', 'ondc_catalog_rejections', 'ondc_plugin_state', 'ondc_product_settings', 'ondc_order_links', 'ondc_plugin_providers', 'ondc_switch_usage'];
const PLUGIN_COLUMNS = [['products', 'ondc_enabled'], ['products', 'ondc_metadata']];

module.exports = { TABLES, PLUGIN_TABLES, PLUGIN_COLUMNS };
