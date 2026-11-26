# ONDC plugin

A complete ONDC seller node (Beckn 1.2.5 retail, IGM 2.0.0, RSF) plus its admin console, for any
website built on this stack (Express + MySQL/MariaDB backend, React + Vite admin panel).
It is delivered as **one folder** and installs itself from the admin panel.

Once installed it lives in two places:

| Half     | Folder                     | What it adds                                                        |
|----------|----------------------------|---------------------------------------------------------------------|
| Backend  | `backend/src/plugins/ondc`  | `/api/ondc/v1.2.5/*` protocol API, `/api/ondc-admin/*` console API, the `ondc` permission, its DB tables |
| Frontend | `frontend/src/plugins/ondc` | Admin → **ONDC network** sidebar group, its pages and the Setup wizard |

Nothing outside these two folders names ONDC. Delete them, or set `PLUGINS_DISABLED=ondc`,
and the site runs without ONDC.

## Install on another website

Share the whole `ONDC/` folder from your project root. The receiver copies it into their project root and runs
`node ONDC/setup.js`. The wizard installs or updates this plugin, adds the plugin loaders, and walks through credentials,
the database check, MetaConsole AI and Finish. See `ONDC/README.md`.

Working on the plugin inside a site that has it installed? After changing `backend/src/plugins/ondc` or `frontend/src/plugins/ondc`, run
`cd backend && npm run ondc:sync` to copy the change into `ONDC/plugin` before sharing.

### Setup wizard (Admin → ONDC network → Setup wizard)

On a fresh install, an admin opening the ONDC dashboard is sent to `/admin/ondc/install`:

1. **Environment.** The `.env` block to copy (optionally with a new keypair), then a check of `backend/.env`
   and the running server. Each variable shows as Set, Missing, Invalid or Needs restart. Secrets are never shown.
2. **Database.** The website's tables against `install/schemaSpec.js`: required columns, ENUM values the plugin
   writes, nullable, UNIQUE and GENERATED columns. **Create plugin tables now** re-runs `migrations/`.
3. **MetaConsole AI** (only when step 2 fails). Claude (`@anthropic-ai/sdk`, Claude Opus 5.5) or Gemini (REST)
   reads the table structure, never row data, and drafts additive SQL. For Gemini, **Load models for this key**
   asks Google which ids the key can actually use (old ids such as `gemini-2.5-pro` are closed to new projects).
   The admin ticks statements and applies
   them. `install/sqlGuard.js` allows only `ALTER TABLE … ADD`, `CREATE TABLE IF NOT EXISTS` and
   `CREATE VIEW … AS SELECT`, and is re-checked on the server. The API key is used for one request and never stored.
4. **Finish.** This records `completed_at` in `ondcp_state` and unlocks the console.

**Until Finish, the console is locked:**
- **Sidebar:** lists only "Setup wizard" (the plugin's `useNavFilter`).
- **Other ONDC pages:** opening one sends an admin to the wizard. Other staff see "setup pending".
- **API:** every `/api/ondc-admin/*` route except `/status` and `/install/*` returns `409 setup_required`.
- **Protocol:** the endpoints the network calls (`/api/ondc/v1.2.5/*`) are never locked.

`POST /api/ondc-admin/install/reset` locks the console again.

API: `/api/ondc-admin/install/*`, admins only. The Claude option needs `npm install @anthropic-ai/sdk` in the
backend. Without it, the wizard says so and Gemini still works.

## What the host database must have

The plugin reads and writes the site's own catalogue and orders, so it expects the shared
e-commerce schema of the native layout: `products`, `product_variants`, `product_images`,
`categories`, `inventory_stock`, `warehouses`, `inventory_transactions`, `orders`,
`order_items`, `order_status_history` and `logistics_shipments`.
Columns are listed in `PORTING_CONTRACT.md`. Its migration also adds `ondc_enabled` and
`ondc_metadata` to `products`.

A site built from the same base works as is. A site with a different schema needs its
queries adapted. Those queries live in `catalog.js`, `quote.js`, `order.js`, `lifecycle.js`,
`orderView.js` and `adminController.js`.

## Settings

| Env                             | Default         | Meaning                                              |
|---------------------------------|-----------------|------------------------------------------------------|
| `ONDC_ENABLED`                  | `false`         | Answer the network                                   |
| `ONDC_SUBSCRIBER_HOST_PREFIXES` | `preprod.,prod.`| Hosts whose root path is the ONDC protocol API       |
| `PLUGINS_DISABLED`              | —               | `ondc` turns the whole plugin off                    |
| `PLUGINS_AUTO_MIGRATE`          | `true`          | `false` to apply `migrations/*.sql` by hand          |

Everything else (`BPP_*`, `SELLER_*`, `ONDC_*`) is described in `config.js` and
`docs/ONDC_INTEGRATION_GUIDE.md`.
