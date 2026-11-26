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
   | Find my project | Finds your backend, admin panel and its sidebar, routes, `.env` and login file. MetaConsole AI can check the result; you can change any path. Anything that would stop the install is listed here, before a file is touched |
   | Welcome | Checks your project. Packages the plugin needs that your site doesn't have yet are listed first; **Add them** installs them with your own package manager (npm, yarn or pnpm). Packages you already have are never upgraded |
   | Install | Creates `src/plugins` in your backend and admin app, connects the plugin (a few marked lines in your entry file, sidebar and routes, each file backed up first), copies the plugin in, creates its own tables |
   | Credentials | ONDC keys, seller details, settlement account and grievance officer, saved to the plugin's own `.env` |
   | Database | Checks your tables against what the plugin needs |
   | MetaConsole AI | Only if your database is different: Gemini or Claude drafts SQL that only **adds** what's missing. You approve every statement |
   | Finish | Unlocks the ONDC console in your admin panel |

When you press **Finish**, the wizard deletes this `ONDC` folder and opens your website. From then on the setup wizard is
closed on this site, in the folder and in the console: settings live in the plugin `.env`, the data mapping on **Switch → MetaConsole AI → Data mapping**.
A copy of the `ONDC` folder put back later refuses to run (only a newer version, as an update, can). Restart your backend and
frontend, then open **ONDC network** in your admin sidebar.
Anything left to do by hand (usually one line in your order code) is written to `src/plugins/ondc/ONDC-NEXT-STEPS.md` in your backend.

## Updating

Put the new `ONDC` folder in your project root and run `node ONDC/setup.js` again. The wizard sees the newer
version and offers **Update**:
- the current version is backed up to `ONDC/backups/` (without the `.env`)
- your plugin settings (`.env`) and data mapping (`ondc.mapping.json`) are kept
- loaders you never edited are updated; one you edited gets the new copy next to it as `.new`

## Requirements

| | |
|---|---|
| Node.js | 18 or newer |
| Backend | Express 4 or 5, in CommonJS, ES modules or TypeScript. Any login middleware that sets `req.user` (the role field is set with `ONDC_ROLE_FIELD`). Database settings in your `.env` (MySQL 8 or MariaDB 10.4+) |
| Frontend | React 18 or 19, React Router 6 or 7, Vite. Tailwind and axios are **not** needed: the console brings its own styles and, without your axios client, its own small API client |
| Database | Any MySQL/MariaDB e-commerce schema. A site with the layout in `plugin/DATABASE.md` works directly; any other schema is connected through `ondc.mapping.json`, with no code or table changes (see `plugin/CONNECTING-YOUR-DATA.md`) |
| Packages | Missing helpers (`mysql2`, `dotenv`, `axios`, `lucide-react`, and for the Workbench and AI helper a few more) are listed and added by the wizard — needs internet access. React, React Router and Express are your own and never touched |

## Safety

- **Local only:** the wizard listens on this computer only (`127.0.0.1`). Each run uses a one-time key in the link,
  and the wizard stops by itself after Finish or after 60 idle minutes.
- **Project check:** for step 1, MetaConsole AI gets file, folder, package and setting *names* only, never code or values. Every path it answers is checked on disk.
- **Your tables stay as they are:** the plugin keeps everything in its own tables, in your database, all named `ondcp_…`.
  It never adds a column to, changes or deletes one of your tables. MetaConsole AI sees table and column names only, and
  the only SQL it can run creates `ondcp_` tables or read-only `ondcp_v_` views. DROP, DELETE, UPDATE and MODIFY are refused.
- **Nothing is read or written before you connect:** until the data mapping is saved (wizard step 4), the plugin does not
  touch your tables. After that it writes only what the mapping names (ONDC orders, their lines, stock), and the mapping's
  dry run is refused on a table that cannot undo a test write.
- **No clash:** if an `ondcp_` table is already in your database before the first install, setup stops and names it.
- **Your code:** every line added to one of your files ends with `added by the ONDC plugin`, and the file is copied to
  `<file>.ondc-bak` first. The list of changes is kept in `src/plugins/ondc-install.json`.
- **Removing it:** **Settings → Uninstall ONDC** in the console (admins), or `node src/plugins/ondc/scripts/uninstall.js` from your
  backend folder. Both show everything that would go and ask you to type REMOVE. A copy of all ONDC data (SQL), the plugin
  `.env` and the mapping is saved first to `<backend>/ondc-removed-<time>/`. Then the `ondcp_` tables, the added lines, the
  generated files, the plugin folders and the `ONDC` setup folder go. If your code still uses the plugin somewhere the setup
  did not add (for example the order line), nothing is removed and that file is named, so your site never breaks.
- **Not on a live server:** setup refuses to run with `NODE_ENV=production` (set `PLUGINS_ALLOW_INSTALL=true` to override).
- **No traffic taken over:** only the host in `BPP_SUBSCRIBER_ID` answers the ONDC protocol at its root, unless you set
  `ONDC_SUBSCRIBER_HOST_PREFIXES`.
- **Secrets** (private keys, account numbers, AI keys) are never shown again after saving.
- **Where to install:** use your **development copy**. Commit the new `src/plugins` folders and deploy as usual. The plugin
  `.env` holds your private keys: setup adds it to your backend's `.gitignore`; put it on your server yourself.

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
