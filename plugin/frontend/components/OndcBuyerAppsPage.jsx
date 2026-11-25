import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { notify } from '../host';
import { ondcErrorMessage, useBlockBuyerApp, useOndcBuyerApps } from '../api';
import { useOndcSetup } from '../setupState';
import { Badge, EmptyState, ErrorNote, Section, Spinner, Th, btn, dateOnly, smallInput } from './ondcUi';
import { OndcPageHeader } from './OndcPageHeader';
import { ONDC_BASE } from './constants';

/*
 * Buyer apps: every buyer app that has called this node, and the block switch. An app not seen yet
 * can be blocked by its id. Unblocking is for admins only (the server enforces it).
 */
const FILTERS = [['all', 'All'], ['allowed', 'Allowed'], ['blocked', 'Blocked']];
const matches = (app, filter) => filter === 'all' || (filter === 'blocked') === app.is_blocked;

const BlockForm = ({ bapId, pending, onSubmit, onCancel }) => {
  const [id, setId] = useState(bapId);
  const [reason, setReason] = useState('');
  return (
    <Section title={bapId ? `Block ${bapId}` : 'Block a buyer app'} subtitle="This node will refuse its requests until an admin unblocks it. Existing orders are not changed.">
      <form onSubmit={(e) => { e.preventDefault(); onSubmit(id.trim(), reason.trim() || undefined); }} className="grid gap-4 sm:grid-cols-2">
        <label className="text-[12.5px] font-semibold text-[#352414]">Buyer app ID
          <input className={`${smallInput} mt-1`} required maxLength={128} pattern="S+" title="No spaces" readOnly={Boolean(bapId)} value={id} placeholder="e.g. buyer.example.com" onChange={(e) => setId(e.target.value)} />
        </label>
        <label className="text-[12.5px] font-semibold text-[#352414]">Reason (optional)
          <input className={`${smallInput} mt-1`} maxLength={255} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <div className="flex gap-2 sm:col-span-2">
          <button type="submit" className={btn.danger} disabled={pending}>{pending ? 'Blocking…' : 'Block'}</button>
          <button type="button" className={btn.secondary} onClick={onCancel}>Cancel</button>
        </div>
      </form>
    </Section>
  );
};

export function OndcBuyerAppsPage() {
  const apps = useOndcBuyerApps();
  const block = useBlockBuyerApp();
  const { canSetup: admin } = useOndcSetup();
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState(null); // { bapId } while the block form is open; '' to type one

  const save = (bapId, isBlocked, reason) => block.mutate({ bap_id: bapId, is_blocked: isBlocked, reason }, {
    onSuccess: () => {
      setForm(null);
      notify({ type: 'success', title: isBlocked ? 'Buyer app blocked' : 'Buyer app unblocked', text: bapId });
    },
    onError: (err) => notify({ type: 'error', title: 'Could not update that buyer app', text: ondcErrorMessage(err) })
  });
  const unblock = (app) => { if (window.confirm(`Unblock ${app.bap_id}? This node will answer its requests again.`)) save(app.bap_id, false); };

  const all = apps.data || [];
  const term = search.trim().toLowerCase();
  const rows = all.filter((a) => matches(a, filter) && (!term || a.bap_id.toLowerCase().includes(term)));

  return (
    <div className="space-y-6">
      <OndcPageHeader title="Buyer apps" subtitle="Every buyer app that has called this node. Block one to refuse its requests."
        actions={<button type="button" className={btn.danger} onClick={() => setForm({ bapId: '' })}>Block an app</button>} />

      {form && <BlockForm key={form.bapId} bapId={form.bapId} pending={block.isPending} onCancel={() => setForm(null)} onSubmit={(id, reason) => save(id, true, reason)} />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2 flex-wrap" role="group" aria-label="Filter buyer apps">
          {FILTERS.map(([key, label]) => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)} className={btn.chip(filter === key)}>{label} {all.filter((a) => matches(a, key)).length}</button>)}
        </div>
        <input type="search" aria-label="Search buyer apps" placeholder="Search by ID" className={`${smallInput} !w-64 max-w-full`} value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      <Section flush>
        {apps.isLoading && <Spinner className="px-5" />}
        {apps.isError && <div className="p-5"><ErrorNote>Could not load buyer apps: {ondcErrorMessage(apps.error)}</ErrorNote></div>}
        {apps.data && !rows.length && <EmptyState title={all.length ? 'No buyer app matches' : 'No buyer apps yet'} text={all.length ? undefined : 'Buyer apps appear here after their first call to this node.'} />}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="o-tbl min-w-[760px]">
              <thead><tr>{['Buyer app', 'Status', 'Transactions', 'Orders', 'Last seen'].map((h) => <Th key={h}>{h}</Th>)}<th aria-label="Action" /></tr></thead>
              <tbody>
                {rows.map((a) => (
                  <tr key={a.bap_id}>
                    <td>
                      <p className="font-semibold text-[#352414] break-all">{a.bap_id}{a.is_test && <Badge className="ml-2">Workbench test</Badge>}</p>
                      {a.bap_uri && <p className="text-[12px] text-[#6B5440] break-all">{a.bap_uri}</p>}
                    </td>
                    <td>
                      <Badge tone={a.is_blocked ? 'red' : 'green'} dot>{a.is_blocked ? 'Blocked' : 'Allowed'}</Badge>
                      {a.is_blocked && a.reason && <p className="mt-1 text-[12px] text-[#6B5440]">{a.reason}</p>}
                    </td>
                    <td className="tabular-nums">{a.transactions ?? '—'}</td>
                    <td className="tabular-nums">{a.orders ? <Link className="underline" to={`${ONDC_BASE}/orders`}>{a.orders}</Link> : a.orders ?? '—'}</td>
                    <td className="whitespace-nowrap">{a.transactions === 0 ? 'Not yet' : dateOnly(a.last_seen_at)}</td>
                    <td className="text-right">
                      {a.is_blocked
                        ? <button type="button" className={btn.secondary} disabled={block.isPending || !admin} title={admin ? undefined : 'Only an admin can unblock'} onClick={() => unblock(a)}>Unblock</button>
                        : <button type="button" className={btn.danger} disabled={block.isPending} onClick={() => { setForm({ bapId: a.bap_id }); window.scrollTo(0, 0); }}>Block</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  );
}
