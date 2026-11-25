import React from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Ban, CheckCircle2, Eye, ShieldCheck } from 'lucide-react';
import { notify } from '../host';
import {
  formatPaise,
  ondcErrorMessage,
  useBlockBuyerApp,
  useOndcBuyerApps,
  useOndcIssues,
  useOndcOrders,
  useOndcSettlements
} from '../api';
import { Badge, ErrorNote, Section, Spinner, Th, dateOnly, btn } from './ondcUi';
import { ONDC_BASE } from './constants';

/*
 * Counterparties and money: buyer apps, ONDC orders, IGM issues, settlements.
 * Each is its own panel so the console can give them a page each, and anything that wants the
 * combined view still gets exactly the same components (OndcNetworkTab).
 */

const Empty = ({ what }) => <p className="text-xs text-[#6B5440]/70 py-6 text-center">No {what} yet.</p>;

/** ONDC orders placed through buyer apps. */
export function OndcOrdersPanel() {
  const orders = useOndcOrders();
  const navigate = useNavigate();
  const open = (o) => navigate(`${ONDC_BASE}/orders/${encodeURIComponent(o.order_id)}`);
  return (
    <Section title="ONDC orders" subtitle="Orders placed through buyer apps. These also appear in your normal Orders list." flush>
      {orders.isLoading && <Spinner className="px-5" />}
      {orders.isError && <div className="p-5"><ErrorNote>Could not load ONDC orders.</ErrorNote></div>}
      {orders.data?.length === 0 && <Empty what="ONDC orders" />}
      {orders.data?.length > 0 && (
        <div className="overflow-x-auto admin-scroll">
          <table className="o-tbl w-full text-sm min-w-[780px]">
            <thead>
              <tr className="bg-[#FBF8F2]/70 border-b border-[#5A4430]/10">
                {['Order', 'Buyer app', 'State', 'Fulfilment', 'Total', 'Placed', ''].map((h) => <Th key={h}>{h}</Th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#5A4430]/10">
              {orders.data.map((o) => (
                <tr key={o.order_id} onClick={() => open(o)} className="hover:bg-[#FBF8F2]/60 cursor-pointer">
                  <td className="px-4 py-2.5 font-mono text-[11px] text-[#352414]">{o.order_id}</td>
                  <td className="px-4 py-2.5 text-xs text-[#6B5440]">{o.bap_id ?? '—'}</td>
                  <td className="px-4 py-2.5 text-xs font-semibold text-[#352414]">{o.state}</td>
                  <td className="px-4 py-2.5 text-xs text-[#6B5440]">{o.fulfillment_state ?? '—'}</td>
                  <td className="px-4 py-2.5 text-xs tabular-nums text-[#352414]">{formatPaise(o.total_paise)}</td>
                  <td className="px-4 py-2.5 text-[11px] text-[#6B5440]/70 whitespace-nowrap">{dateOnly(o.created_at)}</td>
                  <td className="px-4 py-2.5">
                    <button type="button" onClick={(e) => { e.stopPropagation(); open(o); }} title="View order details"
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-[#6B5440] hover:text-[#C20018] hover:bg-[#F4EEE4]">
                      <Eye size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

/** Every BAP that has called this node, with the block switch. */
export function OndcBuyerAppsPanel() {
  const baps = useOndcBuyerApps();
  const block = useBlockBuyerApp();

  const onToggle = (b) => {
    if (!b.is_blocked && !window.confirm(`Block ${b.bap_id}? This node will refuse its requests until you unblock it.`)) return;
    block.mutate(
      { bap_id: b.bap_id, is_blocked: !b.is_blocked, reason: b.is_blocked ? undefined : 'Blocked by operator' },
      {
        onSuccess: () => notify({ title: b.is_blocked ? 'Buyer app unblocked' : 'Buyer app blocked', text: b.bap_id }),
        onError: (err) => notify({ type: 'error', title: 'Could not update that buyer app', text: ondcErrorMessage(err) })
      }
    );
  };

  return (
    <Section title="Buyer apps" subtitle="Every buyer app (BAP) that has called this node. Block one to refuse its requests.">
      {baps.isLoading && <Spinner />}
      {baps.isError && <ErrorNote>Could not load buyer apps.</ErrorNote>}
      {baps.data?.length === 0 && <Empty what="buyer apps seen" />}
      {baps.data?.length > 0 && (
        <ul className="rounded-xl border border-[#5A4430]/10 divide-y divide-[#5A4430]/10">
          {baps.data.map((b) => (
            <li key={b.bap_id} className="flex items-center gap-3 px-4 py-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-[13.5px] text-[#352414] break-all">{b.bap_id}</p>
                <p className="text-[11px] text-[#6B5440]/70">
                  Last seen {dateOnly(b.last_seen_at)}{b.reason && ` · ${b.reason}`}
                </p>
              </div>
              {b.is_blocked && <Badge tone="red"><Ban size={11} /> Blocked</Badge>}
              {b.terms_accepted && <Badge tone="green"><ShieldCheck size={11} /> Terms accepted</Badge>}
              <button type="button" onClick={() => onToggle(b)} disabled={block.isPending}
                className={b.is_blocked ? btn.secondary : btn.danger}>
                {b.is_blocked ? <CheckCircle2 size={13} /> : <Ban size={13} />}
                {b.is_blocked ? 'Unblock' : 'Block'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** IGM complaints raised through the network (compact list). */
export function OndcIssuesPanel() {
  const issues = useOndcIssues();
  return (
    <Section title="Issues (IGM)" subtitle="Buyer complaints raised through the network. ONDC holds sellers to a response clock.">
      {issues.isLoading && <Spinner />}
      {issues.data?.length === 0 && <Empty what="issues raised" />}
      {issues.data?.length > 0 && (
        <ul className="rounded-xl border border-[#5A4430]/10 divide-y divide-[#5A4430]/10">
          {issues.data.map((i) => (
            <li key={i.issue_id} className="px-4 py-3">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-mono text-[11px] text-[#6B5440]">{i.issue_id}</span>
                <Badge tone={i.status === 'OPEN' ? 'amber' : 'green'}>{i.status}</Badge>
                {i.category && <span className="text-[11px] text-[#6B5440]/70">{i.category}</span>}
                {i.expected_response_at && (
                  <span className="ml-auto text-[11px] text-amber-800 flex items-center gap-1">
                    <AlertTriangle size={11} /> Respond by {dateOnly(i.expected_response_at)}
                  </span>
                )}
              </div>
              {i.short_desc && <p className="text-xs text-[#6B5440] mt-1">{i.short_desc}</p>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** RSF reconciliation records. */
export function OndcSettlementsPanel() {
  const settlements = useOndcSettlements();
  return (
    <Section title="Settlements" subtitle="Reconciliation (RSF) records against ONDC orders." flush>
      {settlements.isLoading && <Spinner className="px-5" />}
      {settlements.isError && <div className="p-5"><ErrorNote>Could not load settlements.</ErrorNote></div>}
      {settlements.data?.length === 0 && <Empty what="settlements recorded" />}
      {settlements.data?.length > 0 && (
        <div className="overflow-x-auto admin-scroll">
          <table className="o-tbl w-full text-sm min-w-[560px]">
            <thead>
              <tr className="bg-[#FBF8F2]/70 border-b border-[#5A4430]/10">
                {['Order', 'Amount', 'Status', 'Reference', 'Settled'].map((h) => <Th key={h}>{h}</Th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#5A4430]/10">
              {settlements.data.map((s) => (
                <tr key={s.id}>
                  <td className="px-4 py-2.5 font-mono text-[11px] text-[#352414]">{s.order_id}</td>
                  <td className="px-4 py-2.5 text-xs tabular-nums text-[#352414]">{formatPaise(s.amount_paise)}</td>
                  <td className="px-4 py-2.5 text-xs font-semibold text-[#352414]">{s.status}</td>
                  <td className="px-4 py-2.5 text-xs text-[#6B5440]">{s.settlement_reference ?? '—'}</td>
                  <td className="px-4 py-2.5 text-[11px] text-[#6B5440]/70">{dateOnly(s.settled_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

/** The four panels on one screen. */
export function OndcNetworkTab() {
  return (
    <div className="space-y-5">
      <OndcOrdersPanel />
      <OndcBuyerAppsPanel />
      <OndcIssuesPanel />
      <OndcSettlementsPanel />
    </div>
  );
}
