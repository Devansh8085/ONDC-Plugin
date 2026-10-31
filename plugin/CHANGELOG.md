# Changelog

## 1.0.0

- **ONDC seller node:** Beckn 1.2.5 retail, IGM 2.0.0, RSF settlement, signed callbacks, registry lookup, network observability.
- **Admin console:** dashboard with go-live checklist, request monitor, transaction logs, catalogue, orders, IGM issues, settlements, API status, settings.
- **Setup wizard as one folder:** copy `ONDC/` into the project root and run `node ONDC/setup.js`.
  - It installs or updates the plugin. On update, the old version is backed up and the plugin `.env` is kept.
  - It then walks through credentials, the database check, MetaConsole AI and Finish.
- **In-admin Setup wizard:** for re-runs (Settings → Run setup again). The console stays locked until setup is finished.
- **Plugin settings:** in their own `.env` (`backend/src/plugins/ondc/.env`), separate from the site's `.env`.
