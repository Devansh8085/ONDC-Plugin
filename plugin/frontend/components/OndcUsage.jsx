import React from 'react';
import { Database, MessagesSquare } from 'lucide-react';
import { Pill, day, clock } from './OndcListKit';
import { Section, n } from './ondcUi';

/*
 * Under the live map: how much of what is used, from where. The website's data as the switch really read or
 * wrote it (usage.js), and the ONDC messages per buyer app. `period` is 'day' or 'week'.
 */
const Share = ({ value, of }) => <span className="us-bar" aria-hidden="true"><i style={{ width: `${of ? Math.max(2, (value / of) * 100) : 0}%` }} /></span>;

export const WebsiteUsage = ({ bridge, live, period, opName }) => {
  const rows = (live?.usage.rows || []).filter((r) => r.part && r[period].runs > 0);
  const top = Math.max(0, ...rows.map((r) => r[period].runs));
  const uses = (part) => rows.filter((r) => r.part === part).sort((a, b) => b[period].runs - a[period].runs);
  return (
    <Section flush title="Website data used" icon={Database}
      subtitle={live?.usage.since ? `Counted since ${day(live.usage.since)}, ${clock(live.usage.since)}. Only work for ONDC is counted, not what this console reads.` : 'Counting has started. It fills as ONDC messages arrive. Only work for ONDC is counted.'}>
      <div className="ol-scroll">
        <table className="ol-tbl us">
          <thead><tr><th>Part</th><th>Your tables</th><th>Used by</th><th className="r">Times</th><th className="r">Rows read</th><th className="r">Rows written</th><th>Share</th></tr></thead>
          <tbody>
            {bridge.website.flatMap((w) => {
              const list = uses(w.id);
              if (!list.length) {
                return [(
                  <tr key={w.id} className="off"><td><b>{w.label}</b></td><td className="ol-mono">{w.tables.join(', ') || '—'}</td><td colSpan={5}>{w.connected ? <Pill>Connected, not used in this period</Pill> : <Pill tone="warn">Not connected</Pill>}</td></tr>
                )];
              }
              return list.map((r, i) => (
                <tr key={`${w.id}${r.op}`} className={i ? 'more' : undefined}>
                  {i === 0 && <td rowSpan={list.length}><b>{w.label}</b></td>}
                  {i === 0 && <td rowSpan={list.length} className="ol-mono us-tables">{w.tables.join(', ')}</td>}
                  <td>{opName(r.op)}</td>
                  <td className="r">{n(r[period].runs)}</td>
                  <td className="r">{r[period].read ? n(r[period].read) : '—'}</td>
                  <td className="r">{r[period].written ? n(r[period].written) : '—'}</td>
                  <td><Share value={r[period].runs} of={top} /></td>
                </tr>
              ));
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
};

export const MessageUsage = ({ bridge, live, period, callName }) => {
  const apps = live?.apps || [];
  const of = (app, o) => {
    const acts = period === 'day' ? app.actions_day : app.actions;
    const sum = (list) => list.reduce((s, c) => s + (acts[c] || 0), 0);
    return { inbound: sum(o.calls.filter((c) => !c.startsWith('on_'))), outbound: sum(o.calls.filter((c) => c.startsWith('on_'))) };
  };
  const rows = bridge.ondc.map((o) => ({ o, list: apps.map((a) => ({ a, ...of(a, o) })).filter((x) => x.inbound + x.outbound > 0).sort((x, y) => y.inbound + y.outbound - x.inbound - x.outbound) }));
  const top = Math.max(0, ...rows.flatMap((r) => r.list.map((x) => x.inbound + x.outbound)));
  const total = rows.reduce((t, r) => r.list.reduce((s, x) => ({ inbound: s.inbound + x.inbound, outbound: s.outbound + x.outbound }), t), { inbound: 0, outbound: 0 });
  return (
    <Section flush title="ONDC messages" icon={MessagesSquare} subtitle="Which call was used by which buyer app, and how often.">
      <div className="ol-scroll">
        <table className="ol-tbl us">
          <thead><tr><th>Call</th><th>Buyer app</th><th className="r">From buyer app</th><th className="r">From you</th><th className="r">Total</th><th>Share</th></tr></thead>
          <tbody>
            {rows.flatMap(({ o, list }) => (list.length ? list.map((x, i) => (
              <tr key={o.id + x.a.id} className={i ? 'more' : undefined}>
                {i === 0 && <td rowSpan={list.length}><b>{callName(o)}</b><div className="ol-small">{o.calls.filter((c) => !c.startsWith('on_')).join(', ')}</div></td>}
                <td>{x.a.id}{x.a.test && <> <Pill>Workbench test</Pill></>}</td>
                <td className="r">{n(x.inbound)}</td><td className="r">{n(x.outbound)}</td><td className="r"><b>{n(x.inbound + x.outbound)}</b></td>
                <td><Share value={x.inbound + x.outbound} of={top} /></td>
              </tr>
            )) : [(
              <tr key={o.id} className="off"><td><b>{callName(o)}</b><div className="ol-small">{o.calls.filter((c) => !c.startsWith('on_')).join(', ')}</div></td><td colSpan={5}><Pill>Not used in this period</Pill></td></tr>
            )]))}
            <tr className="sum"><td colSpan={2}><b>All messages</b></td><td className="r"><b>{n(total.inbound)}</b></td><td className="r"><b>{n(total.outbound)}</b></td><td className="r"><b>{n(total.inbound + total.outbound)}</b></td><td /></tr>
          </tbody>
        </table>
      </div>
    </Section>
  );
};
