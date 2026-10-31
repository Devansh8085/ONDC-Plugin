# ONDC port contract (MP Heritage Python → Chaapakhana Node)

Source: `C:\Users\Meta Kalasathi\Devansh-All-Projects\mp-heritage-Devansh\backend\app\ondc\*.py`
and `...\backend\app\routers\ondc.py` / `ondc_protocol.py`.
Target: `C:\Users\Meta Kalasathi\Devansh-All-Projects\Chaapakhana-Devansh\backend\src\ondc\`.

Chaapakhana backend: Express 4, CommonJS (`require`), plain JS, MySQL via `mysql2/promise`,
raw SQL, no ORM. Node >= 18. Use `axios` for HTTP. No new npm dependencies.

## Already written (read them, do not rewrite)
- `config.js` — `settings` (same names as Python `settings.*`), `isProduction()`,
  `placeholdersActive()`, `defaultDomain()`. NOTE: `settings.ONDC_DOMAINS` is an ARRAY
  (Chaapakhana sells RET12 fashion AND RET16 home decor) instead of Python's single
  `ONDC_DOMAIN`. Use the inbound `context.domain`, or `defaultDomain()` when there is none.
- `signing.js`, `registry.js` — Ed25519/BLAKE-512.
- `context.js` — `nowIso, catalogIso, buildContext, unsolicitedContext, ack, nack, validateContext`.
- `db.js` — `pool, json(value, fallback), toJson, now(), toPaise(rupees), rupees(paise), query, one, all`.
  ALWAYS read JSON columns through `json()` (MariaDB returns JSON as a string).
- `observability.js` — `push(action, payload, {isResponse})`, `describe()`.
- `transport.js` — `record, recordOutbound, parseBuyerReply, postCallback(bapUri, action, payload, extraHeaders)
  -> {status, verdict, error}, sendBuiltCallback, spawn(fn, delayMs), cacheQuote, inheritQuote, isBlocked`.
- `orderRepo.js` — ondc_orders as plain objects: `findOrder, findOrderByLocalId, findOrderByTransaction,
  listOrders, saveOrder(order)`. JSON columns are parsed already. Mutate fields then `saveOrder`.
- `protocolRoutes.js` — the Beckn router; shows exactly how builders are called.
- `migrations/001_ondc_network.sql` — ALL ONDC tables (same columns as the Python models).

## Conventions
- Python `snake_case` function → JS `camelCase` with the SAME name otherwise
  (`build_on_select` → `buildOnSelect`, `push_status_for_order_id` → `pushStatusForOrderId`).
  Private helpers (`_foo`) may be named freely and not exported.
- Drop the `db: Session` parameter. Every function touching the DB is `async`.
- Python `tuple[message, error]` returns → JS `{ message, error }` objects.
- Builders called by the protocol router have signature `(orderOrMessage, inbound)` and resolve
  to `{ message, error }`.
- SQLAlchemy model objects → plain row objects. `ondc_orders` via `orderRepo`. Other ONDC tables via
  raw SQL with `db.js` helpers.
- Timestamps in ONDC tables: ISO strings (`db.now()` / `ctx.nowIso()`). Money in ONDC tables: paise INT.
  Money on the wire: rupee strings with 2 decimals (`db.rupees(paise)`).
- Keep the Python module docstrings' substance as concise JSDoc/comments — the "why" comments are
  load-bearing protocol knowledge. Match comment density of the foundation files.
- Never send unsigned callbacks, never fabricate quotes/prices, keep every fail-closed behaviour.

## Chaapakhana schema (differs from MP Heritage — adapt queries)
- `products`: id, category_id, title, slug, hsn_code, short_description, description, base_price DECIMAL(rupees),
  compare_at_price, tax_rate_percent, fabric, fabric_care, craft_technique, origin_region, gender, material,
  ondc_domain ENUM('ONDC:RET16','ONDC:RET12'), ondc_category (nullable), ondc_enabled TINYINT, ondc_metadata JSON,
  country_of_origin, manufacturer_name/address, packer_name/address, manufacturing_date, is_returnable,
  return_window_days, is_cancellable, cod_available, time_to_ship_hours, time_to_ship, time_unit,
  product_weight/length/width/height, package_weight/length/width/height, is_published, care_instructions,
  updated_at, created_at.
- `product_variants`: id, product_id, sku UNIQUE, variant_name, size, color_name, color_hex, final_price DECIMAL(rupees),
  weight_in_grams, dimensions_cm, is_active, updated_at.
  **The ONDC item is the VARIANT** (item id = `sku`); a product with several variants publishes them as
  ONDC variant groups (parent_item_id = product id, tags attr color/size) the way MP Heritage handles variants.
- `product_images`: product_id, image_url (may be relative `/uploads/...` → prefix `settings.ONDC_PUBLIC_ASSET_BASE`),
  is_primary, sort_order.
- `inventory_stock`: warehouse_id, variant_id, quantity_on_hand, quantity_reserved, quantity_available (generated).
  `warehouses` (is_primary). `inventory_transactions` (transaction_type 'ondc_sale' | 'return_restock', ...).
- `categories`: id, name, ondc_domain, ondc_category_code.
- `orders`: id, order_number UNIQUE, channel ('ondc_isn'), channel_order_id (= ONDC order id), subtotal_amount,
  tax_amount, shipping_fee, discount_amount, total_amount (rupees), status ENUM('pending','confirmed',
  'processing_at_workshop','packed','shipped','out_for_delivery','delivered','cancelled','returned'),
  payment_status ENUM('unpaid','authorized','paid','refunded','failed'), payment_gateway ('ondc_bap_collected'),
  customer_name, customer_email (NOT NULL), customer_phone, shipping_address_json, billing_address_json (NOT NULL),
  tracking_number, tracking_url, logistics_carrier, delhivery_status, shipped_at, delivered_at.
- `order_items`: order_id, product_id, variant_id, product_title, variant_name, sku, unit_price, quantity,
  tax_rate, tax_amount, total_price, hsn_code.
- `order_status_history`: order_id, status, comment.
- `logistics_shipments` (order_id PK, waybill, status_bucket, last_status, ...), `shipment_events`.
- `order_returns` (D2C returns) — ONDC returns live in `ondc_orders.amendments` like MP Heritage.
- Delhivery service: `backend/src/services/delhivery.js`, `backend/src/services/logistics.js`.
