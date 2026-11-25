import React from 'react';
import { PackageCheck } from 'lucide-react';
import { useAdvanceOndcReturn, useOndcOrderReturns } from '../api';
import { ErrorNote, Section, Spinner, cn } from './ondcUi';

/*
 * The return leg of an order. Every state after the first goes out UNSOLICITED — the buyer asks
 * once, then hears from us as the parcel comes back — so each button records AND pushes on_update.
 * Reachable states come from the backend's own machine, so a button can't offer a refused step.
 */
export function OndcReturnsPanel({ orderId, canReply }) {
  const { data, isLoading, isError } = useOndcOrderReturns(orderId);
  const advance = useAdvanceOndcReturn(orderId);

  if (isError) return <ErrorNote>Could not load the returns on this order.</ErrorNote>;
  if (isLoading) return <Spinner />;
  // Nothing to show until a buyer actually asks to return something.
  if (!data?.length) return null;

  return (
    <Section title="Returns" subtitle="Each step tells the buyer app — nobody asks." icon={PackageCheck} flush>
      <ul className="divide-y divide-[#5A4430]/10">
        {data.map((entry) => (
          <li key={entry.id} className="px-5 py-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <p className="text-[13.5px] font-bold text-[#352414]">
                  {String(entry.state || '').replace(/_/g, ' ')}
                  <span className="ml-2 text-[11px] font-normal text-[#6B5440]/60 font-mono">{entry.id}</span>
                </p>
                <p className="text-[11px] text-[#6B5440]/70">
                  {entry.item_id ?? 'item unknown'}{entry.quantity && ` × ${entry.quantity}`}{entry.reason_id && ` · reason ${entry.reason_id}`}
                </p>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {!entry.next_states?.length ? (
                  <span className="text-[11px] text-[#6B5440]/60">finished</span>
                ) : (
                  entry.next_states.map((state, i) => (
                    <button key={state} type="button"
                      onClick={() => advance.mutate({ returnId: entry.id, state })}
                      disabled={advance.isPending || !canReply}
                      title={canReply ? `Record ${state} and send on_update` : 'No buyer app recorded for this order'}
                      // Only the next step is emphasised; the rest exist because a courier can report a later one first.
                      className={cn('h-8 px-3 text-xs font-semibold rounded-lg border disabled:opacity-40',
                        i === 0 ? 'bg-[#C20018] text-white border-[#C20018] hover:bg-[#A80015]' : 'bg-white text-[#6B5440] border-[#5A4430]/15 hover:text-[#352414]')}>
                      {state.replace('Return_', '')}
                    </button>
                  ))
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {(advance.data || advance.isError) && (
        <p className={cn('px-5 py-2.5 border-t border-[#5A4430]/10 text-[11px]', advance.isError || advance.data?.sent === false ? 'text-amber-800' : 'text-[#6B5440]')}>
          {advance.isError ? 'The step was refused. The protocol log has the detail.' : advance.data?.detail}
        </p>
      )}
    </Section>
  );
}
