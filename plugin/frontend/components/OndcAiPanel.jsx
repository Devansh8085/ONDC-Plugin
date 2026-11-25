import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Database, Link2, PackageCheck, Sparkles, Wand2 } from 'lucide-react';
import { ondcAdminApi, ondcInstallApi, ondcErrorMessage } from '../api';
import { notify } from '../host';
import { OndcMappingPage } from './OndcMappingPage';
import { ErrorNote, Note, Section, Spinner, btn, cn } from './ondcUi';
import { ONDC_BASE } from './constants';

/*
 * MetaConsole AI, on the Switch page: everything the AI can fix, in one place.
 *   Fix product data  the gaps that hold products back from ONDC (ONDC category, box size, weight) —
 *                     drafted by the AI, checked by the server, reviewed and applied by an admin
 *   Data mapping      how the plugin reads tables that differ from the standard layout
 *   Database fix      additive SQL that reshapes the database (the setup wizard's step)
 */

const LEVEL = {
  high: ['AI · sure', 'bg-[#E6F4EA] text-[#15803D]'],
  medium: ['AI · likely', 'bg-[#FEF6E4] text-[#B45309]'],
  low: ['AI · check', 'bg-[#FDE8E8] text-[#B91C1C]']
};
const Chip = ({ level, reason }) => {
  const [label, cls] = LEVEL[level] || LEVEL.medium;
  return <span title={reason} className={cn('text-[10.5px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap cursor-help', cls)}>{label}</span>;
};

const TABS = [
  { id: 'catalog', label: 'Fix product data', icon: PackageCheck },
  { id: 'mapping', label: 'Data mapping', icon: Link2 },
  { id: 'database', label: 'Database fix', icon: Database }
];

function CatalogFix({ onFixed, missing }) {
  const [ai, setAi] = useState(null);
  const [provider, setProvider] = useState('gemini');
  const [apiKey, setApiKey] = useState('');
  const [draft, setDraft] = useState(null);
  const [cats, setCats] = useState({});
  const [sizes, setSizes] = useState({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  useEffect(() => { ondcInstallApi.aiStatus().then(setAi).catch(() => setAi({ configured: false })); }, []);

  const run = async () => {
    setBusy('draft'); setError(''); setResult(null);
    try {
      const d = await ondcAdminApi.catalogFixDraft(apiKey ? { provider, api_key: apiKey } : {});
      setDraft(d);
      setCats(Object.fromEntries((d.categories || []).map((c) => [c.key, { on: Boolean(c.suggestion), value: c.suggestion || '' }])));
      setSizes(Object.fromEntries((d.products || []).map((p) => [p.product_id, {
        on: p.length_cm !== null && p.weight_g !== null, length_cm: p.length_cm ?? '', width_cm: p.width_cm ?? '', height_cm: p.height_cm ?? '', weight_g: p.weight_g ?? ''
      }])));
    } catch (err) {
      setError(ondcErrorMessage(err, 'MetaConsole AI could not draft fixes.'));
    } finally { setBusy(''); }
  };

  const chosenCats = useMemo(() => Object.entries(cats).filter(([, v]) => v.on && v.value), [cats]);
  const chosenSizes = useMemo(() => Object.entries(sizes).filter(([, v]) => v.on), [sizes]);

  const apply = async () => {
    const n = chosenCats.length + chosenSizes.length;
    if (!window.confirm(`Apply ${n} fix(es)?\n\nThey are saved as ONDC settings for these products. Your own product data is not changed, and your own values always win over these.`)) return;
    setBusy('apply'); setError('');
    try {
      const r = await ondcAdminApi.catalogFixApply({
        categories: chosenCats.map(([key, v]) => ({ key, ondc_category: v.value })),
        products: chosenSizes.map(([id, v]) => ({ product_id: id, length_cm: Number(v.length_cm), width_cm: Number(v.width_cm), height_cm: Number(v.height_cm), weight_g: Number(v.weight_g) }))
      });
      setResult(r);
      setDraft(null);
      notify({ type: 'success', title: 'Fixes applied', text: `${r.readiness.publishable} of ${r.readiness.offered} products can now be published.` });
      onFixed?.();
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not apply the fixes.'));
    } finally { setBusy(''); }
  };

  if (!missing) {
    return <Note tone="ok" icon={CheckCircle2}>No product data is missing — every ONDC-enabled product can be published.</Note>;
  }

  return (
    <div className="space-y-4">
      <p className="text-[13px] text-[#6B5440]">
        MetaConsole AI fills what holds your products back: an <b>ONDC category</b> for each shop category (only from ONDC&apos;s official list) and a <b>box size and weight</b> for each product.
        It reads product titles, category names, variant names and material — never customers, orders or prices. Nothing is saved until you apply, and your own product data always wins.
      </p>

      {ai && !ai.configured && (
        <div className="flex flex-wrap items-center gap-2">
          <select className="o-inp sm w-auto" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="gemini">Gemini</option>
            <option value="claude">Claude</option>
          </select>
          <input className="o-inp sm flex-1 min-w-[220px] font-mono" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
            placeholder={provider === 'gemini' ? 'Gemini API key (AIza…)' : 'Claude API key (sk-ant-…)'} />
          <span className="text-[11.5px] text-[#A8957F] w-full">Used for this draft only. To keep it, add {provider === 'gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY'} to backend/src/plugins/ondc/.env.</span>
        </div>
      )}

      <button type="button" className={btn.gold} onClick={run} disabled={Boolean(busy) || (ai && !ai.configured && apiKey.trim().length < 10)}>
        {busy === 'draft' ? <Spinner label="MetaConsole AI is reading your catalogue…" /> : <><Sparkles className="w-4 h-4" /> {draft ? 'Draft again' : 'Draft fixes with MetaConsole AI'}</>}
      </button>

      {error && <ErrorNote>{error}</ErrorNote>}
      {result && (
        <Note tone="ok" icon={CheckCircle2}>
          <b>Applied.</b> ONDC category set on {result.saved.products_categorised} product(s) ({result.saved.categories} group(s)); box size on {result.saved.sized}, weight on {result.saved.weighed}.
          {' '}Now <b>{result.readiness.publishable} of {result.readiness.offered}</b> products can be published.
          {result.saved.skipped.length > 0 && <> Skipped: {result.saved.skipped.join('; ')}.</>}
        </Note>
      )}

      {draft && !draft.nothing && (
        <>
          {draft.summary && <Note tone="gold" icon={Wand2}>{draft.summary}</Note>}

          {draft.categories.length > 0 && (
            <div>
              <p className="text-[12.5px] font-bold text-[#352414] mb-2">ONDC category per shop category ({draft.categories.length})</p>
              <div className="overflow-x-auto rounded-xl border border-[#EAE0CE]">
                <table className="o-tbl w-full text-[12.5px]">
                  <thead><tr><th className="w-8" /><th>Shop category</th><th>Products</th><th>ONDC category</th><th>AI</th></tr></thead>
                  <tbody>
                    {draft.categories.map((c) => {
                      const v = cats[c.key] || { on: false, value: '' };
                      return (
                        <tr key={c.key}>
                          <td><input type="checkbox" checked={v.on} onChange={(e) => setCats((s) => ({ ...s, [c.key]: { ...v, on: e.target.checked } }))} /></td>
                          <td><b>{c.category_name || '(no category)'}</b><div className="text-[11px] text-[#A8957F]">{c.domain} · e.g. {c.samples.slice(0, 2).join(', ')}</div></td>
                          <td>{c.count}</td>
                          <td>
                            <select className="o-inp sm w-full min-w-[180px]" value={v.value} onChange={(e) => setCats((s) => ({ ...s, [c.key]: { on: Boolean(e.target.value), value: e.target.value } }))}>
                              <option value="">— choose —</option>
                              {(draft.allowed[c.domain] || []).map((l) => <option key={l} value={l}>{l}</option>)}
                            </select>
                            {!c.suggestion && <div className="text-[11px] text-[#B91C1C] mt-0.5">{c.reason}</div>}
                          </td>
                          <td><Chip level={c.level} reason={c.reason} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {draft.products.length > 0 && (
            <div>
              <p className="text-[12.5px] font-bold text-[#352414] mb-2">Box size (cm) and weight (g) per product ({draft.products.length}) — editable</p>
              <div className="overflow-x-auto rounded-xl border border-[#EAE0CE]">
                <table className="o-tbl w-full text-[12.5px]">
                  <thead><tr><th className="w-8" /><th>Product</th><th>L</th><th>W</th><th>H</th><th>Weight</th><th>AI</th></tr></thead>
                  <tbody>
                    {draft.products.map((p) => {
                      const v = sizes[p.product_id] || {};
                      const set = (k) => (e) => setSizes((s) => ({ ...s, [p.product_id]: { ...v, [k]: e.target.value } }));
                      return (
                        <tr key={p.product_id}>
                          <td><input type="checkbox" checked={Boolean(v.on)} onChange={(e) => setSizes((s) => ({ ...s, [p.product_id]: { ...v, on: e.target.checked } }))} /></td>
                          <td><b className="block max-w-[260px] truncate">{p.title}</b><div className="text-[11px] text-[#A8957F]">{p.category}{p.needs_weight ? ' · weight missing' : ''}</div></td>
                          {['length_cm', 'width_cm', 'height_cm', 'weight_g'].map((k) => (
                            <td key={k}><input className="o-inp sm w-20" type="number" min="1" value={v[k] ?? ''} onChange={set(k)} /></td>
                          ))}
                          <td><Chip level={p.level} reason={p.reason} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[12px] text-[#6B5440]">{chosenCats.length} category fix(es) · {chosenSizes.length} product size(s) selected</span>
            <button type="button" className={btn.primary} onClick={apply} disabled={Boolean(busy) || !(chosenCats.length + chosenSizes.length)}>
              {busy === 'apply' ? 'Applying…' : `Apply ${chosenCats.length + chosenSizes.length} fix(es)`}
            </button>
          </div>
        </>
      )}
      {draft?.nothing && <Note tone="ok" icon={CheckCircle2}>Nothing to fix — every ONDC-enabled product can be published.</Note>}
    </div>
  );
}

export function OndcAiPanel({ tab, onTab, onFixed, missing }) {
  return (
    <Section
      title="MetaConsole AI"
      icon={Sparkles}
      subtitle="Fix what holds your website back from ONDC: missing product data, tables that differ, or a database that needs reshaping. You review everything before it is saved."
    >
      <div className="flex flex-wrap gap-1 border-b border-[#EAE0CE] mb-4">
        {TABS.map((t) => {
          const Icon = t.icon;
          return (
            <button key={t.id} type="button" onClick={() => onTab(t.id)}
              className={cn('inline-flex items-center gap-1.5 px-3 py-2 text-[13px] font-bold -mb-px border-b-2',
                tab === t.id ? 'text-[#C20018] border-[#C20018]' : 'text-[#6B5440] border-transparent hover:text-[#352414]')}>
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>
      {tab === 'catalog' && <CatalogFix onFixed={onFixed} missing={missing} />}
      {tab === 'mapping' && <OndcMappingPage />}
      {tab === 'database' && (
        <div className="space-y-3 text-[13px] text-[#6B5440]">
          <p>If your tables should change to match the plugin&apos;s standard layout instead of being mapped, MetaConsole AI drafts <b>additive</b> SQL (new columns, tables or views — never DROP, DELETE or UPDATE). You tick each statement and apply it.</p>
          <p>It runs inside the Setup wizard, which re-checks your database first.</p>
          <Link to={`${ONDC_BASE}/install`} className={btn.primary}><Database size={14} /> Open the Setup wizard → Database</Link>
        </div>
      )}
    </Section>
  );
}
