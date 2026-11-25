import React from 'react';
import {
  AlertTriangle, Ban, Boxes, CheckCircle2, Circle, IndianRupee, LifeBuoy, PackageCheck,
  RefreshCw, Server, ShieldCheck, ShoppingBag, Users, XCircle
} from 'lucide-react';
import { useOndcStats, useOndcStatus, formatPaise } from '../api';
import { ErrorNote, NodeIdentityGrid, Note, Section, Spinner, Tile, btn } from './ondcUi';
import { ONDC_BASE } from './constants';

/*
 * Go-live readiness plus headline numbers.
 *
 * The checklist is the point of this screen. Each item is something that fails silently rather
 * than loudly — a non-HTTPS callback the network can never reach, a signing keypair whose halves
 * disagree, a registry pointed at the wrong environment. Without this view those surface as
 * "no traffic is arriving", which is the hardest symptom to diagnose.
 */
export function OndcOverviewTab({ shortcuts = null }) {
  const status = useOndcStatus();
  const stats = useOndcStats();
  const s = stats.data;
  const checks = status.data?.checks || [];
  const passed = checks.filter((c) => c.ok).length;
  const pct = checks.length ? Math.round((passed / checks.length) * 100) : 0;

  const tiles = [
    { label: 'Transactions (24h)', value: s?.transactions_24h, hint: 'All protocol calls received', icon: Server, to: `${ONDC_BASE}/monitor` },
    { label: 'NACKs (24h)', value: s?.nack_24h, hint: 'Requests we rejected', icon: XCircle, tone: s?.nack_24h ? 'bad' : 'neu', to: `${ONDC_BASE}/logs` },
    { label: 'Open orders', value: s?.orders_open, hint: 'Not yet delivered or cancelled', icon: ShoppingBag, tone: 'info', to: `${ONDC_BASE}/orders` },
    { label: 'Revenue', value: s ? formatPaise(s.revenue_paise) : undefined, hint: 'Excludes cancelled', icon: IndianRupee, tone: 'warn' },
    { label: 'Publishable items', value: s?.catalog_publishable, hint: 'Pass all ONDC field checks', icon: PackageCheck, to: `${ONDC_BASE}/catalogue` },
    { label: 'Blocked items', value: s?.catalog_blocked, hint: 'Missing required ONDC fields', icon: Ban, tone: s?.catalog_blocked ? 'bad' : 'neu', to: `${ONDC_BASE}/catalogue` },
    { label: 'Open issues', value: s?.issues_open, hint: 'IGM tickets awaiting response', icon: LifeBuoy, tone: 'or', to: `${ONDC_BASE}/issues` },
    { label: 'Buyer apps', value: s?.buyer_apps, hint: 'Seen on the network', icon: Users, tone: 'info', to: `${ONDC_BASE}/buyer-apps` }
  ];

  return (
    <div className="space-y-6">
      {stats.isError ? (
        <ErrorNote>Could not load ONDC statistics.</ErrorNote>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {tiles.map(({ label, value, ...t }) => (
            <Tile key={label} label={label} value={stats.isLoading ? '—' : (value ?? 0)} {...t} />
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        <Section
          className="xl:col-span-7"
          icon={ShieldCheck}
          title="Go-live readiness"
          subtitle="Everything that must be true before the network will transact with this node."
          actions={(
            <button type="button" onClick={() => status.refetch()} disabled={status.isFetching} className={btn.secondary}>
              <RefreshCw size={14} className={status.isFetching ? 'animate-spin' : ''} /> Recheck
            </button>
          )}
        >
          {status.isLoading && <Spinner />}
          {status.isError && <ErrorNote>Could not read ONDC status from the server.</ErrorNote>}
          {status.data && (
            <>
              <div className="mb-4">
                <div className="flex items-center justify-between text-[12.5px] mb-1.5">
                  <span className="font-semibold text-[#352414]">{passed} of {checks.length} checks passing</span>
                  <span className="font-display text-[18px] text-[#C20018] tabular-nums">{pct}%</span>
                </div>
                <div className="o-bar"><span style={{ width: `${pct}%` }} /></div>
              </div>
              <Note tone={status.data.ready ? 'ok' : 'warn'} icon={status.data.ready ? CheckCircle2 : AlertTriangle} className="mb-4">
                {status.data.ready
                  ? 'All checks pass — this node is configured to transact.'
                  : `${checks.length - passed} item(s) still need attention before going live.`}
              </Note>
              <ul>
                {checks.map((c) => (
                  <li key={c.key} className="o-list-row">
                    <span className={`o-ico !w-8 !h-8 ${c.ok ? 'ok' : 'gold'}`}>
                      {c.ok ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[13.5px] font-semibold text-[#352414]">{c.label}</p>
                      <p className={`text-[12px] mt-0.5 break-words ${c.ok ? 'text-[#6B5440]' : 'text-[#92400E]'}`}>{c.detail}</p>
                    </div>
                    <span className={`o-badge dot flex-shrink-0 ${c.ok ? 'b-ok' : 'b-warn'}`}>{c.ok ? 'Ready' : 'Pending'}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>

        <div className="xl:col-span-5 space-y-5">
          {shortcuts}
        </div>
      </div>

      {status.data?.node && (
        <Section
          icon={Boxes}
          title="Node identity"
          subtitle={<>Read from the server environment. Change these in the server&apos;s <code className="bg-[#F4EEE4] text-[#C20018] px-1 rounded">.env</code> and restart the backend.</>}
        >
          <NodeIdentityGrid node={status.data.node} />
        </Section>
      )}
    </div>
  );
}
