# Troubleshooting

## Setup wizard (`node ONDC/setup.js`)

### "Backend found" or "Frontend found" is not ticked
The `ONDC` folder must sit in the project root, next to the backend and frontend folders. The wizard looks for:
- `backend/` (or any folder whose `package.json` uses `express`)
- `frontend/` (or one that uses `vite`)

### "Backend packages installed" is not ticked
Run `npm install` in the backend folder, then run the wizard again.

### The browser didn't open
Open the link printed in the terminal (`http://localhost:4545/ONDC?t=…`). If port 4545 is busy, the wizard uses
the next free port and prints it.

### "Invalid or missing setup token"
Open the exact link printed in the terminal. Each run uses a new one-time key. If you closed the terminal,
run `node ONDC/setup.js` again.

### The install step lists "Add these by hand"
Your project's files didn't look the way the wizard expected, so it didn't change them.
- **Order event:** add the shown lines where your site changes an order:
  `require('../plugins').emit('order.updated', { orderId, channel })`.
- **Sidebar:** add the shown lines to your admin sidebar.

### "Plugin migration failed" or plugin tables missing
The first migration needs `products.ondc_domain`. Fix the database in the Database step (or with MetaConsole AI),
then press **Create plugin tables**.

## Credentials

### "Restart needed"
The value is saved, but the running backend still has the old one. Restart the backend.

### BPP_SIGN_PUB_KEY "does not match"
The two signing keys are not a pair. Generate a new pair in the wizard and register the new public key with ONDC.

## MetaConsole AI

| Message | Fix |
|---|---|
| needs the Anthropic SDK | Press **Install it** in the wizard, or run `cd backend && npm install @anthropic-ai/sdk` |
| rejected the API key | Check the key belongs to the provider you chose |
| Unknown model | Clear the model field to use the default, or enter a current model id |
| Blocked statement | Only additive SQL can run. Do the rest by hand from "Needs a person" |

## Admin panel

### "ONDC network" is not in the sidebar after Finish
Restart the backend and the frontend dev server, then refresh the browser.

### Every ONDC page sends me to the Setup wizard
Setup isn't finished on this database. On a new server, open **Admin → ONDC network → Setup wizard** once and press
**Finish**, or run `node ONDC/setup.js` there.

### Buyer apps don't get order status updates
Your site doesn't emit order events yet. See "Add these by hand" above.
