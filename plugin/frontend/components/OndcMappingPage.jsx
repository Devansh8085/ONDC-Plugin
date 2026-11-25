import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Link2, Play, Sparkles, Trash2 } from 'lucide-react';
import { ondcMappingApi, ondcErrorMessage } from '../api';
import { Badge, ErrorNote, Note, Section, Spinner, btn, cn } from './ondcUi';

/*
 * Data mapping: how the plugin reads this website's own tables (ondc.mapping.json), shown as a step of
 * the Setup wizard (there is no separate menu entry). Without a
 * mapping it reads the standard layout directly ("native"). The same service backs the setup
 * wizard's Mapping Studio; here an admin edits the JSON with live checks, a preview of real
 * products as ONDC items, and an order dry run that is always rolled back.
 */

const SECTIONS = [
  ['products', 'fields', 'Products'], ['variants', 'fields', 'Variants'], ['categories', 'fields', 'Categories'],
  ['orders', 'columns', 'Orders'], ['orderLines', 'columns', 'Order lines'], ['statusHistory', 'columns', 'Status history']
];

const parse = (text) => {
  try { return [JSON.parse(text), '']; } catch (err) { return [null, err.message]; }
};

export function OndcMappingPage({ onSchema } = {}) {
  const [state, setState] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [text, setText] = useState('');
  const [check, setCheck] = useState(null);
  const [preview, setPreview] = useState(null);
  const [dry, setDry] = useState(null);
  const [draft, setDraft] = useState(null);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  // the editor only opens for a saved mapping or when the admin starts one: a site on the
  // standard layout needs none, and an unedited example would only show errors
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState('gemini');
  const [apiKey, setApiKey] = useState('');
  const seq = useRef(0);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const s = await ondcMappingApi.state();
      setState(s);
      setText(s.mapping ? JSON.stringify(s.mapping, null, 2) : '');
      setEditing(Boolean(s.mapping));
      setDirty(false);
    } catch (err) {
      setLoadError(ondcErrorMessage(err, 'Could not read the data mapping.'));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const [mapping, jsonError] = parse(text);

  // validate (and preview when clean) shortly after the last edit; stale answers are dropped
  useEffect(() => {
    if (!state || !editing || !mapping) return undefined;
    const id = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const c = await ondcMappingApi.validate(mapping);
        if (id !== seq.current) return;
        setCheck(c);
        const p = c.ok ? await ondcMappingApi.preview(mapping) : null;
        if (id === seq.current) setPreview(p);
      } catch (err) {
        if (id === seq.current) setError(ondcErrorMessage(err));
      }
    }, 700);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, state, editing]);

  const act = async (name, fn) => {
    setBusy(name);
    setError('');
    try { await fn(); } catch (err) { setError(ondcErrorMessage(err)); } finally { setBusy(''); }
  };

  const edit = (value) => { setText(value); setDirty(true); setDry(null); };

  const runDraft = () => act('draft', async () => {
    const d = await ondcMappingApi.draft({ notes, ...(apiKey ? { provider, api_key: apiKey } : {}) });
    setDraft(d);
    edit(JSON.stringify(d.mapping, null, 2));
    setEditing(true);
  });
  const startFromExample = () => {
    edit(JSON.stringify(state.example, null, 2));
    setEditing(true);
  };
  const closeEditor = () => {
    setEditing(false);
    setText('');
    setCheck(null);
    setPreview(null);
    setDraft(null);
    setDirty(false);
  };
  const save = () => act('save', async () => {
    const r = await ondcMappingApi.save(mapping);
    if (!r.saved) { setCheck(r.validation); throw new Error('The mapping still has errors.'); }
    setState((s) => ({ ...s, saved: true, active: r.active, mapping }));
    setDirty(false);
    if (r.schema) onSchema?.(r.schema);
  });
  const remove = () => {
    if (!window.confirm('Remove the data mapping?\n\nThe plugin goes back to reading the standard table layout. If your tables differ, ONDC stops working until a mapping is saved again.')) return;
    act('remove', async () => {
      const r = await ondcMappingApi.remove();
      setState((s) => ({ ...s, saved: false, active: r.active, mapping: null }));
      closeEditor();
      if (r.schema) onSchema?.(r.schema);
    });
  };

  if (loadError) return <ErrorNote>{loadError}</ErrorNote>;
  if (!state) return <Spinner label="Reading your tables…" />;

  const confidence = new Map((draft?.confidence || []).map((c) => [c.path, c]));

  return (
    <div className="space-y-5">
      <Section
        title="Data mapping"
        icon={Link2}
        subtitle="Where the plugin finds your products, stock and orders. Your tables and code are never changed: the plugin converts your rows to ONDC, and ONDC orders back into your rows."
        actions={(
          <div className="flex items-center gap-2">
            <Badge tone={state.active === 'mapping' ? 'gold' : 'gray'} dot>{state.active === 'mapping' ? 'Using your mapping' : 'Standard layout (native)'}</Badge>
          </div>
        )}
      >
        {state.invalid_file && <ErrorNote className="mb-3">The saved ondc.mapping.json could not be read: {state.invalid_file}</ErrorNote>}
        {!state.saved && (state.native?.ready ? (
          <Note tone="ok" icon={CheckCircle2} className="mb-3">
            <b>No mapping needed.</b> Your database already matches the standard layout, so the plugin reads your tables directly.
            Create a mapping only if your products or orders live in differently named tables.
          </Note>
        ) : (
          <Note tone="warn" icon={AlertTriangle} className="mb-3">
            <b>Your tables differ from the standard layout</b>{state.native?.blocking ? ` (${state.native.blocking} table(s) do not match)` : ''}.
            Create a mapping so the plugin can read them as they are: let MetaConsole AI draft it, or start from the example.
          </Note>
        ))}
        {!state.ai?.configured && (
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <select className="o-inp sm w-auto" value={provider} onChange={(e) => setProvider(e.target.value)}>
              <option value="gemini">Gemini</option>
              <option value="claude">Claude</option>
            </select>
            <input className="o-inp sm flex-1 min-w-[220px] font-mono" type="password" autoComplete="off" value={apiKey}
              onChange={(e) => setApiKey(e.target.value)} placeholder={provider === 'gemini' ? 'Gemini API key (AIza…)' : 'Claude API key (sk-ant-…)'} />
            <span className="text-[11.5px] text-[#A8957F] w-full">Used for this draft only. To keep it, add {provider === 'gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY'} to backend/src/plugins/ondc/.env.</span>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <input className="o-inp sm flex-1 min-w-[220px]" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes for the AI, e.g. prices are in paise; orders go in tbl_orders" />
          <button type="button" className={btn.gold} onClick={runDraft} disabled={Boolean(busy) || (!state.ai?.configured && apiKey.trim().length < 10)}>
            {busy === 'draft' ? <Spinner label="MetaConsole AI is reading your structure…" /> : <><Sparkles className="w-4 h-4" /> Draft with MetaConsole AI</>}
          </button>
          {!editing && <button type="button" className={btn.secondary} onClick={startFromExample} disabled={Boolean(busy)}>Start from the example</button>}
          {editing && !state.saved && <button type="button" className={btn.secondary} onClick={closeEditor} disabled={Boolean(busy)}>Discard</button>}
        </div>
        {draft && (
          <Note tone={draft.validation.ok ? 'ok' : 'warn'} className="mt-3">
            <b>{draft.validation.ok ? 'Draft ready' : `Draft has ${draft.validation.errors.length} error(s) to fix by hand`}{draft.repaired ? ' (corrected once by the AI)' : ''}.</b> {draft.summary}
            {draft.manual_steps.length > 0 && <ul className="list-disc ml-5 mt-1">{draft.manual_steps.map((m) => <li key={m}>{m}</li>)}</ul>}
          </Note>
        )}
        {error && <ErrorNote className="mt-3">{error}</ErrorNote>}
      </Section>

      {editing && (
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.3fr)_minmax(320px,1fr)] items-start">
        <Section
          title="ondc.mapping.json"
          subtitle={`${state.tables.length} tables in your database · see CONNECTING-YOUR-DATA.md for the format`}
          actions={(
            <div className="flex gap-2">
              {state.saved && <button type="button" className={btn.danger} onClick={remove} disabled={Boolean(busy)}><Trash2 className="w-4 h-4" /> Remove</button>}
              <button type="button" className={btn.primary} onClick={save} disabled={Boolean(busy) || !check?.ok || !mapping || !dirty}>
                {busy === 'save' ? 'Saving…' : dirty ? 'Save mapping' : 'Saved'}
              </button>
            </div>
          )}
        >
          <textarea
            className={cn('o-inp w-full font-mono text-xs leading-relaxed min-h-[560px] p-3', jsonError && 'border-red-400')}
            spellCheck={false}
            value={text}
            onChange={(e) => edit(e.target.value)}
          />
          {jsonError && <p className="text-xs text-red-700 mt-1">Not valid JSON: {jsonError}</p>}
          {mapping && (
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {SECTIONS.map(([key, bag, label]) => {
                const spec = state.spec.canonical[key];
                const mapped = Object.keys(mapping[key]?.[bag] || {});
                const missing = spec.required.filter((f) => !mapped.includes(f));
                return (
                  <div key={key} className="rounded-xl border border-[#EAE0CE] p-3 text-xs">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <b className="text-[13px]">{label}</b>
                      {mapping[key]?.table || (key === 'variants' && mapping.products?.table)
                        ? <Badge tone={missing.length ? 'red' : 'green'}>{mapped.length} mapped</Badge>
                        : <Badge tone="gray">not mapped</Badge>}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {[...spec.required, ...spec.recommended].map((f) => {
                        const c = confidence.get(`${key}.${bag}.${f}`);
                        return (
                          <span key={f} title={c?.reason} className={cn('font-mono px-1.5 py-0.5 rounded',
                            mapped.includes(f) ? (c?.level === 'low' ? 'bg-red-50 text-red-700' : c?.level === 'medium' ? 'bg-amber-50 text-amber-800' : 'bg-green-50 text-green-800') : 'bg-[#F4EEE4] text-[#A8957F]')}
                          >{f}</span>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Section>

        <div className="space-y-5">
          <Section title="Check" subtitle="Against your live database">
            {!check ? <Spinner /> : check.ok
              ? <Note tone="ok">No errors.</Note>
              : (
                <ErrorNote>
                  <b>{check.errors.length} error(s)</b>
                  <ul className="mt-1 space-y-0.5">{check.errors.slice(0, 10).map((e) => <li key={`${e.path}${e.message}`}><code>{e.path}</code> {e.message}</li>)}</ul>
                </ErrorNote>
              )}
            {check?.warnings?.length > 0 && (
              <details className="mt-2 text-xs"><summary className="cursor-pointer font-semibold">{check.warnings.length} note(s)</summary>
                <ul className="mt-1 space-y-0.5">{check.warnings.map((w) => <li key={`${w.path}${w.message}`}><code>{w.path}</code> {w.message}</li>)}</ul>
              </details>
            )}
          </Section>

          <Section title="Live preview" subtitle="Your real products as ONDC items">
            {!preview ? <p className="text-xs text-[#A8957F]">Appears once the mapping has no errors.</p> : (
              <div className="space-y-2">
                {preview.items.slice(0, 6).map((it) => (
                  <div key={it.id} className="flex gap-3 rounded-xl border border-[#EAE0CE] p-2">
                    <div className="w-14 h-14 rounded-lg bg-[#F4EEE4] overflow-hidden flex-none">
                      {(it.descriptor?.images || [])[0] && <img src={it.descriptor.images[0]} alt="" className="w-full h-full object-cover" onError={(e) => e.currentTarget.remove()} />}
                    </div>
                    <div className="min-w-0 text-xs">
                      <b className="block truncate text-[13px]">{it.descriptor?.name || it.id}</b>
                      <code className="text-[#A8957F]">{it.id}</code>
                      <div><b className="text-[#C20018]">₹{it.price?.value}</b> · {Number(it.quantity?.available?.count) > 0 ? `${it.quantity.available.count} in stock` : 'Out of stock'} · {it.category_id}</div>
                    </div>
                  </div>
                ))}
                {preview.products.filter((p) => p.issues.length).map((p) => (
                  <Note key={p.product.id} tone="warn"><b>{p.product.title || p.product.id}</b> is held back: {p.issues.join(', ')}</Note>
                ))}
                {!preview.items.length && <Note tone="warn">No product came through as an ONDC item.</Note>}
              </div>
            )}
          </Section>

          <Section title="Order dry run" subtitle="Writes a test order through the mapping, then rolls it back">
            <button type="button" className={btn.secondary} disabled={!check?.ok || Boolean(busy)} onClick={() => act('dry', async () => setDry(await ondcMappingApi.dryRun(mapping)))}>
              {busy === 'dry' ? 'Running…' : <><Play className="w-4 h-4" /> Run a dry run</>}
            </button>
            {dry && (
              <div className="mt-3 space-y-2">
                <Note tone={dry.ok ? 'ok' : 'error'}>
                  <b>{dry.ok ? `Order for ${dry.item} written and rolled back.` : 'The test order failed.'}</b> {dry.error}
                  {dry.skipped?.length > 0 && <> Not mapped, so skipped: {dry.skipped.join(', ')}.</>}
                </Note>
                {dry.statements.length > 0 && (
                  <details className="text-xs"><summary className="cursor-pointer font-semibold">{dry.statements.length} SQL statement(s) it ran</summary>
                    <pre className="mt-1 p-3 rounded-lg bg-[#24170B] text-[#F4EEE4] overflow-auto max-h-72 whitespace-pre-wrap">{dry.statements.map((s) => s.sql).join('\n\n')}</pre>
                  </details>
                )}
              </div>
            )}
          </Section>
        </div>
      </div>
      )}
    </div>
  );
}
