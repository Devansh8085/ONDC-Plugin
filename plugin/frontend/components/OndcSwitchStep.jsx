import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronRight, Database, Flag, Link2, Search, Sparkles } from 'lucide-react';
import { ondcInstallApi, ondcErrorMessage } from '../api';
import { notify } from '../host';
import { ErrorNote, Note, btn, cn } from './ondcUi';

/*
 * MetaConsole Switch — the one setup step that connects the website to ONDC as it is (same flow as
 * node ONDC/setup.js): MetaConsole AI analyses the tables and the catalogue, shows the plan, and
 * "Fix & connect" runs it part by part with a live picture. The other option, changing the database
 * with SQL, renders the existing MetaConsole AI step (`database`); the hand editor is `studio`.
 */

const PHASES = ['Reading your tables and columns', 'Comparing them with what ONDC needs', 'Reading your products through the Switch', 'MetaConsole AI is drafting the plan'];
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function Live({ run, result, tables }) {
  const done = run.stage >= run.steps.length && !run.error;
  const pct = Math.round((Math.min(run.stage, run.steps.length) / run.steps.length) * 100);
  return (
    <div className={cn('o-sw-live', done && 'done', run.error && 'bad')}>
      <div className="o-sw-net" aria-hidden="true">
        <div className="o-sw-node"><span className="ic"><Database size={20} /></span><b>Your website</b><small>{tables} tables</small></div>
        <div className="o-sw-wire"><i /><i /><i /></div>
        <div className="o-sw-core"><span className="ring" /><span className="ring r2" /><span className="ic">{done ? <CheckCircle2 size={30} /> : <Sparkles size={30} />}</span><b>MetaConsole Switch</b></div>
        <div className="o-sw-wire"><i /><i /><i /></div>
        <div className="o-sw-node"><span className="ic"><Flag size={20} /></span><b>ONDC network</b><small>{result?.catalog ? `${result.catalog.publishable} products` : 'buyer apps'}</small></div>
      </div>
      <h3 className="o-sw-title">{run.error ? 'The Switch stopped' : done ? 'Switch connected' : `${run.steps[run.stage]?.label || 'Connecting'}…`}</h3>
      <div className="o-sw-bar"><i style={{ width: `${pct}%` }} /></div>
      <ul className="o-sw-stages">
        {run.steps.map((st, i) => {
          const state = run.error && i === run.stage ? 'bad' : i < run.stage || done ? 'ok' : i === run.stage ? 'run' : 'wait';
          return (
            <li key={st.id} className={state}>
              <span className="mk">{state === 'ok' ? '✓' : state === 'bad' ? '!' : state === 'wait' ? i + 1 : ''}</span>
              <span>{st.label}{st.note && <small> {st.note}</small>}</span>
            </li>
          );
        })}
      </ul>
      {done && result && (
        <Note tone="ok" icon={CheckCircle2} className="mt-4">
          <b>Your website is connected to ONDC through the MetaConsole Switch.</b>
          {result.catalog && <> {result.catalog.publishable} of {result.catalog.offered} products can be published.</>} Next: finish setup.
        </Note>
      )}
    </div>
  );
}

export function OndcSwitchStep({ schema, setSchema, onBack, onNext, database, studio }) {
  const [mode, setMode] = useState('switch');
  const [view, setView] = useState('main');
  const [ai, setAi] = useState(null);
  const [provider, setProvider] = useState('gemini');
  const [apiKey, setApiKey] = useState('');
  const [plan, setPlan] = useState(null);
  const [phase, setPhase] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [run, setRun] = useState(null);
  const [result, setResult] = useState(null);
  const timer = useRef(null);

  useEffect(() => { ondcInstallApi.aiStatus().then(setAi).catch(() => setAi({ configured: false })); }, []);
  useEffect(() => () => clearInterval(timer.current), []);

  const analyse = async () => {
    setBusy('analyse'); setError(''); setPlan(null); setRun(null); setPhase(0);
    clearInterval(timer.current);
    timer.current = setInterval(() => setPhase((p) => Math.min(p + 1, PHASES.length - 1)), 1600);
    try {
      setPlan(await ondcInstallApi.switchAnalyse(apiKey ? { provider, api_key: apiKey } : {}));
    } catch (err) {
      setError(ondcErrorMessage(err, 'MetaConsole AI could not analyse the website.'));
    } finally {
      clearInterval(timer.current);
      setBusy('');
    }
  };

  const connect = async () => {
    const c = plan.connection;
    const fixes = plan.catalog && plan.catalog.fixes;
    const cats = fixes ? fixes.categories.filter((x) => x.suggestion).map((x) => ({ key: x.key, ondc_category: x.suggestion })) : [];
    const sizes = fixes ? fixes.products.filter((x) => x.length_cm !== null && x.weight_g !== null) : [];
    const steps = [{ id: 'tables', label: "Preparing the Switch's own tables" }];
    if (c.kind === 'mapping' && !c.saved) steps.push({ id: 'mapping', label: `Saving the data mapping (${c.tables.length} tables)`, body: { mapping: c.mapping } });
    else steps.push({ id: 'read', label: c.kind === 'mapping' ? 'Using your saved data mapping' : 'Linking your website tables directly' });
    if (cats.length || sizes.length) steps.push({ id: 'catalog', label: `Converting product data for ONDC (${cats.length} categories, ${sizes.length} box sizes)`, body: { categories: cats, products: sizes } });
    steps.push({ id: 'verify', label: 'Verifying the connection end to end' });

    const from = run && run.error && run.steps.length === steps.length ? run.stage : 0;
    let state = { steps, stage: from, error: '' };
    setRun(state); setBusy('connect'); setError('');
    try {
      for (let i = from; i < steps.length; i += 1) {
        state = { ...state, stage: i }; setRun(state);
        const st = steps[i];
        const started = Date.now();
        // eslint-disable-next-line no-await-in-loop
        const r = st.id === 'read' ? null : await ondcInstallApi.switchConnect({ step: st.id, ...(st.body || {}) });
        if (st.id === 'catalog' && r?.saved) st.note = `${r.saved.products_categorised} categorised · ${r.saved.sized} sized`;
        if (st.id === 'verify') {
          setResult(r);
          if (!r.ready) throw new Error('The structure still does not fit — review the mapping and connect again.');
        }
        const wait = 900 - (Date.now() - started);
        // eslint-disable-next-line no-await-in-loop
        if (wait > 0) await sleep(wait);
      }
      state = { ...state, stage: steps.length }; setRun(state);
      setSchema(await ondcInstallApi.schema());
      notify({ type: 'success', title: 'MetaConsole Switch connected', text: 'Your website is connected to ONDC.' });
    } catch (err) {
      state = { ...state, error: ondcErrorMessage(err) }; setRun(state);
    } finally {
      setBusy('');
    }
  };

  const connected = run && run.stage >= run.steps.length && !run.error;
  const c = plan?.connection;
  const cat = plan?.catalog;
  const blocked = plan ? plan.plan.some((p) => p.blocked) : true;

  return (
    <div className="space-y-5">
      <div className="o-sw-options">
        <button type="button" className={cn('o-sw-opt', mode === 'switch' && 'on')} onClick={() => { setMode('switch'); setView('main'); }}>
          <span className="tag">Recommended</span>
          <b><Sparkles size={17} /> Use MetaConsole Switch</b>
          <small>MetaConsole AI analyses your website, maps or fills in what ONDC needs, and connects it. No changes to your code or tables.</small>
        </button>
        <button type="button" className={cn('o-sw-opt', mode === 'database' && 'on')} onClick={() => setMode('database')}>
          <b><Database size={17} /> Change my database instead</b>
          <small>MetaConsole AI drafts SQL that reshapes your database to the plugin&apos;s standard layout. You approve every statement.</small>
        </button>
      </div>

      {mode === 'database' && database}
      {mode === 'switch' && view === 'studio' && (
        <>
          <button type="button" className={btn.secondary} onClick={() => setView('main')}>← Back to the Switch plan</button>
          {studio}
        </>
      )}

      {mode === 'switch' && view === 'main' && (
        <>
          {!run && (
            <div className="o-card p-4">
              {ai?.configured ? (
                <p className="text-[12.5px] text-[#15803D] font-semibold flex items-center gap-2"><CheckCircle2 size={16} /> MetaConsole AI is ready — a key is saved in the plugin .env.</p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <select className="o-inp sm w-auto" value={provider} onChange={(e) => setProvider(e.target.value)}>
                    <option value="gemini">Gemini</option>
                    <option value="claude">Claude</option>
                  </select>
                  <input className="o-inp sm flex-1 min-w-[220px] font-mono" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
                    placeholder={provider === 'gemini' ? 'Gemini API key (AIza…)' : 'Claude API key (sk-ant-…)'} />
                  <span className="text-[11.5px] text-[#A8957F] w-full">Without a key the Switch still analyses your structure; MetaConsole AI is needed to draft mappings and fill missing product data. To keep a key, add it to backend/src/plugins/ondc/.env.</span>
                </div>
              )}
            </div>
          )}

          {error && <ErrorNote>{error}</ErrorNote>}

          {busy === 'analyse' && (
            <div className="o-card o-sw-scan">
              <div className="o-sw-radar" aria-hidden="true"><i /><span className="d1" /><span className="d2" /><span className="d3" /></div>
              <div className="flex-1 min-w-[240px]">
                <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-[#C20018]">MetaConsole AI · analysing</p>
                <h3 className="font-display text-[22px] text-[#352414]">{PHASES[phase]}…</h3>
                <ul className="mt-2 space-y-1.5 text-[13px]">
                  {PHASES.map((p, i) => (
                    <li key={p} className={cn('flex items-center gap-2', i < phase ? 'text-[#6B5440]' : i === phase ? 'text-[#352414] font-bold' : 'text-[#A8957F]')}>
                      {i < phase ? <CheckCircle2 size={15} className="text-[#15803D]" /> : i === phase ? <span className="o-spin" aria-hidden="true" /> : <span className="w-[15px]" />}{p}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {!plan && !busy && !run && (
            <div className="o-card o-sw-start">
              <span className="o-ico !w-14 !h-14"><Search size={24} /></span>
              <div className="flex-1 min-w-[240px]">
                <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-[#8A6D24]">Step one</p>
                <h3 className="font-display text-[22px] text-[#352414]">Let MetaConsole AI analyse your website</h3>
                <p className="text-[13px] text-[#6B5440] mt-1">It reads your table structure and your catalogue, works out how ONDC can read them, and finds every product ONDC would refuse. You see the full plan before anything changes.</p>
              </div>
              <button type="button" className="o-btn o-btn-p" onClick={analyse}><Sparkles size={16} /> Analyse my website</button>
            </div>
          )}

          {plan && !run && busy !== 'analyse' && (
            <div className="o-card p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="font-display text-[20px] text-[#352414]">What the Switch will do for ONDC</h2>
                  <p className="text-[13px] text-[#6B5440]">{c.kind === 'native' ? 'Your tables already fit — the Switch reads them directly.' : c.kind === 'mapping' ? `MetaConsole AI ${c.saved ? 'uses your saved mapping' : 'mapped your tables'} — they stay exactly as they are.` : 'Your tables differ from the standard layout.'}</p>
                </div>
                <button type="button" className={btn.secondary} onClick={analyse}><Search size={14} /> Analyse again</button>
              </div>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-4">
                {[[c.tables.length || '—', 'Tables connected'], [c.kind === 'native' ? 'Direct' : c.kind === 'mapping' ? 'Mapped' : '?', 'How it reads them'],
                  [cat ? `${cat.publishable}/${cat.offered}` : '—', 'Products on ONDC now'], [cat ? `${cat.after}/${cat.offered}` : '—', 'After connecting']].map(([v, l], i) => (
                  <div key={l} className={cn('rounded-2xl border p-3.5', i === 3 ? 'bg-gradient-to-br from-[#FFF7EC] to-[#FBEAEC] border-[#F2C9CE]' : 'bg-[#FBF8F2] border-[#EAE0CE]')}>
                    <b className={cn('block font-display text-[26px] leading-none', i === 3 ? 'text-[#C20018]' : 'text-[#352414]')}>{v}</b>
                    <span className="text-[12px] text-[#6B5440]">{l}</span>
                  </div>
                ))}
              </div>
              <ol className="mt-4 space-y-2.5">
                {plan.plan.map((p, i) => (
                  <li key={p.id} className={cn('flex gap-3 items-start rounded-2xl border p-3', p.blocked ? 'bg-[#FEF6E4] border-[#F5E2B0]' : 'bg-[#FBF8F2] border-[#EAE0CE]')}>
                    <span className={cn('flex-none w-7 h-7 rounded-full grid place-items-center text-white text-[12px] font-bold', p.blocked ? 'bg-[#B45309]' : 'bg-[#C20018]')}>{p.blocked ? '!' : i + 1}</span>
                    <div className="min-w-0"><b className="block text-[14px] text-[#352414]">{p.title}</b><small className="block text-[12px] text-[#6B5440] break-words">{p.detail}</small></div>
                  </li>
                ))}
              </ol>
              {c.kind === 'mapping' && !c.ready && (c.errors || []).length > 0 && (
                <ErrorNote className="mt-3"><b>The drafted mapping has {c.errors.length} error(s).</b> {c.errors.slice(0, 3).map((e) => e.message).join('; ')}</ErrorNote>
              )}
              <div className="flex flex-wrap items-center gap-3 mt-5">
                <button type="button" className="o-btn o-btn-p o-sw-cta" onClick={connect} disabled={blocked || Boolean(busy)}>
                  <Sparkles size={16} /> Fix &amp; connect Switch with MetaConsole AI
                </button>
                {c.kind === 'mapping' && <button type="button" className={btn.secondary} onClick={() => setView('studio')}><Link2 size={14} /> Review the mapping by hand</button>}
              </div>
              {blocked && <p className="text-[12px] text-[#A8957F] mt-2">{c.needsKey || (cat && cat.needsKey) ? 'Add a MetaConsole AI key above and analyse again to unlock every part of the plan.' : 'Fix the mapping (Review the mapping by hand), then analyse again.'}</p>}
            </div>
          )}

          {run && (
            <div className="o-card p-5 sm:p-7">
              <Live run={run} result={result} tables={c?.tables?.length || ''} />
              {run.error && (
                <div className="mt-4 space-y-3">
                  <ErrorNote>{run.error}</ErrorNote>
                  <div className="flex gap-2"><button type="button" className={btn.primary} onClick={connect}>Try again</button><button type="button" className={btn.secondary} onClick={() => setRun(null)}>Back to the plan</button></div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {!(mode === 'database') && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <button type="button" className={btn.secondary} onClick={onBack}>Back</button>
          <button type="button" className={btn.primary} onClick={onNext} disabled={!schema?.ready || Boolean(busy)}>
            {connected ? 'Next: finish' : 'Skip — finish'} <ChevronRight size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
