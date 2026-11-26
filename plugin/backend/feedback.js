/**
 * Ratings and settlement reconciliation — on_rating and on_recon.
 *
 * The two endpoints that close the loop after delivery. Neither changes an order;
 * both record what the other side said so a human can act on it.
 *
 * on_rating records the score and offers a feedback form. It never argues with a
 * rating — a one-star is a fact about what the buyer thought, and the only useful
 * response is to capture it.
 *
 * on_recon answers "do you agree you are owed this?" for each order the collector
 * lists. Agreement is computed from OUR settlement record, never taken from the
 * request: a reconciliation that echoed the counterparty's figure back would agree
 * to whatever it was sent, which is the opposite of reconciling.
 */
const { settings } = require('./config');
const { nowIso } = require('./context');
const orderRepo = require('./orderRepo');
const { query, one, rupees } = require('./db');

// Categories ONDC allows a buyer to rate.
const RATING_CATEGORIES = ['Order', 'Fulfillment', 'Provider', 'Item', 'Agent'];

const ERR_INVALID_RATING = '30000';
const ERR_ORDER_NOT_FOUND = '30007';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Money arrives as a rupee STRING. Converted by exact decimal arithmetic, never
 * float — 2191.00 * 100 in floating point is 219099.99999999997 and the comparison
 * then fails. Truncates sub-paise digits, as the Python node's int(Decimal * 100) did.
 */
const rupeesToPaise = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (m && (m[2] || m[3])) {
    const whole = parseInt(m[2] || '0', 10);
    const frac = parseInt(((m[3] || '') + '00').slice(0, 2), 10);
    const paise = whole * 100 + frac;
    return m[1] === '-' ? -paise : paise;
  }
  // Exponent forms ("2.191e3") are rare but valid decimals.
  const n = Number(text);
  if (text && Number.isFinite(n)) return Math.trunc(Number((n * 100).toFixed(6)));
  return null;
};

/**
 * Record a buyer's rating and acknowledge it.
 *
 * One row per (category, subject): a buyer who re-rates the same order replaces
 * their score rather than stacking a second one, because the network treats the
 * latest as the current value and two rows would make our own average wrong.
 */
async function buildOnRating(message, inbound) {
  const msg = message || {};
  const context = inbound || {};
  const category = String(msg.rating_category || '').trim();
  const subjectId = String(msg.id || '').trim();
  const { value } = msg;

  if (category && !RATING_CATEGORIES.includes(category)) {
    return {
      message: {},
      error: { type: 'DOMAIN-ERROR', code: ERR_INVALID_RATING, message: `Unsupported rating category: ${category}` },
    };
  }
  if (!subjectId) {
    return {
      message: {},
      error: { type: 'DOMAIN-ERROR', code: ERR_INVALID_RATING, message: 'The rating is missing the id of what it rates' },
    };
  }

  const ratingCategory = category || 'Order';
  try {
    const ts = nowIso();
    const storedValue = value !== null && value !== undefined ? String(value) : null;
    const feedback = isObj(msg.feedback_form) ? (msg.feedback_form.feedback ?? null) : null;
    const row = await one(
      'SELECT id FROM ondcp_ratings WHERE rating_category = ? AND subject_id = ? ORDER BY id LIMIT 1',
      [ratingCategory, subjectId],
    );
    if (row) {
      await query(
        `UPDATE ondcp_ratings SET value = ?, feedback = ?, transaction_id = ?, bap_id = ?, updated_at = ?
         WHERE id = ?`,
        [storedValue, feedback, context.transaction_id || null, context.bap_id || null, ts, row.id],
      );
    } else {
      await query(
        `INSERT INTO ondcp_ratings
           (rating_category, subject_id, value, feedback, transaction_id, bap_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [ratingCategory, subjectId, storedValue, feedback, context.transaction_id || null, context.bap_id || null, ts, ts],
      );
    }
    console.log(`[ondc.rating] ${ratingCategory} ${subjectId} rated ${value}`);
  } catch (err) {
    // A rating we failed to store is still a rating the buyer gave. Refusing the
    // whole exchange over our own write failure helps nobody.
    console.error(`[ondc.rating] could not record the rating: ${err.message}`);
  }

  // A feedback form is optional in ONDC. Offering one with required=false lets the
  // buyer add detail without the network expecting a follow-up we do not serve.
  return {
    message: {
      feedback_form: {
        form: {
          url: `${String(settings.BPP_BASE_URI || '').replace(/\/+$/, '')}/feedback`,
          mime_type: 'text/html',
        },
        required: false,
      },
    },
    error: null,
  };
}

/**
 * Keep what was claimed beside what we hold, so a disagreement is auditable.
 * Never throws: failing to log a reconciliation must not stop us answering it.
 */
const recordRecon = async (order, claimed, accord, difference) => {
  try {
    const ts = nowIso();
    const note = accord ? null : `Difference of ${(difference / 100).toFixed(2)}`;
    const row = await one('SELECT id FROM ondcp_settlements WHERE order_id = ? ORDER BY id LIMIT 1', [order.order_id]);
    if (row) {
      await query(
        `UPDATE ondcp_settlements SET counterparty_id = ?, claimed_paise = ?, recon_accord = ?, recon_note = ?, recon_at = ?
         WHERE id = ?`,
        [order.bap_id || null, claimed, accord ? 1 : 0, note, ts, row.id],
      );
    } else {
      await query(
        `INSERT INTO ondcp_settlements
           (order_id, transaction_id, amount_paise, currency, status, counterparty_id, claimed_paise,
            recon_accord, recon_note, recon_at, created_at)
         VALUES (?, ?, ?, 'INR', 'PENDING', ?, ?, ?, ?, ?, ?)`,
        [order.order_id, order.transaction_id || null, Number(order.total_paise || 0), order.bap_id || null,
          claimed, accord ? 1 : 0, note, ts, ts],
      );
    }
  } catch (err) {
    console.error(`[ondc.recon] could not record the reconciliation: ${err.message}`);
  }
};

/**
 * Agree or disagree with each order's settlement figure.
 *
 * Agreement is computed from OUR record. Echoing the counterparty's number back
 * would agree to whatever we were sent, which is the opposite of reconciling —
 * and this is the message that decides what we are actually paid.
 */
async function buildOnRecon(message, _inbound) {
  const ordersIn = (message || {}).orders;
  if (!Array.isArray(ordersIn) || !ordersIn.length) {
    return {
      message: {},
      error: { type: 'DOMAIN-ERROR', code: ERR_INVALID_RATING, message: 'No orders were sent for reconciliation' },
    };
  }

  const answered = [];
  for (const entry of ordersIn) {
    if (!isObj(entry)) continue;
    const orderId = String(entry.id || '').trim();
    const claimed = rupeesToPaise((entry.amount || {}).value);

    let order = null;
    if (orderId) {
      try {
        order = await orderRepo.findOrder(orderId);
      } catch (err) {
        console.error(`[ondc.recon] could not read order ${orderId}: ${err.message}`);
        order = null;
      }
    }
    if (!order) {
      // We cannot agree about an order we have no record of.
      const theirs = entry.amount || { currency: 'INR', value: '0.00' };
      answered.push({
        id: orderId,
        amount: theirs,
        recon_accord: false,
        diff_amount: theirs,
        message: 'No such order on this node',
      });
      continue;
    }

    const ours = Number(order.total_paise || 0);
    const accord = claimed !== null && claimed === ours;
    const difference = claimed === null ? 0 : claimed - ours;

    await recordRecon(order, claimed, accord, difference);

    const answer = {
      id: orderId,
      amount: { currency: 'INR', value: rupees(ours) },
      recon_accord: accord,
      diff_amount: { currency: 'INR', value: rupees(Math.abs(difference)) },
    };
    if (!accord) answer.message = `Our record is ${rupees(ours)}, not ${rupees(claimed || 0)}`;
    answered.push(answer);
  }

  return { message: { orders: answered }, error: null };
}

module.exports = {
  RATING_CATEGORIES,
  ERR_INVALID_RATING,
  ERR_ORDER_NOT_FOUND,
  buildOnRating,
  buildOnRecon,
};
