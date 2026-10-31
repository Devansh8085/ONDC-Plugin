import React, { useState } from 'react';
import { Copy, ScrollText, Trash2, X } from 'lucide-react';
import { Card, EmptyState } from './ondcUi';
import { notify } from '../host';
import {
  ondcErrorMessage,
  useDeleteOndcMessages,
  useOndcBuyerApps,
  useOndcEndpoints,
  useOndcMessageLog
} from '../api';
import { ErrorNote, Pager, Th, cn, smallInput, btn } from './ondcUi';

const PAGE_SIZE = 25;

/*
 * Every inbound and outbound Beckn message — the single source of network truth.
 *
 * Distinct from the Request Monitor (organised per transaction). This is organised per MESSAGE and
 * answers "show me every on_search the buyer rejected".
 */
export function OndcLogsTab() {
  const [action, setAction] = useState('');
  const [direction, setDirection] = useState('');
  const [bapId, setBapId] = useState('');
  const [search, setSearch] = useState('');
  const [days, setDays] = useState(7);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  const [copied, setCopied] = useState(false);
  const [picked, setPicked] = useState([]);

  const baps = useOndcBuyerApps();
  const endpoints = useOndcEndpoints();
  const log = useOndcMessageLog({
    action: action || undefined,
    direction: direction || undefined,
    bap_id: bapId || undefined,
    search: search || undefined,
    days: days || undefined,
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE
  });
  const delMany = useDeleteOndcMessages();

  const rows = log.data?.rows || [];
  const total = log.data?.total ?? 0;

  // Selection is per view: ids chosen under one filter must not be deleted after it changes.
  const reset = (set) => (v) => { set(v); setPage(0); setPicked([]); };

  const pageIds = rows.map((m) => m.id);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => picked.includes(id));
  const toggleAll = () => setPicked((p) => (allOnPage ? p.filter((id) => !pageIds.includes(id)) : [...new Set([...p, ...pageIds])]));
  const toggleOne = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const deleteSelected = () => {
    if (!picked.length) return;
    if (!window.confirm(`Delete ${picked.length} stored payload(s)?\n\nTheir transaction rows stay — only the request/response bodies go. This cannot be undone.`)) return;
    delMany.mutate(picked, {
      onSuccess: (res) => {
        setPicked([]);
        setSelected(null);
        notify({ title: 'Payloads deleted', text: `${res?.deleted ?? picked.length} removed.` });
      },
      onError: (err) => notify({ type: 'error', title: 'Delete failed', text: ondcErrorMessage(err, 'Check you are still signed in, then try again.') })
    });
  };

  const copy = async () => {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(selected.payload, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard is unavailable over plain HTTP; the payload is on screen and selectable anyway.
      setCopied(false);
    }
  };

  // Both halves of every exchange, so "on_search" is selectable and not only "search".
  const actionOptions = (endpoints.data || []).flatMap((e) => (e.callback ? [e.action, e.callback] : [e.action]));

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,460px)] gap-4">
      <div className="space-y-4 min-w-0">
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input className={cn(smallInput, 'w-full sm:w-64')} placeholder="Search transaction ID…" value={search} onChange={(e) => reset(setSearch)(e.target.value)} />
            <select className={cn(smallInput, 'max-w-[170px]')} value={action} onChange={(e) => reset(setAction)(e.target.value)}>
              <option value="">All actions</option>
              {actionOptions.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <select className={cn(smallInput, 'max-w-[160px]')} value={direction} onChange={(e) => reset(setDirection)(e.target.value)}>
              <option value="">Both directions</option>
              <option value="BAP">Received</option>
              <option value="BPP">Sent</option>
            </select>
            <select className={cn(smallInput, 'max-w-[220px]')} value={bapId} onChange={(e) => reset(setBapId)(e.target.value)}>
              <option value="">All buyer apps</option>
              {(baps.data || []).map((b) => <option key={b.bap_id} value={b.bap_id}>{b.bap_id}</option>)}
            </select>
            <select className={cn(smallInput, 'max-w-[150px]')} value={String(days)} onChange={(e) => reset(setDays)(Number(e.target.value))}>
              <option value="7">Last 7 days</option>
              <option value="1">Last 24 hours</option>
              <option value="30">Last 30 days</option>
              <option value="0">All time</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-xs text-[#6B5440]/70 tabular-nums">{log.isLoading ? 'Loading…' : `${total.toLocaleString('en-IN')} records`}</p>
            {picked.length > 0 && (
              <button type="button" onClick={deleteSelected} disabled={delMany.isPending} className={btn.danger}>
                <Trash2 size={13} />
                {delMany.isPending ? 'Deleting…' : `Delete ${picked.length} selected payload(s)`}
              </button>
            )}
          </div>
        </Card>

        {log.isError && <ErrorNote>Could not load the message log.</ErrorNote>}

        {log.data && rows.length === 0 && (
          <Card><EmptyState icon={ScrollText} title="No messages" text="No messages match these filters." /></Card>
        )}

        {rows.length > 0 && (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto admin-scroll">
              <table className="o-tbl w-full text-sm min-w-[640px]">
                <thead>
                  <tr className="bg-[#FBF8F2]/70 border-b border-[#5A4430]/10">
                    <th className="px-3 py-2.5 w-9">
                      <input type="checkbox" checked={allOnPage} onChange={toggleAll} className="h-4 w-4 accent-[#C20018] cursor-pointer" aria-label="Select all on this page" />
                    </th>
                    {['Transaction', 'Action', 'Direction', 'Buyer app', 'Result'].map((h) => <Th key={h} className="px-3">{h}</Th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#5A4430]/10">
                  {rows.map((m) => (
                    <tr key={m.id} onClick={() => setSelected(m)} className={cn('cursor-pointer hover:bg-[#FBF8F2]/60', selected?.id === m.id && 'bg-amber-50/70')}>
                      <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" checked={picked.includes(m.id)} onChange={() => toggleOne(m.id)} className="h-4 w-4 accent-[#C20018] cursor-pointer" aria-label={`Select payload ${m.id}`} />
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-[#352414] max-w-[160px] truncate">{m.transaction_id}</td>
                      <td className="px-3 py-2.5 text-xs font-semibold text-[#352414]">{m.action}</td>
                      <td className="px-3 py-2.5">
                        <span className={cn('text-[10.5px] font-semibold rounded-full px-2 py-0.5 ring-1 ring-inset', m.direction === 'BAP' ? 'text-sky-700 bg-sky-50 ring-sky-200' : 'text-violet-700 bg-violet-50 ring-violet-200')}>
                          {m.direction === 'BAP' ? 'received' : 'sent'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-[#6B5440] max-w-[140px] truncate">{m.bap_id ?? '—'}</td>
                      <td className="px-3 py-2.5 text-[11px]">
                        {m.response_ack && <span className={cn('font-bold', m.response_ack === 'ACK' ? 'text-emerald-700' : 'text-[#DC2626]')}>{m.response_ack} </span>}
                        {m.http_status
                          ? <span className="tabular-nums text-[#6B5440]/70">HTTP {m.http_status}</span>
                          : m.direction === 'BAP' ? <span className="text-[#6B5440]/40">—</span> : <span className="text-amber-700">not sent</span>}
                        {m.response_error && <div className="text-[#DC2626] mt-0.5">{m.response_error}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />
          </Card>
        )}
      </div>

      {/* Payload viewer */}
      <div className="min-w-0">
        {selected ? (
          <div className="bg-[#352414] rounded-2xl overflow-hidden xl:sticky xl:top-16">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-white/10">
              <span className="font-mono text-sm font-bold text-emerald-300">{selected.action}</span>
              <span className="text-[10px] font-bold uppercase rounded-full px-2 py-0.5 bg-white/10 text-white/80">
                {selected.direction === 'BAP' ? 'inbound' : 'outbound'}
              </span>
              <button type="button" onClick={copy} className="ml-auto flex items-center gap-1.5 text-[11px] font-semibold text-white/80 hover:text-white border border-white/15 rounded-lg px-2 py-1">
                <Copy size={12} /> {copied ? 'Copied' : 'Copy'}
              </button>
              <button type="button" onClick={() => setSelected(null)} className="text-white/60 hover:text-white" aria-label="Close payload"><X size={16} /></button>
            </div>
            {selected.response_error && (
              <p className="px-4 py-2 text-[11px] text-rose-200 bg-rose-950/40 border-b border-white/10">Buyer rejected this: {selected.response_error}</p>
            )}
            <pre className="text-[11px] leading-relaxed p-4 overflow-auto max-h-[70vh] text-white admin-scroll">{JSON.stringify(selected.payload, null, 2)}</pre>
          </div>
        ) : (
          <p className="text-xs text-[#6B5440]/60 border border-dashed border-[#5A4430]/25 rounded-2xl px-4 py-10 text-center">Select a message to read its full payload.</p>
        )}
      </div>
    </div>
  );
}
