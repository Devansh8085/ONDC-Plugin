/**
 * ondcp_orders as plain objects.
 *
 * The Python node passed SQLAlchemy rows around and mutated them in place. Here an
 * order is a plain object with its JSON columns already parsed; change fields on
 * it and call saveOrder() to write them back.
 */
const { query, one, all, json, toJson, now } = require('./db');

const JSON_COLUMNS = ['shipping_address', 'items', 'quote', 'payment', 'billing', 'context', 'amendments'];
const MUTABLE_COLUMNS = [
  'transaction_id', 'local_order_id', 'provider_id', 'bap_id', 'state', 'fulfillment_state', 'total_paise', 'currency',
  'payment_status', 'buyer_name', 'buyer_phone', 'buyer_email', 'shipping_address', 'items', 'quote',
  'payment', 'billing', 'fulfillment_id', 'cancellation_reason_id', 'cancellation_reason', 'bap_uri',
  'context', 'pushed_state', 'delivered_at', 'picked_up_at', 'amendments',
];

const hydrate = (row) => {
  if (!row) return null;
  const order = { ...row };
  for (const col of JSON_COLUMNS) order[col] = json(row[col], null);
  order.total_paise = Number(row.total_paise || 0);
  return order;
};

const findOrder = async (orderId) =>
  hydrate(await one('SELECT * FROM ondcp_orders WHERE order_id = ?', [String(orderId || '')]));

const findOrderByLocalId = async (localOrderId) =>
  hydrate(await one('SELECT * FROM ondcp_orders WHERE local_order_id = ? ORDER BY created_at DESC LIMIT 1', [localOrderId]));

const findOrderByTransaction = async (transactionId) =>
  hydrate(await one('SELECT * FROM ondcp_orders WHERE transaction_id = ? ORDER BY created_at DESC LIMIT 1', [transactionId]));

const listOrders = async ({ limit = 200, offset = 0, state = null } = {}) => {
  const where = state ? 'WHERE state = ?' : '';
  const params = state ? [state, Number(limit), Number(offset)] : [Number(limit), Number(offset)];
  const rows = await all(`SELECT * FROM ondcp_orders ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, params);
  return rows.map(hydrate);
};

/** Insert or update every mutable column of an order object. Stamps updated_at. */
const saveOrder = async (order) => {
  const ts = now();
  order.updated_at = ts;
  if (!order.created_at) order.created_at = ts;
  const values = MUTABLE_COLUMNS.map((col) => (JSON_COLUMNS.includes(col) ? toJson(order[col]) : (order[col] ?? null)));
  const cols = ['order_id', ...MUTABLE_COLUMNS, 'created_at', 'updated_at'];
  const updates = [...MUTABLE_COLUMNS, 'updated_at'].map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
  await query(
    `INSERT INTO ondcp_orders (${cols.map((c) => `\`${c}\``).join(', ')})
     VALUES (${cols.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE ${updates}`,
    [order.order_id, ...values, order.created_at, order.updated_at],
  );
  return order;
};

module.exports = { JSON_COLUMNS, hydrate, findOrder, findOrderByLocalId, findOrderByTransaction, listOrders, saveOrder };
