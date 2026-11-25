import React, { useState } from 'react';
import { notify } from '../host';
import { ondcErrorMessage, ondcProvidersApi, useOndcQuery } from '../api';
import { useOndcSetup } from '../setupState';
import { Badge, EmptyState, ErrorNote, Note, Section, Spinner, Th, btn, smallInput } from './ondcUi';
import { OndcPageHeader } from './OndcPageHeader';
import { OndcMappingAdvice } from './OndcMappingAdvice';

/*
 * Providers: the sellers this node offers on ONDC. On a multi-vendor site every seller is its own
 * provider and stays off until turned on here; otherwise there is one, from the plugin settings.
 */
const FILTERS = [['all', 'All'], ['on', 'On'], ['off', 'Off'], ['incomplete', 'Incomplete']];
const matches = (p, filter) => filter === 'all' || (filter === 'on' && p.active) || (filter === 'off' && !p.active) || (filter === 'incomplete' && p.issues.length > 0);
const PAGE = 50;

/* ---------- which table holds the sellers ---------- */

const SetupEditor = ({ initial, saved, onDone }) => {
  const [text, setText] = useState(() => (initial ? JSON.stringify(initial, null, 2) : ''));
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const act = async (fn) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (err) { setError(err instanceof SyntaxError ? `Not valid JSON: ${err.message}` : ondcErrorMessage(err)); } finally { setBusy(false); }
  };
  const check = () => act(async () => setResult(await ondcProvidersApi.preview(JSON.parse(text))));
  const save = () => act(async () => { await ondcProvidersApi.save(JSON.parse(text)); notify({ type: 'success', title: 'Sellers saved', text: 'Every seller is off until you turn it on.' }); onDone(true); });
  const remove = () => {
    if (!window.confirm('Go back to one provider?\n\nAll products will be published under the seller in the plugin settings.')) return;
    act(async () => { await ondcProvidersApi.save(null); notify({ type: 'success', title: 'Back to one provider' }); onDone(true); });
  };

  return (
    <Section title="Where your sellers are" subtitle="Which table holds the sellers and how products point at them. Your tables are only read.">
      <div className="space-y-4">
        {!initial && <Note tone="warn">No sellers table was recognised. Describe it below.</Note>}
        <label className="block text-[12.5px] font-semibold text-[#352414]">Sellers mapping (JSON)
          <textarea className="o-inp mono mt-1 !h-72 !p-3 !text-[12px]" spellCheck={false} value={text} onChange={(e) => { setText(e.target.value); setResult(null); }} />
        </label>
        {error && <ErrorNote>{error}</ErrorNote>}
        {result && result.errors.length > 0 && <ErrorNote>{result.errors.map((e) => <p key={e.path + e.message}><b>{e.path}</b>: {e.message}</p>)}</ErrorNote>}
        {result && result.errors.length === 0 && (
          <Note tone={result.total ? 'ok' : 'warn'}>
            <b>{result.total} seller(s) found.</b>
            {result.sellers.map((s) => <p key={s.key}>{s.name || s.key}{s.issues.length ? `: ${s.issues.join(', ')}` : `, ${s.city} ${s.pincode}`}</p>)}
            {result.warnings.map((w) => <p key={w.path + w.message}>{w.path}: {w.message}</p>)}
          </Note>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn.secondary} disabled={busy || !text.trim()} onClick={check}>Check</button>
          <button type="button" className={btn.primary} disabled={busy || !result || result.errors.length > 0 || !result.total} onClick={save}>Save</button>
          <button type="button" className={btn.secondary} onClick={() => onDone(false)}>Cancel</button>
          {saved && <button type="button" className={`${btn.danger} ml-auto`} disabled={busy} onClick={remove}>Use one provider</button>}
        </div>
      </div>
    </Section>
  );
};

const Setup = ({ onDone }) => {
  const setup = useOndcQuery('providers-setup', ondcProvidersApi.setup);
  if (setup.isLoading) return <Spinner />;
  if (setup.isError) return <ErrorNote>{ondcErrorMessage(setup.error)}</ErrorNote>;
  return <SetupEditor initial={setup.data.saved || setup.data.suggested} saved={Boolean(setup.data.saved)} onDone={onDone} />;
};

/* ---------- the page ---------- */

export function OndcProvidersPage() {
  const { canSetup: admin } = useOndcSetup();
  const query = useOndcQuery('providers', ondcProvidersApi.list, { keepPrevious: true });
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [picked, setPicked] = useState([]);
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);

  const data = query.data;
  const all = data?.providers || [];
  const term = search.trim().toLowerCase();
  const rows = all.filter((p) => matches(p, filter) && (!term || `${p.name} ${p.city} ${p.pincode} ${p.id}`.toLowerCase().includes(term)));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const at = Math.min(page, pages - 1);
  const shown = rows.slice(at * PAGE, (at + 1) * PAGE);
  const selected = picked.filter((k) => rows.some((p) => p.key === k));

  const change = async (keys, active) => {
    const n = keys.length;
    if (!active && !window.confirm(`Turn off ${n === 1 ? all.find((p) => p.key === keys[0])?.name || 'this seller' : `${n} sellers`}? Their products leave the ONDC catalogue. Existing orders are not changed.`)) return;
    setBusy(true);
    try {
      const r = await ondcProvidersApi.setActive(keys, active);
      notify({ type: 'success', title: active ? 'Turned on' : 'Turned off', text: `${r.changed} seller(s)` });
      setPicked([]);
      await query.refetch();
    } catch (err) {
      notify({ type: 'error', title: 'Could not change that', text: ondcErrorMessage(err) });
    } finally {
      setBusy(false);
    }
  };
  const toggle = (key) => setPicked(picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key]);
  const allShown = shown.length > 0 && shown.every((p) => picked.includes(p.key));
  const reset = (fn) => (v) => { fn(v); setPage(0); setPicked([]); };
  const pickFilter = reset(setFilter);
  const pickSearch = reset(setSearch);

  return (
    <div className="space-y-6">
      <OndcPageHeader title="Providers" subtitle="The sellers offered on ONDC. Each one is its own provider with its own address and catalogue."
        actions={admin && data?.can_map && !setup && <button type="button" className={data.multi ? btn.secondary : btn.primary} onClick={() => setSetup(true)}>{data.multi ? 'Edit setup' : 'Set up sellers'}</button>} />

      {query.isLoading && <Spinner />}
      {query.isError && <ErrorNote>Could not load providers: {ondcErrorMessage(query.error)}</ErrorNote>}
      {admin && data?.can_map && !setup && <OndcMappingAdvice onApplied={query.refetch} />}
      {setup && <Setup onDone={(saved) => { setSetup(false); if (saved) query.refetch(); }} />}

      {data && !data.multi && (
        <Note tone="info">
          All products are published under one provider, from the plugin settings.
          {data.can_map ? ' If your website has several sellers, press Set up sellers.' : ' Several sellers need a data mapping (Settings → Run setup again → MetaConsole Switch).'}
        </Note>
      )}
      {data?.multi && data.unassigned > 0 && <Note tone="warn">{data.unassigned} product(s) belong to a seller that is missing, inactive or not approved, so they are not published.</Note>}

      {data?.multi && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-2 flex-wrap" role="group" aria-label="Filter providers">
            {FILTERS.map(([key, label]) => <button key={key} type="button" aria-pressed={filter === key} onClick={() => pickFilter(key)} className={btn.chip(filter === key)}>{label} {all.filter((p) => matches(p, key)).length}</button>)}
          </div>
          <input type="search" aria-label="Search providers" placeholder="Search by name, city or pincode" className={`${smallInput} !w-72 max-w-full`} value={search} onChange={(e) => pickSearch(e.target.value)} />
        </div>
      )}
      {selected.length > 0 && (
        <div className="o-card p-3 flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-[#352414] mr-2">{selected.length} selected</span>
          <button type="button" className={btn.primary} disabled={busy} onClick={() => change(selected, true)}>Turn on</button>
          <button type="button" className={btn.danger} disabled={busy} onClick={() => change(selected, false)}>Turn off</button>
        </div>
      )}

      {data && (
        <Section flush>
          {!rows.length ? <EmptyState title={all.length ? 'No provider matches' : 'No sellers found'} /> : (
            <div className="overflow-x-auto">
              <table className="o-tbl min-w-[860px]">
                <thead>
                  <tr>
                    {data.multi && <th className="w-10"><input type="checkbox" aria-label="Select all on this page" checked={allShown} onChange={() => setPicked(allShown ? [] : shown.map((p) => p.key))} /></th>}
                    {['Provider', 'Address', 'Products', 'Orders', 'Status'].map((h) => <Th key={h}>{h}</Th>)}
                    {data.multi && <th aria-label="Action" />}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((p) => (
                    <tr key={p.id}>
                      {data.multi && <td><input type="checkbox" aria-label={`Select ${p.name || p.id}`} checked={picked.includes(p.key)} onChange={() => toggle(p.key)} /></td>}
                      <td><p className="font-semibold text-[#352414]">{p.name || 'No name'}</p><p className="text-[12px] text-[#6B5440]">{p.id}{p.phone && ` · ${p.phone}`}</p></td>
                      <td className="text-[12.5px]">{[p.locality, p.city, p.state, p.pincode].filter(Boolean).join(', ') || '—'}{p.issues.length > 0 && <p className="text-[#B91C1C]">{p.issues.join(', ')}</p>}</td>
                      <td className="tabular-nums whitespace-nowrap">{p.ready} of {p.products} ready</td>
                      <td className="tabular-nums">{p.orders}</td>
                      <td><Badge tone={!p.active ? 'gray' : p.issues.length ? 'amber' : 'green'} dot>{!p.active ? 'Off' : p.issues.length ? 'On, incomplete' : 'On'}</Badge></td>
                      {data.multi && <td className="text-right"><button type="button" className={p.active ? btn.danger : btn.secondary} disabled={busy} onClick={() => change([p.key], !p.active)}>{p.active ? 'Turn off' : 'Turn on'}</button></td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {pages > 1 && (
            <div className="flex items-center justify-between px-5 py-3 text-[12.5px] text-[#6B5440]">
              <span>{rows.length} providers, page {at + 1} of {pages}</span>
              <div className="flex gap-2"><button type="button" className={btn.secondary} disabled={!at} onClick={() => setPage(at - 1)}>Previous</button><button type="button" className={btn.secondary} disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>Next</button></div>
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
