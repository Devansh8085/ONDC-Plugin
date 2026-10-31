import React from 'react';
import { Radio, RefreshCw, Square } from 'lucide-react';
import { useOndcIncrementalSessions, usePushOndcIncremental, useStopOndcIncremental } from '../api';
import { ErrorNote, Section, Spinner, btn } from './ondcUi';

/*
 * Incremental catalogue refresh — the sessions a buyer app has open with us.
 *
 * A buyer app opens one with a /search carrying catalog_inc mode "start"; we then push only what
 * has CHANGED, on a 1–30 minute cadence, until it sends "stop". Nothing here starts a session.
 * "Push now" skips the wait; "Send everything" pushes the full set even when nothing changed.
 */
export function OndcIncrementalPanel() {
  const { data, isLoading, isError } = useOndcIncrementalSessions();
  const push = usePushOndcIncremental();
  const stop = useStopOndcIncremental();

  const busyOn = push.isPending ? push.variables?.transactionId : undefined;

  if (isError) return <ErrorNote>Could not read the refresh sessions.</ErrorNote>;

  return (
    <Section title="Incremental refresh" subtitle="Opened by the buyer app, not by us." icon={Radio} flush>
      {isLoading ? (
        <Spinner className="px-5" />
      ) : !data?.length ? (
        <p className="px-5 py-4 text-xs text-[#6B5440]/70">
          No buyer app has an open session. One opens when a <code className="bg-[#F4EEE4] px-1 rounded">/search</code> arrives
          with <code className="bg-[#F4EEE4] px-1 rounded">catalog_inc</code> mode <code className="bg-[#F4EEE4] px-1 rounded">start</code>; until then every search gets the full catalogue.
        </p>
      ) : (
        <ul className="divide-y divide-[#5A4430]/10">
          {data.map((session) => {
            const busy = busyOn === session.transaction_id;
            return (
              <li key={session.transaction_id} className="px-5 py-3 flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <p className="text-xs font-mono text-[#352414] truncate">{session.transaction_id}</p>
                  <p className="text-[11px] text-[#6B5440]/70">
                    {session.bap_id ?? 'unknown buyer app'} · <span className="tabular-nums">{session.items_tracked}</span> item{session.items_tracked === 1 ? '' : 's'} tracked
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <button type="button" onClick={() => push.mutate({ transactionId: session.transaction_id, full: false })}
                    disabled={busy || stop.isPending} className={btn.secondary}>
                    <RefreshCw size={13} className={busy ? 'animate-spin' : ''} /> Push now
                  </button>
                  <button type="button" onClick={() => push.mutate({ transactionId: session.transaction_id, full: true })}
                    disabled={busy || stop.isPending} className={btn.primary}>
                    Send everything
                  </button>
                  <button type="button" onClick={() => stop.mutate(session.transaction_id)} disabled={busy || stop.isPending}
                    title="Close this session from our side" className={btn.secondary}>
                    <Square size={13} /> Stop
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {(push.data || push.isError || stop.data || stop.isError) && (
        <p className="px-5 py-2.5 border-t border-[#5A4430]/10 text-[11px] text-[#6B5440]">
          {push.isError || stop.isError ? 'The push failed. The protocol log has the detail.' : (push.data?.detail ?? stop.data?.detail)}
        </p>
      )}
    </Section>
  );
}
