import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, Copy, Download, Eye, Search, Trash2 } from 'lucide-react';
import { notify } from '../host';
import { ondcErrorMessage, ondcLogsApi, useDeleteOndcMessage, useOndcQuery } from '../api';
import { DATES, Drawer, Facts, Filter, JsonView, ListPager, Pill, SortTh, clock, csvOf, day, saveFile, short, sinceOf, useListFont } from './OndcListKit';
import { ONDC_BASE } from './constants';

/*
 * API logs: every inbound and outbound Beckn message, one row per message. The list carries
 * no payloads; a payload is read when its row is opened.
 */
const PAGE_SIZE = 12;
const EXPORT_MAX = 5000;
const COLS = [['time', 'Timestamp'], ['seller', 'Seller'], ['action', 'API action'], ['transaction', 'Transaction ID'], ['message', 'Message ID'],
  ['direction', 'Direction'], ['status', 'Status'], ['response', 'Response'], ['error', 'Error code']];

const ms = (n) => (n === null ? '—' : `${n.toLocaleString('en-IN')} ms`);
const StatusPill = ({ value }) => <Pill tone={value === 'Failed' ? 'bad' : 'ok'}>{value}</Pill>;
const DrawerBody = ({ log }) => (
  <>
    {(log.error_type || log.error_message) && (
      <div className={`ol-alert ${log.status === 'Failed' ? 'bad' : 'warn'}`}>
        <AlertCircle size={18} />
        <span><b>{log.error_type || 'Error'}</b>{log.error_code && <> (<span className="ol-mono">{log.error_code}</span>)</>}<br />{log.error_message || 'No reason was given.'}</span>
      </div>
    )}
    <div className="ol-card-in"><h4>Event summary</h4>
      <Facts rows={[['Action', log.action], ['Category', log.category], ['Seller', log.seller], ['Order', log.payload?.message?.order?.id || log.payload?.message?.order_id], ['Response time', ms(log.response_ms)], ['HTTP status', log.http_status]]} />
    </div>
    <div className="ol-card-in"><h4>Request / response metadata</h4>
      <Facts rows={[['Transaction ID', <Link className="ol-id" to={`${ONDC_BASE}/transactions?search=${encodeURIComponent(log.transaction_id)}`}>{log.transaction_id}</Link>, true], ['Message ID', log.message_id, true], ['Buyer app', log.bap_id], ['Timestamp', log.at], ['Direction', log.direction === 'Inbound' ? 'Inbound (buyer app → us)' : 'Outbound (us → buyer app)']]} />
    </div>
    <div><div className="ol-json-h"><b>JSON</b><span>Formatted</span></div><JsonView value={log.payload} /></div>
  </>
);

const DrawerActions = ({ log, onClose }) => {
  const del = useDeleteOndcMessage();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(log.payload, null, 2));
      notify({ type: 'success', title: 'JSON copied' });
    } catch {
      notify({ type: 'error', title: 'Could not copy', text: 'Select the text and copy it, or download it.' });
    }
  };
  const remove = () => {
    if (!window.confirm('Delete this stored message?\n\nIts transaction stays; only this request or response goes. This cannot be undone.')) return;
    del.mutate(log.id, {
      onSuccess: () => { notify({ type: 'success', title: 'Message deleted' }); onClose(); },
      onError: (err) => notify({ type: 'error', title: 'Delete failed', text: ondcErrorMessage(err) })
    });
  };

  return (
    <>
      <button type="button" className="ol-btn del" disabled={del.isPending} onClick={remove}><Trash2 size={14} /> Delete</button>
      <button type="button" className="ol-btn" onClick={onClose}>Close</button>
      <button type="button" className="ol-btn" onClick={copy}><Copy size={14} /> Copy JSON</button>
      <button type="button" className="ol-btn" onClick={() => saveFile(`LOG-${log.id}-${log.action}.json`, JSON.stringify(log.payload, null, 2), 'application/json')}><Download size={14} /> Download JSON</button>
    </>
  );
};

/** One message, opened over the page. Also used from a transaction's timeline. */
export const MessageDrawer = ({ id, onClose }) => {
  const query = useOndcQuery(`api-log:${id}`, () => ondcLogsApi.get(id));
  const log = query.data;
  return (
    <Drawer label="Message details" title={log ? `${log.action} · LOG-${log.id}` : 'Message'} onClose={onClose}
      sub={log && <><StatusPill value={log.status} /> <Pill tone="info">{log.direction}</Pill> <span>· {day(log.at)}, {clock(log.at)}</span></>}
      footer={log ? <DrawerActions log={log} onClose={onClose} /> : <button type="button" className="ol-btn" onClick={onClose}>Close</button>}>
      {query.isLoading && <p className="ol-muted">Loading…</p>}
      {query.isError && <div className="ol-alert bad"><AlertCircle size={18} /><span>{ondcErrorMessage(query.error)}</span></div>}
      {log && <DrawerBody log={log} />}
    </Drawer>
  );
};

const Row = ({ log, onView }) => (
  <tr>
    <td className="nw"><div>{day(log.at)}</div><div className="ol-small">{clock(log.at)}</div></td>
    <td>{log.seller || '—'}</td>
    <td><span className="ol-mono"><b>{log.action}</b></span><div className="ol-small">{log.category}</div></td>
    <td><span className="ol-mono" title={log.transaction_id}>{short(log.transaction_id)}</span></td>
    <td><span className="ol-mono" title={log.message_id || undefined}>{short(log.message_id)}</span></td>
    <td><Pill tone="info">{log.direction}</Pill></td>
    <td><StatusPill value={log.status} /></td>
    <td className="r nw">{ms(log.response_ms)}</td>
    <td className="nw">{log.error_code ? <span className="ol-mono ol-red" title={log.error_type || undefined}>{log.error_code}</span> : '—'}</td>
    <td><button type="button" className="ol-btn sm" onClick={() => onView(log.id)}><Eye size={14} /> View</button></td>
  </tr>
);

export function OndcLogsTab() {
  useListFont();
  const [typed, setTyped] = useState('');
  const [f, setF] = useState({ search: '', action: '', status: '', direction: '', category: '', date: '', seller: '', error: '' });
  const [sort, setSort] = useState({ key: 'time', dir: 'desc' });
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (typed === f.search) return undefined;
    const t = setTimeout(() => { setF((x) => ({ ...x, search: typed })); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [typed, f.search]);

  const { date, ...rest } = f;
  const params = { ...rest, since: sinceOf(date), sort: sort.key, dir: sort.dir };
  const query = useOndcQuery(`api-logs:${JSON.stringify({ ...params, page })}`, () => ondcLogsApi.list({ ...params, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }), { keepPrevious: true });
  const data = query.data;
  const o = data?.options;
  const total = data?.total || 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const shown = Math.min(page, pages);

  // rows were deleted under the last page
  useEffect(() => { if (data && page > pages) setPage(pages); }, [data, page, pages]);

  const set = (key) => (v) => { setF((x) => ({ ...x, [key]: v })); setPage(1); };
  const sortBy = (key) => { setSort({ key, dir: sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' }); setPage(1); };

  const exportCsv = async () => {
    setExporting(true);
    try {
      const rows = [];
      let all = 0;
      do {
        const part = await ondcLogsApi.list({ ...params, limit: 500, offset: rows.length });
        all = part.total;
        if (!part.rows.length) break;
        rows.push(...part.rows);
      } while (rows.length < Math.min(all, EXPORT_MAX));
      const head = ['Timestamp', 'Seller', 'API action', 'Category', 'Transaction ID', 'Message ID', 'Buyer app', 'Direction', 'Status', 'Response ms', 'Error code', 'Error type', 'Error message'];
      const lines = rows.map((r) => [r.at, r.seller, r.action, r.category, r.transaction_id, r.message_id, r.bap_id, r.direction, r.status, r.response_ms, r.error_code, r.error_type, r.error_message]);
      saveFile('api-logs.csv', csvOf(head, lines), 'text/csv;charset=utf-8');
      notify({ type: 'success', title: 'CSV exported', text: rows.length < all ? `The first ${rows.length} of ${all} rows. Filter to export the rest.` : `${rows.length} row(s)` });
    } catch (err) {
      notify({ type: 'error', title: 'Export failed', text: ondcErrorMessage(err) });
    }
    setExporting(false);
  };

  return (
    <div className="ol">
      <div className="ol-ph"><h1>API logs</h1><p>All sellers · filter by seller, action, status, error type</p></div>
      <div className="ol-card">
        <div className="ol-bar">
          <div className="ol-search"><Search size={16} /><input className="ol-inp" type="search" placeholder="Search transaction / message ID, action…" aria-label="Search" value={typed} onChange={(e) => setTyped(e.target.value)} /></div>
          <Filter label="Action" value={f.action} options={o?.actions || []} onChange={set('action')} />
          <Filter label="Status" value={f.status} options={['Success', 'Failed']} onChange={set('status')} />
          <Filter label="Direction" value={f.direction} options={['Inbound', 'Outbound']} onChange={set('direction')} />
          <Filter label="Category" value={f.category} options={o?.categories || []} onChange={set('category')} />
          <Filter label="Date" value={f.date} options={DATES} onChange={set('date')} />
          <Filter label="Seller" value={f.seller} options={(o?.sellers || []).map((s) => [s.value, s.label])} onChange={set('seller')} />
          <Filter label="Error type" value={f.error} options={(o?.errors || []).map((s) => [s.value, s.label])} onChange={set('error')} />
          <button type="button" className="ol-btn sm ol-export" disabled={exporting || !total} onClick={exportCsv}><Download size={14} /> {exporting ? 'Exporting…' : 'Export CSV'}</button>
        </div>
        {query.isLoading && <p className="ol-empty">Loading…</p>}
        {query.isError && <div className="ol-alert bad ol-pad"><AlertCircle size={18} /><span>Could not load the logs: {ondcErrorMessage(query.error)}</span></div>}
        {data && !data.rows.length && <div className="ol-empty"><span><Search size={22} /></span><h4>No records found</h4><p>Try adjusting your search or filters.</p></div>}
        {data && data.rows.length > 0 && (
          <>
            <div className="ol-scroll">
              <table className="ol-tbl">
                <thead>
                  <tr>
                    {COLS.map(([k, label]) => <SortTh key={k} id={k} label={label} sort={sort} onSort={sortBy} right={k === 'response'} />)}
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>{data.rows.map((r) => <Row key={r.id} log={r} onView={setOpen} />)}</tbody>
              </table>
            </div>
            <ListPager page={shown} size={PAGE_SIZE} total={total} onPage={setPage} />
          </>
        )}
      </div>
      {open !== null && <MessageDrawer key={open} id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
