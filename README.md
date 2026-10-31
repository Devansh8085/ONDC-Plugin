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
   | Welcome | Checks your project (backend, frontend, Node.js, packages) |
   | Install | Creates `backend/src/plugins` and `frontend/src/plugins` if needed, adds the plugin loaders, copies the plugin in, creates its database tables |
   | Credentials | ONDC keys, seller details, settlement account and grievance officer, saved to the plugin's own `.env` |
   | Database | Checks your tables against what the plugin needs |
   | MetaConsole AI | Only if your database is different: Gemini or Claude drafts SQL that only **adds** what's missing. You approve every statement |
   | Finish | Unlocks the ONDC console in your admin panel |

Then restart your backend and frontend, and open **Admin → Sales channels → ONDC network**.

## Updating

Replace this `ONDC` folder with the new one and run `node ONDC/setup.js` again. The wizard sees the newer
version and offers **Update**:
- the current version is backed up to `ONDC/backups/`
- your plugin settings (`.env`) are kept

## Requirements

| | |
|---|---|
| Node.js | 18 or newer |
| Backend | Express 4, `mysql2` (MySQL 8 or MariaDB 10.4+), `dotenv`, `axios`, staff login with roles (JWT) |
| Frontend | React 18, React Router 6, Vite, Tailwind CSS 3, `lucide-react` |
| Database | An e-commerce schema (products, variants, stock, orders). The wizard checks it; see `plugin/DATABASE.md` |
| Optional | `@anthropic-ai/sdk` for Claude in MetaConsole AI. The wizard can install it. Gemini needs nothing |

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
├── plugin/           the plugin itself, with CONFIGURATION.md, DATABASE.md, TROUBLESHOOTING.md and CHANGELOG.md
└── backups/          created when you update
```

Problems? See `plugin/TROUBLESHOOTING.md`.
