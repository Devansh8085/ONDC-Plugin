import React from 'react';
import { CheckCircle2, CircleDashed, Inbox, Plug, Timer, Zap } from 'lucide-react';
import { useOndcEndpoints, useOndcRejections } from '../api';
import { Badge, ErrorNote, Section, Spinner, Tile, dateOnly } from './ondcUi';

/*
 * Every Beckn endpoint this node exposes, and how far each one is built.
 *
 * The list comes from the server, which reads the SAME registry the routes are registered from,
 * so it cannot drift. "Live" = verifies, ACKs and sends the on_* callback. "ACK only" = verifies,
 * records and ACKs but sends no callback yet.
 */
export function OndcApiTab() {
  const endpoints = useOndcEndpoints();
  const rejections = useOndcRejections(false);

  const list = endpoints.data || [];
  const live = list.filter((e) => e.state === 'live');
  const pending = list.filter((e) => e.state !== 'live');

  return (
    <div className="space-y-5">
      {endpoints.isLoading && <Spinner />}
      {endpoints.isError && <ErrorNote>Could not load the endpoint list.</ErrorNote>}

      {endpoints.data && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <Tile icon={Plug} label="Endpoints exposed" value={list.length} hint="All reachable and signature-checked" />
            <Tile icon={Zap} label="Fully implemented" value={live.length} hint="ACK plus the on_* callback" />
            <Tile icon={Timer} label="ACK only" value={pending.length} hint="Callback not written yet" tone={pending.length ? 'warn' : undefined} />
            <Tile icon={Inbox} tone="info" label="Requests received" value={list.reduce((s, e) => s + (e.received || 0), 0).toLocaleString('en-IN')} hint="Across every endpoint, all time" />
          </div>

          <Section title="Protocol endpoints" subtitle="Every endpoint below is live on the network and verifies signatures. The difference is whether it answers with a callback." flush>
            <ul className="divide-y divide-[#5A4430]/10">
              {list.map((e) => (
                <li key={e.action} className="px-5 py-4">
                  <div className="flex items-start gap-3">
                    {e.state === 'live'
                      ? <CheckCircle2 size={16} className="text-emerald-600 flex-shrink-0 mt-0.5" />
                      : <CircleDashed size={16} className="text-amber-500 flex-shrink-0 mt-0.5" />}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-[13px] font-bold text-[#352414]">/{e.action}</span>
                        <Badge tone={e.state === 'live' ? 'green' : 'amber'}>{e.state === 'live' ? 'Live' : 'ACK only'}</Badge>
                        {e.callback && <span className="font-mono text-[11px] text-[#6B5440]/70">→ {e.callback}</span>}
                        <span className="ml-auto text-[11px] text-[#6B5440]/70 tabular-nums whitespace-nowrap">
                          {(e.received || 0).toLocaleString('en-IN')} received{e.last_at && ` · last ${dateOnly(e.last_at)}`}
                        </span>
                      </div>
                      <p className="text-xs text-[#6B5440] mt-1">{e.summary}</p>
                      <p className="font-mono text-[11px] text-[#6B5440]/50 mt-1 break-all">{e.url}</p>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </Section>

          {pending.length > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5">
              <h2 className="text-[15px] font-bold text-amber-900 mb-1">What is left to build</h2>
              <p className="text-xs text-amber-900/80 mb-3">
                These {pending.length} endpoints accept and acknowledge traffic correctly today, so the network sees a healthy node.
                What is missing is the reply that carries the answer — until each is written, a buyer can discover the catalogue but cannot complete that step.
              </p>
              <ol className="space-y-1.5">
                {pending.map((e, i) => (
                  <li key={e.action} className="flex gap-2 text-xs text-amber-900">
                    <span className="tabular-nums font-bold opacity-60">{i + 1}.</span>
                    <span><span className="font-mono font-bold">{e.callback}</span> — {e.summary}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}

      {/* An endpoint-level failure: one bad item NACKs the entire on_search, not just that row. */}
      <Section title="Catalogue rejections" subtitle="Items the network refused. A single rejected item NACKs the whole on_search, so one bad row silences the entire catalogue.">
        {rejections.isLoading && <Spinner />}
        {rejections.isError && <ErrorNote>Could not load catalogue rejections.</ErrorNote>}
        {rejections.data?.length === 0 && <p className="text-xs text-[#6B5440]/70 py-2">No unresolved rejections.</p>}
        {rejections.data?.length > 0 && (
          <ul className="rounded-xl border border-[#5A4430]/10 divide-y divide-[#5A4430]/10">
            {rejections.data.map((r) => (
              <li key={r.id} className="px-4 py-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-[11px] text-[#352414]">{r.item_id ?? r.product_id ?? 'unknown item'}</span>
                  {r.bap_id && <span className="text-[11px] text-[#6B5440]/70">{r.bap_id}</span>}
                  <span className="ml-auto text-[10px] text-[#6B5440]/50">{dateOnly(r.created_at)}</span>
                </div>
                <p className="text-xs text-[#DC2626] mt-1">{r.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
