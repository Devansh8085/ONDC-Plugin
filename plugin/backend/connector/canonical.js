/**
 * The canonical model: the one shape every connector hands the ONDC builders, whatever the
 * website's own schema looks like. It is the native (Chaapakhana) row shape, so the native
 * connector is a straight read and the mapping connector converts into it.
 *
 * @typedef {Object} Product      products row: id, title, slug, description, category_id, base_price,
 *                                compare_at_price, hsn_code, tax_rate_percent, is_published,
 *                                ondc_enabled, ondc_domain, ondc_metadata, return_window_days …
 * @typedef {Object} Variant      product_variants row: id, product_id, sku, variant_name,
 *                                final_price, is_active, + stock, stock_updated_at
 * @typedef {Object} Order        orders row: id, order_number, channel, channel_order_id, status,
 *                                payment_status, totals, customer_*, *_address_json, tracking_number …
 * @typedef {Object} OrderLine    { variant, quantity, unitPaise, linePaise, taxPaise, taxRate }
 * @typedef {Object} Shipment     logistics_shipments row: order_id, waybill, status …
 *
 * Order statuses are the store's own: pending confirmed processing_at_workshop packed shipped
 * out_for_delivery delivered cancelled returned. A mapping translates its site's statuses to these.
 */

/** "<sku>_2" is a pack of two of <sku>. */
const PACK_SUFFIX = '_2';

/** Every sku an item id may stand for: itself, and the single sku behind a pack id. */
const candidateSkus = (itemIds) => {
  const out = new Set();
  for (const raw of itemIds) {
    const id = String(raw);
    out.add(id);
    if (id.endsWith(PACK_SUFFIX)) out.add(id.slice(0, -PACK_SUFFIX.length));
  }
  return [...out];
};

/** { variant, multiplier } for an item id against rows keyed by sku, or null. */
const resolveItem = (bySku, rawId) => {
  const id = String(rawId);
  if (bySku.has(id)) return { variant: bySku.get(id), multiplier: 1 };
  if (id.endsWith(PACK_SUFFIX) && bySku.has(id.slice(0, -PACK_SUFFIX.length))) {
    return { variant: bySku.get(id.slice(0, -PACK_SUFFIX.length)), multiplier: 2 };
  }
  return null;
};

/** The product id an older item id ("<id>", "prod_<id>", "<id>_x") points at, or null. */
const legacyProductId = (rawId) => {
  const id = String(rawId || '');
  const ref = id.startsWith('prod_') ? id.slice(5) : id;
  const base = ref.split('_')[0];
  return /^\d+$/.test(base) ? Number(base) : null;
};

module.exports = { PACK_SUFFIX, candidateSkus, resolveItem, legacyProductId };
