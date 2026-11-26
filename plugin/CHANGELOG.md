# Changelog

## Unreleased

- **Buyer app analytics** (Network → Buyer Analytics): per buyer app, over a period and by domain or city, the funnel from
  search to cart, checkout and order, carts that became orders, sales (cancelled orders left out), average order, cancellations,
  failed messages and answer time, with orders per day. Each app opens to its funnel, the products it ordered and left in the
  cart, its cities, cancellation reasons and errors. CSV export; the Workbench's test buyer only when asked for. Read-only.
- **Installs on any website:** every backend (CommonJS, ES modules, TypeScript) is connected the same way, through a generated
  `plugins.bridge` file mounted before the body parsers. No `requirePermission`, shared pool or axios client is needed: the
  plugin opens its own connection from the site's `.env`, checks roles itself (`ONDC_ROLE_FIELD`), and brings a small API
  client. Sidebars that are a plain list of links and routes that are a plain `<Routes>` are joined automatically.
- **Own styles:** `frontend/ondc.tw.css` (built by `tools/build-css.cjs`) holds every Tailwind class the console uses, scoped
  to the console, so it looks the same on a site without Tailwind. A site without a toast helper gets the plugin's own notice.
- **Safer setup:** packages are listed before they are added, with the site's own package manager, and a site's React, Router
  or Express is never upgraded. Updates keep `ondc.mapping.json`; backups leave out the `.env`. Every edited file is backed up
  and every added line marked, and `uninstall.js --code` takes them out again. The setup folder is only removed when asked.
  The plugin `.env` is kept out of git. A live server (`NODE_ENV=production`) is refused. Saved setup choices from another
  project are ignored. What is left to do by hand is written to `ONDC-NEXT-STEPS.md`.
- **ONDC host:** by default only the `BPP_SUBSCRIBER_ID` host answers the protocol at its root (was every `prod.` / `preprod.` host).
- **Setup closes after Finish:** the `ONDC` setup folder is deleted at Finish (only a developer's git copy is kept), the console's
  Setup wizard page and its write steps are closed for good, and a copy of the folder run again on a finished site refuses
  (only a newer version can update). "Run setup again" is gone; the data mapping stays on Switch → MetaConsole AI → Data mapping.
- **Uninstall from the console:** Settings → Uninstall ONDC (admins) lists what would go, asks for REMOVE, saves a copy of the
  data, settings and mapping, then removes the tables, the added lines, the generated files, the plugin folders and the setup
  folder. It stops, naming the file, while the site's own code still uses the plugin. `scripts/uninstall.js` does the same.
- **Console check:** "Order updates from your website" turns red when ONDC orders exist but the site never sent `order.updated`.

- **Safe on any website:** the plugin's tables are renamed `ondcp_*` (and its migration records `ondcp_migrations`), so they never meet a
  website's own `ondc_*` tables. An existing install is renamed once on start, data kept; a website table with an old name is left alone.
  The plugin no longer adds columns to `products`. A new install stops if an `ondcp_` table is already there.
- **Not connected until mapped:** without `ondc.mapping.json` the plugin no longer falls back to the fixed native layout (now only with
  `ONDC_CONNECTOR=native`); it reads and writes none of the website's tables, and orders are refused with a clear reason.
- **Setup SQL** can only create `ondcp_` tables and `ondcp_v_` views; the website's tables are never altered. The mapping dry run is
  refused when a mapped table cannot roll back (not InnoDB).
- **Uninstall:** `node src/plugins/ondc/scripts/uninstall.js` removes only the `ondcp_` tables and views, after you type REMOVE.

- **Use of every part:** what the network reads and writes is counted per website part and switch operation (`ondc_switch_usage`); the live
  map shows every part, call and buyer app with its use, over tables of the same numbers for 24 hours or 7 days.
- **Live map** redrawn: real messages travel it as they happen, every mapped table is really read, buyer apps are shown, with a message feed,
  connection test, replay and full screen.
- **Switch page** rearranged into tabs (live map, still missing, what was set up, MetaConsole AI) in the list pages' type and sizes; a mapped
  stock ledger is now shown as connected.
- **Loader:** an animated ONDC logo while the dashboard or a page is loading.
- **ONDC dashboard frame:** black and grey menu that folds to icons (remembered per browser), rounded page panel, slim scrollbars.
- **Transaction Logs** is a new page: one row per transaction with the stages it reached, totals, filters, a timeline, CSV export and delete
  (transactions that became an order are kept). The page of single messages is now called **API Logs**.
- **IGM pages** redesigned: summary tiles, one sortable table with priority, seller and response deadline, CSV export, and a details page with
  actions, linked order and timeline.
- **API logs** (was Transaction logs) redesigned: one table with seller, category, status, response time and error code, server-side filters and sorting,
  CSV export and a details panel. The list no longer loads payloads.
- **Multi-vendor upgrade.** From the mapping: approval tables, per-row attributes, leaf variants, variant pictures, per-product delivery area,
  out-of-stock switch, seller description and hours, reserved stock over several locations with a stock ledger, ONDC ids on store orders.
- **Item ids** can be made from keys (`variants.itemId: "key"`); ids already published keep working.
- **Mapping improvements** on the Providers page: finds the above in the site's tables, and values that cannot work; an admin applies them.
- **RTO:** cancelling after pickup, or a courier RTO, sends on_cancel with the RTO leg; RTO-Delivered / RTO-Disposed go by on_status.
- **Returns:** a buyer app can cancel a return request. YES / NO / DEFAULT returnable columns are read correctly;
  `defaults.returnable` and `defaults.returnWindowDays` say what DEFAULT means.
- A seller that is off answers 30021; items of another domain are refused; a repeated /confirm gets the same answer.
- Open incremental sessions hear of sellers going on or off and of items taken down. Searches that arrive together share one catalogue build.
- Workbench: opening the console on localhost no longer fails every flow (IPv6 address in bap_uri). A seller without a logo uses its first
  item's picture. Pages use less side space.
- RET12 categories of the current ONDC list added (Handbags, Watches, Belts and others).

- **BPP Terms page:** edit the liability, arbitration, jurisdiction, interest and participant-type terms, see exactly what is sent, and the
  terms each buyer app sent back. Confirmed orders keep the terms they were confirmed with.
- **Providers page (multi-vendor):** every seller of the website becomes its own ONDC provider, with its own name, address, contact and
  catalogue, and is turned on or off here. One order is always from one seller; quotes, orders and status updates carry that seller.
  Sellers are described by a `providers` section in `ondc.mapping.json`, suggested from the tables. Sites without it are unchanged.
- **Mapping check:** a filter, status or fixed value that its ENUM column does not have is now an error.
- **Buyer Apps page:** every buyer app with its transactions and orders, search, and blocking with a reason (also by ID).
- **Workbench:** runs ONDC's official test flows (RET10, RET12, RET16) against this node and checks every answer against ONDC's own
  rules, with request and answer JSON, step by step or a whole category at once. Off on the production network. Test orders never
  become store orders. Needs `@ondc/automation-mock-runner` and `jsonpath` in the backend (the setup wizard installs them).
- **Own ONDC dashboard:** **ONDC network** in the admin sidebar opens a separate dashboard with its own menu and a way back to the admin panel.
- **Bridge mode:** installs into ES module and TypeScript backends, React Router 7, `<Route>` based admin panels, named-export API
  clients, and sites that already use `/admin/ondc`. Admin roles are set with `ONDC_ADMIN_ROLES` / `ONDC_STAFF_ROLES`.
- **Find my project (new first step):** the wizard locates the backend, website, admin panel, sidebar, routes, `.env`, database,
  login and permissions by itself, whatever the folders are called. MetaConsole AI can check it and you confirm.
  - The loaders, `host.js` and connecting lines are written for the paths it found.
  - Layouts the plugin cannot run in are reported before anything is changed.
- **Data bridge (connectors):** every read and write of the website's tables now goes through one connector.
  - **native:** the existing schema. Output is byte-identical to before.
  - **mapping:** any schema, described in `ondc.mapping.json`, with no change to the site's code or tables.
    See `CONNECTING-YOUR-DATA.md` and `ondc.mapping.example.json`.
- **New plugin tables** (`ondc_product_settings`, `ondc_order_links`, migration 003): the mapping connector keeps
  its ONDC switch and order links there.
- **Migration 001** only adds `products.ondc_enabled` / `ondc_metadata` when the native `products` table exists.

## 1.0.0

- **ONDC seller node:** Beckn 1.2.5 retail, IGM 2.0.0, RSF settlement, signed callbacks, registry lookup, network observability.
- **Admin console:** dashboard with go-live checklist, request monitor, transaction logs, catalogue, orders, IGM issues, settlements, API status, settings.
- **Setup wizard as one folder:** copy `ONDC/` into the project root and run `node ONDC/setup.js`.
  - It installs or updates the plugin. On update, the old version is backed up and the plugin `.env` is kept.
  - It then walks through credentials, the database check, MetaConsole AI and Finish.
- **In-admin Setup wizard:** for re-runs (Settings → Run setup again). The console stays locked until setup is finished.
- **Plugin settings:** in their own `.env` (`backend/src/plugins/ondc/.env`), separate from the site's `.env`.
