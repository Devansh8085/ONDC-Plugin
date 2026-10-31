# Changelog

## Unreleased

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
