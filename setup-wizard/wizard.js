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
    shield: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>'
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
    { key: 'discover', label: 'Find my project', sub: 'Backend, admin, .env, database', icon: 'search' },
    { key: 'welcome', label: 'Welcome', sub: 'Check your project', icon: 'shield' },
    { key: 'install', label: 'Install', sub: 'Plugin into your project', icon: 'box' },
    { key: 'env', label: 'Credentials', sub: 'Keys & seller details', icon: 'key' },
    { key: 'db', label: 'Database', sub: 'Tables & columns', icon: 'db' },
    { key: 'switch', label: 'MetaConsole Switch', sub: 'Connect your data with MetaConsole AI', icon: 'spark' },
    { key: 'finish', label: 'Finish', sub: 'Go to your admin', icon: 'flag' }
  ];
  const S = {
    step: 'discover', busy: '', error: '',
    disco: null, dbTest: null, aiTried: false,
    detect: null, install: null, env: null, envEdits: {}, schema: null,
    ai: null, provider: 'gemini', apiKey: '', model: '', notes: '', saveKey: true, plan: null, picked: new Set(), apply: null, manualSql: '',
    finish: null,
    // data mapping
    map: null, mapping: null, mapTab: 'products', mapJson: false, mapJsonText: '', mapJsonError: '', mapCheck: null, mapPreview: null,
    mapDraft: null, mapDry: null, mapNotes: '', mapDirty: false, mapRaw: {},
    // MetaConsole Switch: analysis, mode (switch | database), sub-view (main | studio), live connect run
    sw: null, swMode: 'switch', swView: 'main', swPhase: 0, swRun: null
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
    // later ones are still to come (mapping / MetaConsole AI show as skipped when they were not needed)
    const at = STEPS.findIndex((s) => s.key === S.step);
    const allDone = Boolean(S.closing);
    $('#steps').innerHTML = STEPS.map((s, i) => {
      const skipped = false; // every step runs; the Switch says itself when there is nothing to convert
      const done = allDone || (i < at && !skipped);
      const cls = !allDone && i === at ? 'on' : done ? 'done' : skipped ? 'skip' : '';
      const mark = done ? icon('check') : skipped ? '–' : i + 1;
      // a step already passed (done or not needed) can be opened again; later steps stay locked
      const open = !allDone && i < at;
      return `<li class="${cls}${open ? ' open' : ''}"${open ? ` data-act="go" data-to="${s.key}" role="button" tabindex="0" title="${esc(skipped ? `Open ${s.label} anyway` : `Back to ${s.label}`)}"` : ''}><span class="n">${mark}</span><span><b>${esc(s.label)}</b><small>${esc(skipped ? 'Not needed · open anyway' : s.sub)}</small></span></li>`;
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
    if (!dep.missing && (dep.conflicts || []).length) {
      return `<section class="deps bad"><span class="deps-ico">!</span><div class="deps-t"><b>Your site's packages need a look first</b>
        ${dep.conflicts.map((c) => `<span>${esc(c)}</span>`).join('')}</div></section>`;
    }
    const list = (dep.list || []).map((d) => `<li><code>${esc(d.name)}@${esc(d.version)}</code> in <code>${esc(d.app)}</code> <span style="color:var(--tx3)">· ${esc(d.why)}</span></li>`).join('');
    const tool = (dep.list || [])[0]?.tool || 'npm';
    return `<section class="deps ${dep.status === 'error' ? 'bad' : 'warn'}">
      <span class="deps-ico">${dep.status === 'error' ? '!' : icon('box')}</span>
      <div class="deps-t"><b>${dep.missing} ${dep.missing === 1 ? 'package' : 'packages'} to add for the plugin</b>
        <span>${dep.status === 'error' ? esc(dep.error || 'The install did not finish.') : `These will be added with ${esc(tool)}. Packages your site already has are never changed or upgraded.`}</span>
        ${list ? `<ul style="margin:6px 0 0 18px;font-size:12.5px">${list}</ul>` : ''}</div>
      <button class="btn btn-p" data-act="deps-install">${dep.status === 'error' ? 'Try again' : 'Add them'}</button>
    </section>`;
  };

  /* ---------- find my project ---------- */
  const CONF = { high: ['ok', 'Found'], medium: ['warn', 'Likely'], low: ['warn', 'Please check'], missing: ['bad', 'Not found'] };
  const discoRow = (r, ai) => {
    let [tone, label] = CONF[r.confidence];
    if (r.source === 'you') label = 'Chosen by you';
    else if (r.source === 'ai') [tone, label] = r.value === r.scan ? ['ok', 'Scan and AI agree'] : ['warn', 'Chosen by AI'];
    if (!r.value && !r.required) tone = 'neu';
    const why = (r.source === 'ai' && ai && ai.notes[r.key]) || r.why.join(' · ') || r.hint;
    const other = r.source !== 'scan' && r.scan && r.scan !== r.value ? ` · the scan suggested ${r.scan}` : '';
    return `<div class="mrow"><div class="mf"><b>${esc(r.label)}</b>${badge(tone, label)}</div>
      <div class="mv"><select class="inp mono" data-drole="${r.key}" aria-label="${esc(r.label)}" ${S.busy ? 'disabled' : ''}>
        ${r.value ? '' : opt('', '— not found —', '')}${r.candidates.map((c) => opt(c, c === '.' ? '. (project root)' : c, r.value)).join('')}${opt('__other', 'Another path…', r.value)}</select>
        <p class="hint">${esc(why + other)}</p></div></div>`;
  };
  const discoScanning = (title, text) => `<section class="card sw-scan"><div class="card-b"><div class="radar" aria-hidden="true"><i></i><span class="d1"></span><span class="d2"></span><span class="d3"></span></div>
    <div style="flex:1;min-width:240px"><p class="eyebrow">MetaConsole AI</p><h3>${esc(title)}</h3><p class="hint">${esc(text)}</p></div></div></section>`;

  const discoAiCard = (d) => {
    if (S.busy === 'discoAi') return discoScanning('Checking your project…', 'Only file, folder, package and setting names are sent. No code, no values.');
    return `<section class="card"><div class="card-b" style="display:grid;gap:12px">
      ${d.ai_ready ? '<p class="hint sw-ready" style="margin:0"><span class="mark ok">✓</span> MetaConsole AI key found.</p>' : `<div class="sw-key">
        ${['gemini', 'claude'].map((k) => `<button class="mini dark ${S.provider === k ? 'on' : ''}" data-act="provider" data-p="${k}">${k === 'gemini' ? 'Gemini' : 'Claude'}</button>`).join('')}
        <input class="inp mono" type="password" data-ai="apiKey" value="${esc(S.apiKey)}" placeholder="${S.provider === 'gemini' ? 'Gemini API key (AIza…)' : 'Claude API key (sk-ant-…)'}" autocomplete="off" spellcheck="false">
        <label class="check"><input type="checkbox" data-ai="saveKey" ${S.saveKey ? 'checked' : ''}> Save it in the plugin .env after install</label></div>`}
      <div class="right" style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-p" data-act="disco-ai" ${S.busy ? 'disabled' : ''}>${icon('spark')} ${d.ai ? 'Check with AI again' : 'Check with MetaConsole AI'}</button>
        <button class="btn btn-g" data-act="disco-scan" ${S.busy ? 'disabled' : ''}>${spinner('disco', 'Scanning…') || 'Scan again'}</button>
        ${d.roles.some((r) => r.source !== 'scan') ? `<button class="btn btn-g" data-act="disco-reset" ${S.busy ? 'disabled' : ''}>Clear choices</button>` : ''}</div>
      <p class="hint" style="margin:0">Only file, folder, package and setting names are sent to the AI. No code, no values. Every answer is checked on disk.</p>
      ${d.ai ? `<div class="alert info" style="display:block"><b>MetaConsole AI:</b> ${esc(d.ai.summary)}${d.ai.dropped.length ? `<br>Ignored because the path does not fit: ${esc(d.ai.dropped.join(', '))}.` : ''}</div>` : ''}
    </div></section>`;
  };

  const discoDbCard = (d) => {
    const db = d.database;
    const t = S.dbTest;
    const good = db.configured && db.supported;
    return `<section class="card"><div class="card-h"><div><h2>Database</h2><p>${db.envFile ? `From ${esc(db.envFile)}` : 'No .env found'}</p></div>
        ${db.configured ? `<button class="btn btn-g btn-sm" data-act="disco-db" ${S.busy ? 'disabled' : ''}>${spinner('discoDb', 'Connecting…') || 'Test connection'}</button>` : ''}</div>
      <div class="card-b"><ul class="list">
        <li><span class="mark ${good ? 'ok' : 'bad'}">${good ? '✓' : '!'}</span><span><span class="t">${esc(db.engine || 'Unknown database')}${db.name ? ` · ${esc(db.name)}` : ''}</span><br>
          <span class="d">${db.configured ? `${esc(db.host)}:${esc(db.port)} (${db.local ? 'this computer' : 'another server'}) · ${esc(db.vars.join(', '))}` : 'No connection settings recognised'}${db.schemaFile ? ` · ${esc(db.schemaFile)}` : ''}</span></span></li>
        ${t ? `<li><span class="mark ${t.ok ? 'ok' : t.ok === null ? 'info' : 'bad'}">${t.ok ? '✓' : t.ok === null ? '–' : '!'}</span><span><span class="t">Connection</span><br><span class="d">${esc(t.message)}</span></span></li>` : ''}
      </ul></div></section>`;
  };

  const viewDiscover = () => {
    const d = S.disco;
    const top = head('Step 1', 'Find my project', 'Before anything is installed, the wizard finds your backend, website, admin panel, sidebar, .env and database. Nothing in your project is changed in this step.');
    if (!d) return top + (S.error ? errorBox() : discoScanning('Reading your folders…', 'This stays on this computer.'));
    const group = (title, text, keys) => `<section class="card"><div class="card-h"><div><h2>${esc(title)}</h2><p>${esc(text)}</p></div></div>
      <div class="card-b">${d.roles.filter((r) => keys.includes(r.key)).map((r) => discoRow(r, d.ai)).join('')}</div></section>`;
    return `${top}
      ${discoAiCard(d)}
      ${errorBox()}
      ${d.blockers.length ? `<div class="alert bad" style="display:block"><b>Must be solved before installing</b><ul class="elist">${d.blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : '<div class="alert ok"><b>The plugin can be installed here.</b></div>'}
      ${(d.notes || []).length ? `<div class="alert info" style="display:block"><b>How it will be connected</b><ul class="elist">${d.notes.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : ''}
      ${d.warnings.length ? `<div class="alert warn" style="display:block"><ul class="elist">${d.warnings.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : ''}
      ${group('Your apps', d.root, ['backend', 'website', 'admin'])}
      ${group('Admin panel', 'Where the ONDC menu and pages go', ['adminNav', 'adminRoutes', 'adminAccess', 'adminApi'])}
      ${group('Backend', 'What the plugin connects to', ['backendEnv', 'backendEntry', 'dbConfig', 'auth', 'permissions'])}
      ${discoDbCard(d)}
      <div class="actions"><span></span><div class="right"><button class="btn btn-p btn-lg" data-act="disco-ok" ${d.blockers.length || S.busy ? 'disabled' : ''}>${spinner('discoOk', 'Checking…') || `Yes, this is right ${icon('chev')}`}</button></div></div>`;
  };
  // the map changed: the connection test and later steps' data no longer count
  const setDisco = (d) => Object.assign(S, { disco: d, dbTest: null, detect: null, env: null, schema: null });
  const discoAi = () => run('discoAi', async () => {
    S.aiTried = true;
    setDisco(await api('POST', '/api/discover/ai', { provider: S.provider, api_key: S.apiKey, save_key: S.saveKey }));
    S.apiKey = '';
  });
  const discoLoad = async () => {
    await run('disco', async () => { setDisco(await api('GET', '/api/discover')); });
    // a key is already there: let the AI check straight away (once)
    if (S.disco && S.disco.ai_ready && !S.disco.ai && !S.aiTried) await discoAi();
  };

  const viewWelcome = () => {
    const d = S.detect;
    if (!d) return `<div class="card"><div class="card-b">${S.error ? errorBox() : '<ul class="list"><li><span class="mark run"></span><span class="t">Looking at your project…</span></li></ul>'}</div></div>`;
    // install / repair / update need the install step; "current" means everything is in place → just Next
    const action = { install: `Install ${d.package.name}`, repair: 'Install missing parts', update: `Update to v${d.package.version}` }[d.mode];
    const note = {
      install: `Installs into ${d.paths.pluginBackend} and ${d.paths.pluginFrontend} — creates them if needed.`,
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
          <span>Admin <b>${esc(d.paths.frontend || '—')}</b></span>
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
        <button class="btn btn-g" data-act="go" data-to="discover">Back</button><span class="d" style="color:var(--tx2);font-size:13px">${esc(note)}</span>
        <div class="right">
          ${d.mode === 'update' ? `<button class="btn btn-g" data-act="skip-install" ${d.ready ? '' : 'disabled'}>Keep v${esc(d.installed.version)} — Next</button>` : ''}
          ${d.mode === 'current'
            ? `<button class="btn btn-g" data-act="install" ${d.ready && !S.busy ? '' : 'disabled'}>${spinner('install', 'Repairing…') || 'Repair files'}</button><button class="btn btn-p btn-lg" data-act="skip-install" ${d.ready ? '' : 'disabled'}>Next ${icon('chev')}</button>`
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
      return `${head('Step 3', 'Plugin installed', `${esc(d?.package?.name || 'The plugin')} v${esc(d?.installed?.version || d?.package?.version || '')} is already in your project.`)}
        <section class="card"><div class="card-b"><ul class="list">
          <li><span class="mark ok">✓</span><span><span class="t">Backend</span><br><span class="d mono">${esc(d?.paths?.pluginBackend || '')}</span></span></li>
          <li><span class="mark ok">✓</span><span><span class="t">Frontend</span><br><span class="d mono">${esc(d?.paths?.pluginFrontend || '')}</span></span></li>
          <li><span class="mark ok">✓</span><span><span class="t">Plugin loaders</span><br><span class="d">Your site loads the plugin</span></span></li>
        </ul></div></section>
        <div class="actions"><button class="btn btn-g" data-act="go" data-to="welcome">Back</button><div class="right"><button class="btn btn-p" data-act="go" data-to="env">Next: credentials ${icon('chev')}</button></div></div>`;
    }
    return `${head('Step 3', r ? 'Installed' : 'Installing…', r ? 'The plugin is in your project. Next: your ONDC credentials.' : 'Copying the plugin into your project. This takes a few seconds.')}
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
    if (!f) return `${head('Step 4', 'Credentials', '')}<div class="card"><div class="card-b">${errorBox() || '<ul class="list"><li><span class="mark run"></span><span class="t">Reading your settings…</span></li></ul>'}</div></div>`;
    const t = f.totals;
    return `${head('Step 4', 'Credentials & seller details', `Saved to <code>${esc(f.file)}</code> — the plugin’s own settings file, separate from your site’s .env. Secret values are never shown; leave them blank to keep what is saved.`)}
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
    return `${head('Step 5', 'Database check', s ? `Checking <code>${esc(s.database || 'your database')}</code> against every table and column the plugin’s SQL uses.` : '')}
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
      ${s.plugin.conflicts && s.plugin.conflicts.length ? `<div class="alert bad"><b>Stopped to keep your data safe.</b>&nbsp;These tables are already in your database and were not made by the ONDC plugin: ${esc(s.plugin.conflicts.join(', '))}. Nothing was changed. Rename or remove them, then check again.</div>` : ''}
      ${s.connector === 'none' ? `<div class="alert ok"><b>Your tables are not changed.</b>&nbsp;The plugin keeps its data in its own ondcp_ tables. It reads or writes your tables only after you connect them in the next step (MetaConsole Switch).</div>` : ''}
      ${s.connector === 'mapping' ? (s.mapping.ok
        ? `<div class="alert ok"><b>Connected through your data mapping.</b>&nbsp;The plugin reads and writes your own tables as they are${s.mapping.warnings.length ? ` (${s.mapping.warnings.length} note(s))` : ''}.</div>`
        : `<div class="alert bad"><b>Your data mapping has ${s.mapping.errors.length} error(s).</b>&nbsp;The MetaConsole Switch step fixes it.</div>`) : ''}`}
      ${s ? errorBox() : ''}
      <div class="actions">
        <button class="btn btn-g" data-act="go" data-to="env">Back</button>
        <div class="right">
          <button class="btn btn-g" data-act="check-db">${spinner('db', 'Checking…') || 'Check again'}</button>
          <button class="btn btn-p" data-act="go" data-to="switch" ${s ? '' : 'disabled'}>Next: MetaConsole Switch ${icon('chev')}</button>
        </div>
      </div>`;
  };

  const viewAi = (embedded = false) => {
    const a = S.ai;
    const p = S.plan;
    const allowed = p ? p.statements.filter((x) => x.allowed) : [];
    const chosen = allowed.filter((x) => S.picked.has(x.id));
    return `${embedded ? '<p class="hint" style="margin:-4px 0 0">MetaConsole AI drafts the SQL that makes your database fit the plugin. It may only create the plugin&#39;s own ondcp_ tables and read-only ondcp_v_ views; your tables are never changed and anything else is refused. Take a database backup before applying.</p>' : head('Step 6', 'MetaConsole AI', 'Drafts the SQL that makes your database fit the plugin.')}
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
        <textarea class="inp mono" data-ai="manualSql" placeholder="CREATE OR REPLACE VIEW ondcp_v_products AS SELECT id, name AS title FROM products;">${esc(S.manualSql)}</textarea>
        <div style="margin-top:10px"><button class="btn btn-g btn-sm" data-act="check-sql">Check & add to the list</button></div></div></section>
      ${embedded ? '' : `<div class="actions"><button class="btn btn-g" data-act="go" data-to="db">Back to database</button>
        <div class="right"><button class="btn btn-p" data-act="go" data-to="finish" ${S.schema?.ready ? '' : 'disabled'}>Next: finish ${icon('chev')}</button></div></div>`}`;
  };

  /* ---------- data mapping (Mapping Studio) ---------- */

  // the sections of ondc.mapping.json, as tabs: which object holds the fields, and whether they are written
  const MAP_TABS = [
    { key: 'products', label: 'Products', bag: 'fields', spec: 'products' },
    { key: 'variants', label: 'Variants & stock', bag: 'fields', spec: 'variants' },
    { key: 'images', label: 'Images' },
    { key: 'categories', label: 'Categories', bag: 'fields', spec: 'categories' },
    { key: 'orders', label: 'Orders', bag: 'columns', spec: 'orders', writes: true },
    { key: 'orderLines', label: 'Order lines', bag: 'columns', spec: 'orderLines', writes: true },
    { key: 'statusHistory', label: 'Status history', bag: 'columns', spec: 'statusHistory', writes: true }
  ];
  const blankMapping = () => ({ version: 1, products: { table: '', key: '', fields: {} }, variants: { fields: {} }, orders: { table: '', key: '', columns: {}, statusMap: {} }, defaults: { ondcEnabled: true } });
  const getIn = (o, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
  const setIn = (o, path, value) => {
    const keys = path.split('.');
    let cur = o;
    keys.slice(0, -1).forEach((k) => { if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {}; cur = cur[k]; });
    const last = keys[keys.length - 1];
    if (value === undefined || value === '') delete cur[last]; else cur[last] = value;
  };
  const tableNames = () => (S.map?.tables || []).map((t) => t.table);
  const colsOf = (table) => ((S.map?.tables || []).find((t) => t.table === table)?.columns || []).map((c) => c.name);
  const sectionTable = (key) => (key === 'variants' && !S.mapping.variants?.table ? S.mapping.products?.table : getIn(S.mapping, `${key}.table`));
  const opt = (value, label, current) => `<option value="${esc(value)}" ${String(current ?? '') === String(value) ? 'selected' : ''}>${esc(label)}</option>`;
  const selectOf = (attr, list, current, empty = '— choose —') => `<select class="inp" ${attr}>${opt('', empty, current)}${list.map((x) => opt(x, x, current)).join('')}</select>`;
  const conf = (path) => {
    const c = (S.mapDraft?.confidence || []).find((x) => x.path === path);
    return c ? `<span class="conf c-${c.level}" title="${esc(c.reason)}">${c.level === 'high' ? 'AI · sure' : c.level === 'medium' ? 'AI · likely' : 'AI · guess'}</span>` : '';
  };
  const confReason = (path) => {
    const c = (S.mapDraft?.confidence || []).find((x) => x.path === path);
    return c && c.level !== 'high' ? `<p class="hint">${esc(c.reason)}</p>` : '';
  };
  const issuesAt = (prefix) => (S.mapCheck?.errors || []).filter((e) => e.path === prefix || e.path.startsWith(`${prefix}.`));

  // one canonical field ← a column, a fixed value or an expression (written fields: columns only)
  const fieldRow = (tab, name, level) => {
    const path = `${tab.key}.${tab.bag}.${name}`;
    const expr = getIn(S.mapping, path);
    const mode = expr === undefined ? '' : typeof expr === 'string' ? 'col' : expr && 'col' in expr ? 'col' : expr && 'const' in expr ? 'const' : 'expr';
    const column = mode === 'col' ? (typeof expr === 'string' ? expr : expr.col) : '';
    const cols = colsOf(sectionTable(tab.key));
    const current = mode === 'col' ? `col:${column}` : mode;
    const choices = [opt('', '— not mapped —', current), ...cols.map((c) => opt(`col:${c}`, c, current)),
      ...(tab.writes ? [] : [opt('const', 'Fixed value…', current), opt('expr', 'Expression…', current)])].join('');
    const err = issuesAt(path)[0];
    const raw = S.mapRaw?.[path];
    return `<div class="mrow ${err ? 'bad' : ''}">
      <div class="mf"><span class="mono">${esc(name)}</span>${level === 'required' ? badge('bad', 'required') : level === 'recommended' ? badge('neu', 'recommended') : ''}${conf(path)}</div>
      <div class="mv"><select class="inp" data-mf="${esc(path)}">${choices}</select>
        ${mode === 'const' ? `<input class="inp" data-mfv="${esc(path)}" data-kind="const" value="${esc(raw ?? expr.const ?? '')}" placeholder="e.g. 5 or Cotton">` : ''}
        ${mode === 'expr' ? `<input class="inp mono" data-mfv="${esc(path)}" data-kind="expr" value="${esc(raw ?? JSON.stringify(expr))}" placeholder='{"divide": ["price_paise", 100]}'>` : ''}
        ${err ? `<p class="msg bad">${esc(err.message)}</p>` : confReason(path)}</div></div>`;
  };

  const fieldsOf = (tab) => {
    const spec = S.map.spec.canonical[tab.spec];
    const known = [...spec.required, ...spec.recommended, ...spec.optional];
    const extra = Object.keys(getIn(S.mapping, `${tab.key}.${tab.bag}`) || {}).filter((n) => !known.includes(n));
    return [
      ...spec.required.map((n) => fieldRow(tab, n, 'required')),
      ...spec.recommended.map((n) => fieldRow(tab, n, 'recommended')),
      `<details class="more" ${spec.optional.some((n) => getIn(S.mapping, `${tab.key}.${tab.bag}.${n}`) !== undefined) || extra.length ? 'open' : ''}><summary>More fields (${spec.optional.length + extra.length})</summary>
        ${[...spec.optional, ...extra].map((n) => fieldRow(tab, n, 'optional')).join('')}</details>`
    ].join('');
  };

  const tableRow = (label, path, list, hint) => `<div class="mrow"><div class="mf"><b>${esc(label)}</b>${conf(path)}</div><div class="mv">${selectOf(`data-mt="${esc(path)}"`, list, getIn(S.mapping, path))}${issuesAt(path).map((e) => `<p class="msg bad">${esc(e.message)}</p>`).join('') || (hint ? `<p class="hint">${esc(hint)}</p>` : '')}</div></div>`;
  const fixedBox = (key) => {
    const fixed = getIn(S.mapping, `${key}.fixed`) || {};
    const text = S.mapRaw?.[`${key}.fixed`] ?? Object.entries(fixed).map(([k, v]) => `${k}=${v}`).join('\n');
    return `<div class="mrow"><div class="mf"><b>Fixed values</b></div><div class="mv"><textarea class="inp mono" rows="3" data-mfixed="${key}" placeholder="source=ondc">${esc(text)}</textarea><p class="hint">One column=value per line, written on every new row (e.g. columns your site requires).</p>${issuesAt(`${key}.fixed`).map((e) => `<p class="msg bad">${esc(e.message)}</p>`).join('')}</div></div>`;
  };

  const mapTabBody = (tab) => {
    const m = S.mapping;
    const tables = tableNames();
    if (tab.key === 'products') {
      const f = (m.products.filter || [])[0] || {};
      return `${tableRow('Table', 'products.table', tables, 'Where your products are.')}
        ${m.products.table ? `${tableRow('Key column', 'products.key', colsOf(m.products.table))}
        <div class="mrow"><div class="mf"><b>Only rows where</b></div><div class="mv two">${selectOf('data-mfilter="column"', colsOf(m.products.table), f.column, '— all rows —')}<input class="inp" data-mfilter-v="1" value="${esc(f.equals ?? '')}" placeholder="equals, e.g. active"></div></div>
        ${fieldsOf(tab)}` : ''}`;
    }
    if (tab.key === 'variants') {
      const own = !m.variants?.table;
      const st = m.variants?.stock || {};
      const stockMode = 'fixed' in st ? 'fixed' : st.table ? 'table' : st.column !== undefined ? 'column' : '';
      const vt = sectionTable('variants');
      return `<label class="check"><input type="checkbox" data-act="variants-own" ${own ? 'checked' : ''}> Each product is sold as one item (no separate variants/SKU table)</label>
        ${own ? '' : `${tableRow('Variants table', 'variants.table', tables)}${m.variants.table ? tableRow('Key column', 'variants.key', colsOf(m.variants.table)) + tableRow('Product column', 'variants.productKey', colsOf(m.variants.table), 'The column that points at the product.') : ''}`}
        ${vt ? fieldsOf(tab) : ''}
        <h4 class="msub">Stock</h4>
        <div class="mrow"><div class="mf"><b>Where stock is kept</b>${conf('variants.stock')}</div><div class="mv"><select class="inp" data-mstock="mode">
          ${opt('', '— not mapped (published as out of stock) —', stockMode)}${opt('column', 'A column on the variants table', stockMode)}${opt('table', 'A separate stock table', stockMode)}${opt('fixed', 'Fixed number (never decremented)', stockMode)}</select>
          ${issuesAt('variants.stock').map((e) => `<p class="msg bad">${esc(e.message)}</p>`).join('')}</div></div>
        ${stockMode === 'column' ? `<div class="mrow"><div class="mf"><b>Stock column</b></div><div class="mv">${selectOf('data-mstock="column"', colsOf(vt), st.column)}</div></div>` : ''}
        ${stockMode === 'fixed' ? `<div class="mrow"><div class="mf"><b>Quantity</b></div><div class="mv"><input class="inp" type="number" min="0" data-mstock="fixed" value="${esc(st.fixed)}"></div></div>` : ''}
        ${stockMode === 'table' ? `${tableRow('Stock table', 'variants.stock.table', tables)}${st.table ? `${tableRow('Its key column', 'variants.stock.key', colsOf(st.table))}${tableRow('Variant column', 'variants.stock.variantKey', colsOf(st.table), 'Points at the variant.')}${tableRow('Quantity column', 'variants.stock.column', colsOf(st.table))}` : ''}` : ''}`;
    }
    if (tab.key === 'images') {
      const im = m.images || {};
      return `<p class="hint" style="margin-bottom:10px">Buyer apps reject items without an image. Use an images table, or map <b>image_url</b> on the Products tab (also used when a product has no rows in the images table).</p>
        ${tableRow('Images table', 'images.table', tables)}
        ${im.table ? `${tableRow('Product column', 'images.productKey', colsOf(im.table))}${tableRow('Image URL column', 'images.url', colsOf(im.table))}${tableRow('Primary flag column', 'images.primary', colsOf(im.table), 'optional')}${tableRow('Sort column', 'images.orderBy', colsOf(im.table), 'optional')}` : ''}`;
    }
    const t = getIn(m, `${tab.key}.table`);
    const keyLabel = tab.key === 'orders' || tab.key === 'categories' ? ['Key column', `${tab.key}.key`] : ['Order column', `${tab.key}.orderKey`];
    return `${tableRow('Table', `${tab.key}.table`, tables, tab.key === 'orders' ? 'Where confirmed ONDC orders are saved, next to your own orders.' : 'optional')}
      ${t ? `${tableRow(keyLabel[0], keyLabel[1], colsOf(t), tab.key === 'orders' ? 'An AUTO_INCREMENT number.' : '')}
        ${['orders', 'orderLines'].includes(tab.key) ? `<label class="check"><input type="checkbox" data-mpaise="${tab.key}" ${getIn(m, `${tab.key}.amountsIn`) === 'paise' ? 'checked' : ''}> Amounts are stored in paise (whole numbers)</label>` : ''}
        ${fieldsOf(tab)}
        ${tab.key === 'orders' ? `<h4 class="msub">Statuses${conf('orders.statusMap')}</h4><p class="hint">Your site's value for each plugin status.</p>
          <div class="smap">${S.map.spec.statuses.map((st) => `<label><span class="mono">${esc(st)}</span><input class="inp" data-msm="${esc(st)}" value="${esc(getIn(m, 'orders.statusMap')?.[st] ?? '')}" placeholder="same"></label>`).join('')}</div>
          <h4 class="msub">Payment status</h4><div class="smap">${['paid', 'unpaid'].map((st) => `<label><span class="mono">${st}</span><input class="inp" data-mpm="${st}" value="${esc(getIn(m, 'orders.paymentStatusMap')?.[st] ?? '')}" placeholder="same"></label>`).join('')}</div>
          <div class="mrow"><div class="mf"><b>Order number prefix</b></div><div class="mv"><input class="inp" data-mprefix="1" value="${esc(m.orders.orderNumberPrefix ?? '')}" placeholder="ONDC-"></div></div>` : ''}
        ${tab.writes ? fixedBox(tab.key) : ''}` : ''}`;
  };

  const previewCards = () => {
    const p = S.mapPreview;
    if (!p) return '<p class="hint">The preview appears once the mapping has no errors.</p>';
    if (!p.items.length && !p.products.length) return '<p class="hint">No products came through the mapping. Check the products table and filter.</p>';
    const img = (it) => (it.descriptor?.images || [])[0] || it.descriptor?.symbol || '';
    return `<div class="pcards">${p.items.slice(0, 6).map((it) => `<div class="pcard">
        <div class="pimg">${img(it) ? `<img src="${esc(img(it))}" alt="" loading="lazy" onerror="this.remove()">` : ''}</div>
        <div class="pbody"><b>${esc(it.descriptor?.name || it.id)}</b><span class="mono">${esc(it.id)}</span>
          <span class="pprice">₹${esc(it.price?.value)}${it.price?.maximum_value && it.price.maximum_value !== it.price.value ? ` <s>₹${esc(it.price.maximum_value)}</s>` : ''}</span>
          <span class="pstock">${Number(it.quantity?.available?.count) > 0 ? `${esc(it.quantity.available.count)} in stock` : 'Out of stock'} · ${esc(it.category_id || '')}</span></div></div>`).join('')}</div>
      ${p.products.filter((x) => x.issues.length).map((x) => `<div class="alert warn" style="display:block"><b>${esc(x.product.title || x.product.id)}</b> is held back: ${esc(x.issues.join(', '))}</div>`).join('')}
      <details class="more"><summary>Raw ONDC JSON</summary><pre class="code">${esc(JSON.stringify(p.items.slice(0, 3), null, 2))}</pre></details>`;
  };

  const viewMap = (embedded = false) => {
    if (!S.map || !S.mapping) return `${embedded ? '' : head('Step 6', 'Data mapping', '')}<div class="card"><div class="card-b">${errorBox() || '<ul class="list"><li><span class="mark run"></span><span class="t">Reading your tables…</span></li></ul>'}</div></div>`;
    const a = S.ai;
    const c = S.mapCheck;
    const tab = MAP_TABS.find((t) => t.key === S.mapTab) || MAP_TABS[0];
    const d = S.mapDraft;
    return `${embedded ? '' : head('Step 6', 'Data mapping', 'Tell the plugin where your products, stock and orders live. Your tables and code are not changed. The plugin converts your rows to ONDC, and ONDC orders back into your rows.')}
      <section class="cta"><span class="ico">${icon('spark')}</span><div style="flex:1;min-width:240px"><p class="eyebrow" style="color:var(--gold)">MetaConsole AI</p><h3>Let AI draft the mapping</h3>
        <p>Reads table and column names only, never your data. It checks its draft against your database and fixes its own mistakes once. You review everything before saving.</p>
        <div class="draft-row">
          ${['gemini', 'claude'].map((k) => `<button class="mini ${S.provider === k ? 'on' : ''}" data-act="provider" data-p="${k}">${k === 'gemini' ? 'Gemini' : 'Claude'}</button>`).join('')}
          ${a?.configured ? '' : `<input class="inp mono" type="password" data-ai="apiKey" value="${esc(S.apiKey)}" placeholder="API key" autocomplete="off">`}
          <input class="inp" data-ai="mapNotes" value="${esc(S.mapNotes)}" placeholder="Notes, e.g. prices are in paise; orders go in tbl_orders">
        </div></div>
        <button class="btn btn-p btn-lg" data-act="map-draft" ${S.busy ? 'disabled' : ''}>${spinner('draft', 'Reading your structure…') || `${icon('spark')} ${d ? 'Draft again' : 'Draft my mapping'}`}</button></section>
      ${d ? `<div class="alert ${d.validation.ok ? 'ok' : 'warn'}" style="display:block"><b>${d.validation.ok ? 'Draft ready' : `Draft has ${d.validation.errors.length} error(s) to fix by hand`}${d.repaired ? ' (corrected once by the AI)' : ''}.</b> ${esc(d.summary)}
        ${d.manual_steps.length ? `<ul style="margin:6px 0 0 18px">${d.manual_steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>` : ''}
      ${S.map.invalid_file ? `<div class="alert bad">The saved ondc.mapping.json could not be read: ${esc(S.map.invalid_file)}</div>` : ''}
      ${errorBox()}
      <div class="mapgrid">
        <section class="card"><div class="card-h"><div><h2>Your tables → ONDC</h2><p>${S.map.tables.length} tables found${S.map.saved ? ' · a mapping is saved' : ''}</p></div>
          <button class="btn btn-g btn-sm" data-act="map-json">${S.mapJson ? 'Back to the form' : 'Edit as JSON'}</button></div>
          <div class="card-b">${S.mapJson
            ? `<textarea class="inp mono json" data-mjson="1" spellcheck="false">${esc(S.mapJsonText)}</textarea>${S.mapJsonError ? `<p class="msg bad">${esc(S.mapJsonError)}</p>` : ''}`
            : `<div class="tabs">${MAP_TABS.map((t) => {
                const n = issuesAt(t.key).length;
                return `<button class="tab ${t.key === tab.key ? 'on' : ''}" data-act="map-tab" data-tab="${t.key}">${esc(t.label)}${n ? ` <span class="tab-n">${n}</span>` : ''}</button>`;
              }).join('')}</div><div class="tabbody">${mapTabBody(tab)}</div>`}</div></section>
        <aside class="mapside">
          <section class="card"><div class="card-h"><div><h2>Check</h2><p>Against your live database</p></div>${S.busy === 'mapcheck' ? '<span class="spin"></span>' : ''}</div><div class="card-b">
            ${!c ? '<p class="hint">Checking…</p>' : c.ok ? `<div class="alert ok" style="margin:0"><b>No errors.</b></div>` : `<div class="alert bad" style="margin:0;display:block"><b>${c.errors.length} error(s)</b><ul class="elist">${c.errors.slice(0, 8).map((e) => `<li><span class="mono">${esc(e.path)}</span> ${esc(e.message)}</li>`).join('')}</ul></div>`}
            ${c && c.warnings.length ? `<details class="more"><summary>${c.warnings.length} note(s)</summary><ul class="elist">${c.warnings.map((w) => `<li><span class="mono">${esc(w.path)}</span> ${esc(w.message)}</li>`).join('')}</ul></details>` : ''}
          </div></section>
          <section class="card"><div class="card-h"><div><h2>Live preview</h2><p>Your real products as ONDC items</p></div>${S.busy === 'mappreview' ? '<span class="spin"></span>' : ''}</div><div class="card-b">${previewCards()}</div></section>
          <section class="card"><div class="card-h"><div><h2>Order dry run</h2><p>Writes a test order through your mapping, then rolls it back</p></div></div><div class="card-b">
            <button class="btn btn-g btn-sm" data-act="map-dry" ${c?.ok && !S.busy ? '' : 'disabled'}>${spinner('dry', 'Running…') || 'Run a dry run'}</button>
            ${S.mapDry ? `<div class="alert ${S.mapDry.ok ? 'ok' : 'bad'}" style="display:block;margin-top:10px"><b>${S.mapDry.ok ? `Order for ${esc(S.mapDry.item)} written and rolled back.` : 'The test order failed.'}</b> ${esc(S.mapDry.error || '')}
              ${S.mapDry.skipped?.length ? `<br>Not mapped, so skipped: ${esc(S.mapDry.skipped.join(', '))}.` : ''}</div>
              ${S.mapDry.statements.length ? `<details class="more"><summary>${S.mapDry.statements.length} SQL statement(s) it ran</summary><pre class="code">${esc(S.mapDry.statements.map((x) => `${x.sql}\n  -- ${JSON.stringify(x.params).slice(0, 300)}`).join('\n\n'))}</pre></details>` : ''}` : ''}
          </div></section>
        </aside>
      </div>
      <div class="actions"><button class="btn btn-g" data-act="${embedded ? 'sw-view' : 'go'}" data-to="db" data-view="main">${embedded ? 'Back to the Switch plan' : 'Back'}</button>
        <div class="right">
          ${S.map.saved ? `<button class="btn btn-g" data-act="map-remove">Remove mapping</button>` : ''}
          <button class="btn btn-g" data-act="map-save" ${c?.ok && !S.busy ? '' : 'disabled'}>${spinner('mapsave', 'Saving…') || (S.mapDirty || !S.map.saved ? 'Save mapping' : 'Saved ✓')}</button>
          ${embedded ? '' : `<button class="btn btn-p" data-act="go" data-to="finish" ${S.schema?.ready && (!S.mapDirty || (S.schema.connector === 'native' && !S.map.saved)) ? '' : 'disabled'}>Next: finish ${icon('chev')}</button>`}
        </div></div>`;
  };

  // strip blanks and empty optional sections before sending
  const cleanMapping = () => {
    const m = JSON.parse(JSON.stringify(S.mapping));
    ['images', 'categories', 'orderLines', 'statusHistory', 'shipments'].forEach((k) => { if (m[k] && !m[k].table) delete m[k]; });
    if (m.variants && !m.variants.table) { delete m.variants.key; delete m.variants.productKey; }
    if (m.products && Array.isArray(m.products.filter)) m.products.filter = m.products.filter.filter((f) => f.column);
    return m;
  };

  let mapTimer = null;
  let mapSeq = 0;
  // validate (and preview when clean) shortly after the last change; stale answers are dropped
  const scheduleMapCheck = (delay = 600) => {
    clearTimeout(mapTimer);
    S.mapDirty = true;
    mapTimer = setTimeout(async () => {
      const seq = ++mapSeq;
      const mapping = cleanMapping();
      try {
        S.busy = S.busy || 'mapcheck'; render();
        const check = await api('POST', '/api/mapping/validate', { mapping });
        if (seq !== mapSeq) return;
        S.mapCheck = check;
        if (check.ok) {
          S.busy = 'mappreview'; render();
          const pv = await api('POST', '/api/mapping/preview', { mapping });
          if (seq !== mapSeq) return;
          S.mapPreview = pv;
        } else S.mapPreview = null;
      } catch (err) {
        S.error = err.message;
      } finally {
        if (['mapcheck', 'mappreview'].includes(S.busy)) S.busy = '';
        if (inStudio()) render();
      }
    }, delay);
  };

  const loadMap = () => run('maploading', async () => {
    S.map = await api('GET', '/api/mapping');
    S.mapping = S.mapping || S.map.mapping || blankMapping();
    S.mapDirty = false;
    if (!S.ai) { try { S.ai = await api('GET', '/api/ai/status'); if (S.ai?.config?.provider) S.provider = S.ai.config.provider; } catch { /* AI is optional */ } }
    scheduleMapCheck(0);
    S.mapDirty = !S.map.saved;
  });

  /* ---------- MetaConsole Switch: one step — analyse, plan, fix & connect ---------- */

  const inStudio = () => S.step === 'switch' && S.swMode === 'switch' && S.swView === 'studio';
  const SW_PHASES = ['Reading your tables and columns', 'Comparing them with what ONDC needs', 'Reading your products through the Switch', 'MetaConsole AI is drafting the plan'];

  const aiKeyRow = () => {
    const a = S.ai;
    if (a?.configured) return `<p class="hint sw-ready" style="margin:0"><span class="mark ok">✓</span> MetaConsole AI is ready — a key is saved in the plugin .env.</p>`;
    return `<div class="sw-key">
      ${['gemini', 'claude'].map((k) => `<button class="mini dark ${S.provider === k ? 'on' : ''}" data-act="provider" data-p="${k}">${k === 'gemini' ? 'Gemini' : 'Claude'}</button>`).join('')}
      <input class="inp mono" type="password" data-ai="apiKey" value="${esc(S.apiKey)}" placeholder="${S.provider === 'gemini' ? 'Gemini API key (AIza…)' : 'Claude API key (sk-ant-…)'}" autocomplete="off" spellcheck="false">
      <label class="check"><input type="checkbox" data-ai="saveKey" ${S.saveKey ? 'checked' : ''}> Save it in the plugin .env</label>
      <p class="hint" style="margin:0;flex-basis:100%">Without a key the Switch still analyses your structure; MetaConsole AI is needed to draft mappings and fill missing product data.</p></div>`;
  };

  // the scanning card while the analysis runs
  const swScanning = () => `<section class="card sw-scan"><div class="card-b">
      <div class="radar" aria-hidden="true"><i></i><span class="d1"></span><span class="d2"></span><span class="d3"></span></div>
      <div style="flex:1;min-width:240px"><p class="eyebrow">MetaConsole AI · analysing</p><h3>${esc(SW_PHASES[S.swPhase % SW_PHASES.length])}…</h3>
        <ul class="sw-phases">${SW_PHASES.map((p, i) => `<li class="${i < S.swPhase ? 'ok' : i === S.swPhase ? 'run' : ''}"><span class="mark ${i < S.swPhase ? 'ok' : i === S.swPhase ? 'run' : 'info'}">${i < S.swPhase ? '✓' : ''}</span>${esc(p)}</li>`).join('')}</ul></div>
    </div></section>`;

  // the plan: what the Switch will map or convert
  const swPlan = () => {
    const a = S.sw;
    const c = a.connection;
    const cat = a.catalog;
    const blocked = a.plan.some((p) => p.blocked);
    const conf = (c.confidence || []).length;
    const lvl = (x) => badge(x.level === 'high' ? 'ok' : x.level === 'low' ? 'bad' : 'warn', x.level === 'high' ? 'sure' : x.level === 'low' ? 'check' : 'likely');
    return `<section class="card sw-plan"><div class="card-h"><div><h2>What the Switch will do for ONDC</h2>
        <p>${c.kind === 'native' ? 'Your tables already fit — the Switch reads them directly.' : c.kind === 'mapping' ? `MetaConsole AI ${c.saved ? 'uses your saved mapping' : 'mapped your tables'} — they stay exactly as they are.` : 'Your tables differ from the standard layout.'}</p></div>
        <button class="btn btn-g btn-sm" data-act="sw-analyse">${icon('search')} Analyse again</button></div>
      <div class="card-b">
        <div class="stats sw-stats">
          <div class="stat"><b>${c.tables.length || '—'}</b><span>Tables connected</span></div>
          <div class="stat"><b>${c.kind === 'native' ? 'Direct' : c.kind === 'mapping' ? 'Mapped' : '?'}</b><span>How it reads them</span></div>
          <div class="stat"><b>${cat ? `${cat.publishable}/${cat.offered}` : '—'}</b><span>Products on ONDC now</span></div>
          <div class="stat hi"><b>${cat ? `${cat.after}/${cat.offered}` : '—'}</b><span>After connecting</span></div>
        </div>
        <ol class="sw-list">${a.plan.map((p, i) => `<li class="${p.blocked ? 'blocked' : ''}"><span class="n">${p.blocked ? '!' : i + 1}</span><div><b>${esc(p.title)}</b><small>${esc(p.detail || '')}</small></div></li>`).join('')}</ol>
        ${c.kind === 'mapping' && !c.ready && (c.errors || []).length ? `<div class="alert bad" style="display:block"><b>The drafted mapping has ${c.errors.length} error(s).</b><ul class="elist">${c.errors.slice(0, 5).map((e) => `<li><span class="mono">${esc(e.path)}</span> ${esc(e.message)}</li>`).join('')}</ul></div>` : ''}
        ${cat && cat.fixes ? `<details class="more"><summary>See the ${cat.fixes.categories.filter((x) => x.suggestion).length} category conversion(s) and ${cat.fixes.products.filter((x) => x.length_cm !== null).length} box size(s)</summary>
          <ul class="elist">${cat.fixes.categories.map((x) => `<li>${esc(x.category_name || '(no category)')} <b>→ ${esc(x.suggestion || 'needs a choice')}</b> · ${x.count} product(s) ${lvl(x)}</li>`).join('')}</ul>
          <ul class="elist">${cat.fixes.products.slice(0, 12).map((x) => `<li>${esc(x.title)} — ${x.length_cm !== null ? `${x.length_cm}×${x.width_cm}×${x.height_cm} cm, ${x.weight_g} g` : '<b>needs a size</b>'}</li>`).join('')}${cat.fixes.products.length > 12 ? `<li>… and ${cat.fixes.products.length - 12} more</li>` : ''}</ul></details>` : ''}
        ${c.kind === 'mapping' ? `<details class="more"><summary>See the ${c.tables.length} table(s) the Switch reads${conf ? ` · ${conf} AI note(s)` : ''}</summary><ul class="elist">${c.tables.map((t) => `<li>${esc(t.entity)} ← <span class="mono">${esc(t.table)}</span></li>`).join('')}${(c.confidence || []).filter((x) => x.level !== 'high').map((x) => `<li><span class="mono">${esc(x.path)}</span> ${esc(x.reason)}</li>`).join('')}</ul></details>` : ''}
        <div class="sw-go">
          <button class="btn btn-p btn-lg sw-cta" data-act="sw-connect" ${blocked || S.busy ? 'disabled' : ''}>${icon('spark')} Fix &amp; connect Switch with MetaConsole AI</button>
          ${c.kind === 'mapping' ? `<button class="btn btn-g" data-act="sw-view" data-view="studio">${icon('link')} Review the mapping by hand</button>` : ''}
        </div>
        ${blocked ? `<p class="hint">${c.needsKey || (cat && cat.needsKey) ? 'Add a MetaConsole AI key above and analyse again to unlock every part of the plan.' : 'Fix the mapping (Review the mapping by hand), then analyse again.'}</p>` : ''}
      </div></section>`;
  };

  // the live connect run: every part is a real request; the picture follows them
  const swLive = () => {
    const r = S.swRun;
    const done = r.stage >= r.steps.length && !r.error;
    const pct = Math.round((Math.min(r.stage, r.steps.length) / r.steps.length) * 100);
    return `<section class="card sw-live ${done ? 'done' : ''} ${r.error ? 'bad' : ''}"><div class="card-b">
      <div class="sw-net" aria-hidden="true">
        <div class="sw-node"><span class="ic">${icon('db')}</span><b>Your website</b><small>${S.sw?.connection?.tables?.length || ''} tables</small></div>
        <div class="sw-wire"><i></i><i></i><i></i></div>
        <div class="sw-core"><span class="ring"></span><span class="ring r2"></span><span class="ic">${done ? icon('check') : icon('spark')}</span><b>MetaConsole Switch</b></div>
        <div class="sw-wire"><i></i><i></i><i></i></div>
        <div class="sw-node"><span class="ic">${icon('flag')}</span><b>ONDC network</b><small>${S.swResult?.catalog ? `${S.swResult.catalog.publishable} products` : 'buyer apps'}</small></div>
      </div>
      <h3 class="sw-title">${r.error ? 'The Switch stopped' : done ? 'Switch connected' : `${esc(r.steps[r.stage]?.label || 'Connecting')}…`}</h3>
      <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></div>
      <ul class="stages sw-stages">${r.steps.map((st, i) => {
        const state = r.error && i === r.stage ? 'bad' : i < r.stage || done ? 'ok' : i === r.stage ? 'run' : 'wait';
        return `<li class="${state}"><span class="mark ${state === 'wait' ? 'info' : state}">${state === 'ok' ? '✓' : state === 'bad' ? '!' : state === 'wait' ? i + 1 : ''}</span><span>${esc(st.label)}${st.note ? ` <small>${esc(st.note)}</small>` : ''}</span></li>`;
      }).join('')}</ul>
      ${r.error ? `<div class="alert bad" style="margin-top:14px">${esc(r.error)}</div><div style="margin-top:12px"><button class="btn btn-p" data-act="sw-connect">Try again</button> <button class="btn btn-g" data-act="sw-reset">Back to the plan</button></div>` : ''}
      ${done && S.swResult ? `<div class="alert ok" style="margin-top:14px;display:block"><b>Your website is connected to ONDC through the MetaConsole Switch.</b>${S.swResult.catalog ? ` ${S.swResult.catalog.publishable} of ${S.swResult.catalog.offered} products can be published.` : ''} Next: finish setup.</div>` : ''}
    </div></section>`;
  };

  const viewSwitch = () => {
    const mode = S.swMode;
    const options = `<div class="sw-options">
        <button class="sw-opt ${mode === 'switch' ? 'on' : ''}" data-act="sw-mode" data-mode="switch">
          <span class="tag">Recommended</span><b>${icon('spark')} Use MetaConsole Switch</b>
          <small>MetaConsole AI analyses your website, maps or fills in what ONDC needs, and connects it. No changes to your code or tables.</small></button>
        <button class="sw-opt ${mode === 'database' ? 'on' : ''}" data-act="sw-mode" data-mode="database">
          <b>${icon('db')} Change my database instead</b>
          <small>MetaConsole AI drafts SQL that reshapes your database to the plugin's standard layout. You approve every statement.</small></button>
      </div>`;
    let body = '';
    if (mode === 'database') body = viewAi(true);
    else if (S.swView === 'studio') body = viewMap(true);
    else if (S.swRun) body = swLive();
    else {
      body = `<section class="card"><div class="card-b" style="display:grid;gap:12px">${aiKeyRow()}</div></section>
        ${S.busy === 'swAnalyse' ? swScanning() : S.sw ? swPlan() : `<section class="cta sw-start"><span class="ico">${icon('search')}</span><div style="flex:1;min-width:240px">
          <p class="eyebrow" style="color:var(--gold)">Step one</p><h3>Let MetaConsole AI analyse your website</h3>
          <p>It reads your table structure and your catalogue, works out how ONDC can read them, and finds every product ONDC would refuse. You see the full plan before anything changes.</p></div>
          <button class="btn btn-p btn-lg" data-act="sw-analyse">${icon('spark')} Analyse my website</button></section>`}`;
    }
    const connected = S.swRun && S.swRun.stage >= S.swRun.steps.length && !S.swRun.error;
    return `${head('Step 6', 'MetaConsole Switch', 'Connect your website to ONDC as it is. The Switch converts your data to ONDC and ONDC orders back into your own tables — MetaConsole AI works out how.')}
      ${options}
      ${errorBox()}
      ${body}
      ${mode === 'switch' && S.swView === 'studio' ? '' : `<div class="actions"><button class="btn btn-g" data-act="go" data-to="db">Back</button>
        <div class="right"><button class="btn btn-p" data-act="go" data-to="finish" ${S.schema?.ready && !S.busy ? '' : 'disabled'}>${connected ? 'Next: finish' : 'Skip — finish'} ${icon('chev')}</button></div></div>`}`;
  };

  // analyse: one request; the phase list moves while MetaConsole AI works
  let swTimer = null;
  const swAnalyse = async () => {
    S.busy = 'swAnalyse'; S.error = ''; S.sw = null; S.swRun = null; S.swPhase = 0; render();
    clearInterval(swTimer);
    swTimer = setInterval(() => { if (S.swPhase < SW_PHASES.length - 1) { S.swPhase += 1; if (S.step === 'switch') render(); } }, 1600);
    try {
      S.sw = await api('POST', '/api/switch/analyse', { provider: S.provider, api_key: S.apiKey, model: S.model, save_key: S.saveKey });
      if (S.saveKey && S.apiKey) { try { S.ai = await api('GET', '/api/ai/status'); S.apiKey = ''; } catch { /* keep the key in the field */ } }
    } catch (err) {
      S.error = err.message;
    } finally {
      clearInterval(swTimer);
      S.busy = ''; render();
    }
  };

  // connect: each part of the plan is its own request, so the animation shows real progress
  const swConnect = async () => {
    const a = S.sw;
    if (!a) return;
    const c = a.connection;
    const fixes = a.catalog && a.catalog.fixes;
    const cats = fixes ? fixes.categories.filter((x) => x.suggestion).map((x) => ({ key: x.key, ondc_category: x.suggestion })) : [];
    const sizes = fixes ? fixes.products.filter((x) => x.length_cm !== null && x.weight_g !== null) : [];
    const steps = [{ id: 'tables', label: "Preparing the Switch's own tables" }];
    if (c.kind === 'mapping' && !c.saved) steps.push({ id: 'mapping', label: `Saving the data mapping (${c.tables.length} tables)`, body: { mapping: c.mapping } });
    else steps.push({ id: 'read', label: c.kind === 'mapping' ? 'Using your saved data mapping' : 'Linking your website tables directly' });
    if (cats.length || sizes.length) steps.push({ id: 'catalog', label: `Converting product data for ONDC (${cats.length} categor${cats.length === 1 ? 'y' : 'ies'}, ${sizes.length} box size${sizes.length === 1 ? '' : 's'})`, body: { categories: cats, products: sizes } });
    steps.push({ id: 'verify', label: 'Verifying the connection end to end' });

    // a retry continues from the part that failed
    const from = S.swRun && S.swRun.error && S.swRun.steps.length === steps.length ? S.swRun.stage : 0;
    S.swRun = { steps, stage: from, error: '' };
    S.busy = 'swConnect'; S.error = ''; render();
    const minStep = 900; // each part stays on screen long enough to read
    try {
      for (let i = from; i < steps.length; i += 1) {
        S.swRun.stage = i; render();
        const st = steps[i];
        const started = Date.now();
        let r = null;
        if (st.id !== 'read') r = await api('POST', '/api/switch/connect', { step: st.id, ...(st.body || {}) });
        if (st.id === 'catalog' && r?.saved) st.note = `${r.saved.products_categorised} categorised · ${r.saved.sized} sized`;
        if (st.id === 'tables' && r?.applied?.length) st.note = `${r.applied.length} new`;
        if (st.id === 'verify') {
          S.swResult = r;
          if (!r.ready) throw new Error('The structure still does not fit — review the mapping and connect again.');
        }
        const wait = minStep - (Date.now() - started);
        if (wait > 0) await sleep(wait);
      }
      S.swRun.stage = steps.length;
      S.schema = await api('GET', '/api/schema');
      toast('MetaConsole Switch connected');
    } catch (err) {
      S.swRun.error = err.message;
    } finally {
      S.busy = ''; render();
    }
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
    return `${head('Step 7', 'Ready to finish', 'Marks setup as complete in your database, which unlocks the ONDC console in your admin panel.')}
      <section class="card"><div class="card-b"><ul class="list">
        <li><span class="mark ok">✓</span><span><span class="t">Plugin installed</span><br><span class="d">${esc(S.detect?.paths?.pluginBackend || '')} · ${esc(S.detect?.paths?.pluginFrontend || '')}</span></span></li>
        <li><span class="mark ${S.env?.ready ? 'ok' : 'warn'}">${S.env?.ready ? '✓' : '!'}</span><span><span class="t">Credentials</span><br><span class="d">${S.env?.ready ? 'All required settings are valid' : 'Some are missing — you can add them later; the dashboard will remind you'}</span></span></li>
        <li><span class="mark ${S.schema?.ready ? 'ok' : 'bad'}">${S.schema?.ready ? '✓' : '!'}</span><span><span class="t">Database</span><br><span class="d">${S.schema?.ready ? (S.schema.connector === 'mapping' ? 'Connected through your data mapping' : 'Matches what the plugin needs') : 'Still has blocking issues — go back to the database step'}</span></span></li>
        ${S.catalog ? `<li><span class="mark ${S.catalog.held ? 'warn' : 'ok'}">${S.catalog.held ? '!' : '✓'}</span><span><span class="t">Catalogue</span><br><span class="d">${S.catalog.held
          ? `${S.catalog.publishable} of ${S.catalog.offered} ONDC-enabled product(s) can be published; ${S.catalog.held} held back: ${S.catalog.reasons.map((r) => `${esc(r.reason)} (${r.count})`).join(' · ')}. Does not block setup — after Finish, MetaConsole AI can fill them for you (ONDC → Switch → Fix with MetaConsole AI), or fill them in the product form.`
          : `All ${S.catalog.offered} ONDC-enabled product(s) can be published`}</span></span></li>` : ''}
      </ul></div></section>
      <p class="hint" style="margin:14px 2px 0">Finish also deletes this <b>ONDC</b> setup folder, so the wizard cannot be run again on this site. To change settings later, use the ONDC console in your admin panel.</p>
      ${errorBox()}
      <div class="actions"><button class="btn btn-g" data-act="go" data-to="db">Back</button>
        <div class="right"><button class="btn btn-p btn-lg" data-act="finish" ${S.schema?.ready && !S.busy ? '' : 'disabled'}>${spinner('finish', 'Finishing…') || 'Finish setup'}</button></div></div>`;
  };

  const VIEWS = { discover: viewDiscover, welcome: viewWelcome, install: viewInstall, env: viewEnv, db: viewDb, switch: viewSwitch, finish: viewFinish };
  const render = () => {
    renderRail();
    const view = $('#view');
    // re-renders happen while typing (live checks): put focus, caret and scroll back where they were
    const active = document.activeElement;
    const FOCUS_ATTRS = ['env', 'ai', 'mfv', 'mjson', 'msm', 'mpm', 'mprefix', 'mfilterV', 'mstock', 'mfixed'];
    const attr = active && active.dataset ? FOCUS_ATTRS.find((k) => active.dataset[k] !== undefined) : null;
    const selector = attr ? `[data-${attr.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${CSS.escape(active.dataset[attr])}"]` : null;
    const caret = attr && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd, active.scrollTop] : null;
    view.classList.toggle('wide', inStudio());
    view.innerHTML = VIEWS[S.step]();
    if (selector) {
      const el = view.querySelector(selector);
      if (el) {
        el.focus();
        if (caret && el.setSelectionRange) { try { el.setSelectionRange(caret[0], caret[1]); el.scrollTop = caret[2]; } catch { /* number inputs */ } }
      }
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
    if (step === 'switch') {
      if (!S.ai) loadAi();
      if (!S.schema) loadSchema();
      if (inStudio()) loadMap();
    }
    if (step === 'finish' && (!S.env || !S.schema)) run('pre', async () => { S.env = S.env || await api('GET', '/api/env'); S.schema = await api('GET', '/api/schema'); });
    if (step === 'finish') api('GET', '/api/catalog').then((c) => { S.catalog = c; if (S.step === 'finish') render(); }).catch(() => { S.catalog = null; });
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
    if (inStudio() && S.mapping && onMapInput(t)) scheduleMapCheck();
  });
  // mapping text inputs; returns true when the mapping changed
  const onMapInput = (t) => {
    const d = t.dataset;
    const m = S.mapping;
    if (d.mfv) {
      S.mapRaw[d.mfv] = t.value;
      if (d.kind === 'const') {
        const v = t.value.trim();
        setIn(m, d.mfv, { const: v !== '' && !Number.isNaN(Number(v)) ? Number(v) : t.value });
        return true;
      }
      try {
        setIn(m, d.mfv, JSON.parse(t.value));
        t.classList.remove('bad');
        return true;
      } catch {
        t.classList.add('bad');
        return false;
      }
    }
    if (d.mjson) {
      S.mapJsonText = t.value;
      try {
        S.mapping = JSON.parse(t.value);
        S.mapJsonError = '';
        S.mapRaw = {};
        return true;
      } catch (err) {
        S.mapJsonError = err.message;
        return false;
      }
    }
    if (d.msm) { setIn(m, `orders.statusMap.${d.msm}`, t.value.trim()); return true; }
    if (d.mpm) { setIn(m, `orders.paymentStatusMap.${d.mpm}`, t.value.trim()); return true; }
    if (d.mprefix) { setIn(m, 'orders.orderNumberPrefix', t.value.trim()); return true; }
    if (d.mfilterV !== undefined) {
      const f = (m.products.filter || [])[0];
      if (!f || !f.column) return false;
      f.equals = t.value;
      return true;
    }
    if (d.mstock === 'fixed') { m.variants.stock = { fixed: Number(t.value) || 0 }; return true; }
    if (d.mfixed) {
      S.mapRaw[`${d.mfixed}.fixed`] = t.value;
      const fixed = {};
      t.value.split(/\r?\n/).forEach((line) => {
        const i = line.indexOf('=');
        if (i > 0) fixed[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      });
      setIn(m, `${d.mfixed}.fixed`, Object.keys(fixed).length ? fixed : undefined);
      return true;
    }
    return false;
  };

  // mapping selects and checkboxes: change the mapping, re-render (new rows may appear), re-check
  const onMapChange = (t) => {
    const d = t.dataset;
    const m = S.mapping;
    if (d.mf) {
      const v = t.value;
      delete S.mapRaw[d.mf];
      if (!v) setIn(m, d.mf, undefined);
      else if (v.startsWith('col:')) setIn(m, d.mf, v.slice(4));
      else if (v === 'const') setIn(m, d.mf, { const: '' });
      else if (v === 'expr') setIn(m, d.mf, { coalesce: [] });
    } else if (d.mt) {
      setIn(m, d.mt, t.value);
      if (d.mt.endsWith('.table')) { // a new table: its old column choices no longer apply
        const base = d.mt.slice(0, -'.table'.length);
        ['key', 'productKey', 'orderKey', 'variantKey', 'column', 'url', 'primary', 'orderBy'].forEach((k) => {
          const cur = getIn(m, `${base}.${k}`);
          if (typeof cur === 'string' && !colsOf(t.value).includes(cur)) setIn(m, `${base}.${k}`, undefined);
        });
      }
    } else if (d.mfilter === 'column') {
      m.products.filter = t.value ? [{ column: t.value, equals: ((m.products.filter || [])[0] || {}).equals ?? '' }] : [];
    } else if (d.mstock === 'mode') {
      m.variants = m.variants || { fields: {} };
      if (t.value === 'column') m.variants.stock = { column: '' };
      else if (t.value === 'table') m.variants.stock = { table: '' };
      else if (t.value === 'fixed') m.variants.stock = { fixed: 0 };
      else delete m.variants.stock;
    } else if (d.mstock === 'column') {
      m.variants.stock = { column: t.value };
    } else if (d.mpaise) {
      setIn(m, `${d.mpaise}.amountsIn`, t.checked ? 'paise' : undefined);
    } else {
      return false;
    }
    render();
    return true;
  };

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (inStudio() && S.mapping && onMapChange(t)) { scheduleMapCheck(200); return; }
    if (t.dataset.drole) {
      let value = t.value;
      if (value === '__other') value = (prompt('Path from the project root, e.g. server or apps/admin/src/Sidebar.jsx') || '').trim();
      if (!value) { render(); return; }
      const role = t.dataset.drole;
      run('discoPick', async () => { setDisco(await api('POST', '/api/discover/choose', { role, path: value })); });
      return;
    }
    if (t.dataset.ai === 'saveKey') S.saveKey = t.checked;
    if (t.dataset.act === 'pick') {
      const id = Number(t.dataset.id);
      if (t.checked) S.picked.add(id); else S.picked.delete(id);
      render();
    }
  });

  // reopening a passed step from the rail with the keyboard
  document.addEventListener('keydown', (e) => {
    const li = e.target.closest && e.target.closest('.steps li.open');
    if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); li.click(); }
  });

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled || el.dataset.act === 'pick') return;
    const act = el.dataset.act;
    if (act === 'go') return go(el.dataset.to);
    if (act === 'disco-ai') return discoAi();
    if (act === 'disco-scan') return discoLoad();
    if (act === 'disco-reset') return run('disco', async () => { S.aiTried = true; setDisco(await api('POST', '/api/discover/reset')); });
    if (act === 'disco-db') return run('discoDb', async () => { S.dbTest = await api('POST', '/api/discover/db'); });
    if (act === 'disco-ok') {
      return run('discoOk', async () => {
        const r = await api('POST', '/api/discover/confirm');
        S.disco = r.discovery;
        S.detect = r.detect;
        S.step = 'welcome';
        if (S.detect.deps?.status === 'running') pollDeps();
        window.scrollTo({ top: 0 });
      });
    }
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
    if (act === 'sw-mode') { S.swMode = el.dataset.mode; S.error = ''; if (S.swMode === 'database' && !S.ai) loadAi(); return render(); }
    if (act === 'sw-view') { S.swView = el.dataset.view; S.error = ''; if (S.swView === 'studio') { if (!S.mapping && S.sw?.connection?.mapping) S.mapping = JSON.parse(JSON.stringify(S.sw.connection.mapping)); loadMap(); } return render(); }
    if (act === 'sw-analyse') return swAnalyse();
    if (act === 'sw-connect') return swConnect();
    if (act === 'sw-reset') { S.swRun = null; return render(); }
    if (act === 'map-tab') { S.mapTab = el.dataset.tab; return render(); }
    if (act === 'map-json') {
      if (!S.mapJson) { S.mapJsonText = JSON.stringify(cleanMapping(), null, 2); S.mapJsonError = ''; }
      S.mapJson = !S.mapJson;
      return render();
    }
    if (act === 'variants-own') {
      const m = S.mapping;
      m.variants = m.variants || { fields: {} };
      if (el.checked) { delete m.variants.table; delete m.variants.key; delete m.variants.productKey; } else m.variants.table = '';
      render();
      return scheduleMapCheck(200);
    }
    if (act === 'map-draft') {
      return run('draft', async () => {
        const draft = await api('POST', '/api/mapping/draft', { provider: S.provider, api_key: S.apiKey, model: S.model, notes: S.mapNotes, save_key: S.saveKey });
        S.mapDraft = draft;
        S.mapping = draft.mapping;
        S.mapRaw = {};
        S.mapJsonText = JSON.stringify(draft.mapping, null, 2);
        if (S.saveKey && S.apiKey) { S.ai = await api('GET', '/api/ai/status'); S.apiKey = ''; }
        scheduleMapCheck(0);
        toast(draft.validation.ok ? 'Draft ready — review it, then save' : 'Draft ready — a few fields need you');
      });
    }
    if (act === 'map-dry') {
      return run('dry', async () => { S.mapDry = await api('POST', '/api/mapping/dry-run', { mapping: cleanMapping() }); });
    }
    if (act === 'map-save') {
      return run('mapsave', async () => {
        const r = await api('POST', '/api/mapping/save', { mapping: cleanMapping() });
        if (!r.saved) { S.mapCheck = r.validation; throw new Error('The mapping still has errors.'); }
        S.schema = r.schema;
        S.map.saved = true;
        S.mapDirty = false;
        toast('Mapping saved — the plugin now uses your tables');
      });
    }
    if (act === 'map-remove') {
      if (!confirm('Remove the saved mapping?\n\nThe plugin goes back to reading the standard table layout.')) return undefined;
      return run('mapsave', async () => {
        const r = await api('POST', '/api/mapping/remove');
        S.schema = r.schema;
        S.map.saved = false;
        S.mapDirty = true;
        toast('Mapping removed');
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
    discoLoad();
  }
})();
