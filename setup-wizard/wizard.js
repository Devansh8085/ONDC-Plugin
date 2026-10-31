/* ONDC setup wizard — talks to ONDC/setup.js on this computer. No framework, no build step. */
(() => {
  'use strict';

  /* ---------- token & api ---------- */
  const params = new URLSearchParams(location.search);
  let token = params.get('t') || '';
  try {
    if (token) sessionStorage.setItem('ondc-setup-token', token);
    else token = sessionStorage.getItem('ondc-setup-token') || '';
  } catch { /* private mode: keep it in memory */ }
  if (params.get('t')) history.replaceState(null, '', '/ONDC');

  const api = async (method, url, body) => {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Setup-Token': token },
      body: body ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) throw new Error((data && data.message) || `Request failed (${res.status})`);
    return data;
  };

  /* ---------- helpers ---------- */
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ICON = {
    search: '<path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35"/>',
    box: '<path d="M21 8 12 3 3 8v8l9 5 9-5V8Z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
    key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M17 6l3 3M15 8l2 2"/>',
    db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
    spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"/>',
    flag: '<path d="M5 21V4h11l-1.5 4L16 12H5"/>',
    check: '<path d="M5 12.5 10 17.5 19 7"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    shield: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/>'
  };
  const icon = (n) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[n] || ''}</svg>`;
  let toastTimer;
  const toast = (msg) => {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('on'), 3200);
  };
  const badge = (tone, text) => `<span class="badge b-${tone}">${esc(text)}</span>`;
  const STATE = { ok: ['ok', 'Set'], missing: ['bad', 'Missing'], invalid: ['bad', 'Invalid'], restart: ['warn', 'Restart needed'], empty: ['neu', 'Optional'] };

  /* ---------- state ---------- */
  const STEPS = [
    { key: 'welcome', label: 'Welcome', sub: 'Check your project', icon: 'search' },
    { key: 'install', label: 'Install', sub: 'Plugin into your project', icon: 'box' },
    { key: 'env', label: 'Credentials', sub: 'Keys & seller details', icon: 'key' },
    { key: 'db', label: 'Database', sub: 'Tables & columns', icon: 'db' },
    { key: 'ai', label: 'MetaConsole AI', sub: 'Only if something is off', icon: 'spark' },
    { key: 'finish', label: 'Finish', sub: 'Go to your admin', icon: 'flag' }
  ];
  const S = {
    step: 'welcome', busy: '', error: '',
    detect: null, install: null, env: null, envEdits: {}, schema: null,
    ai: null, provider: 'gemini', apiKey: '', model: '', notes: '', saveKey: true, plan: null, picked: new Set(), apply: null, manualSql: '',
    finish: null
  };
  const set = (patch) => { Object.assign(S, patch); render(); };
  const go = (step) => { S.error = ''; S.step = step; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); onEnter(step); };
  const run = async (name, fn) => {
    S.busy = name; S.error = ''; render();
    try { await fn(); } catch (err) { S.error = err.message; } finally { S.busy = ''; render(); }
  };
  const spinner = (name, label) => (S.busy === name ? `<span class="spin"></span>${esc(label)}` : null);

  /* ---------- steps ---------- */
  const renderRail = () => {
    // strictly in order: steps before the current one are done, the current one is highlighted,
    // later ones are still to come (MetaConsole AI shows as skipped when the database already matched)
    const at = STEPS.findIndex((s) => s.key === S.step);
    const allDone = Boolean(S.closing);
    $('#steps').innerHTML = STEPS.map((s, i) => {
      const skipped = s.key === 'ai' && i < at && S.schema?.ready && !S.plan;
      const done = allDone || (i < at && !skipped);
      const cls = !allDone && i === at ? 'on' : done ? 'done' : skipped ? 'skip' : '';
      const mark = done ? icon('check') : skipped ? '–' : i + 1;
      return `<li class="${cls}"><span class="n">${mark}</span><span><b>${esc(s.label)}</b><small>${esc(skipped ? 'Not needed — your database matched' : s.sub)}</small></span></li>`;
    }).join('');
    if (S.detect?.package?.version) $('#brand-version').textContent = `Setup wizard · v${S.detect.package.version}`;
  };

  const errorBox = () => (S.error ? `<div class="alert bad"><b>Something went wrong.</b>&nbsp;${esc(S.error)}</div>` : '');
  const head = (eyebrow, title, text) => `<header class="head"><p class="eyebrow">${esc(eyebrow)}</p><h1>${esc(title)}</h1>${text ? `<p>${text}</p>` : ''}</header>`;

  // missing plugin dependencies: one button, then a live progress bar; the step unlocks by itself when done
  const depsCard = (dep) => {
    if (!dep) return '';
    const running = dep.status === 'running';
    if (dep.ready && !S.depsJustDone) return '';
    if (dep.ready) {
      return `<section class="deps ok"><span class="deps-ico">${icon('check')}</span><div class="deps-t"><b>All dependencies installed</b><span>The plugin has everything it needs. You can continue.</span></div></section>`;
    }
    if (running) {
      return `<section class="deps run" aria-live="polite">
        <div class="deps-top"><div class="deps-t"><b>Installing dependencies…</b><span>${dep.total > 1 ? `Step ${Math.min(dep.done + 1, dep.total)} of ${dep.total}` : 'This can take a minute'} · keep this page open</span></div><span class="pct">${dep.percent}<small>%</small></span></div>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${dep.percent}"><i style="width:${dep.percent}%"></i></div>
      </section>`;
    }
    return `<section class="deps ${dep.status === 'error' ? 'bad' : 'warn'}">
      <span class="deps-ico">${dep.status === 'error' ? '!' : icon('box')}</span>
      <div class="deps-t"><b>${dep.missing} missing ${dep.missing === 1 ? 'dependency' : 'dependencies'} for the plugin</b>
        <span>${dep.status === 'error' ? esc(dep.error || 'The install did not finish.') : 'Install them to continue. They are added to your project with npm.'}</span></div>
      <button class="btn btn-p" data-act="deps-install">${dep.status === 'error' ? 'Try again' : 'Install now'}</button>
    </section>`;
  };

  const viewWelcome = () => {
    const d = S.detect;
    if (!d) return `<div class="card"><div class="card-b">${S.error ? errorBox() : '<ul class="list"><li><span class="mark run"></span><span class="t">Looking at your project…</span></li></ul>'}</div></div>`;
    // install / repair / update need the install step; "current" means everything is in place → just Next
    const action = { install: `Install ${d.package.name}`, repair: 'Install missing parts', update: `Update to v${d.package.version}` }[d.mode];
    const note = {
      install: 'Installs into backend/src/plugins and frontend/src/plugins — creates them if needed.',
      repair: 'Some parts of the plugin are missing. Installing adds them back; your plugin settings (.env) are kept.',
      update: 'The current version is backed up first. Your plugin settings (.env) are kept.',
      current: 'Everything is installed. Continue to check your credentials and database.'
    }[d.mode];
    return `
      <section class="hero">
        <span class="chip gold"><span class="dot"></span>${{ update: 'Update available', install: 'Ready to install', repair: 'Needs attention', current: 'Installed' }[d.mode]}</span>
        <h1>Sell on India’s open commerce network</h1>
        <p>This wizard puts ${esc(d.package.name)} into <b>${esc(d.project)}</b> and walks you through credentials, a database check and going live. Nothing changes until you press the button below.</p>
        <div class="meta">
          <span>Package <b>v${esc(d.package.version || '?')}</b></span>
          <span>Installed <b>${d.installed ? `v${esc(d.installed.version)}` : 'not yet'}</b></span>
          <span>Backend <b>${esc(d.paths.backend || '—')}</b></span>
          <span>Frontend <b>${esc(d.paths.frontend || '—')}</b></span>
        </div>
      </section>
      <section class="card">
        <div class="card-h"><div class="row"><span class="ico">${icon('shield')}</span><div><h2>Your project</h2><p>Everything the plugin needs before it can be installed.</p></div></div></div>
        <div class="card-b"><ul class="list">${d.checks.map((c) => `
          <li><span class="mark ${c.ok ? (c.info ? 'info' : 'ok') : 'bad'}">${c.ok ? '✓' : '!'}</span>
            <span><span class="t">${esc(c.label)}</span><br><span class="d">${esc(c.detail)}</span></span></li>`).join('')}
        </ul></div>
      </section>
      ${depsCard(d.deps)}
      ${d.warnings.map((w) => `<div class="alert warn">${esc(w)}</div>`).join('')}
      ${errorBox()}
      <div class="actions">
        <span class="d" style="color:var(--tx2);font-size:13px">${esc(note)}</span>
        <div class="right">
          ${d.mode === 'update' ? `<button class="btn btn-g" data-act="skip-install" ${d.ready ? '' : 'disabled'}>Keep v${esc(d.installed.version)} — Next</button>` : ''}
          ${d.mode === 'current'
            ? `<button class="btn btn-p btn-lg" data-act="skip-install" ${d.ready ? '' : 'disabled'}>Next ${icon('chev')}</button>`
            : `<button class="btn btn-p btn-lg" data-act="install" ${d.ready && !S.busy ? '' : 'disabled'}>${spinner('install', 'Installing…') || esc(action)}</button>`}
        </div>
      </div>`;
  };

  const viewInstall = () => {
    const r = S.install;
    const d = S.detect;
    const mark = { done: 'ok', warn: 'warn', error: 'bad' };
    // no install ran in this session (the plugin was already in place): show what is installed, no spinner
    if (!r && S.busy !== 'install') {
      return `${head('Step 2', 'Plugin installed', `${esc(d?.package?.name || 'The plugin')} v${esc(d?.installed?.version || d?.package?.version || '')} is already in your project.`)}
        <section class="card"><div class="card-b"><ul class="list">
          <li><span class="mark ok">✓</span><span><span class="t">Backend</span><br><span class="d mono">${esc(d?.paths?.pluginBackend || '')}</span></span></li>
          <li><span class="mark ok">✓</span><span><span class="t">Frontend</span><br><span class="d mono">${esc(d?.paths?.pluginFrontend || '')}</span></span></li>
          <li><span class="mark ok">✓</span><span><span class="t">Plugin loaders</span><br><span class="d">Your site loads the plugin</span></span></li>
        </ul></div></section>
        <div class="actions"><button class="btn btn-g" data-act="go" data-to="welcome">Back</button><div class="right"><button class="btn btn-p" data-act="go" data-to="env">Next: credentials ${icon('chev')}</button></div></div>`;
    }
    return `${head('Step 2', r ? 'Installed' : 'Installing…', r ? 'The plugin is in your project. Next: your ONDC credentials.' : 'Copying the plugin into your project. This takes a few seconds.')}
      <section class="card"><div class="card-b"><ul class="list">
        ${r ? r.steps.map((s) => `<li><span class="mark ${mark[s.status] || 'ok'}">${s.status === 'done' ? '✓' : '!'}</span><span><span class="t">${esc(s.label)}</span><br><span class="d mono">${esc(s.detail)}</span></span></li>`).join('')
        : '<li><span class="mark run"></span><span class="t">Copying files and setting up loaders…</span></li>'}
      </ul></div></section>
      ${r && r.bootstrap.length ? `<section class="card"><div class="card-h"><div><h2>Connecting lines in your app</h2><p>Added once so your site loads plugins. Anything already there was left alone.</p></div></div>
        <div class="card-b"><ul class="list">${r.bootstrap.map((b) => `<li><span class="mark ${b.status === 'manual' ? 'warn' : b.status === 'added' ? 'ok' : 'info'}">${b.status === 'manual' ? '!' : '✓'}</span><span><span class="t mono">${esc(b.file)}</span><br><span class="d">${esc(b.text)}</span></span></li>`).join('')}</ul></div></section>` : ''}
      ${r && r.manual.length ? `<section class="card"><div class="card-h"><div><h2>Add these by hand</h2><p>Where to put them is different in every project.</p></div></div><div class="card-b">${r.manual.map((m) => `<p class="t" style="margin:6px 0">${esc(m.file)}</p><pre class="code">${esc(m.code)}</pre>`).join('')}</div></section>` : ''}
      ${errorBox()}
      <div class="actions"><span></span><div class="right"><button class="btn btn-p" data-act="go" data-to="env" ${r ? '' : 'disabled'}>Next: credentials ${icon('chev')}</button></div></div>`;
  };

  const viewEnv = () => {
    const f = S.env;
    if (!f) return `${head('Step 3', 'Credentials', '')}<div class="card"><div class="card-b">${errorBox() || '<ul class="list"><li><span class="mark run"></span><span class="t">Reading your settings…</span></li></ul>'}</div></div>`;
    const t = f.totals;
    return `${head('Step 3', 'Credentials & seller details', `Saved to <code>${esc(f.file)}</code> — the plugin’s own settings file, separate from your site’s .env. Secret values are never shown; leave them blank to keep what is saved.`)}
      <div class="stats">
        <div class="stat"><b>${t.ok}</b><span>Set</span></div>
        <div class="stat"><b>${t.missing}</b><span>Missing</span></div>
        <div class="stat"><b>${t.invalid}</b><span>Invalid</span></div>
        <div class="stat"><b>${t.required}</b><span>Required in total</span></div>
      </div>
      ${f.ready ? '<div class="alert ok"><b>All required settings are present and valid.</b></div>' : '<div class="alert warn">Fill the fields marked <b>*</b>, then press <b>Save & check</b>.</div>'}
      <section class="card"><div class="card-b">
        ${f.groups.map((g) => {
          const bad = g.vars.filter((v) => v.required && ['missing', 'invalid'].includes(v.state)).length;
          return `<details class="group" ${bad ? 'open' : ''}><summary><span class="chev">${icon('chev')}</span><span class="g-t"><b>${esc(g.title)}</b><small>${esc(g.note)}</small></span>${bad ? badge('bad', `${bad} to fix`) : badge('ok', 'All good')}</summary>
            ${g.key === 'keys' ? '<div style="padding:14px 16px 0"><button class="btn btn-g btn-sm" data-act="gen-keys">' + (spinner('keys', 'Generating…') || `${icon('key')} Generate a new keypair`) + '</button> <span class="d" style="font-size:12px;color:var(--tx3)">Only for a node not yet registered with ONDC.</span></div>' : ''}
            <div class="fields">${g.vars.map((v) => {
              const [tone, label] = STATE[v.state] || ['neu', ''];
              const val = S.envEdits[v.name] ?? v.value;
              return `<div class="field"><label for="f-${v.name}"><span class="mono">${esc(v.name)}${v.required ? ' <span class="req">*</span>' : ''}</span>${label ? badge(tone, label) : ''}</label>
                <input id="f-${v.name}" class="inp ${v.secret ? 'mono' : ''} ${tone === 'bad' ? 'bad' : ''}" data-env="${v.name}" type="${v.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false"
                  value="${esc(val)}" placeholder="${esc(v.secret && v.has_value ? '•••••• saved — type to replace' : v.example || '')}">
                ${v.state && v.state !== 'ok' && v.state !== 'empty' ? `<p class="msg ${tone}">${esc(v.message)}</p>` : v.hint ? `<p class="hint">${esc(v.hint)}</p>` : ''}</div>`;
            }).join('')}</div></details>`;
        }).join('')}
      </div></section>
      ${errorBox()}
      <div class="actions">
        <button class="btn btn-g" data-act="go" data-to="install">Back</button>
        <div class="right">
          <button class="btn btn-g" data-act="save-env">${spinner('save', 'Saving…') || 'Save & check'}</button>
          <button class="btn btn-p" data-act="env-next">${f.ready ? 'Next: database' : 'Continue anyway'} ${icon('chev')}</button>
        </div>
      </div>`;
  };

  const viewDb = () => {
    const s = S.schema;
    return `${head('Step 4', 'Database check', s ? `Checking <code>${esc(s.database || 'your database')}</code> against every table and column the plugin’s SQL uses.` : '')}
      ${!s ? `<div class="card"><div class="card-b">${errorBox() || '<ul class="list"><li><span class="mark run"></span><span class="t">Reading your database structure…</span></li></ul>'}</div></div>` : `
      <div class="stats">
        <div class="stat"><b>${s.totals.tables}</b><span>Tables checked</span></div>
        <div class="stat"><b>${s.totals.ok}</b><span>Match</span></div>
        <div class="stat"><b>${s.totals.blocking}</b><span>Blocking issues</span></div>
        <div class="stat"><b>${s.plugin.ok ? '✓' : s.plugin.missing_tables.length + s.plugin.missing_columns.length}</b><span>Plugin tables ${s.plugin.ok ? 'ready' : 'missing'}</span></div>
      </div>
      <section class="card"><div class="card-b flush"><table>
        <thead><tr><th>Table</th><th>What the plugin uses it for</th><th>Result</th></tr></thead>
        <tbody>${s.tables.map((t) => `<tr>
          <td><span class="mono" style="font-weight:700">${esc(t.name)}</span>${t.optional ? ' ' + badge('neu', 'optional') : ''}</td>
          <td style="color:var(--tx2)">${esc(t.purpose)}${t.missing.length ? `<div class="pills">${t.missing.map((c) => `<span class="pill">${esc(c)}</span>`).join('')}</div>` : ''}${t.problems.map((p) => `<p class="problem">• ${esc(p)}</p>`).join('')}</td>
          <td>${t.ok ? badge('ok', 'Matches') : badge(t.optional ? 'warn' : 'bad', t.exists ? `${t.missing.length + t.problems.length} issue(s)` : 'Missing')}</td></tr>`).join('')}</tbody>
      </table></div></section>
      ${s.plugin.ok ? '' : `<div class="alert warn" style="align-items:center"><span style="flex:1">The plugin’s own tables are missing: ${esc([...s.plugin.missing_tables, ...s.plugin.missing_columns].join(', '))}.</span><button class="btn btn-dark btn-sm" data-act="migrate">${spinner('migrate', 'Creating…') || 'Create plugin tables'}</button></div>`}
      ${s.totals.blocking ? `<div class="cta"><span class="ico">${icon('spark')}</span><div style="flex:1;min-width:240px"><p class="eyebrow" style="color:var(--gold)">Your structure is different</p><h3>Fix it with MetaConsole AI</h3><p>Reads table names only — never your data — and drafts SQL that only adds what the plugin needs. You approve every statement.</p></div><button class="btn btn-p btn-lg" data-act="go" data-to="ai">Open MetaConsole AI</button></div>`
        : s.ready ? '<div class="alert ok"><b>Your database matches.</b>&nbsp;Nothing to fix.</div>' : ''}`}
      ${s ? errorBox() : ''}
      <div class="actions">
        <button class="btn btn-g" data-act="go" data-to="env">Back</button>
        <div class="right">
          <button class="btn btn-g" data-act="check-db">${spinner('db', 'Checking…') || 'Check again'}</button>
          <button class="btn btn-p" data-act="go" data-to="finish" ${s?.ready ? '' : 'disabled'}>Next: finish ${icon('chev')}</button>
        </div>
      </div>`;
  };

  const viewAi = () => {
    const a = S.ai;
    const p = S.plan;
    const allowed = p ? p.statements.filter((x) => x.allowed) : [];
    const chosen = allowed.filter((x) => S.picked.has(x.id));
    return `${head('Step 5', 'MetaConsole AI', 'Drafts the SQL that makes your database fit the plugin. It may only add columns, indexes, tables and views — anything else is refused. Take a database backup before applying.')}
      <section class="card"><div class="card-b" style="display:grid;gap:16px">
        <div class="choices">
          ${['gemini', 'claude'].map((k) => `<button class="choice ${S.provider === k ? 'on' : ''}" data-act="provider" data-p="${k}"><b>${k === 'gemini' ? 'Gemini' : 'Claude'}</b><small>by ${k === 'gemini' ? 'Google' : 'Anthropic'}${a?.defaults ? ` · ${esc(a.defaults[k])}` : ''}</small></button>`).join('')}
        </div>
        ${S.provider === 'claude' && a && !a.sdk ? `<div class="alert warn" style="align-items:center"><span style="flex:1">Claude needs <code>@anthropic-ai/sdk</code> in your backend.</span><button class="btn btn-dark btn-sm" data-act="install-sdk">${spinner('sdk', 'Installing…') || 'Install it'}</button></div>` : ''}
        <div class="field"><label>API key ${a?.configured ? badge('ok', 'a key is saved in the plugin .env') : ''}</label>
          <input class="inp mono" type="password" data-ai="apiKey" value="${esc(S.apiKey)}" placeholder="${a?.configured ? 'Leave blank to use the saved key' : S.provider === 'gemini' ? 'AIza…' : 'sk-ant-…'}" autocomplete="off" spellcheck="false">
          <p class="hint">${S.provider === 'gemini' ? 'aistudio.google.com → Get API key' : 'console.anthropic.com → API keys'}</p></div>
        <label class="check"><input type="checkbox" data-ai="saveKey" ${S.saveKey ? 'checked' : ''}> Save this key in the plugin’s .env (the admin console uses it too)</label>
        <div class="fields" style="padding:0">
          <div class="field"><label>Model <span class="d" style="font-weight:400;color:var(--tx3)">optional</span></label><input class="inp mono" data-ai="model" value="${esc(S.model)}" placeholder="${esc(a?.defaults?.[S.provider] || '')}"></div>
          <div class="field"><label>Notes for the AI <span class="d" style="font-weight:400;color:var(--tx3)">optional</span></label><input class="inp" data-ai="notes" value="${esc(S.notes)}" placeholder="e.g. our product name column is called name"></div>
        </div>
        <div><button class="btn btn-p" data-act="propose">${spinner('ai', 'MetaConsole AI is reading your structure…') || `${icon('spark')} ${p ? 'Run again' : 'Start'}`}</button></div>
      </div></section>
      ${errorBox()}
      ${p ? `<section class="card"><div class="card-h"><div><h2>Proposed fix</h2><p>${esc(p.provider === 'manual' ? 'SQL you pasted.' : `Drafted by ${p.provider} (${p.model}). Tick what to run.`)}</p></div></div><div class="card-b">
        ${p.summary ? `<p style="margin-bottom:12px">${esc(p.summary)}</p>` : ''}
        ${p.statements.map((x) => `<div class="stmt ${x.allowed ? (S.picked.has(x.id) ? 'on' : '') : 'blocked'}"><label>
          <input type="checkbox" data-act="pick" data-id="${x.id}" ${x.allowed ? '' : 'disabled'} ${x.allowed && S.picked.has(x.id) ? 'checked' : ''}>
          <span style="flex:1;min-width:0"><b>${esc(x.purpose || `Statement ${x.id}`)}</b> ${x.allowed ? badge('gold', x.kind === 'add' ? 'adds to a table' : x.kind === 'table' ? 'new table' : 'view') : badge('bad', 'Blocked')}
            <pre class="code" style="margin-top:8px">${esc(x.sql)}</pre>${x.allowed ? '' : `<p class="problem">${esc(x.reason)}</p>`}</span></label></div>`).join('')}
        ${p.manual_steps?.length ? `<div class="alert warn" style="margin-top:12px;display:block"><b>Needs a person</b><ol style="margin:6px 0 0 18px">${p.manual_steps.map((m) => `<li style="white-space:pre-wrap">${esc(m)}</li>`).join('')}</ol></div>` : ''}
        <div class="actions" style="margin-top:14px"><span class="d" style="color:var(--tx2);font-size:13px">${chosen.length} of ${allowed.length} selected</span>
          <button class="btn btn-p" data-act="apply" ${chosen.length && !S.busy ? '' : 'disabled'}>${spinner('apply', 'Applying…') || `Apply ${chosen.length} statement(s)`}</button></div>
      </div></section>` : ''}
      ${S.apply ? `<section class="card"><div class="card-h"><div><h2>Result</h2><p>${S.apply.applied} applied${S.apply.failed ? ', then one failed — nothing after it ran' : ''}.</p></div></div><div class="card-b"><ul class="list">
        ${S.apply.results.map((r) => `<li><span class="mark ${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '!'}</span><span><span class="d mono">${esc(r.sql)}</span>${r.error ? `<br><span class="problem">${esc(r.error)}</span>` : ''}</span></li>`).join('')}</ul>
        <div style="margin-top:12px">${S.apply.schema.ready ? '<div class="alert ok"><b>Your database now matches.</b></div>' : `<div class="alert warn">${S.apply.schema.totals.blocking} table(s) still need attention.</div>`}</div></div></section>` : ''}
      <section class="card"><div class="card-h"><div><h2>Or paste SQL yourself</h2><p>Checked against the same rules before it can run.</p></div></div><div class="card-b">
        <textarea class="inp mono" data-ai="manualSql" placeholder="ALTER TABLE products ADD COLUMN ondc_domain VARCHAR(20) NULL;">${esc(S.manualSql)}</textarea>
        <div style="margin-top:10px"><button class="btn btn-g btn-sm" data-act="check-sql">Check & add to the list</button></div></div></section>
      <div class="actions"><button class="btn btn-g" data-act="go" data-to="db">Back to database</button>
        <div class="right"><button class="btn btn-p" data-act="go" data-to="finish" ${S.schema?.ready ? '' : 'disabled'}>Next: finish ${icon('chev')}</button></div></div>`;
  };

  const viewFinish = () => {
    const f = S.finish;
    if (f && S.closing) {
      const c = S.closing;
      const stages = ['Setup marked complete', 'Removing the setup files', 'Opening your website'];
      const failed = c.cleanup && !c.cleanup.removed;
      return `<section class="card"><div class="closing">
        <div class="orb ${c.stage >= 3 && !failed ? 'done' : ''}" aria-hidden="true"><span></span><i>${icon('check')}</i></div>
        <h1>${failed ? 'ONDC is set up' : c.stage >= 3 ? 'All done' : 'Finishing up…'}</h1>
        <p>${failed ? 'Everything is installed. The setup folder could not be removed automatically.' : `Taking you to <b>${esc(f.redirect)}</b>. Your ONDC console is in the admin panel under <b>Sales channels → ONDC network</b>.`}</p>
        <ul class="stages">${stages.map((label, i) => {
          const n = i + 1;
          const state = failed && n === 2 ? 'bad' : c.stage > n || (c.stage === 3 && n === 3 && !failed) ? 'ok' : c.stage === n ? 'run' : 'wait';
          return `<li class="${state}"><span class="mark ${state === 'wait' ? 'info' : state}">${state === 'ok' ? '✓' : state === 'bad' ? '!' : state === 'wait' ? n : ''}</span>${esc(label)}</li>`;
        }).join('')}</ul>
        ${failed ? `<div class="alert warn" style="text-align:left;margin-top:20px">${esc(c.cleanup.error || 'Unknown error.')} Delete the <code>${esc(c.cleanup.folder || 'ONDC')}</code> folder from your project root yourself.</div>
          <p style="margin-top:18px"><a class="btn btn-p" href="${esc(f.redirect)}">Open my website</a></p>` : ''}
        ${f.env_ready ? '' : '<p class="small-note">Some credentials are still missing — the ONDC dashboard lists them.</p>'}
      </div></section>`;
    }
    return `${head('Step 6', 'Ready to finish', 'Marks setup as complete in your database, which unlocks the ONDC console in your admin panel.')}
      <section class="card"><div class="card-b"><ul class="list">
        <li><span class="mark ok">✓</span><span><span class="t">Plugin installed</span><br><span class="d">${esc(S.detect?.paths?.pluginBackend || '')} · ${esc(S.detect?.paths?.pluginFrontend || '')}</span></span></li>
        <li><span class="mark ${S.env?.ready ? 'ok' : 'warn'}">${S.env?.ready ? '✓' : '!'}</span><span><span class="t">Credentials</span><br><span class="d">${S.env?.ready ? 'All required settings are valid' : 'Some are missing — you can add them later; the dashboard will remind you'}</span></span></li>
        <li><span class="mark ${S.schema?.ready ? 'ok' : 'bad'}">${S.schema?.ready ? '✓' : '!'}</span><span><span class="t">Database</span><br><span class="d">${S.schema?.ready ? 'Matches what the plugin needs' : 'Still has blocking issues — go back to the database step'}</span></span></li>
      </ul></div></section>
      ${errorBox()}
      <div class="actions"><button class="btn btn-g" data-act="go" data-to="db">Back</button>
        <div class="right"><button class="btn btn-p btn-lg" data-act="finish" ${S.schema?.ready && !S.busy ? '' : 'disabled'}>${spinner('finish', 'Finishing…') || 'Finish setup'}</button></div></div>`;
  };

  const VIEWS = { welcome: viewWelcome, install: viewInstall, env: viewEnv, db: viewDb, ai: viewAi, finish: viewFinish };
  const render = () => {
    renderRail();
    const view = $('#view');
    const focus = document.activeElement && document.activeElement.dataset ? (document.activeElement.dataset.env || document.activeElement.dataset.ai) : null;
    view.innerHTML = VIEWS[S.step]();
    if (focus) {
      const el = view.querySelector(`[data-env="${focus}"],[data-ai="${focus}"]`);
      if (el) { el.focus(); if (el.setSelectionRange && typeof el.value === 'string') el.setSelectionRange(el.value.length, el.value.length); }
    }
  };

  /* ---------- loading per step ---------- */
  const loadEnv = () => run('env', async () => { S.env = await api('GET', '/api/env'); });
  const loadSchema = () => run('db', async () => { S.schema = await api('GET', '/api/schema'); });
  const loadAi = () => run('aistatus', async () => {
    S.ai = await api('GET', '/api/ai/status');
    if (S.ai?.config?.provider) S.provider = S.ai.config.provider;
  });
  const onEnter = (step) => {
    if (step === 'env' && !S.env) loadEnv();
    if (step === 'db') loadSchema();
    if (step === 'ai' && !S.ai) loadAi();
    if (step === 'finish' && (!S.env || !S.schema)) run('pre', async () => { S.env = S.env || await api('GET', '/api/env'); S.schema = await api('GET', '/api/schema'); });
  };

  /* ---------- dependencies: start the install, then poll until it's done ---------- */
  let depTimer = null;
  const pollDeps = () => {
    clearInterval(depTimer);
    depTimer = setInterval(async () => {
      try {
        const dep = await api('GET', '/api/deps');
        S.detect.deps = dep;
        if (dep.status !== 'running') {
          clearInterval(depTimer);
          S.detect = await api('GET', '/api/detect'); // checks + "ready" flip without a page refresh
          if (dep.ready) { S.depsJustDone = true; toast('Dependencies installed'); }
        }
        if (S.step === 'welcome') render();
      } catch { /* the server is busy installing; try again on the next tick */ }
    }, 600);
  };
  const installDeps = async () => {
    S.error = '';
    try {
      S.detect.deps = await api('POST', '/api/deps/install');
      render();
      pollDeps();
    } catch (err) {
      S.error = err.message; render();
    }
  };

  /* ---------- finishing: mark complete → remove the ONDC folder → go to the website ---------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const finishFlow = async () => {
    S.busy = 'finish'; S.error = ''; render();
    try {
      S.finish = await api('POST', '/api/finish');
    } catch (err) {
      S.busy = ''; S.error = err.message; render();
      return;
    }
    S.busy = '';

    S.closing = { stage: 1 }; render();
    await sleep(900);
    S.closing.stage = 2; render();
    let cleanup;
    try {
      cleanup = await api('POST', '/api/cleanup');
    } catch (err) {
      cleanup = { removed: false, error: err.message };
    }
    await sleep(700);
    S.closing.cleanup = cleanup;
    S.closing.stage = 3; render();
    if (!cleanup.removed) return;
    try { sessionStorage.removeItem('ondc-setup-token'); } catch { /* ignore */ }
    await sleep(1400);
    location.replace(cleanup.redirect || S.finish.redirect || '/');
  };

  /* ---------- events ---------- */
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.env) S.envEdits[t.dataset.env] = t.value;
    if (t.dataset.ai) S[t.dataset.ai] = t.type === 'checkbox' ? t.checked : t.value;
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.ai === 'saveKey') S.saveKey = t.checked;
    if (t.dataset.act === 'pick') {
      const id = Number(t.dataset.id);
      if (t.checked) S.picked.add(id); else S.picked.delete(id);
      render();
    }
  });

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled || el.dataset.act === 'pick') return;
    const act = el.dataset.act;
    if (act === 'go') return go(el.dataset.to);
    if (act === 'skip-install') return go('install');
    if (act === 'deps-install') return installDeps();
    if (act === 'install') {
      return run('install', async () => {
        S.step = 'install'; render();
        S.install = await api('POST', '/api/install');
        S.detect = S.install.detect;

        toast('Plugin installed');
      });
    }
    if (act === 'gen-keys') {
      if (!confirm('Fill in a brand-new keypair?\n\nOnly for a node that is not registered with ONDC yet — new keys break an existing registration. Press "Save & check" afterwards.')) return undefined;
      return run('keys', async () => {
        const k = await api('POST', '/api/env/keys');
        Object.assign(S.envEdits, k);
        toast('New keys filled in — press Save & check');
      });
    }
    if (act === 'save-env') {
      return run('save', async () => {
        const r = await api('POST', '/api/env', { values: S.envEdits });
        S.env = r.form; S.envEdits = {};
        toast(`Saved ${r.saved} setting(s) to ${r.file}`);
      });
    }
    if (act === 'env-next') return go('db');
    if (act === 'check-db') return loadSchema();
    if (act === 'migrate') {
      return run('migrate', async () => {
        const r = await api('POST', '/api/migrate');
        S.schema = r.schema;
        toast(r.applied.length ? `Applied ${r.applied.join(', ')}` : 'Plugin tables already up to date');
      });
    }
    if (act === 'provider') { S.provider = el.dataset.p; S.model = ''; return render(); }
    if (act === 'install-sdk') {
      return run('sdk', async () => {
        const r = await api('POST', '/api/ai/install-sdk');
        if (!r.ok) throw new Error(`npm install failed:\n${r.output}`);
        S.ai = await api('GET', '/api/ai/status');
        toast('Anthropic SDK installed');
      });
    }
    if (act === 'propose') {
      return run('ai', async () => {
        const plan = await api('POST', '/api/ai/propose', { provider: S.provider, api_key: S.apiKey, model: S.model, notes: S.notes, save_key: S.saveKey });
        S.plan = plan; S.apply = null;
        S.picked = new Set(plan.statements.filter((x) => x.allowed).map((x) => x.id));
        if (S.saveKey && S.apiKey) { S.ai = await api('GET', '/api/ai/status'); S.apiKey = ''; }
      });
    }
    if (act === 'check-sql') {
      const list = S.manualSql.split(/;\s*\n|;\s*$/).map((s) => s.trim()).filter(Boolean);
      if (!list.length) return undefined;
      return run('sql', async () => {
        const r = await api('POST', '/api/sql/check', { statements: list });
        const base = S.plan || { provider: 'manual', model: '', summary: '', statements: [], manual_steps: [] };
        const next = base.statements.reduce((m, s) => Math.max(m, s.id), 0);
        const added = r.statements.map((s, i) => ({ id: next + i + 1, sql: s.sql, purpose: 'Added by you', allowed: s.ok, kind: s.kind || null, reason: s.reason || null }));
        S.plan = { ...base, statements: [...base.statements, ...added] };
        added.filter((s) => s.allowed).forEach((s) => S.picked.add(s.id));
        S.manualSql = '';
      });
    }
    if (act === 'apply') {
      const chosen = S.plan.statements.filter((x) => x.allowed && S.picked.has(x.id));
      if (!confirm(`Run ${chosen.length} statement(s) on your database?\n\nThey only ADD columns, indexes, tables or views. Take a backup first if this is a live database.`)) return undefined;
      return run('apply', async () => {
        S.apply = await api('POST', '/api/sql/apply', { statements: chosen.map((x) => x.sql) });
        S.schema = S.apply.schema;
        if (S.schema.ready) toast('Your database now matches');
      });
    }
    if (act === 'finish') return finishFlow();
    return undefined;
  });

  /* ---------- start ---------- */
  render();
  if (!token) {
    S.error = 'This page needs the link printed in the terminal (it carries a one-time key). Run  node ONDC/setup.js  again and open that link.';
    render();
  } else {
    run('detect', async () => {
      S.detect = await api('GET', '/api/detect');
      if (S.detect.deps?.status === 'running') pollDeps(); // page reloaded during an install: pick it up again
    });
  }
})();
