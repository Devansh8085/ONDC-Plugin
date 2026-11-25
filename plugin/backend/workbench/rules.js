"use strict";
/**
 * Checks a payload against ONDC's own rule file (workbench/specs/<domain>/rules.json)
 * and OpenAPI types (schemas.json). A rule that cannot be read is counted as
 * "not checked" — it is never treated as passed.
 */
const { WorkbenchError, loadRules, loadSchemas } = require('./specs');

// loaded on first use: a missing library must not stop the plugin from starting
let lib = null;
const jsonpath = () => {
  if (!lib) {
  try { lib = require('jsonpath'); } catch { throw new WorkbenchError(503, 'The jsonpath library is not installed. In the backend run: npm install jsonpath@1.1.1'); }
  }
  return lib;
};

class CannotCheck extends Error {
}
/** ONDC's rule file escapes backslashes twice. */
const toRegex = (source) => new RegExp(source.replaceAll('\\\\', '\\'));
function query(doc, path) {
  if (path.startsWith('$._'))
    throw new CannotCheck(`needs outside data: ${path}`);
  if (doc === null || typeof doc !== 'object')
    return [];
  try {
    return jsonpath().query(doc, path);
  }
  catch (e) {
    if (e instanceof WorkbenchError) throw e;
    throw new CannotCheck(`path not readable: ${path}`);
  }
}
function values(name, vars, doc) {
  if (!(name in vars))
    throw new CannotCheck(`unknown name: ${name}`);
  const v = vars[name];
  if (typeof v === 'string' && v.startsWith('$'))
    return query(doc, v);
  return Array.isArray(v) ? v : [v];
}
const str = (v) => (typeof v === 'object' ? JSON.stringify(v) : String(v));
const BINARY = {
  'all in': (a, b) => a.every((x) => b.some((y) => str(x) === str(y))),
  'any in': (a, b) => a.some((x) => b.some((y) => str(x) === str(y))),
  'none in': (a, b) => !a.some((x) => b.some((y) => str(x) === str(y))),
  'equal to': (a, b) => a.length === b.length && a.every((x, i) => str(x) === str(b[i])),
  'follow regex': (a, b) => b.map((r) => toRegex(str(r))).every((re) => a.every((x) => re.test(str(x)))),
};
const UNARY = {
  'are present': (a) => a.length > 0 && a.every((x) => x !== null && x !== undefined),
  'are unique': (a) => new Set(a.map(str)).size === a.length,
};
/** Grammar: or := and (|| and)*; and := not (&& not)*; not := ! not | ( or ) | test */
function evaluate(expression, vars, doc) {
  const tokens = expression.match(/\|\||&&|!|\(|\)|[^\s()!&|]+/g) ?? [];
  if (!tokens.length)
    throw new CannotCheck('empty rule');
  let i = 0;
  const unreadable = () => new CannotCheck(`rule not readable: ${expression}`);
  const test = () => {
    const left = tokens[i++];
    const op = `${tokens[i] ?? ''} ${tokens[i + 1] ?? ''}`;
    i += 2;
    if (!left)
      throw unreadable();
    const unary = UNARY[op];
    if (unary)
      return unary(values(left, vars, doc));
    const binary = BINARY[op];
    const right = tokens[i++];
    if (!binary || !right)
      throw unreadable();
    return binary(values(left, vars, doc), values(right, vars, doc));
  };
  const not = () => {
    if (tokens[i] === '!') {
      i++;
      return !not();
    }
    if (tokens[i] === '(') {
      i++;
      const v = or();
      if (tokens[i++] !== ')')
        throw unreadable();
      return v;
    }
    return test();
  };
  const and = () => {
    let v = not();
    while (tokens[i] === '&&') {
      i++;
      const r = not();
      v = v && r;
    }
    return v;
  };
  const or = () => {
    let v = and();
    while (tokens[i] === '||') {
      i++;
      const r = and();
      v = v || r;
    }
    return v;
  };
  const result = or();
  if (i !== tokens.length)
    throw unreadable();
  return result;
}
function scopePaths(doc, path) {
  query(doc, path); // same readability checks as any other path
  if (doc === null || typeof doc !== 'object')
    return [];
  return jsonpath().paths(doc, path).map((p) => jsonpath().stringify(p));
}
function narrowVars(vars, narrow) {
  if (!narrow)
    return vars;
  const out = {};
  for (const [k, v] of Object.entries(vars)) {
    out[k] = typeof v === 'string' && v.startsWith(narrow.from) && !/^[\w-]/.test(v.slice(narrow.from.length)) ? narrow.to + v.slice(narrow.from.length) : v;
  }
  return out;
}
const reason = (e) => (e instanceof Error ? e.message : String(e));
function runRule(node, inherited, doc, trail, out, narrowed = null) {
  const name = trail ? `${trail} > ${node['_NAME_']}` : String(node['_NAME_']);
  const own = {};
  for (const [k, v] of Object.entries(node))
    if (!k.startsWith('_'))
      own[k] = v;
  const vars = { ...inherited, ...narrowVars(own, narrowed) };
  // A scope runs the rule once per matching node, and not at all when there is none.
  // Paths inside it stay absolute; one that starts with the scope is narrowed to that node.
  let scopes = [null];
  try {
    if (node['_SCOPE_'])
      scopes = scopePaths(doc, String(node['_SCOPE_']));
  }
  catch (e) {
    if (e instanceof WorkbenchError) throw e;
    out.notChecked.push(`${name}: ${reason(e)}`);
    return;
  }
  for (const scope of scopes) {
    const narrow = scope === null ? narrowed : { from: String(node['_SCOPE_']), to: scope };
    const scoped = scope === null ? vars : narrowVars(vars, narrow);
    try {
      if (node['_CONTINUE_'] && evaluate(String(node['_CONTINUE_']), scoped, doc))
        continue;
      const body = node['_RETURN_'];
      if (Array.isArray(body)) {
        for (const child of body)
          runRule(child, scoped, doc, name, out, narrow);
        continue;
      }
      out.checked++;
      if (!evaluate(String(body ?? ''), scoped, doc)) {
        const attr = vars['attr'];
        const path = typeof attr === 'string' && attr.startsWith('$') ? attr : undefined;
        out.issues.push({
          layer: 'rule',
          rule: String(node['_NAME_']),
          message: String(node['_DESCRIPTION_'] ?? `Rule failed: ${String(body).trim()}`),
          ...(path ? { path } : {}),
        });
      }
    }
    catch (e) {
      if (e instanceof WorkbenchError) throw e;
      out.notChecked.push(`${name}: ${reason(e)}`);
    }
  }
}
const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
function checkType(schema, value, path, out) {
  if (!schema || value === undefined)
    return;
  out.checked++;
  const t = typeOf(value);
  const want = schema.type;
  const ok = !want ||
    want === t ||
    (want === 'number' && t === 'number') ||
    (want === 'integer' && Number.isInteger(value));
  if (!ok) {
    out.issues.push({
      layer: 'schema',
      rule: 'TYPE',
      path,
      message: `Should be ${want}, but is ${t}`,
    });
    return;
  }
  if (t === 'array') {
    value.forEach((v, i) => checkType(schema.items, v, `${path}[${i}]`, out));
  }
  else if (t === 'object') {
    const obj = value;
    for (const key of schema.required ?? []) {
      if (obj[key] === undefined) {
        out.issues.push({
          layer: 'schema',
          rule: 'REQUIRED',
          path: `${path}.${key}`,
          message: 'Required field is missing',
        });
      }
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      checkType(sub, obj[key], `${path}.${key}`, out);
    }
  }
}
/** Fields no buyer app can do without; ONDC's own rules skip a field that is missing altogether. */
function checkBasics(action, payload, out) {
  const need = (value, path) => {
    out.checked++;
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) {
      out.issues.push({ layer: 'schema', rule: 'REQUIRED', path, message: 'Missing or empty' });
    }
  };
  if (action === 'on_search' && !payload?.error) {
    const providers = payload?.message?.catalog?.['bpp/providers'];
    const at = '$.message.catalog["bpp/providers"]';
    if (Array.isArray(providers) && !providers.length) out.issues.push({ layer: 'schema', rule: 'REQUIRED', path: at, message: 'No seller in the answer. In a refresh pull this means no product changed in the time asked for (2 hours): save a product and run it again' });
    else need(providers, at);
    for (const p of Array.isArray(providers) ? providers : []) {
      need(p?.id, at + '[*].id');
      // opening or closing a store carries its id and time alone
      if (!(p?.items === undefined && ['enable', 'disable'].includes(p?.time?.label))) need(p?.items, at + '[*].items');
      for (const i of Array.isArray(p?.items) ? p.items : []) {
        need(i?.id, at + '[*].items[*].id');
        need(i?.descriptor?.name, at + '[*].items[*].descriptor.name');
        need(i?.price?.value, at + '[*].items[*].price.value');
      }
    }
  }
  if (['on_init', 'on_confirm', 'on_status', 'on_cancel'].includes(action) && !payload?.error) {
    for (const key of ['provider', 'items', 'fulfillments', 'quote'])
      need(payload?.message?.order?.[key], '$.message.order.' + key);
  }
}
function checkPayload(domain, action, payload) {
  const out = { issues: [], checked: 0, notChecked: [] };
  checkBasics(action, payload, out);
  const schema = loadSchemas(domain)[action];
  if (schema)
    checkType(schema, payload, '$', out);
  else
    out.notChecked.push(`schema: ONDC has none for ${action}`);
  const rules = loadRules(domain)['_TESTS_']?.[action];
  if (Array.isArray(rules))
    for (const rule of rules)
      runRule(rule, {}, payload, '', out);
  else
    out.notChecked.push(`rules: ONDC has none for ${action}`);
  // the same rule can fail once per array item
  const seen = new Set();
  out.issues = out.issues.filter((x) => {
    const key = `${x.layer}|${x.rule}|${x.path}|${x.message}`;
    return seen.has(key) ? false : seen.add(key);
  });
  out.notChecked = [...new Set(out.notChecked)];
  return out;
}

module.exports = { checkPayload };
