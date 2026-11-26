/**
 * Native connector — the website's tables read and written directly, for sites built on the
 * fixed native schema (products / product_variants / inventory_stock / orders …, see
 * install/schemaSpec.js). This is the SQL the plugin always ran, moved here unchanged so every
 * host-table access goes through one module.
 *
 * Every operation returns rows in the CANONICAL shape (canonical.js): for this connector the
 * site's own column names, which is what the ONDC builders read. A mapping connector produces
 * the same shape from any other schema.
 */
const { pool, query, one, all, json } = require('../db');

/* ───────────────────────── catalogue ───────────────────────── */

/**
 * The ONDC candidate pool, as SQL conditions on `products p`. Shared by the admin console and
 * on_search so the two never disagree about what is on the network. `ondc_enabled` is
 * deliberately NOT here: the console must still be able to SHOW a product switched off.
 */
const storefrontEligibleConditions = () => ['p.is_published = 1'];

/**
 * Raw catalogue rows: { products, variants, images }.
 *   products  p.* + category_name, category_slug, category_ondc_code
 *   variants  v.* + stock (summed over active warehouses), stock_updated_at
 *   images    { product_id, image_url } primary first
 */
const listCatalog = async ({ domain = null, includeDisabled = false } = {}) => {
  const where = [...storefrontEligibleConditions()];
  const params = [];
  if (!includeDisabled) where.push('p.ondc_enabled = 1');
  if (domain) {
    where.push('p.ondc_domain = ?');
    params.push(domain);
  }
  const products = await all(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug, c.ondc_category_code AS category_ondc_code
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE ${where.join(' AND ')}
      ORDER BY p.title, p.id`,
    params,
  );
  if (!products.length) return { products, variants: [], images: [] };
  const ids = products.map((p) => p.id);

  const variants = await all(
    `SELECT v.*,
            COALESCE(SUM(CASE WHEN w.id IS NULL OR w.is_active = 1 THEN s.quantity_available ELSE 0 END), 0) AS stock,
            MAX(s.updated_at) AS stock_updated_at
       FROM product_variants v
       LEFT JOIN inventory_stock s ON s.variant_id = v.id
       LEFT JOIN warehouses w ON w.id = s.warehouse_id
      WHERE v.product_id IN (?)
      GROUP BY v.id
      ORDER BY v.product_id, v.id`,
    [ids],
  );
  const images = await all(
    `SELECT product_id, image_url FROM product_images
      WHERE product_id IN (?)
      ORDER BY product_id, is_primary DESC, sort_order, id`,
    [ids],
  );
  return { products, variants, images };
};

/**
 * Sellable variants for a quote, by sku: published, ondc_enabled, active, with stock.
 * Rows: variant_id, sku, variant_name, product_id, final_price, title, hsn_code,
 * tax_rate_percent, base_price, compare_at_price, stock.
 */
const quoteVariants = async (skus) => {
  if (!skus.length) return [];
  // Same eligibility and stock arithmetic as listCatalog: stock in an inactive warehouse is
  // not stock we can ship.
  return all(
    `SELECT v.id AS variant_id, v.sku, v.variant_name, v.product_id, v.final_price,
            p.title, p.hsn_code, p.tax_rate_percent, p.base_price, p.compare_at_price,
            (SELECT COALESCE(SUM(CASE WHEN w.id IS NULL OR w.is_active = 1 THEN s.quantity_available ELSE 0 END), 0)
               FROM inventory_stock s LEFT JOIN warehouses w ON w.id = s.warehouse_id
              WHERE s.variant_id = v.id) AS stock
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
      WHERE v.sku IN (?) AND v.is_active = 1 AND p.ondc_enabled = 1
        AND ${storefrontEligibleConditions().join(' AND ')}`,
    [skus],
  );
};

/* ───────────────────────── orders ───────────────────────── */

/**
 * Create the store order for a confirmed ONDC order, with its lines, status history and stock
 * decrement, in ONE transaction. Idempotent on (channel, channelOrderId): a retried /confirm
 * finds the existing order and returns it. A named lock serialises two retries arriving together.
 *
 * input:
 *   channel, channelOrderId, paymentGateway, paymentStatus ('paid'|'unpaid')
 *   candidateSkus           skus to resolve (the plugin's item-id rules decide which)
 *   buildLines(bySku)       → [{ variant, quantity, unitPaise, linePaise, taxPaise, taxRate }]
 *   totals                  { subtotalPaise, taxPaise, shippingPaise, discountPaise, totalPaise }
 *   customer                { name, email, phone }
 *   shippingAddress, billingAddress   address objects (stored as JSON)
 *   saleNote(orderNumber), historyComment   free text for the ledger and history
 * resolves { localOrderId, orderNumber, created }
 */
const createOrder = async (input) => {
  const lockName = `ondc_confirm:${input.channelOrderId}`.slice(0, 64);
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [[lockRow]] = await conn.query('SELECT GET_LOCK(?, 10) AS got', [lockName]);
    locked = Boolean(lockRow && Number(lockRow.got) === 1);
    if (!locked) throw new Error(`could not take lock ${lockName}`);

    await conn.beginTransaction();
    try {
      const [[existing]] = await conn.query(
        'SELECT id FROM orders WHERE channel = ? AND channel_order_id = ? LIMIT 1 FOR UPDATE',
        [input.channel, input.channelOrderId],
      );
      if (existing) {
        await conn.commit();
        return { localOrderId: existing.id, orderNumber: null, created: false };
      }

      // Not gated on is_active: the order is already placed.
      const [variantRows] = input.candidateSkus.length ? await conn.query(
        `SELECT v.id AS variant_id, v.sku, v.variant_name, v.product_id, p.title, p.hsn_code, p.tax_rate_percent
           FROM product_variants v JOIN products p ON p.id = v.product_id
          WHERE v.sku IN (?)`,
        [input.candidateSkus],
      ) : [[]];
      const lines = input.buildLines(new Map(variantRows.map((r) => [String(r.sku), r])));
      const t = input.totals;
      const money = (paise) => (paise / 100).toFixed(2);
      const clip = (value, max) => String(value ?? '').slice(0, max);

      // order_number is UNIQUE; a collision on the random part is retried.
      let localId = null;
      let orderNumber = null;
      for (let attempt = 0; attempt < 5 && !localId; attempt += 1) {
        orderNumber = `ONDC-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
        try {
          const [result] = await conn.query(
            `INSERT INTO orders (
               order_number, user_id, channel, channel_order_id, subtotal_amount, tax_amount,
               shipping_fee, discount_amount, total_amount, currency, status, payment_status,
               payment_gateway, customer_name, customer_email, customer_phone,
               shipping_address_json, billing_address_json
             ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 'INR', 'confirmed', ?, ?, ?, ?, ?, ?, ?)`,
            [
              orderNumber, input.channel, input.channelOrderId,
              money(t.subtotalPaise), money(t.taxPaise), money(t.shippingPaise), money(t.discountPaise), money(t.totalPaise),
              input.paymentStatus, input.paymentGateway,
              clip(input.customer.name, 150), clip(input.customer.email, 191), clip(input.customer.phone, 20),
              JSON.stringify(input.shippingAddress), JSON.stringify(input.billingAddress),
            ],
          );
          localId = result.insertId;
        } catch (err) {
          if (err.code !== 'ER_DUP_ENTRY' || attempt === 4) throw err;
        }
      }

      for (const line of lines) {
        const v = line.variant;
        await conn.query(
          `INSERT INTO order_items (
             order_id, product_id, variant_id, product_title, variant_name,
             sku, unit_price, quantity, tax_rate, tax_amount, total_price, hsn_code
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            localId, v.product_id, v.variant_id, clip(v.title || v.sku, 255), clip(v.variant_name || '', 150),
            v.sku, money(line.unitPaise), line.quantity, line.taxRate,
            money(line.taxPaise), money(line.linePaise + line.taxPaise),
            v.hsn_code || '5208',
          ],
        );

        // Take the stock from the primary warehouse row that can cover the line, else whichever holds the most.
        const [[stock]] = await conn.query(
          `SELECT s.warehouse_id, s.quantity_on_hand, s.quantity_available
             FROM inventory_stock s JOIN warehouses w ON w.id = s.warehouse_id
            WHERE s.variant_id = ?
            ORDER BY (s.quantity_available >= ?) DESC, w.is_primary DESC, s.quantity_available DESC
            LIMIT 1 FOR UPDATE`,
          [v.variant_id, line.quantity],
        );
        if (!stock) {
          console.warn(`[ondc.order] ${input.channelOrderId}: variant ${v.sku} has no inventory row; stock not decremented`);
          continue;
        }
        if (Number(stock.quantity_available) < line.quantity) {
          console.warn(`[ondc.order] ${input.channelOrderId}: ${v.sku} oversold (available ${stock.quantity_available}, sold ${line.quantity})`);
        }
        await conn.query(
          'UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand - ? WHERE warehouse_id = ? AND variant_id = ?',
          [line.quantity, stock.warehouse_id, v.variant_id],
        );
        // reference_order_id is the local order_number, as for D2C, so the admin cancel/restock path finds these rows.
        await conn.query(
          `INSERT INTO inventory_transactions (
             warehouse_id, variant_id, transaction_type, quantity_delta, balance_after, reference_order_id, notes
           ) VALUES (?, ?, 'ondc_sale', ?, ?, ?, ?)`,
          [stock.warehouse_id, v.variant_id, -line.quantity, Number(stock.quantity_on_hand) - line.quantity, orderNumber, input.saleNote(orderNumber)],
        );
      }

      await conn.query(
        'INSERT INTO order_status_history (order_id, status, comment) VALUES (?, ?, ?)',
        [localId, 'confirmed', input.historyComment],
      );

      await conn.commit();
      return { localOrderId: localId, orderNumber, created: true };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    }
  } finally {
    if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    conn.release();
  }
};

/** The store's own order row (all columns), or null. */
const getOrder = (localOrderId) => one('SELECT * FROM orders WHERE id = ?', [localOrderId]);

/** { id, channel, status } of a store order, or null. */
const getOrderBrief = (localOrderId) => one('SELECT id, channel, status FROM orders WHERE id = ?', [localOrderId]);

const setOrderStatus = (localOrderId, status) => query('UPDATE orders SET status = ? WHERE id = ?', [status, localOrderId]);

const addStatusHistory = (localOrderId, status, comment) => query(
  'INSERT INTO order_status_history (order_id, status, comment) VALUES (?, ?, ?)',
  [localOrderId, status, String(comment).slice(0, 1000)],
);

/**
 * Put back the stock a sale took: reverses each sale ledger row written for the order (same
 * warehouse + variant + quantity). Idempotent on a 'return_restock' row for the same reference —
 * the same guard the site's own restock uses, so the two never restock twice.
 */
const restockOrder = async (local, ondcOrderId) => {
  const refs = [local.order_number, ondcOrderId, local.channel_order_id].filter(Boolean);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[done]] = await conn.query(
      "SELECT id FROM inventory_transactions WHERE reference_order_id IN (?) AND transaction_type = 'return_restock' LIMIT 1 FOR UPDATE",
      [refs],
    );
    const [sales] = done ? [[]] : await conn.query(
      `SELECT warehouse_id, variant_id, -quantity_delta AS qty FROM inventory_transactions
       WHERE reference_order_id IN (?) AND transaction_type IN ('ondc_sale', 'd2c_sale')`,
      [refs],
    );
    for (const s of sales) {
      if (!(Number(s.qty) > 0)) continue;
      await conn.query('UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand + ? WHERE warehouse_id = ? AND variant_id = ?',
        [s.qty, s.warehouse_id, s.variant_id]);
      const [[row]] = await conn.query('SELECT quantity_on_hand FROM inventory_stock WHERE warehouse_id = ? AND variant_id = ?',
        [s.warehouse_id, s.variant_id]);
      await conn.query(
        `INSERT INTO inventory_transactions (warehouse_id, variant_id, transaction_type, quantity_delta, balance_after, reference_order_id, notes)
         VALUES (?, ?, 'return_restock', ?, ?, ?, ?)`,
        [s.warehouse_id, s.variant_id, s.qty, row ? row.quantity_on_hand : 0, local.order_number,
          `ONDC order ${ondcOrderId} cancelled — stock restored`],
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

/* ───────────────────────── shipping ───────────────────────── */

/** The courier record of a store order (all columns), or null. */
const getShipment = (localOrderId) => one('SELECT * FROM logistics_shipments WHERE order_id = ?', [localOrderId]);

/** The latest pickup request carrying this order. order_ids is a JSON list, matched here. */
const getPickup = async (localOrderId) => {
  const rows = await all('SELECT * FROM logistics_pickups WHERE order_ids IS NOT NULL ORDER BY created_at DESC LIMIT 500');
  return rows.find((row) => (json(row.order_ids, []) || []).map(Number).includes(Number(localOrderId))) || null;
};

/** Courier scan events of a store order, oldest first (raw rows). */
const getShipmentEvents = (localOrderId) => all('SELECT * FROM shipment_events WHERE order_id = ? ORDER BY event_time, id', [localOrderId]);

/* ───────────────────────── products by id / sku ───────────────────────── */

/** p.* of the product behind one variant sku, or null. */
const productBySku = (sku) => one(
  'SELECT p.* FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.sku = ? LIMIT 1', [sku],
);

/** p.* by product id, or null. */
const productById = (id) => one('SELECT * FROM products WHERE id = ?', [id]);

/** [v.sku, v.variant_name, variant_id, p.*] for these skus. */
const variantProductsBySku = (skus) => all(
  `SELECT v.sku, v.variant_name, v.id AS variant_id, p.* FROM product_variants v
   JOIN products p ON p.id = v.product_id WHERE v.sku IN (?)`, [skus],
);

/** p.* for these product ids. */
const productsByIds = (ids) => all('SELECT * FROM products WHERE id IN (?)', [ids]);

/** { product_id, image_url, is_primary } for these products, primary first. */
const productImages = (productIds) => all(
  'SELECT product_id, image_url, is_primary FROM product_images WHERE product_id IN (?) ORDER BY is_primary DESC, sort_order, id',
  [productIds],
);

/** { id, parent_id, name } for these category ids. */
const categoriesByIds = (ids) => all('SELECT id, parent_id, name FROM categories WHERE id IN (?)', [ids]);

/** The variant behind an item id with its product title, prices and cover image (not gated on listing). */
const variantSummaryBySku = (sku) => one(
  `SELECT v.id AS variant_id, v.final_price, p.id AS product_id, p.title, p.base_price,
          (SELECT i.image_url FROM product_images i WHERE i.product_id = p.id
            ORDER BY i.is_primary DESC, i.sort_order, i.id LIMIT 1) AS image_url
     FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.sku = ? LIMIT 1`,
  [sku],
);

/* ───────────────────────── ONDC switch per product ───────────────────────── */

/** { id, ondc_domain } of a product, or null. */
const productDomain = (id) => one('SELECT id, ondc_domain FROM products WHERE id = ?', [id]);

/**
 * Merge ONDC attribute overrides into a product's ondc_metadata (the plugin's own column):
 * keys in `patch` are set, everything already saved is kept. Used by MetaConsole AI fixes.
 */
const setProductOndcMetadata = async (id, patch) => {
  const row = await one('SELECT ondc_metadata FROM products WHERE id = ?', [id]);
  if (!row) return false;
  const current = json(row.ondc_metadata, {}) || {};
  await query('UPDATE products SET ondc_metadata = ? WHERE id = ?', [JSON.stringify({ ...(typeof current === 'object' ? current : {}), ...patch }), id]);
  return true;
};

const setProductOndcEnabled = (id, enabled) => query('UPDATE products SET ondc_enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);

/** Resolves the number of matched products. */
const setProductsOndcEnabled = async (ids, enabled, domains) => {
  const [result] = await query(
    'UPDATE products SET ondc_enabled = ? WHERE id IN (?) AND (ondc_domain IS NULL OR ondc_domain IN (?))',
    [enabled ? 1 : 0, ids, domains],
  );
  return Number(result.affectedRows || 0);
};

module.exports = {
  name: 'native',
  storefrontEligibleConditions,
  listCatalog,
  quoteVariants,
  createOrder,
  getOrder,
  getOrderBrief,
  setOrderStatus,
  addStatusHistory,
  restockOrder,
  getShipment,
  getPickup,
  getShipmentEvents,
  productBySku,
  productById,
  variantProductsBySku,
  productsByIds,
  productImages,
  categoriesByIds,
  variantSummaryBySku,
  productDomain,
  setProductOndcEnabled,
  setProductOndcMetadata,
  setProductsOndcEnabled,
};
