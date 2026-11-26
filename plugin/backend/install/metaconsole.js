/**
 * MetaConsole AI — proposes the SQL that makes this website's database fit the ONDC plugin.
 *
 * It only PROPOSES. Every statement comes back to the admin for review, passes sqlGuard (additive
 * changes only: new columns, indexes, tables, views), and runs only when the admin presses Apply.
 * It never edits source files and never sees row data — only table structure and the plugin's spec.
 *
 * The API key is used for this one request and never stored or logged.
 *
 * Providers:
 *   claude  official Anthropic SDK (@anthropic-ai/sdk), Claude Opus 5.5 by default, structured JSON output
 *   gemini  Google Generative Language REST API (axios), JSON response mode
 */
const axios = require('axios');
require('../env');
const { TABLES } = require('./schemaSpec');
const sqlGuard = require('./sqlGuard');

const DEFAULT_MODELS = { claude: 'claude-opus-5-5', gemini: 'gemini-3.5-flash' };
const GEMINI_CANDIDATE_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-flash-lite-latest',
  'gemini-flash-latest'
];
const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';

// Resolves AI configuration from plugin environment or request overrides.
const getAiConfig = (overrides = {}) => {
  const envProvider = (process.env.METACONSOLE_AI_PROVIDER || '').trim().toLowerCase();
  const geminiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const claudeKey = (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY || '').trim();

  let provider = (overrides.provider || envProvider).trim().toLowerCase();
  let apiKey = (overrides.apiKey || '').trim();

  if (!provider) {
    if (geminiKey) provider = 'gemini';
    else if (claudeKey) provider = 'claude';
    else provider = 'gemini';
  }

  if (!apiKey) {
    if (provider === 'gemini') apiKey = geminiKey;
    else if (provider === 'claude') apiKey = claudeKey;

    if (!apiKey && provider === 'gemini' && claudeKey) {
      provider = 'claude';
      apiKey = claudeKey;
    } else if (!apiKey && provider === 'claude' && geminiKey) {
      provider = 'gemini';
      apiKey = geminiKey;
    }
  }

  const envModel = (process.env.METACONSOLE_AI_MODEL || '').trim();
  const model = cleanModel(overrides.model || envModel || DEFAULT_MODELS[provider]);

  return { provider, apiKey, model };
};

const getAiStatus = () => {
  const geminiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const claudeKey = (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY || '').trim();
  const configured = Boolean(geminiKey || claudeKey);

  return {
    configured,
    ready: configured
  };
};

// Google retires model ids from time to time (2.5 is closed to new projects), and old ids are
// copied from AI Studio as "models/gemini-…". Normalise what the admin types before using it.
const cleanModel = (model) => String(model || '').trim().replace(/^models\//i, '');

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'Two or three sentences: what is wrong and what the fix does.' },
    strategy: { type: 'string', description: 'How the website data maps onto what the plugin expects.' },
    statements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'Exactly one MySQL statement, no comments, no trailing semicolon.' },
          purpose: { type: 'string', description: 'One line: which problem this fixes.' }
        },
        required: ['sql', 'purpose'],
        additionalProperties: false
      }
    },
    manual_steps: {
      type: 'array',
      items: { type: 'string' },
      description: 'Anything that cannot be fixed with additive SQL (e.g. data that must be copied, code that must change).'
    }
  },
  required: ['summary', 'strategy', 'statements', 'manual_steps'],
  additionalProperties: false
};

const SYSTEM = `You are MetaConsole AI, the setup assistant of a reusable ONDC seller plugin for Express + MySQL e-commerce sites.
The plugin runs fixed SQL against the host website's tables. Your job: given the plugin's requirements and the host's actual
table structure, propose the smallest set of MySQL statements that makes the host database satisfy the requirements
WITHOUT breaking the website that already uses those tables.

Hard limits (statements outside them are rejected automatically, so do not propose them):
- Allowed, and only on objects whose name starts with ondcp_ (the plugin's own): ALTER TABLE ondcp_t ADD ...; CREATE TABLE IF NOT EXISTS ondcp_t ...;
  CREATE OR REPLACE VIEW ondcp_v AS SELECT ... The website's own tables are never changed by a statement here.
- Forbidden: DROP, DELETE, UPDATE, INSERT, TRUNCATE, RENAME, MODIFY, CHANGE, triggers, procedures, users, comments, multiple statements.
- Because MODIFY/CHANGE are forbidden, an ENUM that lacks a value, a NOT NULL column that must be nullable, or a plain column that must
  be GENERATED cannot be fixed here: list each one in manual_steps with the exact statement the owner should review and run by hand.

How to choose a fix:
- Column missing but the same data exists under another name or in another table: CREATE OR REPLACE VIEW ondcp_v_<table> over the
  website's table with the expected column aliases (e.g. CREATE OR REPLACE VIEW ondcp_v_products AS SELECT id, name AS title, ... FROM products).
- Column or table missing and no equivalent: do NOT add it to the website's table. Put it in manual_steps with the exact statement
  for the owner to review and run by hand, and say that connecting the site through the data mapping avoids it.
- Table missing but an equivalent table exists under another name: CREATE OR REPLACE VIEW ondcp_v_<name> with column aliases.
  Views are read-only for the plugin in practice; if the plugin also WRITES that table (orders, order_items, order_status_history,
  inventory_transactions, inventory_stock.quantity_on_hand), say in manual_steps that a view is not enough.
- Table missing with no equivalent: CREATE TABLE IF NOT EXISTS with the columns the plugin uses and sensible types/defaults.
- Never touch the plugin's own data tables (ondcp_transactions, ondcp_orders, ...): only make new ondcp_v_* views.
Keep MySQL 8 / MariaDB 10.4+ compatible syntax. Return JSON matching the schema.`;

const buildPrompt = (schema, notes) => {
  const spec = TABLES.map((t) => ({
    table: t.name, optional: Boolean(t.optional), purpose: t.purpose, required_columns: t.hard,
    nice_to_have_columns: t.soft || [], rules: (t.rules || []).map((r) => ({ column: r.column, ...r }))
  }));
  const issues = schema.tables.filter((t) => !t.ok).map((t) => ({
    table: t.name, exists: t.exists, optional: t.optional, missing_columns: t.missing, problems: t.problems
  }));
  return [
    'PLUGIN REQUIREMENTS:', JSON.stringify(spec),
    '', 'PROBLEMS FOUND BY THE INSTALLER:', JSON.stringify(issues),
    '', `HOST DATABASE "${schema.database}" STRUCTURE (every table, columns as name type nullability extra):`, JSON.stringify(schema._structure),
    notes ? `\nNOTES FROM THE SITE OWNER:\n${String(notes).slice(0, 2000)}` : ''
  ].join('\n');
};

class AiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const askClaude = async ({ apiKey, model, prompt, system = SYSTEM, schema = OUTPUT_SCHEMA }) => {
  let sdk;
  try {
    sdk = require('@anthropic-ai/sdk');
  } catch {
    throw new AiError(503, 'The Claude option needs the Anthropic SDK on the server: run  npm install @anthropic-ai/sdk  in backend/.');
  }
  const Anthropic = sdk.default || sdk;
  const client = new Anthropic({ apiKey });
  try {
    const message = await client.beta.messages.stream({
      model,
      max_tokens: 32000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'high', format: { type: 'json_schema', schema } },
      system,
      messages: [{ role: 'user', content: prompt }]
    }).finalMessage();
    if (message.stop_reason === 'refusal') throw new AiError(422, 'Claude declined this request. Try again, or switch to Gemini.');
    if (message.stop_reason === 'max_tokens') throw new AiError(502, 'The answer was cut off. Try again with fewer notes.');
    return message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  } catch (err) {
    if (err instanceof AiError) throw err;
    if (err instanceof Anthropic.AuthenticationError) throw new AiError(401, 'Claude rejected the API key.');
    if (err instanceof Anthropic.PermissionDeniedError) throw new AiError(403, 'This API key cannot use that model.');
    if (err instanceof Anthropic.NotFoundError) throw new AiError(400, `Unknown Claude model "${model}".`);
    if (err instanceof Anthropic.RateLimitError) throw new AiError(429, 'Claude rate limit reached — wait a minute and try again.');
    if (err instanceof Anthropic.BadRequestError) throw new AiError(400, `Claude refused the request: ${err.message}`);
    if (err instanceof Anthropic.APIError) throw new AiError(502, `Claude API error ${err.status ?? ''}: ${err.message}`);
    throw new AiError(502, `Could not reach Claude: ${err.message}`);
  }
};

const askGemini = async ({ apiKey, model, prompt, system = SYSTEM, schema = OUTPUT_SCHEMA }) => {
  try {
    const { data } = await axios.post(
      `${GEMINI_API}/models/${encodeURIComponent(model)}:generateContent`,
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: `${prompt}\n\nReply with JSON only, shaped exactly like this JSON Schema:\n${JSON.stringify(schema)}` }] }],
        generationConfig: { responseMimeType: 'application/json' }
      },
      { headers: { 'x-goog-api-key': apiKey }, timeout: 5 * 60 * 1000 }
    );
    const candidate = data?.candidates?.[0];
    if (!candidate) throw new AiError(422, `Gemini returned no answer${data?.promptFeedback?.blockReason ? ` (${data.promptFeedback.blockReason})` : ''}.`);
    return (candidate.content?.parts || []).map((p) => p.text || '').join('');
  } catch (err) {
    if (err instanceof AiError) throw err;
    const status = err.response?.status;
    const msg = err.response?.data?.error?.message || err.message;
    if (status === 400 && /api key/i.test(msg)) throw new AiError(401, 'MetaConsole AI authentication error.');
    if (status === 503 || (status === 429 && !/quota exceeded.*billing/i.test(msg))) {
      const error = new AiError(503, 'MetaConsole AI engine is temporarily busy.');
      error.isTransient = true;
      throw error;
    }
    if (status === 403 || status === 404) {
      const error = new AiError(400, 'MetaConsole AI service temporarily unavailable.');
      error.modelNotFound = true;
      throw error;
    }
    if (status === 429) throw new AiError(429, 'MetaConsole AI rate limit reached — wait a minute and try again.');
    throw new AiError(502, `MetaConsole AI error${status ? ` ${status}` : ''}: ${msg}`);
  }
};

/** The generateContent models this Gemini key can actually use, best for code first. */
const listGeminiModels = async (apiKey) => {
  let data;
  try {
    ({ data } = await axios.get(`${GEMINI_API}/models`, {
      headers: { 'x-goog-api-key': String(apiKey).trim() },
      params: { pageSize: 1000 },
      timeout: 60 * 1000
    }));
  } catch (err) {
    const status = err.response?.status;
    const msg = err.response?.data?.error?.message || err.message;
    if (status === 400 && /api key/i.test(msg)) throw new AiError(401, 'Gemini rejected the API key.');
    if (status === 403) throw new AiError(403, 'This API key cannot list Gemini models.');
    throw new AiError(502, `Could not list Gemini models${status ? ` (${status})` : ''}: ${msg}`);
  }
  return (data?.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => {
      const id = String(m.name || '').replace(/^models\//, '');
      return { id, name: m.displayName || id, description: m.description || '' };
    })
    .filter((m) => m.id && !/embedding|aqa|imagen|veo/i.test(m.id))
    .sort((a, b) => {
      const score = (id) => (/pro/i.test(id) ? 0 : /flash/i.test(id) ? 1 : 2);
      return score(a.id) - score(b.id) || a.id.localeCompare(b.id);
    });
};

/** Models the chosen provider can use with this key (Claude ids live in the SDK, so none listed). */
const listModels = async ({ provider, apiKey } = {}) => {
  const cfg = getAiConfig({ provider, apiKey });
  if (cfg.provider !== 'gemini') throw new AiError(400, 'Choose Gemini to list models.');
  if (!cfg.apiKey || cfg.apiKey.length < 10) {
    throw new AiError(400, 'GEMINI_API_KEY is not set in the plugin .env file.');
  }
  return listGeminiModels(cfg.apiKey);
};

/**
 * One JSON answer from the configured provider (keys and provider from the plugin .env unless given),
 * walking the Gemini fallback models on a busy or retired model.
 */
const askJson = async ({ provider: reqProvider, apiKey: reqApiKey, model: reqModel, prompt, system, schema }) => {
  const cfg = getAiConfig({ provider: reqProvider, apiKey: reqApiKey, model: reqModel });
  const { provider, apiKey } = cfg;
  if (!['claude', 'gemini'].includes(provider)) {
    throw new AiError(400, 'Invalid AI provider. Use "gemini" or "claude" in the plugin .env file.');
  }
  if (!apiKey || apiKey.length < 10) {
    throw new AiError(400, 'MetaConsole AI has no API key. Enter a Gemini or Claude key, or add GEMINI_API_KEY (or ANTHROPIC_API_KEY) to backend/src/plugins/ondc/.env and restart the backend.');
  }
  const ask = provider === 'claude' ? askClaude : askGemini;

  // Candidate models, with automatic fallbacks for high-demand spikes (503 / 429 / 404)
  const modelsToTry = [cfg.model];
  if (provider === 'gemini') {
    for (const fb of GEMINI_CANDIDATE_MODELS) {
      if (!modelsToTry.includes(fb)) modelsToTry.push(fb);
    }
  }

  let text;
  let lastError = null;
  for (let i = 0; i < modelsToTry.length; i += 1) {
    const candidateModel = modelsToTry[i];
    try {
      text = await ask({ apiKey, model: candidateModel, prompt, system, schema });
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (err.status === 401 || err.status === 422) throw err;
      if (i < modelsToTry.length - 1) {
        console.warn(`[ondc.ai] Model "${candidateModel}" failed (${err.message}). Trying fallback model "${modelsToTry[i + 1]}"...`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  if (!text) throw lastError || new AiError(502, 'Could not reach AI provider with any available model.');
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new AiError(502, 'The AI answer was not valid JSON. Try again.');
  }
};

/** Ask the chosen provider for a fix plan; reads keys and provider from plugin .env if not supplied. */
const propose = async ({ provider, apiKey, model, notes, schema } = {}) => {
  const plan = await askJson({ provider, apiKey, model, prompt: buildPrompt(schema, notes) });
  const statements = (Array.isArray(plan.statements) ? plan.statements : []).map((s, i) => {
    const verdict = sqlGuard.check(s?.sql);
    return { id: i + 1, sql: verdict.sql, purpose: String(s?.purpose || ''), allowed: verdict.ok, kind: verdict.kind || null, reason: verdict.reason || null };
  });
  return {
    provider: 'metaconsole', model: 'engine',
    summary: String(plan.summary || ''), strategy: String(plan.strategy || ''),
    statements,
    manual_steps: (Array.isArray(plan.manual_steps) ? plan.manual_steps : []).map(String)
  };
};

/* ───────────────────────── mapping drafts ───────────────────────── */

const MAPPING_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'Two or three sentences: which tables hold the products, variants, stock and orders.' },
    mapping_json: { type: 'string', description: 'The complete ondc.mapping.json, as JSON text.' },
    confidence: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'e.g. products.fields.base_price or orders.statusMap' },
          level: { type: 'string', enum: ['high', 'medium', 'low'] },
          reason: { type: 'string', description: 'One line: why this column, or what is uncertain.' }
        },
        required: ['path', 'level', 'reason'],
        additionalProperties: false
      }
    },
    manual_steps: { type: 'array', items: { type: 'string' }, description: 'What the owner must still decide or check.' }
  },
  required: ['summary', 'mapping_json', 'confidence', 'manual_steps'],
  additionalProperties: false
};

const MAPPING_SYSTEM = `You are MetaConsole AI, the setup assistant of a reusable ONDC seller plugin.
The plugin reads and writes the host website's database ONLY through a JSON mapping (ondc.mapping.json) that you write.
The website's code and tables are never changed. You see table and column names and types, never row data.

Write a mapping that:
- picks the table holding sellable products, and a filter for the ones on sale (e.g. status = 'active') when a column shows it;
- picks the variants/SKUs table (omit variants.table when the product row itself is the sellable unit);
- maps every canonical field you can find a column for, using only the expressions listed in the spec;
  money stored in paise/cents is converted with {"divide": [column, 100]};
- uses {"const": value} for values the site does not keep but ONDC needs (time_to_ship in days, package weight in grams,
  package dimensions in cm, hsn_code, tax_rate_percent) and marks each such guess as low confidence;
- products need an ONDC category: when the site's category names are not ONDC category names, translate them with
  {"map": [category name expression, {"site category": "ONDC category"}]} on categories.fields.ondc_category_code (low confidence);
- maps stock to a plain column (on the variants table, or a stock table with key and variantKey);
- maps orders/orderLines/statusHistory to the tables where the website keeps its own orders, with plain columns only,
  fills every NOT NULL column without a default through "columns" or "fixed", and translates every plugin status in statusMap
  to a value the site's status column accepts (respect ENUM values exactly);
- on a multi-vendor site (products point at a store / seller / vendor table) adds "providers": { table, key, productKey (the products
  column), filter (active, approved sellers only), fields { name, phone, email, logo, pan, street, locality, city, state, pincode,
  latitude, longitude }, joins: [{ table, column, parent, filter, required, fields }] for addresses or approvals kept in other tables };
- sets orders.amountsIn / orderLines.amountsIn to "paise" when amounts are stored as integers in paise.
Never reference tables that start with ondc_ or plugin_. Never invent tables or columns.
Give a confidence entry for every mapped field that is not obvious, and for each section. Return JSON matching the schema.`;

const buildMappingPrompt = ({ tables, spec, example, notes, previous }) => [
  'CANONICAL FIELDS THE PLUGIN NEEDS (required / recommended / optional, per section):', JSON.stringify(spec.canonical),
  '', 'PLUGIN ORDER STATUSES (every one needs a statusMap entry):', JSON.stringify(spec.statuses),
  '', 'EXPRESSIONS: "column" | {"col": c} | {"const": v} | {"concat": [e…]} | {"coalesce": [e…]} | {"multiply": [a, b]} | {"divide": [a, b]} | {"json": ["column", "$.path"]} | {"map": [expr, {"site value": "result"}, default?]}',
  'ENUM columns: use only values the column really has (they are listed with the type).',
  'Filters: [{"column": c, "equals": v} | {"column": c, "in": [v…]} | {"column": c, "isNull": true} | {"column": c, "notNull": true}]',
  '', 'AN EXAMPLE MAPPING FOR ANOTHER SHOP (shape only; its table names are not this site\'s):', JSON.stringify(example),
  '', 'THIS WEBSITE\'S TABLES (name, then columns as name type nullability default extra):', JSON.stringify(tables),
  previous ? `\nYOUR PREVIOUS DRAFT FAILED VALIDATION AGAINST THE LIVE DATABASE. Fix exactly these errors:\n${JSON.stringify(previous.errors)}\nPrevious draft:\n${previous.mapping}` : '',
  notes ? `\nNOTES FROM THE SITE OWNER:\n${String(notes).slice(0, 2000)}` : ''
].join('\n');

/**
 * Draft an ondc.mapping.json for this site. `validate(mapping)` checks it against the live database;
 * a draft with errors is sent back once with the errors listed. Returns the draft with its
 * validation, so the owner reviews it before anything is saved.
 */
const draftMapping = async ({ provider, apiKey, model, notes, tables, spec, example, validate } = {}) => {
  let previous = null;
  for (let round = 0; round < 2; round += 1) {
    const answer = await askJson({
      provider, apiKey, model, system: MAPPING_SYSTEM, schema: MAPPING_SCHEMA,
      prompt: buildMappingPrompt({ tables, spec, example, notes, previous })
    });
    let mapping;
    try {
      mapping = JSON.parse(String(answer.mapping_json || ''));
    } catch {
      previous = { errors: [{ path: '', message: 'mapping_json is not valid JSON' }], mapping: String(answer.mapping_json || '').slice(0, 20000) };
      continue;
    }
    const validation = await validate(mapping);
    if (validation.ok || round === 1) {
      return {
        summary: String(answer.summary || ''),
        mapping,
        confidence: (Array.isArray(answer.confidence) ? answer.confidence : []).map((c) => ({
          path: String(c.path || ''), level: ['high', 'medium', 'low'].includes(c.level) ? c.level : 'medium', reason: String(c.reason || '')
        })),
        manual_steps: (Array.isArray(answer.manual_steps) ? answer.manual_steps : []).map(String),
        validation,
        repaired: round === 1
      };
    }
    previous = { errors: validation.errors, mapping: JSON.stringify(mapping) };
  }
  throw new AiError(502, 'MetaConsole AI could not produce a mapping. Try again, or add notes about your tables.');
};

/* ───────────────────────── catalogue data fixes ───────────────────────── */

const CATALOG_FIX_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'One or two sentences on what was filled in.' },
    categories: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'The group key exactly as given.' },
          ondc_category: { type: 'string', description: 'One name copied exactly from that group\'s allowed list.' },
          level: { type: 'string', enum: ['high', 'medium', 'low'] },
          reason: { type: 'string' }
        },
        required: ['key', 'ondc_category', 'level', 'reason'],
        additionalProperties: false
      }
    },
    products: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          product_id: { type: 'string' },
          length_cm: { type: 'number' },
          width_cm: { type: 'number' },
          height_cm: { type: 'number' },
          weight_g: { type: 'number' },
          level: { type: 'string', enum: ['high', 'medium', 'low'] },
          reason: { type: 'string' }
        },
        required: ['product_id', 'length_cm', 'width_cm', 'height_cm', 'weight_g', 'level', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['summary', 'categories', 'products'],
  additionalProperties: false
};

const CATALOG_FIX_SYSTEM = `You are MetaConsole AI, the setup assistant of an ONDC seller plugin.
Some products cannot be published on ONDC because data is missing. Fill the gaps from public catalogue
information only (titles, category names, variant names, material); you never see customers, orders or prices.
- Category groups: for each group pick the ONE ONDC category from that group's allowed list that best describes
  the shop category and its sample products. Copy the name exactly; never invent one.
- Products: estimate the SHIPPING PACKAGE (folded and boxed as a courier would carry it), in centimetres, and the
  packed weight in grams, from the product type, size and material. Be realistic for Indian handloom and textile
  goods (a folded saree is about 35x28x5 cm and 600-900 g; a cushion cover 45x45x2 cm and 150 g; a bedsheet set
  40x30x8 cm and 1500 g; a lehenga set 45x35x12 cm and 2500 g).
- Mark each answer high, medium or low confidence, with a one-line reason. Return JSON matching the schema.`;

/**
 * Draft fixes for product data that holds items back from ONDC: an ONDC category per shop-category group
 * (from the allowed list only) and package dimensions + weight per product. Nothing is saved here; the
 * caller validates every value and the admin applies what they accept.
 */
const draftCatalogFix = async ({ provider, apiKey, model, groups, products } = {}) => {
  const prompt = [
    'CATEGORY GROUPS (key, domain, shop category, sample products, allowed ONDC categories for that domain):',
    JSON.stringify(groups),
    '', 'PRODUCTS NEEDING A PACKAGE SIZE AND WEIGHT (product_id, title, category, variants, material):',
    JSON.stringify(products)
  ].join('\n');
  const answer = await askJson({ provider, apiKey, model, system: CATALOG_FIX_SYSTEM, schema: CATALOG_FIX_SCHEMA, prompt });
  return {
    summary: String(answer.summary || ''),
    categories: Array.isArray(answer.categories) ? answer.categories : [],
    products: Array.isArray(answer.products) ? answer.products : []
  };
};

module.exports = { propose, draftMapping, draftCatalogFix, listModels, getAiConfig, getAiStatus, AiError, DEFAULT_MODELS };
