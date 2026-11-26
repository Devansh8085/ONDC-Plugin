# Connecting your data

The plugin talks to your website's database through a **connector**. You never change your site's
code or tables for ONDC. The connector converts your rows to ONDC and converts ONDC orders back into
your rows.

| Connector | When it is used | What it needs |
|---|---|---|
| **native** | No `ondc.mapping.json` exists | The tables in `DATABASE.md` (`products`, `product_variants`, `orders`, …) |
| **mapping** | `backend/src/plugins/ondc/ondc.mapping.json` exists | Any schema, described in that file |

## The mapping file

Start from [`ondc.mapping.example.json`](ondc.mapping.example.json). It maps a shop whose tables are
`items`, `skus`, `item_photos`, `cats`, `sales`, `sale_lines` and `sale_log`. Save your version as
`backend/src/plugins/ondc/ondc.mapping.json`, then restart the backend.

The mapping describes these sections:

| Section | Required | What it describes |
|---|---|---|
| `products` | yes | `table`, `key`, optional `filter` (which rows are on sale), `fields` |
| `variants` | — | `table`, `key`, `productKey`, `fields`, `stock`. Leave `table` out when each product is its own variant. |
| `images` | — | `table`, `productKey`, `url`, optional `primary` and `orderBy`. Alternatively, map a single `products.fields.image_url` column (also used as a fallback). |
| `categories` | — | `table`, `key`, `fields` (`name`, `parent_id`, `slug`, `ondc_category_code`) |
| `orders` | yes | Where confirmed ONDC orders are written: `table`, `key` (AUTO_INCREMENT), `columns`, `fixed`, `statusMap`, `paymentStatusMap`, `amountsIn` |
| `orderLines` | — | `table`, `orderKey`, `columns` |
| `statusHistory` | — | `table`, `orderKey`, `columns` (`status`, `comment`) |
| `shipments` | — | `table`, `orderKey`, `fields` (read only: `waybill`, `status_bucket`, `last_status`) |
| `defaults` | — | `ondcEnabled` (default `true`), `ondcDomain` |

### Field expressions

A field is read with one of these expressions:

| Expression | Meaning |
|---|---|
| `"name"` | The column `name` |
| `{ "const": 5 }` | A fixed value, for data your site does not keep, such as `time_to_ship` |
| `{ "divide": ["price_paise", 100] }` | Paise to rupees. `multiply` works the same way. |
| `{ "coalesce": ["hsn", { "const": "6211" }] }` | The first value that is not NULL |
| `{ "concat": ["brand", " ", "name"] }` | Text joined together |
| `{ "json": ["attrs", "$.fabric"] }` | A value inside a JSON column |
| `{ "map": ["group_title", { "Stoles": "Stoles and Scarves" }, default] }` | Translate values, for example your category names into ONDC categories |

Fields that are written (`orders.columns`, `orderLines.columns`, `statusHistory.columns`, `stock.column`)
must be plain columns.

### Stock

- `{ "column": "qty" }`: a column on the variants table. It is decremented on confirm.
- `{ "table": "stock", "key": "id", "variantKey": "sku_id", "column": "qty" }`: summed over a stock
  table. The row with the most stock is decremented.
- `{ "fixed": 10 }`: always published as 10 and never decremented.

Every stock change an order makes is recorded, so a cancel puts back exactly that stock, once.

### Statuses

The plugin uses these statuses:

`pending confirmed processing_at_workshop packed shipped out_for_delivery delivered cancelled returned`

`orders.statusMap` translates each of them to your site's value. For example, `"cancelled": "void"`.

## What the plugin keeps for itself

The per-product ONDC switch, the domain and attribute overrides live in `ondcp_product_settings`. The
link from an ONDC order to your order, and the stock it took, live in `ondcp_order_links`. Both are
plugin tables. No column is ever added to your tables.

## Safety

- Every table and column name in the mapping is checked against the live database before it is used.
- Every value is sent as a query parameter, never pasted into SQL.
- Creating an order runs in one transaction: either everything is written, or nothing is.
- Retries of the same ONDC order are recognised and never create a second order.

## Checking a mapping

The setup wizard validates the mapping against your database. It then shows a preview of your real
products as ONDC items before anything goes live.
