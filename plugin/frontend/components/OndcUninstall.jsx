import React, { useState } from 'react';
import { PackageX } from 'lucide-react';
import { ondcAdminApi, ondcErrorMessage } from '../api';
import { ErrorNote, Note, Section, Spinner, cn, smallInput, btn } from './ondcUi';

/*
 * Settings → Uninstall ONDC. Shows exactly what would go, asks for REMOVE, and then the server:
 * saves a copy of all ONDC data, settings and mapping, drops the plugin's own tables, takes its lines out of
 * the site's files and deletes its files and folders (install/removal.js). Admin only (the server checks).
 */
const fmt = (n) => Number(n || 0).toLocaleString('en-IN');

const PlanList = ({ plan }) => {
  const { data, code } = plan;
  return (
    <ul className="mt-3 space-y-2 text-[13px] text-[#352414]">
      <li>
        <b>Database:</b> {data.tables.length} ONDC table(s){data.views.length ? ` and ${data.views.length} view(s)` : ''}, {fmt(data.rows)} row(s)
        <div className="mt-1 font-mono text-[11.5px] text-[#6B5440]">{data.tables.map((t) => `${t.name} (${fmt(t.rows)})`).join(', ') || 'none'}</div>
      </li>
      <li>
        <b>Your files:</b> {code.edited.length ? code.edited.map((e) => `${e.file} (${e.lines} line${e.lines === 1 ? '' : 's'})`).join(', ') : 'nothing to take out'}
      </li>
      <li><b>Files the setup made:</b> {code.created.length ? `${code.created.length} (${code.created.slice(0, 4).join(', ')}${code.created.length > 4 ? ', …' : ''})` : 'none'}</li>
      <li><b>Plugin folders:</b> {code.folders.join(', ') || 'none'}</li>
      {code.setup && <li><b>Setup folder:</b> {code.setup.keep ? `ONDC is kept, because ${code.setup.keep}` : 'ONDC'}</li>}
      {plan.shared_with.length > 0 && <li><b>Kept:</b> the plugin loaders, because other plugins use them ({plan.shared_with.join(', ')})</li>}
    </ul>
  );
};

export function OndcUninstall() {
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  const [done, setDone] = useState(null);

  const open = async () => {
    setBusy('plan'); setError('');
    try { setPlan(await ondcAdminApi.uninstallPlan()); } catch (err) { setError(ondcErrorMessage(err, 'Could not check what would be removed.')); }
    setBusy('');
  };

  const run = async () => {
    if (!window.confirm('Remove ONDC from this website?\n\nA copy of the ONDC data is saved first, then the tables, files and folders are removed. The console closes and your backend restarts.')) return;
    setBusy('run'); setError('');
    try {
      const result = await ondcAdminApi.uninstall();
      setDone(result);
      // the console's own files go a moment later: leave for the admin panel before they do
      setTimeout(() => { window.location.assign('/admin'); }, 6000);
    } catch (err) {
      setError(ondcErrorMessage(err, 'Nothing was removed.'));
    }
    setBusy('');
  };

  const blocked = plan && plan.blockers.length > 0;

  return (
    <Section title="Uninstall ONDC" icon={PackageX} subtitle="Remove the ONDC plugin from this website: its data, the lines it added to your files, and its files and folders.">
      {done ? (
        <Note tone="ok">
          <b>ONDC is being removed.</b> {fmt(done.removed.rows)} row(s) in {done.removed.tables} table(s) were removed; a copy is in <code>{done.backup}</code> (with the plugin settings and mapping).
          {' '}Its files and folders go in a moment, then restart your backend and admin panel. Taking you to the admin panel…
          {done.packages && done.packages.length > 0 && <span className="block mt-1">Packages the setup added are left in place: {done.packages.map((p) => p.name).join(', ')}.</span>}
        </Note>
      ) : !plan ? (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={open} disabled={busy === 'plan'} className={btn.danger}>
            {busy === 'plan' ? <Spinner /> : <PackageX size={13} />} Uninstall ONDC…
          </button>
          <span className="text-[12.5px] text-[#6B5440]">You see everything that would be removed before anything happens.</span>
        </div>
      ) : (
        <div className={cn('rounded-xl border p-4', blocked ? 'border-amber-300 bg-amber-50' : 'border-rose-300 bg-rose-50')}>
          <p className="text-[13px] font-semibold text-[#352414]">This would be removed:</p>
          <PlanList plan={plan} />
          {blocked ? (
            <ErrorNote className="mt-3">{plan.blockers.join(' ')}</ErrorNote>
          ) : (
            <>
              <p className="mt-3 text-[12.5px] text-[#6B5440]">
                Before anything is removed, a copy of all ONDC data, the plugin settings (.env) and the data mapping is saved in your backend folder
                (<code>ondc-removed-…</code>, kept out of git). Your own tables and code stay as they are.
              </p>
              <div className="flex flex-wrap items-center gap-2 mt-3">
                <label className="text-xs text-[#352414]" htmlFor="ondc-uninstall-confirm">Type <span className="font-mono font-bold">REMOVE</span> to confirm:</label>
                <input id="ondc-uninstall-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="REMOVE" className={cn(smallInput, 'w-32')} autoComplete="off" />
                <button type="button" onClick={run} disabled={typed !== 'REMOVE' || busy === 'run'} className={btn.danger}>
                  {busy === 'run' ? <Spinner /> : <PackageX size={13} />} {busy === 'run' ? 'Removing…' : 'Uninstall ONDC'}
                </button>
                <button type="button" onClick={() => { setPlan(null); setTyped(''); }} className={btn.secondary}>Cancel</button>
              </div>
            </>
          )}
        </div>
      )}
      {error && <ErrorNote className="mt-3">{error}</ErrorNote>}
    </Section>
  );
}

export default OndcUninstall;
