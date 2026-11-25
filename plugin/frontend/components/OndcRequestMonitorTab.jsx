import React, { useState } from 'react';
import { Activity, Eye, Trash2, X } from 'lucide-react';
import { Card, EmptyState } from './ondcUi';
import { notify } from '../host';
import {
  ondcErrorMessage,
  useDeleteOndcMessage,
  useDeleteOndcTransactions,
  useOndcActionCounts,
  useOndcBuyerApps,
  useOndcMessages,
  useOndcTransactions
} from '../api';
import { Badge, ErrorNote, Note, Pager, Spinner, Th, cn, dateTime, smallInput, btn } from './ondcUi';

const PAGE_SIZE = 25;

const DAY_RANGES = [
  { value: 7, label: 'Last 7 days' },
  { value: 1, label: 'Last 24 hours' },
  { value: 30, label: 'Last 30 days' },
  { value: 0, label: 'All time' }
];

/*
 * Live view of every ONDC endpoint — what arrived, what we sent back, and what the buyer app made
 * of it. Paged on the server: the gateway's continuous /search traffic passes ten thousand rows in days.
 */
export function OndcRequestMonitorTab() {
  const [action, setAction] = useState('search');
  const [status, setStatus] = useState('');
  const [bapId, setBapId] = useState('');
  const [search, setSearch] = useState('');
  const [days, setDays] = useState(7);
  const [page, setPage] = useState(0);
  const [inspect, setInspect] = useState(null);

  const selection = {
    action,
    status: status || undefined,
    bap_id: bapId || undefined,
    search: search || undefined,
    days: days || undefined
  };
  const counts = useOndcActionCounts(days || undefined);
  const baps = useOndcBuyerApps();
  const txns = useOndcTransactions({ ...selection, limit: PAGE_SIZE, offset: page * PAGE_SIZE });
  const messages = useOndcMessages(inspect);
  const del = useDeleteOndcTransactions();
  const delMsg = useDeleteOndcMessage();

  const rows = txns.data?.rows || [];
  const total = txns.data?.total ?? 0;
  const reset = (set) => (v) => { set(v); setPage(0); };

  const onDelete = () => {
    if (!total) return;
    const scope = days ? `the last ${days} day(s)` : 'all time';
    if (!window.confirm(`Delete ${total.toLocaleString('en-IN')} ${action} transaction(s) from ${scope}?\n\nTheir stored request and response payloads go too. This cannot be undone.`)) return;
    del.mutate(selection, { onSuccess: () => setPage(0) });
  };

  const onDeleteMessage = (m) => {
    const what = m.direction === 'BAP' ? 'request' : 'response';
    if (!window.confirm(`Delete this stored ${what} payload?\n\nThe transaction row stays. This cannot be undone.`)) return;
    delMsg.mutate(m.id, { onError: (err) => notify({ type: 'error', title: 'Delete failed', text: ondcErrorMessage(err) }) });
  };

  return (
    <div className="space-y-4">
      <Card className="px-5 py-4 flex items-center gap-4">
        <div className="min-w-0 flex-1">
          <h3 className="text-[14px] font-bold text-[#352414]">Buyer apps (BAP)</h3>
          <p className="text-xs text-[#6B5440]/70">Unique buyer apps that have called this node</p>
        </div>
        <span className="text-2xl font-bold tabular-nums text-[#352414]">{baps.data?.length ?? '—'}</span>
      </Card>

      {/* One tab per Beckn action, with live volume */}
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Beckn actions">
        {counts.isLoading && <Spinner />}
        {(counts.data || []).map((c) => (
          <button key={c.action} type="button" role="tab" aria-selected={action === c.action}
            onClick={() => { setAction(c.action); setPage(0); }}
            className={btn.chip(action === c.action)}>
            {c.action}
            {c.total > 0 && <span className={cn('tabular-nums rounded-md px-1.5 text-[10px]', action === c.action ? 'bg-white/15' : 'bg-[#F4EEE4] text-[#352414]')}>{c.total.toLocaleString('en-IN')}</span>}
            {c.nack > 0 && <span className="tabular-nums rounded-md px-1.5 text-[10px] bg-rose-100 text-rose-800">{c.nack.toLocaleString('en-IN')} NACK</span>}
          </button>
        ))}
      </div>

      <Card className="p-4 space-y-3">
        <p className="text-xs text-[#6B5440]/70">
          <span className="font-bold text-[#352414]">{action}</span> controller — /{action} → {action === 'search' ? 'catalog → /on_search to buyer' : `/on_${action} to buyer`}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input className={cn(smallInput, 'w-full sm:w-64')} placeholder="Search transaction ID…" value={search} onChange={(e) => reset(setSearch)(e.target.value)} />
          <select className={cn(smallInput, 'max-w-[220px]')} value={bapId} onChange={(e) => reset(setBapId)(e.target.value)}>
            <option value="">All BAPs</option>
            {(baps.data || []).map((b) => <option key={b.bap_id} value={b.bap_id}>{b.bap_id}</option>)}
          </select>
          <select className={cn(smallInput, 'max-w-[160px]')} value={String(days)} onChange={(e) => reset(setDays)(Number(e.target.value))}>
            {DAY_RANGES.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
          </select>
          <div className="flex items-center gap-1 text-xs">
            <span className="text-[#6B5440]/70 mr-0.5">Buyer:</span>
            {[{ v: '', l: 'All' }, { v: 'ACK', l: 'ACK' }, { v: 'NACK', l: 'NACK' }].map((o) => (
              <button key={o.l} type="button" onClick={() => reset(setStatus)(o.v)}
                className={cn('h-7 px-2.5 rounded-full border font-semibold', status === o.v ? 'border-[#352414] bg-[#352414] text-white' : 'border-[#5A4430]/15 text-[#6B5440] hover:text-[#352414] bg-white')}>
                {o.l}
              </button>
            ))}
          </div>
          <span className="text-xs text-[#6B5440]/70 tabular-nums">{txns.isLoading ? '…' : `${total.toLocaleString('en-IN')} transactions`}</span>
        </div>

        {/* Deletes the SELECTION, not the page — the count on the button is the count that disappears. */}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button type="button" onClick={onDelete} disabled={del.isPending || !total} className={btn.danger}>
            <Trash2 size={13} />
            {del.isPending ? 'Deleting…' : `Delete ${total.toLocaleString('en-IN')} matching this filter`}
          </button>
          <span className="text-[11px] text-[#6B5440]/60">Deletes exactly what the filters above are showing, with their stored payloads. Permanent.</span>
        </div>
        {del.isError && <ErrorNote>Delete failed. {ondcErrorMessage(del.error, 'Check you are still signed in, then try again.')}</ErrorNote>}
        {del.isSuccess && del.data && (
          <Note tone="ok">
            Deleted {Number(del.data.deleted_transactions || 0).toLocaleString('en-IN')} transaction(s) and {Number(del.data.deleted_messages || 0).toLocaleString('en-IN')} payload(s).
          </Note>
        )}
      </Card>

      {txns.isError && <ErrorNote>Could not load protocol traffic.</ErrorNote>}
      {txns.isLoading && <Spinner />}

      {txns.data && rows.length === 0 && (
        <Card>
          <EmptyState icon={Activity} title={`No ${action} traffic in this window`}
            text="Nothing is wrong — buyer apps only call an endpoint when a shopper reaches that step." />
        </Card>
      )}

      {rows.length > 0 && (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto admin-scroll">
            <table className="o-tbl w-full text-sm min-w-[920px]">
              <thead>
                <tr className="bg-[#FBF8F2]/70 border-b border-[#5A4430]/10">
                  {['Transaction ID', 'Buyer app', 'Domain', 'Received', 'Callback', 'Buyer ACK', 'HTTP', ''].map((h) => <Th key={h}>{h}</Th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#5A4430]/10">
                {rows.map((t) => (
                  <tr key={t.transaction_id} className="hover:bg-[#FBF8F2]/50">
                    <td className="px-4 py-3 font-mono text-[11px] text-[#352414] max-w-[200px] truncate">{t.transaction_id}</td>
                    <td className="px-4 py-3 text-xs text-[#6B5440]">{t.bap_id ?? '—'}</td>
                    <td className="px-4 py-3 text-xs text-[#6B5440]">{t.domain}</td>
                    <td className="px-4 py-3 text-[11px] text-[#6B5440]/70 whitespace-nowrap">{dateTime(t.created_at)}</td>
                    <td className="px-4 py-3">
                      {t.callback_action ? <Badge tone="green">{t.callback_action}</Badge> : <span className="text-[11px] text-[#6B5440]/40">none sent</span>}
                    </td>
                    <td className="px-4 py-3">
                      {/* NOT derived from the HTTP status: ONDC returns 200 for a rejection too. */}
                      {t.buyer_ack ? <Badge tone={t.buyer_ack === 'ACK' ? 'green' : 'red'}>{t.buyer_ack}</Badge> : <span className="text-[11px] text-[#6B5440]/40">—</span>}
                      {t.buyer_error && <div className="text-[11px] text-[#DC2626] mt-1 max-w-[220px]">{t.buyer_error}</div>}
                    </td>
                    <td className="px-4 py-3 text-xs tabular-nums">
                      {t.callback_http ? <span className={t.callback_http < 400 ? 'text-emerald-700' : 'text-[#DC2626]'}>{t.callback_http}</span> : <span className="text-[#6B5440]/40">—</span>}
                    </td>
                    <td className="px-4 py-3">
                      <button type="button" onClick={() => setInspect(t.transaction_id)} aria-label={`Inspect ${t.transaction_id}`}
                        className="w-8 h-8 rounded-lg flex items-center justify-center text-[#6B5440] hover:text-[#C20018] hover:bg-[#F4EEE4]">
                        <Eye size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />
        </Card>
      )}

      {/* Payload trail */}
      {inspect && (
        <div className="fixed inset-0 z-[60] bg-[#352414]/40 backdrop-blur-[2px] flex items-center justify-center p-4" onClick={() => setInspect(null)}>
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[80vh] flex flex-col shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-[#5A4430]/10">
              <div className="min-w-0">
                <h3 className="font-bold text-[#352414]">Message trail</h3>
                <p className="font-mono text-[11px] text-[#6B5440]/70 truncate">{inspect}</p>
              </div>
              <button type="button" onClick={() => setInspect(null)} className="w-8 h-8 rounded-lg flex items-center justify-center text-[#6B5440] hover:text-[#352414] hover:bg-[#FBF8F2]" aria-label="Close"><X size={18} /></button>
            </div>
            <div className="overflow-auto p-5 space-y-3 admin-scroll">
              {messages.isLoading && <Spinner />}
              {messages.isError && <ErrorNote>Could not load the payloads for this transaction.</ErrorNote>}
              {messages.data?.length === 0 && <p className="text-xs text-[#6B5440]/70">No payloads stored for this transaction.</p>}
              {(messages.data || []).map((m) => (
                <div key={m.id} className="border border-[#5A4430]/10 rounded-xl overflow-hidden">
                  <div className="flex items-center gap-2 px-3 py-2 bg-[#FBF8F2]/70 border-b border-[#5A4430]/10">
                    <span className="text-[11px] font-bold uppercase text-[#C20018]">{m.action}</span>
                    <span className="text-[10px] font-bold uppercase text-[#6B5440] border border-[#5A4430]/15 rounded px-1.5 py-0.5">{m.direction === 'BAP' ? 'received' : 'sent'}</span>
                    {m.http_status && <span className="text-[10px] text-[#6B5440]/70 tabular-nums">HTTP {m.http_status}</span>}
                    <span className="ml-auto text-[10px] text-[#6B5440]/50">{dateTime(m.created_at)}</span>
                    {/* Deletes THIS payload only; the inbound request beside it is the evidence it arrived. */}
                    <button type="button" onClick={() => onDeleteMessage(m)} disabled={delMsg.isPending} title="Delete this payload"
                      aria-label={`Delete this ${m.direction === 'BAP' ? 'request' : 'response'} payload`}
                      className="text-[#6B5440]/50 hover:text-[#DC2626] disabled:opacity-40">
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <pre className="text-[11px] p-3 overflow-x-auto bg-white text-[#352414]">{JSON.stringify(m.payload, null, 2)}</pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
