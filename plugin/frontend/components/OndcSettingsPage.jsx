import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Database, RotateCcw, ShieldAlert, Trash2 } from 'lucide-react';
import { useOndcMaintenanceTables, useOndcStatus, useTruncateOndcTables, usePurgeOndcLogs, ondcErrorMessage } from '../api';
import { ErrorNote, NodeIdentityGrid, Note, Section, Spinner, cn, smallInput, btn } from './ondcUi';
import { useOndcSetup } from '../setupState';
import { ONDC_BASE } from './constants';

/*
 * Node profile plus the storage maintenance utility.
 *
 * The gateway broadcasts /search continuously and every call stores a full JSON body, so the log
 * must be clearable from the UI. But the same tables hold real orders, complaints and the money
 * trail — hence the split below, the typed confirmation, and a server-side table allowlist.
 */
export function OndcSettingsPage() {
  const status = useOndcStatus();
  const tables = useOndcMaintenanceTables();
  const truncate = useTruncateOndcTables();
  const purge = usePurgeOndcLogs();
  const [picked, setPicked] = useState([]);
  const [confirm, setConfirm] = useState('');
  const [purgeDays, setPurgeDays] = useState(30);

  const toggle = (t) => setPicked((p) => (p.includes(t) ? p.filter((x) => x !== t) : [...p, t]));

  const chosen = (tables.data || []).filter((t) => picked.includes(t.table));
  const rowsAffected = chosen.reduce((s, t) => s + (t.rows || 0), 0);
  const anyDestructive = chosen.some((t) => t.destructive);
  const armed = picked.length > 0 && confirm === 'DELETE';

  const run = () => {
    if (!armed) return;
    const names = chosen.map((t) => t.label).join(', ');
    if (!window.confirm(
      `Permanently delete ${rowsAffected.toLocaleString('en-IN')} row(s) from: ${names}?\n\n`
      + (anyDestructive ? 'This includes BUSINESS RECORDS that cannot be recovered or rebuilt from the network.\n\n' : '')
      + 'This cannot be undone.'
    )) return;
    truncate.mutate({ tables: picked, confirm: 'DELETE' }, { onSuccess: () => { setPicked([]); setConfirm(''); } });
  };

  const runPurge = () => {
    const d = Number(purgeDays);
    if (!Number.isFinite(d) || d < 0) return;
    if (!window.confirm(`Delete protocol log entries older than ${d} day(s)?\n\nOrders, complaints and settlements are not touched. This cannot be undone.`)) return;
    purge.mutate(d);
  };

  const node = status.data?.node;
  const setup = useOndcSetup();

  return (
    <div className="space-y-5">
      {setup.canSetup && (
        <Section
          title="Setup wizard"
          bodyClassName="hidden"
          icon={RotateCcw}
          subtitle="Re-check credentials and the database, or change how the plugin reads your tables (data mapping). The console stays open while you do."
          actions={<Link to={`${ONDC_BASE}/install`} className={btn.primary}><RotateCcw size={14} /> Run setup again</Link>}
        />
      )}

      <Section
        title="Node profile"
        subtitle={<>Read from the server environment. Change these in the server&apos;s <code className="bg-[#F4EEE4] px-1 rounded">.env</code> and restart the backend — they are the identity the registry knows, so they are deliberately not editable from a browser.</>}
      >
        {status.isLoading && <Spinner />}
        {status.isError && <ErrorNote>Could not read the node profile.</ErrorNote>}
        {node && <NodeIdentityGrid node={node} withPhone />}
      </Section>

      <Section
        title="Storage"
        icon={Database}
        subtitle={<>The gateway broadcasts <code className="bg-[#F4EEE4] px-1 rounded">/search</code> continuously whether or not anyone is buying, and every call stores a full JSON body. Clearing the log is routine housekeeping — a full database disk takes the whole site down, not only ONDC.</>}
      >
        {/* Age-based purge of the protocol log only (the endpoint is admin-only) */}
        {setup.canSetup && (
        <div className="rounded-xl border border-[#5A4430]/10 bg-[#FBF8F2]/60 p-4 mb-4">
          <p className="text-[13px] font-semibold text-[#352414]">Purge old protocol log</p>
          <p className="text-[11px] text-[#6B5440]/70 mt-0.5">Removes transactions and their stored payloads older than the age below. Business records stay.</p>
          <div className="flex flex-wrap items-center gap-2 mt-3">
            <label className="text-xs text-[#6B5440]" htmlFor="ondc-purge-days">Older than</label>
            <input id="ondc-purge-days" type="number" min="0" value={purgeDays} onChange={(e) => setPurgeDays(e.target.value)} className={cn(smallInput, 'w-24')} />
            <span className="text-xs text-[#6B5440]">days</span>
            <button type="button" onClick={runPurge} disabled={purge.isPending} className={btn.danger}>
              <Trash2 size={13} /> {purge.isPending ? 'Purging…' : 'Purge log'}
            </button>
          </div>
          {purge.isError && <ErrorNote className="mt-3">Purge failed. {ondcErrorMessage(purge.error)}</ErrorNote>}
          {purge.isSuccess && purge.data && (
            <Note tone="ok" className="mt-3">
              Deleted {Number(purge.data.deleted_transactions || 0).toLocaleString('en-IN')} transaction(s) and {Number(purge.data.deleted_messages || 0).toLocaleString('en-IN')} payload(s).
            </Note>
          )}
        </div>
        )}

        {tables.isLoading && <Spinner />}
        {tables.isError && <ErrorNote>Could not read table sizes.</ErrorNote>}

        {tables.data && (
          <ul className="rounded-xl border border-[#5A4430]/10 divide-y divide-[#5A4430]/10">
            {tables.data.map((t) => {
              const on = picked.includes(t.table);
              return (
                <li key={t.table} className={cn('flex items-start gap-3 px-4 py-3', on && 'bg-amber-50/70')}>
                  <input type="checkbox" checked={on} onChange={() => toggle(t.table)} aria-label={`Select ${t.label}`}
                    className="mt-1 h-4 w-4 flex-shrink-0 cursor-pointer accent-[#C20018]" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13.5px] font-semibold text-[#352414]">{t.label}</span>
                      <code className="text-[10px] text-[#6B5440]/60">{t.table}</code>
                      {t.destructive && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase rounded-full px-2 py-0.5 ring-1 ring-inset text-rose-700 bg-rose-50 ring-rose-200">
                          <ShieldAlert size={11} /> Business record
                        </span>
                      )}
                      <span className="ml-auto text-[13.5px] font-bold tabular-nums text-[#352414]">{Number(t.rows || 0).toLocaleString('en-IN')}</span>
                    </div>
                    <p className="text-[11px] text-[#6B5440]/70 mt-0.5">{t.note}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {picked.length > 0 && (
          <div className={cn('mt-4 rounded-xl border p-4', anyDestructive ? 'border-rose-300 bg-rose-50' : 'border-amber-300 bg-amber-50')}>
            <p className={cn('text-xs font-semibold', anyDestructive ? 'text-rose-900' : 'text-amber-900')}>
              {rowsAffected.toLocaleString('en-IN')} row(s) will be permanently deleted from {chosen.map((t) => t.label).join(', ')}.
            </p>
            {anyDestructive && (
              <p className="text-xs text-rose-900 mt-1">
                Your selection includes business records — orders, complaints or settlement rows. These are the only evidence of what was agreed with a buyer
                and cannot be rebuilt from the network, so only an administrator can clear them.
              </p>
            )}
            {picked.includes('ondc_transactions') && !picked.includes('ondc_messages') && (
              <p className="text-xs text-amber-900 mt-1">Message payloads will be cleared too — a payload trail without its transaction cannot be read.</p>
            )}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <label className="text-xs text-[#352414]" htmlFor="ondc-truncate-confirm">Type <span className="font-mono font-bold">DELETE</span> to confirm:</label>
              <input id="ondc-truncate-confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="DELETE" className={cn(smallInput, 'w-32')} />
              <button type="button" onClick={run} disabled={!armed || truncate.isPending} className={btn.primary}>
                <Trash2 size={13} /> {truncate.isPending ? 'Clearing…' : 'Clear selected tables'}
              </button>
              <button type="button" onClick={() => { setPicked([]); setConfirm(''); }} className={btn.secondary}>Cancel</button>
            </div>
          </div>
        )}

        {truncate.isError && (
          <ErrorNote className="mt-3">
            {anyDestructive
              ? 'Could not clear those tables. Business records can only be cleared by an administrator — untick them to clear the protocol log on its own.'
              : `Could not clear those tables. ${ondcErrorMessage(truncate.error, 'Check you are still signed in, then try again.')}`}
          </ErrorNote>
        )}
        {truncate.isSuccess && truncate.data && (
          <Note tone="ok" className="mt-3">
            Cleared {Number(truncate.data.total || 0).toLocaleString('en-IN')} row(s): {Object.entries(truncate.data.cleared || {}).map(([t, c]) => `${t} ${Number(c).toLocaleString('en-IN')}`).join(', ')}.
          </Note>
        )}
      </Section>
    </div>
  );
}

export default OndcSettingsPage;
