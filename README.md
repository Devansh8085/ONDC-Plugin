# ONDC Network for your website

A complete **ONDC seller node** for an Express + MySQL + React website:
- Beckn 1.2.5 retail, IGM grievances and RSF settlement.
- An **admin console**: dashboard, orders, issues, settlements, logs and more.
- ONDC orders become normal store orders in your shop.

## Install in 3 steps

1. **Copy this `ONDC` folder into your project root**. Your folders can have any name and be nested:
   ```
   your-project/
   ├── my-api/          (any name)
   ├── my-site/         (any name)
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
   | Find my project | Finds your backend, customer website, admin panel and its sidebar, routes, `.env`, database, login and permission files. MetaConsole AI can check the result; you can change any path. Anything that would stop the install is listed here, before a file is touched |
   | Welcome | Checks your project. If the plugin needs packages your site doesn't have yet, **Install now** adds them (live progress) — the next step unlocks when they are in |
   | Install | Creates `src/plugins` in your backend and admin app if needed, adds the plugin loaders, copies the plugin in, creates its database tables |
   | Credentials | ONDC keys, seller details, settlement account and grievance officer, saved to the plugin's own `.env` |
   | Database | Checks your tables against what the plugin needs |
   | MetaConsole AI | Only if your database is different: Gemini or Claude drafts SQL that only **adds** what's missing. You approve every statement |
   | Finish | Unlocks the ONDC console in your admin panel |

When you press **Finish**, the wizard removes this `ONDC` folder from your project, since the plugin now lives in your backend and
admin app, and opens your website. Restart your backend and frontend, then open **Admin → Sales channels → ONDC network**.

## Updating

Put the new `ONDC` folder in your project root and run `node ONDC/setup.js` again. The wizard sees the newer
version and offers **Update**:
- the current version is backed up to `ONDC/backups/`
- your plugin settings (`.env`) are kept

## Requirements

| | |
|---|---|
| Node.js | 18 or newer |
| Backend | Express 4 or 5. CommonJS JavaScript (with `requireAuth`, `requireRole` and `requirePermission`), or ES modules / TypeScript ES modules (any usual login function; connected through a generated `plugins.bridge` file), `mysql2` (MySQL 8 or MariaDB 10.4+), `dotenv`, `axios`, staff login with roles (JWT) |
| Frontend | React 18 or 19, React Router 6 or 7, Vite, Tailwind CSS, `lucide-react` |
| Database | Any MySQL/MariaDB e-commerce schema. A site with the layout in `plugin/DATABASE.md` works directly; any other schema is connected through `ondc.mapping.json`, with no code or table changes (see `plugin/CONNECTING-YOUR-DATA.md`) |
| Packages | Anything missing (e.g. `axios`, `react-router-dom`, `@anthropic-ai/sdk`) is installed by the wizard into your backend/frontend with npm — needs internet access |

## Safety

- **Local only:** the wizard listens on this computer only (`127.0.0.1`). Each run uses a one-time key in the link,
  and the wizard stops by itself after Finish or after 60 idle minutes.
- **Project check:** for step 1, MetaConsole AI gets file, folder, package and setting *names* only, never code or values. Every path it answers is checked on disk.
- **Database changes:** it never deletes or changes your data. MetaConsole AI sees table and column names only, and
  the only SQL it can run adds columns, indexes, tables or views. DROP, DELETE, UPDATE and MODIFY are refused.
- **Secrets** (private keys, account numbers, AI keys) are never shown again after saving.
- **Where to install:** use your **development copy**. Commit the new `backend/src/plugins/ondc` and
  `frontend/src/plugins/ondc` folders and deploy as usual. Put the plugin `.env` on your server separately; it is never committed.

## What's inside

```
ONDC/
├── setup.js          the setup wizard (no dependencies)
├── discover.js       finds where everything is (step 1)
├── ondc.project.json your confirmed paths, created by step 1 (no secrets)
├── bridge.js         connects ES module / TypeScript sites
├── setup-wizard/     its page
├── plugin/           the plugin itself, with CONFIGURATION.md, DATABASE.md, CONNECTING-YOUR-DATA.md,
│                     ondc.mapping.example.json, TROUBLESHOOTING.md and CHANGELOG.md
└── backups/          created during an update (removed with the folder at Finish)
```

Problems? See `plugin/TROUBLESHOOTING.md`.
