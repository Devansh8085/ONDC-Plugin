/**
 * Mapping connector — any website schema, described in ondc.mapping.json, read and written without
 * changing the site's code or tables. Implements the same operations as native.js and returns the
 * same canonical rows (canonical.js), so the ONDC builders cannot tell the two apart.
 *
 * Shape of the mapping (see mapping.example.json for a full one):
 *
 *   products    { table, key, filter?, fields: { canonical: expr } }          required
 *   variants    { table?, key?, productKey?, filter?, fields, stock }          table omitted = each product is its own variant
 *     stock       { column: expr } | { table, key, variantKey, column, filter? } | { fixed: n }
 *   images      { table, productKey, url, primary?, orderBy? }                 or products.fields.image_url
 *   categories  { table, key, fields: { name, parent_id?, slug?, ondc_category_code? } }
 *   orders      { table, key, columns: { canonical: column }, fixed?, statusMap?, paymentStatusMap?, amountsIn? }
 *   orderLines  { table, orderKey, columns, fixed?, amountsIn? }
 *   statusHistory { table, orderKey, columns: { status, comment }, fixed? }
 *   shipments   { table, orderKey, fields }                                    read only
 *   defaults    { ondcEnabled: true, ondcDomain }
 *
 * Expressions are dsl.js; every identifier is checked against INFORMATION_SCHEMA before use and
 * every value is a ? parameter. The ONDC switch per product and the order links live in the
 * plugin's own tables (migrations/003), never on the site's.
 */
const { pool: defaultPool } = require('../db');
const { defaultDomain } = require('../config');
const { compile, where, ident, plainColumn, MappingError } = require('./dsl');

const CHANNEL = 'ondc_isn';

/** A site flag as 1/0: numbers, booleans and words like yes / active / enabled / live. */
const flag = (v) => {
  if (typeof v === 'number' || typeof v === 'boolean') return v ? 1 : 0;
  const t = String(v ?? '').trim().toLowerCase();
  if (/^(y|yes|true|on|active|enabled|live|published|available)$/.test(t)) return 1;
  return Number(t) > 0 ? 1 : 0;
};
const PRODUCT_DEFAULTS = {
  title: null, description: null, category_id: null, hsn_code: null, tax_rate_percent: null,
  base_price: null, compare_at_price: null, ondc_category: null, created_at: null, updated_at: null,
};

/** Every table:column of the current database: Map(table → Map(column → { type, extra, key, nullable, hasDefault })). */
const loadSchema = async (pool) => {
  const [rows] = await pool.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, DATA_TYPE AS type, EXTRA AS extra, COLUMN_KEY AS k,
            IS_NULLABLE AS n, COLUMN_DEFAULT AS d
       FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`,
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.t)) out.set(r.t, new Map());
    out.get(r.t).set(r.c, {
      type: r.type, extra: r.extra || '', key: r.k || '', nullable: r.n === 'YES', hasDefault: r.d !== null && r.d !== undefined,
    });
  }
  return out;
};

/** The variants entity with its defaults filled: no table means the product row is the variant. */
const variantsOf = (m) => {
  const v = m.variants || {};
  if (v.table) return { key: 'id', ...v };
  return { ...v, table: m.products.table, key: m.products.key, productKey: m.products.key, filter: v.filter || m.products.filter };
};

const create = (mapping, { pool = defaultPool } = {}) => {
  if (!mapping || !mapping.products || !mapping.products.table) throw new MappingError('the mapping has no products.table');
  const m = mapping;
  const defaults = m.defaults || {};
  const V = variantsOf(m);
  let schemaPromise = null;
  const schema = () => {
    if (!schemaPromise) schemaPromise = loadSchema(pool).catch((err) => { schemaPromise = null; throw err; });
    return schemaPromise;
  };
  const columnCheck = (s, table) => {
    if (!s.has(table)) throw new MappingError(`table "${table}" does not exist`);
    return (c) => s.get(table).has(c);
  };

  /* ---------- reading ---------- */

  /** SELECT for an entity: its key as __key, each field as its canonical name, plus extra columns. */
  const select = async (entity, { extra = [], conditions = [], orderBy = null, alias = 't' } = {}) => {
    const s = await schema();
    const has = columnCheck(s, entity.table);
    const cols = [`${alias}.${ident(entity.key)} AS __key`];
    const params = [];
    for (const x of extra) { cols.push(`${x.sql} AS ${ident(x.as)}`); params.push(...(x.params || [])); }
    for (const [name, expr] of Object.entries(entity.fields || {})) {
      const c = compile(expr, alias, has);
      cols.push(`${c.sql} AS ${ident(name)}`);
      params.push(...c.params);
    }
    const f = where(entity.filter, alias, has);
    const conds = [...f.sql];
    params.push(...f.params);
    for (const c of conditions) { conds.push(c.sql); params.push(...(c.params || [])); }
    const sql = `SELECT ${cols.join(', ')} FROM ${ident(entity.table)} ${alias}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''}${orderBy ? ` ORDER BY ${orderBy}` : ''}`;
    const [rows] = await pool.query(sql, params);
    return rows;
  };

  /** A field of an entity compiled for use in a condition. */
  const fieldSql = async (entity, name, alias = 't') => {
    const s = await schema();
    const expr = (entity.fields || {})[name];
    if (expr === undefined) throw new MappingError(`${entity.table}: field "${name}" is not mapped`);
    return compile(expr, alias, columnCheck(s, entity.table));
  };

  const settingsFor = async (keys) => {
    if (!keys.length) return new Map();
    const [rows] = await pool.query('SELECT * FROM ondc_product_settings WHERE product_key IN (?)', [keys.map(String)]);
    return new Map(rows.map((r) => [String(r.product_key), r]));
  };

  const productRows = async (conditions = [], orderBy = null) => {
    const raw = await select(m.products, { conditions, orderBy });
    const settings = await settingsFor(raw.map((r) => r.__key));
    const rows = raw.map(({ __key, ...rest }) => {
      const st = settings.get(String(__key)) || {};
      const enabled = st.ondc_enabled ?? (defaults.ondcEnabled === false ? 0 : 1);
      return {
        ...PRODUCT_DEFAULTS,
        ...rest,
        id: __key,
        is_published: 1,
        ondc_enabled: Number(enabled) ? 1 : 0,
        ondc_domain: st.ondc_domain || rest.ondc_domain || defaults.ondcDomain || defaultDomain(),
        ondc_metadata: st.ondc_metadata ?? rest.ondc_metadata ?? null,
      };
    });
    await attachCategories(rows);
    return rows;
  };

  const productsByKeys = async (ids) => {
    if (!ids.length) return [];
    return productRows([{ sql: `t.${ident(m.products.key)} IN (?)`, params: [ids] }]);
  };

  const categoriesByIds = async (ids) => {
    if (!m.categories || !ids.length) return [];
    const rows = await select(m.categories, { conditions: [{ sql: `t.${ident(m.categories.key)} IN (?)`, params: [ids] }] });
    return rows.map(({ __key, ...rest }) => ({ parent_id: null, slug: null, ondc_category_code: null, ...rest, id: __key }));
  };

  const attachCategories = async (products) => {
    const ids = [...new Set(products.map((p) => p.category_id).filter((x) => x !== null && x !== undefined))];
    const cats = new Map((await categoriesByIds(ids)).map((c) => [String(c.id), c]));
    for (const p of products) {
      const c = cats.get(String(p.category_id));
      if (p.category_name === undefined) p.category_name = c ? c.name : null;
      if (p.category_slug === undefined) p.category_slug = c ? c.slug : null;
      if (p.category_ondc_code === undefined) p.category_ondc_code = c ? c.ondc_category_code : null;
    }
  };

  /** The stock expression for alias `t` of the variants table, as an extra SELECT column. */
  const stockColumn = async () => {
    const st = V.stock || { fixed: 0 };
    const s = await schema();
    if ('fixed' in st) return { sql: '?', params: [Number(st.fixed) || 0], as: '__stock' };
    if (st.table) {
      const has = columnCheck(s, st.table);
      const col = compile(st.column, 's', has);
      const f = where(st.filter, 's', has);
      if (!has(st.variantKey)) throw new MappingError(`stock.variantKey "${st.variantKey}" does not exist`);
      return {
        sql: `(SELECT COALESCE(SUM(${col.sql}), 0) FROM ${ident(st.table)} s WHERE s.${ident(st.variantKey)} = t.${ident(V.key)}${f.sql.length ? ` AND ${f.sql.join(' AND ')}` : ''})`,
        params: [...col.params, ...f.params],
        as: '__stock',
      };
    }
    const c = compile(st.column, 't', columnCheck(s, V.table));
    return { sql: `COALESCE(${c.sql}, 0)`, params: c.params, as: '__stock' };
  };

  const variantRows = async (conditions, orderBy = null) => {
    const extra = [{ sql: `t.${ident(V.productKey)}`, as: '__product' }, await stockColumn()];
    const raw = await select(V, { extra, conditions, orderBy });
    return raw.map(({ __key, __product, __stock, ...rest }) => ({
      variant_name: null,
      final_price: null,
      ...rest,
      sku: rest.sku === undefined || rest.sku === null ? String(__key) : String(rest.sku),
      id: __key,
      product_id: __product,
      is_active: rest.is_active === undefined ? 1 : flag(rest.is_active),
      stock: Math.max(0, parseInt(__stock, 10) || 0),
      stock_updated_at: rest.stock_updated_at || null,
    }));
  };

  /** Variants whose sku is one of these (sku unmapped = the variant key is the sku). */
  const variantsBySku = async (skus) => {
    if (!skus.length) return [];
    const sku = (V.fields || {}).sku !== undefined ? await fieldSql(V, 'sku') : { sql: `t.${ident(V.key)}`, params: [] };
    return variantRows([{ sql: `${sku.sql} IN (?)`, params: [...sku.params, skus.map(String)] }]);
  };

  /** products.fields.image_url, one cover per product: the image source when no images table is mapped, else its fallback. */
  const coverRows = async (productIds) => {
    if (!productIds.length || (m.products.fields || {}).image_url === undefined) return [];
    const rows = await select({ ...m.products, fields: { image_url: m.products.fields.image_url } },
      { conditions: [{ sql: `t.${ident(m.products.key)} IN (?)`, params: [productIds] }] });
    return rows.filter((r) => r.image_url).map((r) => ({ product_id: r.__key, image_url: r.image_url, is_primary: 1 }));
  };

  const imagesFor = async (productIds) => {
    if (!productIds.length) return [];
    if (m.images && m.images.table) {
      const im = m.images;
      const s = await schema();
      const has = columnCheck(s, im.table);
      const url = compile(im.url, 'i', has);
      const primary = im.primary ? compile(im.primary, 'i', has) : { sql: '0', params: [] };
      const order = [primary.sql === '0' ? null : `${primary.sql} DESC`, im.orderBy ? `i.${ident(im.orderBy)}` : null].filter(Boolean);
      if (!has(im.productKey)) throw new MappingError(`images.productKey "${im.productKey}" does not exist`);
      const [rows] = await pool.query(
        `SELECT i.${ident(im.productKey)} AS product_id, ${url.sql} AS image_url, ${primary.sql} AS is_primary
           FROM ${ident(im.table)} i WHERE i.${ident(im.productKey)} IN (?)${order.length ? ` ORDER BY ${order.join(', ')}` : ''}`,
        // SELECT url, primary · WHERE ids · ORDER BY primary
        [...url.params, ...primary.params, productIds, ...(primary.sql === '0' ? [] : primary.params)],
      );
      const pictured = new Set(rows.map((r) => String(r.product_id)));
      return [...rows, ...await coverRows(productIds.filter((id) => !pictured.has(String(id))))];
    }
    return coverRows(productIds);
  };

  /* ---------- orders ---------- */

  const O = m.orders || null;
  const statusToSite = (s) => (O && O.statusMap && O.statusMap[s] !== undefined ? O.statusMap[s] : s);
  const statusFromSite = (v) => {
    const hit = O && O.statusMap && Object.entries(O.statusMap).find(([, site]) => String(site) === String(v));
    return hit ? hit[0] : v;
  };
  const paymentToSite = (s) => (O && O.paymentStatusMap && O.paymentStatusMap[s] !== undefined ? O.paymentStatusMap[s] : s);
  const amount = (entity, rupeesString) => (entity && entity.amountsIn === 'paise' ? Math.round(Number(rupeesString) * 100) : rupeesString);

  /** INSERT of canonical `values` through an entity's `columns` + `fixed`; only mapped fields are written. */
  const insertMapped = async (conn, entity, values, s) => {
    const has = columnCheck(s, entity.table);
    const cols = [];
    const params = [];
    for (const [canonicalName, expr] of Object.entries(entity.columns || {})) {
      if (!(canonicalName in values)) continue;
      const col = plainColumn(expr);
      if (!col || !has(col)) throw new MappingError(`${entity.table}.${canonicalName} must name a column of ${entity.table}`);
      cols.push(ident(col));
      params.push(values[canonicalName]);
    }
    for (const [col, value] of Object.entries(entity.fixed || {})) {
      if (!has(col)) throw new MappingError(`${entity.table}: fixed column "${col}" does not exist`);
      cols.push(ident(col));
      params.push(value);
    }
    const [result] = await conn.query(`INSERT INTO ${ident(entity.table)} (${cols.join(', ')}) VALUES (?)`, [params]);
    return result;
  };

  const createOrder = async (input) => {
    if (!O || !O.table) throw new MappingError('the mapping has no orders.table, so ONDC orders cannot be saved');
    const s = await schema();
    const lockName = `ondc_confirm:${input.channelOrderId}`.slice(0, 64);
    const conn = await pool.getConnection();
    let locked = false;
    const skipped = [];
    try {
      const [[lockRow]] = await conn.query('SELECT GET_LOCK(?, 10) AS got', [lockName]);
      locked = Boolean(lockRow && Number(lockRow.got) === 1);
      if (!locked) throw new Error(`could not take lock ${lockName}`);
      await conn.beginTransaction();
      try {
        const [[existing]] = await conn.query(
          'SELECT local_order_id FROM ondc_order_links WHERE channel_order_id = ? FOR UPDATE', [input.channelOrderId],
        );
        if (existing) {
          await conn.commit();
          return { localOrderId: Number(existing.local_order_id), orderNumber: null, created: false };
        }

        // Read through the pool, not conn: plain SELECTs, and the variants are not locked by a sale.
        const variants = await variantsBySku(input.candidateSkus);
        const products = new Map((await productsByKeys([...new Set(variants.map((v) => v.product_id))])).map((p) => [String(p.id), p]));
        const bySku = new Map(variants.map((v) => {
          const p = products.get(String(v.product_id)) || {};
          return [v.sku, {
            variant_id: v.id, sku: v.sku, variant_name: v.variant_name, product_id: v.product_id,
            title: p.title, hsn_code: p.hsn_code, tax_rate_percent: p.tax_rate_percent,
          }];
        }));
        const lines = input.buildLines(bySku);
        const t = input.totals;
        const money = (paise) => amount(O, (paise / 100).toFixed(2));

        const values = {
          channel: CHANNEL,
          channel_order_id: input.channelOrderId,
          subtotal_amount: money(t.subtotalPaise),
          tax_amount: money(t.taxPaise),
          shipping_fee: money(t.shippingPaise),
          discount_amount: money(t.discountPaise),
          total_amount: money(t.totalPaise),
          currency: 'INR',
          status: statusToSite('confirmed'),
          payment_status: paymentToSite(input.paymentStatus),
          payment_gateway: input.paymentGateway,
          customer_name: String(input.customer.name || '').slice(0, 150),
          customer_email: String(input.customer.email || '').slice(0, 191),
          customer_phone: String(input.customer.phone || '').slice(0, 20),
          shipping_address_json: JSON.stringify(input.shippingAddress),
          billing_address_json: JSON.stringify(input.billingAddress),
        };
        const numbered = plainColumn((O.columns || {}).order_number);
        let localId = null;
        let orderNumber = null;
        for (let attempt = 0; attempt < 5 && !localId; attempt += 1) {
          orderNumber = `${O.orderNumberPrefix || 'ONDC-'}${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
          try {
            const result = await insertMapped(conn, O, numbered ? { ...values, order_number: orderNumber } : values, s);
            localId = result.insertId;
            if (!localId) throw new MappingError(`${O.table}.${O.key} must be an AUTO_INCREMENT number`);
          } catch (err) {
            if (err.code !== 'ER_DUP_ENTRY' || !numbered || attempt === 4) throw err;
          }
        }

        const L = m.orderLines;
        if (!L || !L.table) skipped.push('order lines');
        const st = V.stock || { fixed: 0 };
        const moves = [];
        for (const line of lines) {
          const v = line.variant;
          if (L && L.table) {
            const lineMoney = (paise) => amount(L, (paise / 100).toFixed(2));
            await insertMapped(conn, { ...L, columns: { order_id: L.orderKey, ...L.columns } }, {
              order_id: localId, product_id: v.product_id, variant_id: v.variant_id,
              product_title: String(v.title || v.sku).slice(0, 255), variant_name: String(v.variant_name || '').slice(0, 150),
              sku: v.sku, unit_price: lineMoney(line.unitPaise), quantity: line.quantity, tax_rate: line.taxRate,
              tax_amount: lineMoney(line.taxPaise), total_price: lineMoney(line.linePaise + line.taxPaise), hsn_code: v.hsn_code || null,
            }, s);
          }
          if ('fixed' in st) continue;
          if (st.table) {
            const has = columnCheck(s, st.table);
            const col = plainColumn(st.column);
            if (!col || !has(col) || !st.key || !has(st.key)) throw new MappingError('stock.table needs key and a plain column to take stock from');
            const [[row]] = await conn.query(
              `SELECT ${ident(st.key)} AS k FROM ${ident(st.table)} WHERE ${ident(st.variantKey)} = ? ORDER BY ${ident(col)} DESC LIMIT 1 FOR UPDATE`,
              [v.variant_id],
            );
            if (!row) { console.warn(`[ondc.mapping] ${input.channelOrderId}: ${v.sku} has no stock row; stock not decremented`); continue; }
            await conn.query(`UPDATE ${ident(st.table)} SET ${ident(col)} = ${ident(col)} - ? WHERE ${ident(st.key)} = ?`, [line.quantity, row.k]);
            moves.push({ table: st.table, key: st.key, id: row.k, column: col, qty: line.quantity });
          } else {
            const col = plainColumn(st.column);
            if (!col || !columnCheck(s, V.table)(col)) throw new MappingError('stock.column must be a plain column of the variants table to take stock from');
            await conn.query(`UPDATE ${ident(V.table)} SET ${ident(col)} = ${ident(col)} - ? WHERE ${ident(V.key)} = ?`, [line.quantity, v.variant_id]);
            moves.push({ table: V.table, key: V.key, id: v.variant_id, column: col, qty: line.quantity });
          }
        }
        if ('fixed' in st) skipped.push('stock decrement');

        const H = m.statusHistory;
        if (H && H.table) {
          await insertMapped(conn, { ...H, columns: { order_id: H.orderKey, ...H.columns } },
            { order_id: localId, status: statusToSite('confirmed'), comment: input.historyComment }, s);
        } else skipped.push('status history');

        await conn.query(
          'INSERT INTO ondc_order_links (channel_order_id, local_order_id, order_number, stock_moves) VALUES (?, ?, ?, ?)',
          [input.channelOrderId, localId, numbered ? orderNumber : null, JSON.stringify(moves)],
        );
        await conn.commit();
        if (skipped.length) console.log(`[ondc.mapping] ${input.channelOrderId}: not mapped, skipped: ${skipped.join(', ')}`);
        return { localOrderId: localId, orderNumber: numbered ? orderNumber : String(localId), created: true, skipped };
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      }
    } finally {
      if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
      conn.release();
    }
  };

  const linkFor = async (localOrderId) => {
    const [[row]] = await pool.query('SELECT * FROM ondc_order_links WHERE local_order_id = ? LIMIT 1', [localOrderId]);
    return row || null;
  };

  const getOrder = async (localOrderId) => {
    if (!O || !O.table) return null;
    const s = await schema();
    const has = columnCheck(s, O.table);
    const fields = {};
    for (const [canonicalName, expr] of Object.entries(O.columns || {})) {
      const col = plainColumn(expr);
      if (col && has(col)) fields[canonicalName] = col;
    }
    const [row] = await select({ table: O.table, key: O.key, fields }, { conditions: [{ sql: `t.${ident(O.key)} = ?`, params: [localOrderId] }] });
    if (!row) return null;
    const { __key, ...rest } = row;
    const link = await linkFor(__key);
    if (O.amountsIn === 'paise') {
      for (const k of ['subtotal_amount', 'tax_amount', 'shipping_fee', 'discount_amount', 'total_amount']) {
        if (rest[k] !== undefined && rest[k] !== null) rest[k] = (Number(rest[k]) / 100).toFixed(2);
      }
    }
    return {
      tracking_number: null, tracking_url: null, shipped_at: null, delivered_at: null, logistics_carrier: null,
      ...rest,
      id: __key,
      order_number: rest.order_number || (link && link.order_number) || String(__key),
      channel: link ? CHANNEL : (rest.channel || null),
      channel_order_id: link ? link.channel_order_id : (rest.channel_order_id || null),
      status: statusFromSite(rest.status),
    };
  };

  const getOrderBrief = async (localOrderId) => {
    const o = await getOrder(localOrderId);
    return o ? { id: o.id, channel: o.channel, status: o.status } : null;
  };

  const setOrderStatus = async (localOrderId, status) => {
    const col = O && plainColumn((O.columns || {}).status);
    if (!col) return;
    const s = await schema();
    if (!columnCheck(s, O.table)(col)) throw new MappingError(`orders.status column "${col}" does not exist`);
    await pool.query(`UPDATE ${ident(O.table)} SET ${ident(col)} = ? WHERE ${ident(O.key)} = ?`, [statusToSite(status), localOrderId]);
  };

  const addStatusHistory = async (localOrderId, status, comment) => {
    const H = m.statusHistory;
    if (!H || !H.table) return;
    const s = await schema();
    await insertMapped(pool, { ...H, columns: { order_id: H.orderKey, ...H.columns } },
      { order_id: localOrderId, status: statusToSite(status), comment: String(comment).slice(0, 1000) }, s);
  };

  /** Put back exactly the stock createOrder took, once (restocked_at guards a second call). */
  const restockOrder = async (local, ondcOrderId) => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[link]] = await conn.query(
        'SELECT * FROM ondc_order_links WHERE channel_order_id = ? OR local_order_id = ? LIMIT 1 FOR UPDATE',
        [String(ondcOrderId || ''), local.id],
      );
      if (link && !link.restocked_at) {
        let moves = [];
        try { moves = JSON.parse(link.stock_moves || '[]'); } catch { moves = []; }
        for (const mv of moves) {
          await conn.query(`UPDATE ${ident(mv.table)} SET ${ident(mv.column)} = ${ident(mv.column)} + ? WHERE ${ident(mv.key)} = ?`, [mv.qty, mv.id]);
        }
        await conn.query('UPDATE ondc_order_links SET restocked_at = NOW() WHERE channel_order_id = ?', [link.channel_order_id]);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  };

  /* ---------- shipping (read only, optional) ---------- */

  const getShipment = async (localOrderId) => {
    const S = m.shipments;
    if (!S || !S.table) return null;
    const [row] = await select({ table: S.table, key: S.orderKey, fields: S.fields },
      { conditions: [{ sql: `t.${ident(S.orderKey)} = ?`, params: [localOrderId] }] });
    if (!row) return null;
    const { __key, ...rest } = row;
    return { order_id: __key, waybill: null, status_bucket: null, last_status: null, ...rest };
  };

  /* ---------- products by id / sku ---------- */

  const productBySku = async (sku) => {
    const [v] = await variantsBySku([String(sku)]);
    if (!v) return null;
    return (await productsByKeys([v.product_id]))[0] || null;
  };

  const productById = async (id) => (await productsByKeys([id]))[0] || null;

  const variantProductsBySku = async (skus) => {
    const variants = await variantsBySku(skus);
    const products = new Map((await productsByKeys([...new Set(variants.map((v) => v.product_id))])).map((p) => [String(p.id), p]));
    return variants.filter((v) => products.has(String(v.product_id)))
      .map((v) => ({ ...products.get(String(v.product_id)), sku: v.sku, variant_name: v.variant_name, variant_id: v.id }));
  };

  const variantSummaryBySku = async (sku) => {
    const [v] = await variantsBySku([String(sku)]);
    if (!v) return null;
    const p = (await productsByKeys([v.product_id]))[0] || {};
    const [img] = await imagesFor([v.product_id]);
    return {
      variant_id: v.id, final_price: v.final_price, product_id: v.product_id,
      title: p.title || null, base_price: p.base_price ?? null, image_url: img ? img.image_url : null,
    };
  };

  /* ---------- catalogue and quote ---------- */

  const listCatalog = async ({ domain = null, includeDisabled = false } = {}) => {
    const title = (m.products.fields || {}).title !== undefined ? '`title`, __key' : '__key';
    let products = await productRows([], title);
    if (!includeDisabled) products = products.filter((p) => p.ondc_enabled);
    if (domain) products = products.filter((p) => p.ondc_domain === domain);
    if (!products.length) return { products, variants: [], images: [] };
    const ids = products.map((p) => p.id);
    const variants = await variantRows([{ sql: `t.${ident(V.productKey)} IN (?)`, params: [ids] }], `__product, __key`);
    const images = (await imagesFor(ids)).map((r) => ({ product_id: r.product_id, image_url: r.image_url }));
    return { products, variants, images };
  };

  const quoteVariants = async (skus) => {
    const variants = (await variantsBySku(skus)).filter((v) => v.is_active);
    const products = new Map((await productsByKeys([...new Set(variants.map((v) => v.product_id))]))
      .filter((p) => p.ondc_enabled).map((p) => [String(p.id), p]));
    return variants.filter((v) => products.has(String(v.product_id))).map((v) => {
      const p = products.get(String(v.product_id));
      return {
        variant_id: v.id, sku: v.sku, variant_name: v.variant_name, product_id: v.product_id, final_price: v.final_price,
        title: p.title, hsn_code: p.hsn_code, tax_rate_percent: p.tax_rate_percent, base_price: p.base_price,
        compare_at_price: p.compare_at_price, stock: v.stock,
      };
    });
  };

  /* ---------- the ONDC switch per product (plugin table) ---------- */

  const productDomain = async (id) => {
    const p = await productById(id);
    return p ? { id: p.id, ondc_domain: p.ondc_domain } : null;
  };

  const upsertEnabled = (id, enabled) => pool.query(
    `INSERT INTO ondc_product_settings (product_key, ondc_enabled) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE ondc_enabled = VALUES(ondc_enabled)`, [String(id), enabled ? 1 : 0],
  );

  const setProductOndcEnabled = (id, enabled) => upsertEnabled(id, enabled);

  /** Merge ONDC attribute overrides into the plugin's own ondc_product_settings row (never the site's tables). */
  const setProductOndcMetadata = async (id, patch) => {
    const [[row]] = await pool.query('SELECT ondc_metadata FROM ondc_product_settings WHERE product_key = ?', [String(id)]);
    let current = {};
    try { current = row && row.ondc_metadata ? JSON.parse(row.ondc_metadata) : {}; } catch { current = {}; }
    await pool.query(
      `INSERT INTO ondc_product_settings (product_key, ondc_metadata) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE ondc_metadata = VALUES(ondc_metadata)`,
      [String(id), JSON.stringify({ ...current, ...patch })],
    );
    return true;
  };

  const setProductsOndcEnabled = async (ids, enabled, domains) => {
    const products = (await productsByKeys(ids)).filter((p) => !p.ondc_domain || domains.includes(p.ondc_domain));
    for (const p of products) await upsertEnabled(p.id, enabled);
    return products.length;
  };

  return {
    name: 'mapping',
    mapping: m,
    schema,
    listCatalog,
    quoteVariants,
    createOrder,
    getOrder,
    getOrderBrief,
    setOrderStatus,
    addStatusHistory,
    restockOrder,
    getShipment,
    getPickup: async () => null,
    getShipmentEvents: async () => [],
    productBySku,
    productById,
    variantProductsBySku,
    productsByIds: productsByKeys,
    productImages: imagesFor,
    categoriesByIds,
    variantSummaryBySku,
    productDomain,
    setProductOndcEnabled,
    setProductsOndcEnabled,
    setProductOndcMetadata,
    // for validate.js / previews
    variantRows,
    productRows,
  };
};

module.exports = { create, loadSchema, variantsOf };
