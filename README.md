# ONDC Network for your website

A complete **ONDC seller node** for an Express + MySQL + React website:
- Beckn 1.2.5 retail, IGM grievances and RSF settlement.
- An **admin console**: dashboard, orders, issues, settlements, logs and more.
- ONDC orders become normal store orders in your shop.

## Install in 3 steps

1. **Copy this `ONDC` folder into your project root**, next to `backend/` and `frontend/`:
   ```
   your-project/
   ├── backend/
   ├── frontend/
   └── ONDC/        ← here
   ```
2. **Run the setup wizard** from the project root:
   ```bash
   node ONDC/setup.js
   ```
   Your browser opens `http://localhost:4545/ONDC`. If it doesn't, open the link printed in the terminal.
3. **Follow the wizard:**

   | Step | What happens |
   |---|---|
   | Welcome | Checks your project. If the plugin needs packages your site doesn't have yet, **Install now** adds them (live progress) — the next step unlocks when they are in |
   | Install | Creates `backend/src/plugins` and `frontend/src/plugins` if needed, adds the plugin loaders, copies the plugin in, creates its database tables |
   | Credentials | ONDC keys, seller details, settlement account and grievance officer, saved to the plugin's own `.env` |
   | Database | Checks your tables against what the plugin needs |
   | MetaConsole AI | Only if your database is different: Gemini or Claude drafts SQL that only **adds** what's missing. You approve every statement |
   | Finish | Unlocks the ONDC console in your admin panel |

When you press **Finish**, the wizard removes this `ONDC` folder from your project, since the plugin now lives in `backend/` and
`frontend/`, and opens your website. Restart your backend and frontend, then open **Admin → Sales channels → ONDC network**.

## Updating

Put the new `ONDC` folder in your project root and run `node ONDC/setup.js` again. The wizard sees the newer
version and offers **Update**:
- the current version is backed up to `ONDC/backups/`
- your plugin settings (`.env`) are kept

## Requirements

| | |
|---|---|
| Node.js | 18 or newer |
| Backend | Express 4, `mysql2` (MySQL 8 or MariaDB 10.4+), `dotenv`, `axios`, staff login with roles (JWT) |
| Frontend | React 18, React Router 6, Vite, Tailwind CSS 3, `lucide-react` |
| Database | Any MySQL/MariaDB e-commerce schema. A site with the layout in `plugin/DATABASE.md` works directly; any other schema is connected through `ondc.mapping.json`, with no code or table changes (see `plugin/CONNECTING-YOUR-DATA.md`) |
| Packages | Anything missing (e.g. `axios`, `react-router-dom`, `@anthropic-ai/sdk`) is installed by the wizard into your backend/frontend with npm — needs internet access |

## Safety

- **Local only:** the wizard listens on this computer only (`127.0.0.1`). Each run uses a one-time key in the link,
  and the wizard stops by itself after Finish or after 60 idle minutes.
- **Database changes:** it never deletes or changes your data. MetaConsole AI sees table and column names only, and
  the only SQL it can run adds columns, indexes, tables or views. DROP, DELETE, UPDATE and MODIFY are refused.
- **Secrets** (private keys, account numbers, AI keys) are never shown again after saving.
- **Where to install:** use your **development copy**. Commit the new `backend/src/plugins/ondc` and
  `frontend/src/plugins/ondc` folders and deploy as usual. Put the plugin `.env` on your server separately; it is never committed.

## What's inside

```
ONDC/
├── setup.js          the setup wizard (no dependencies)
├── setup-wizard/     its page
├── plugin/           the plugin itself, with CONFIGURATION.md, DATABASE.md, CONNECTING-YOUR-DATA.md,
│                     ondc.mapping.example.json, TROUBLESHOOTING.md and CHANGELOG.md
└── backups/          created during an update (removed with the folder at Finish)
```

Problems? See `plugin/TROUBLESHOOTING.md`.
