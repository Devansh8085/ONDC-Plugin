import React, { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Activity, AlertCircle, AlertTriangle, CheckCircle2, Clock, Download, Flag, RefreshCw, Search } from 'lucide-react';
import { ondcErrorMessage, useOndcIssues } from '../api';
import { SlaChip } from './OndcIssueBits';
import { STATUS_LABEL, formatWhen, groupOf, isSettled, priorityOf, slaOf, timeAgo, useNow } from './igm';
import { Filter, ListPager, Pill, SortTh, clock, csvOf, day, saveFile, useListFont } from './OndcListKit';
import { ONDC_BASE } from './constants';

/*
 * The complaint queue. Filters live in the URL, so opening an issue and coming back lands on the
 * same view, and a filtered queue can be shared as a link.
 */
const PAGE_SIZE = 10;
/** Buyer replies arrive by callback; poll so the queue is not stale on a wall screen. */
const REFRESH_MS = 60000;
const GROUPS = ['Open', 'In Progress', 'Resolved', 'Escalated'];
const PRIORITIES = ['High', 'Medium', 'Low'];
export const GROUP_TONE = { Open: 'info', 'In Progress': 'warn', Resolved: 'ok', Escalated: 'bad' };
export const PRIORITY_TONE = { High: 'bad', Medium: 'warn', Low: 'neu' };
const COLS = [['id', 'Issue ID'], ['order', 'Order'], ['seller', 'Seller'], ['category', 'Category'], ['buyer', 'Raised by'], ['created', 'Created'],
  ['priority', 'Priority'], ['status', 'Status'], ['due', 'Respond by']];

const time = (v, missing = 0) => { const t = Date.parse(v); return Number.isNaN(t) ? missing : t; };
/** Real times, not strings: buyer apps send "…Z" and "…+00:00" alike. */
const sortValue = (row, key) => ({
  id: row.issue_id, order: row.order_id || '', seller: row.seller || '', category: row.category || '', buyer: row.complainant_name || '',
  created: time(row.created_at), priority: PRIORITIES.length - PRIORITIES.indexOf(row.priority), status: GROUPS.indexOf(row.group),
  due: row.sla.kind === 'none' ? Infinity : time(row.expected_response_at, Infinity)
})[key];
const compare = (a, b) => (typeof a === 'number' ? (a === b ? 0 : a - b) : a.localeCompare(b, 'en', { numeric: true }));

const Kpi = ({ icon: Icon, tone, label, value, total, active, onClick }) => (
  <button type="button" className={`ol-card ol-kpi${active ? ' on' : ''}`} aria-pressed={active} onClick={onClick}>
    <span className="ol-kpi-top"><span className={`ol-kpi-ic ${tone}`}><Icon size={18} /></span>{label}</span>
    <span className="ol-kpi-val">{value.toLocaleString('en-IN')}</span>
    <span className="ol-small">{total ? Math.round((value / total) * 100) : 0}%</span>
  </button>
);

const Row = ({ row }) => {
  const to = `${ONDC_BASE}/issues/${encodeURIComponent(row.issue_id)}`;
  return (
    <tr>
      <td><Link className="ol-id" to={to} title={row.issue_id}>{row.issue_id.length > 18 ? `${row.issue_id.slice(0, 18)}…` : row.issue_id}</Link>{row.short_desc && <div className="ol-small ol-clip" title={row.short_desc}>{row.short_desc}</div>}</td>
      <td>{row.order_id ? <Link className="ol-id" to={`${ONDC_BASE}/orders/${encodeURIComponent(row.order_id)}`} title={row.order_id}>{row.order_id.length > 18 ? `${row.order_id.slice(0, 18)}…` : row.order_id}</Link> : '—'}</td>
      <td>{row.seller || '—'}</td>
      <td>{row.category || '—'}{row.sub_category && <div className="ol-small">{row.sub_category}</div>}</td>
      <td>{row.complainant_name || 'Buyer'}</td>
      <td className="nw"><div>{day(row.created_at)}</div><div className="ol-small">{clock(row.created_at)}</div></td>
      <td><Pill tone={PRIORITY_TONE[row.priority]} title={row.priorityReason}>{row.priority}</Pill></td>
      <td><Pill tone={GROUP_TONE[row.group]}>{row.group}</Pill>{STATUS_LABEL[row.status] && STATUS_LABEL[row.status] !== row.group && <div className="ol-small ol-sub">{STATUS_LABEL[row.status]}</div>}</td>
      <td className="nw">{row.sla.kind === 'none' ? '—' : <><SlaChip sla={row.sla} /><div className="ol-small ol-sub">{formatWhen(row.expected_response_at)}</div></>}</td>
      <td><Link className="ol-btn sm" to={to}>Open</Link></td>
    </tr>
  );
};

const LiveButton = ({ query, now }) => (
  <button type="button" className="ol-btn" onClick={() => query.refetch()} disabled={query.isFetching}
    title={query.dataUpdatedAt ? `Updated ${timeAgo(new Date(query.dataUpdatedAt).toISOString(), now)}. Refreshes every minute.` : undefined}>
    <i className="ol-dot" aria-hidden="true" /> Live <RefreshCw size={14} className={query.isFetching ? 'animate-spin' : ''} />
  </button>
);

export function OndcIssuesTable() {
  useListFont();
  const query = useOndcIssues(REFRESH_MS);
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const [sort, setSort] = useState({ key: 'created', dir: 'desc' });
  const [page, setPage] = useState(1);
  const { data } = query;

  const f = { q: params.get('q') || '', status: params.get('status') || '', priority: params.get('priority') || '', category: params.get('category') || '', seller: params.get('seller') || '' };
  const set = (key) => (value) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
    setPage(1);
  };
  const sortBy = (key) => { setSort({ key, dir: sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' }); setPage(1); };

  const all = useMemo(() => (Array.isArray(data) ? data : []).map((issue) => {
    const [priority, priorityReason] = priorityOf(issue, now);
    return { ...issue, group: groupOf(issue), sla: slaOf(issue, now), priority, priorityReason };
  }), [data, now]);

  const count = (group) => all.filter((i) => i.group === group).length;
  const options = (key) => [...new Set(all.map((i) => i[key]).filter(Boolean))].sort();
  const needle = f.q.trim().toLowerCase();
  const rows = all.filter((i) => (!f.status || i.group === f.status) && (!f.priority || i.priority === f.priority)
    && (!f.category || i.category === f.category) && (!f.seller || i.seller === f.seller)
    && (!needle || [i.issue_id, i.order_id, i.short_desc, i.complainant_name, i.category, i.sub_category, i.seller, i.bap_id].some((v) => v && String(v).toLowerCase().includes(needle))));
  rows.sort((a, b) => compare(sortValue(a, sort.key), sortValue(b, sort.key)) * (sort.dir === 'asc' ? 1 : -1) || time(b.created_at) - time(a.created_at));
  const shown = Math.min(page, Math.max(1, Math.ceil(rows.length / PAGE_SIZE)));

  const exportCsv = () => saveFile('igm-issues.csv', csvOf(
    ['Issue ID', 'Order', 'Seller', 'Category', 'Sub-category', 'Description', 'Raised by', 'Buyer app', 'Created', 'Priority', 'Status', 'Network status', 'Respond by'],
    rows.map((i) => [i.issue_id, i.order_id, i.seller, i.category, i.sub_category, i.short_desc, i.complainant_name, i.bap_id, i.created_at, i.priority, i.group, i.status, isSettled(i.status) ? '' : i.expected_response_at])
  ), 'text/csv;charset=utf-8');

  const kpis = [[AlertTriangle, '', 'Total issues', all.length, ''], [Clock, 'blue', 'Open', count('Open'), 'Open'], [Activity, 'gold', 'In progress', count('In Progress'), 'In Progress'],
    [CheckCircle2, 'green', 'Resolved', count('Resolved'), 'Resolved'], [Flag, 'red', 'Escalated', count('Escalated'), 'Escalated']];

  return (
    <div className="ol">
      <div className="ol-ph row">
        <div><h1>Issues &amp; grievances (IGM)</h1><p>All grievances across sellers</p></div>
        <LiveButton query={query} now={now} />
      </div>
      <div className="ol-kpis">
        {kpis.map(([icon, tone, label, value, group]) => <Kpi key={label} icon={icon} tone={tone} label={label} value={value} total={all.length} active={f.status === group} onClick={() => set('status')(group)} />)}
      </div>
      <div className="ol-card">
        <div className="ol-bar">
          <div className="ol-search"><Search size={16} /><input className="ol-inp" type="search" placeholder="Search issue, order, buyer…" aria-label="Search" value={f.q} onChange={(e) => set('q')(e.target.value)} /></div>
          <Filter label="Status" value={f.status} options={GROUPS} onChange={set('status')} />
          <Filter label="Priority" value={f.priority} options={PRIORITIES} onChange={set('priority')} />
          <Filter label="Category" value={f.category} options={options('category')} onChange={set('category')} />
          <Filter label="Seller" value={f.seller} options={options('seller')} onChange={set('seller')} />
          <button type="button" className="ol-btn sm ol-export" disabled={!rows.length} onClick={exportCsv}><Download size={14} /> Export CSV</button>
        </div>
        {query.isLoading && <p className="ol-empty">Loading…</p>}
        {query.isError && <div className="ol-alert bad ol-pad"><AlertCircle size={18} /><span>Could not load the issues: {ondcErrorMessage(query.error)}</span></div>}
        {data && !rows.length && <div className="ol-empty"><span><Search size={22} /></span><h4>{all.length ? 'No records found' : 'No complaints yet'}</h4><p>{all.length ? 'Try adjusting your search or filters.' : 'Complaints raised by buyers on ONDC will appear here.'}</p></div>}
        {rows.length > 0 && (
          <>
            <div className="ol-scroll">
              <table className="ol-tbl">
                <thead><tr>{COLS.map(([id, label]) => <SortTh key={id} id={id} label={label} sort={sort} onSort={sortBy} />)}<th>Action</th></tr></thead>
                <tbody>{rows.slice((shown - 1) * PAGE_SIZE, shown * PAGE_SIZE).map((r) => <Row key={r.issue_id} row={r} />)}</tbody>
              </table>
            </div>
            <ListPager page={shown} size={PAGE_SIZE} total={rows.length} onPage={setPage} />
          </>
        )}
      </div>
    </div>
  );
}
