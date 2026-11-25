import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowLeftRight, CheckCircle2, Clock, Download, Eye, Search, Trash2 } from 'lucide-react';
import { notify } from '../host';
import { formatPaise, invalidateOndc, ondcErrorMessage, ondcTxnLogsApi, useOndcQuery } from '../api';
import { DATES, Drawer, Facts, Filter, ListPager, Pill, SortTh, clock, csvOf, day, saveFile, short, sinceOf, useListFont } from './OndcListKit';
import { MessageDrawer } from './OndcLogsTab';
import { ONDC_BASE } from './constants';

/*
 * Transaction logs: one row per transaction and how far it got, from search to track. The single
 * messages are on the API logs page; here they are a transaction's timeline.
 */
const PAGE_SIZE = 12;
const EXPORT_MAX = 5000;
const STAGES = [['search', 'Search'], ['select', 'Select'], ['init', 'Init'], ['confirm', 'Confirm'], ['status', 'Status'], ['track', 'Track']];
const RESULTS = [['confirmed', 'Confirmed'], ['open', 'Not converted'], ['errors', 'With errors']];
const STAGE_PILL = { yes: ['ok', 'Yes'], failed: ['bad', 'Failed'], no: ['neu', 'No'] };
const NONE = { search: '', stages: '', result: '', domain: '', seller: '', bap: '', date: '' };
/** The filters as the API takes them. */
const query = ({ date, ...rest }) => ({ ...rest, since: sinceOf(date) });

const Tile = ({ icon: Icon, tone, label, value, hint, active, onClick }) => (
  <button type="button" className={`ol-card ol-kpi${active ? ' on' : ''}`} aria-pressed={active} onClick={onClick}>
    <span className="ol-kpi-top"><span className={`ol-kpi-ic ${tone}`}><Icon size={18} /></span>{label}</span>
    <span className="ol-kpi-val">{value.toLocaleString('en-IN')}</span>
    <span className="ol-small">{hint}</span>
  </button>
);

const Stage = ({ value }) => { const [tone, label] = STAGE_PILL[value] || STAGE_PILL.no; return <Pill tone={tone}>{label}</Pill>; };

/** Several stages may be picked; a row must have reached all of them. */
const StageFilter = ({ value, onChange }) => {
  const picked = value ? value.split(',') : [];
  const toggle = (k) => onChange(STAGES.map(([s]) => s).filter((s) => (s === k ? !picked.includes(s) : picked.includes(s))).join(','));
  return (
    <div className="ol-chips" role="group" aria-label="Stage reached">
      <span className="ol-small">Reached:</span>
      {STAGES.map(([k, label]) => <button key={k} type="button" className={picked.includes(k) ? 'on' : ''} aria-pressed={picked.includes(k)} onClick={() => toggle(k)}>{label}</button>)}
    </div>
  );
};

const Event = ({ event, onOpen }) => (
  <li className={event.failed ? 'bad' : event.error_code ? 'cur' : 'done'}>
    <span className="oi-tl-d" />
    <div>
      <button type="button" className="ol-id ol-mono" onClick={() => onOpen(event.id)}>{event.direction === 'Inbound' ? '← ' : '→ '}{event.action}</button>
      <div className="ol-small">{[day(event.at), clock(event.at), event.ack, event.http_status && `HTTP ${event.http_status}`, event.response_ms !== null && `${event.response_ms} ms`].filter(Boolean).join(' · ')}</div>
      {event.error_type && <div className="ol-small ol-red">{event.error_type}{event.error_code && ` (${event.error_code})`}{event.error_message && `: ${event.error_message}`}</div>}
    </div>
  </li>
);

const TxnBody = ({ txn, onOpen }) => (
  <>
    <div className="ol-card-in"><h4>Transaction</h4>
      <Facts rows={[['Transaction ID', txn.id, true], ['Buyer app', txn.bap_id], ['Domain', txn.domain], ['City', txn.city], ['Started', `${day(txn.created_at)}, ${clock(txn.created_at)}`],
        ['Order', txn.order ? <Link className="ol-id" to={`${ONDC_BASE}/orders/${encodeURIComponent(txn.order.id)}`}>{txn.order.id}</Link> : 'No order'],
        ...(txn.order ? [['Order status', txn.order.state], ['Amount', formatPaise(txn.order.total_paise)]] : [])]} />
    </div>
    <div className="ol-card-in"><h4>Event timeline</h4>
      {txn.events.length ? <ol className="oi-tl">{txn.events.map((e) => <Event key={e.id} event={e} onOpen={onOpen} />)}</ol> : <p className="ol-muted">No messages are stored for this transaction.</p>}
    </div>
  </>
);

const TxnDrawer = ({ id, onClose }) => {
  const q = useOndcQuery(`txn-log:${id}`, () => ondcTxnLogsApi.get(id));
  const [message, setMessage] = useState(null);
  return (
    <>
      <Drawer label="Transaction details" title={`Transaction ${short(id)}`} onClose={onClose} footer={<button type="button" className="ol-btn" onClick={onClose}>Close</button>}>
        {q.isLoading && <p className="ol-muted">Loading…</p>}
        {q.isError && <div className="ol-alert bad"><AlertCircle size={18} /><span>{ondcErrorMessage(q.error)}</span></div>}
        {q.data && <TxnBody txn={q.data} onOpen={setMessage} />}
      </Drawer>
      {message !== null && <MessageDrawer key={message} id={message} onClose={() => setMessage(null)} />}
    </>
  );
};

const Row = ({ txn, picked, onPick, onView }) => (
  <tr>
    <td><input type="checkbox" className="ol-check" checked={picked} onChange={() => onPick(txn.id)} aria-label={`Select transaction ${txn.id}`} /></td>
    <td><span className="ol-mono" title={txn.id}>{short(txn.id)}</span>{txn.domain && <div className="ol-small">{txn.domain}</div>}</td>
    <td>{txn.seller || '—'}</td>
    <td><div className="ol-clip" title={txn.bap_id || undefined}>{txn.bap_id || '—'}</div></td>
    {STAGES.map(([k]) => <td key={k}><Stage value={txn.stages[k]} /></td>)}
    <td className="r nw">{txn.amount_paise === null ? '—' : formatPaise(txn.amount_paise)}</td>
    <td className="nw"><div>{day(txn.updated_at)}</div><div className="ol-small">{clock(txn.updated_at)}</div></td>
    <td><button type="button" className="ol-btn sm" onClick={() => onView(txn.id)}><Eye size={14} /> View</button></td>
  </tr>
);

/** A link with ?search= starts the page afresh, also when it is already open. */
export function OndcTransactionsPage() {
  const [params] = useSearchParams();
  const search = params.get('search') || '';
  return <Transactions key={search} initial={search} />;
}

function Transactions({ initial }) {
  useListFont();
  const [typed, setTyped] = useState(initial);
  const [f, setF] = useState({ ...NONE, search: initial });
  const [sort, setSort] = useState({ key: 'updated', dir: 'desc' });
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (typed === f.search) return undefined;
    const t = setTimeout(() => { setF((x) => ({ ...x, search: typed })); setPage(1); setPicked([]); }, 300);
    return () => clearTimeout(t);
  }, [typed, f.search]);

  const args = { ...query(f), sort: sort.key, dir: sort.dir };
  const q = useOndcQuery(`txn-logs:${JSON.stringify({ ...args, page })}`, () => ondcTxnLogsApi.list({ ...args, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }), { keepPrevious: true, refetchInterval: 60000 });
  const data = q.data;
  const o = data?.options;
  const total = data?.total || 0;
  const confirmed = data?.confirmed || 0;
  const rows = data?.rows || [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  useEffect(() => { if (data && page > pages) setPage(pages); }, [data, page, pages]);

  // what was picked under one filter must not be deleted under another
  const set = (key) => (v) => { setF((x) => ({ ...x, [key]: v })); setPage(1); setPicked([]); };
  const sortBy = (key) => { setSort({ key, dir: sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' }); setPage(1); };
  const toggle = (id) => setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const allHere = rows.length > 0 && rows.every((r) => picked.includes(r.id));
  const toggleAll = () => setPicked(allHere ? picked.filter((id) => !rows.some((r) => r.id === id)) : [...new Set([...picked, ...rows.map((r) => r.id)])]);
  const filtered = Object.values(f).some(Boolean);
  const pct = (n) => `${total ? Math.round((n / total) * 100) : 0}%`;

  const remove = async (body, n, what) => {
    if (!window.confirm(`Delete ${n} transaction(s)?\n\n${what}\nTheir messages go too. Transactions that became an order are kept. This cannot be undone.`)) return;
    setBusy(true);
    try {
      const r = await ondcTxnLogsApi.remove(body);
      notify({ type: 'success', title: `${r.deleted} transaction(s) deleted`, text: r.kept ? `${r.kept} kept: they have an order.` : `${r.deleted_messages} message(s) removed` });
      setPicked([]);
      invalidateOndc();
    } catch (err) {
      notify({ type: 'error', title: 'Delete failed', text: ondcErrorMessage(err) });
    }
    setBusy(false);
  };
  const removeMatching = () => (filtered
    ? remove({ filter: query(f) }, total, 'Everything the filters are showing, on every page.')
    : remove({ all: true }, total, 'ALL transactions: no filter is set.'));

  const exportCsv = async () => {
    setBusy(true);
    try {
      const out = [];
      let count = 0;
      do {
        const part = await ondcTxnLogsApi.list({ ...args, limit: 500, offset: out.length });
        count = part.total;
        if (!part.rows.length) break;
        out.push(...part.rows);
      } while (out.length < Math.min(count, EXPORT_MAX));
      saveFile('transaction-logs.csv', csvOf(['Transaction ID', 'Seller', 'Buyer app', 'Domain', ...STAGES.map(([, l]) => l), 'Order', 'Amount', 'Messages', 'Errors', 'Started', 'Updated'],
        out.map((r) => [r.id, r.seller, r.bap_id, r.domain, ...STAGES.map(([k]) => r.stages[k]), r.order_id, r.amount_paise === null ? '' : (r.amount_paise / 100).toFixed(2), r.messages, r.errors, r.created_at, r.updated_at])), 'text/csv;charset=utf-8');
      notify({ type: 'success', title: 'CSV exported', text: out.length < count ? `The first ${out.length} of ${count} rows. Filter to export the rest.` : `${out.length} row(s)` });
    } catch (err) {
      notify({ type: 'error', title: 'Export failed', text: ondcErrorMessage(err) });
    }
    setBusy(false);
  };

  const pair = (x) => [x.value, x.label];
  const errors = data?.with_errors || 0;
  return (
    <div className="ol">
      <div className="ol-ph"><h1>Transaction logs</h1><p>Every transaction from search to track, and how far it got</p></div>
      <div className="ol-kpis">
        <Tile icon={ArrowLeftRight} tone="" label="Transactions" value={total} hint={filtered ? 'matching the filters' : 'all'} active={!f.result} onClick={() => set('result')('')} />
        <Tile icon={CheckCircle2} tone="green" label="Confirmed" value={confirmed} hint={`${pct(confirmed)} converted`} active={f.result === 'confirmed'} onClick={() => set('result')('confirmed')} />
        <Tile icon={Clock} tone="gold" label="Not converted" value={total - confirmed} hint={pct(total - confirmed)} active={f.result === 'open'} onClick={() => set('result')('open')} />
        <Tile icon={AlertCircle} tone="red" label="With errors" value={errors} hint={pct(errors)} active={f.result === 'errors'} onClick={() => set('result')('errors')} />
      </div>
      <div className="ol-card">
        <div className="ol-bar">
          <div className="ol-search"><Search size={16} /><input className="ol-inp" type="search" placeholder="Search transaction, order, buyer app…" aria-label="Search" value={typed} onChange={(e) => setTyped(e.target.value)} /></div>
          <Filter label="Result" value={f.result} options={RESULTS} onChange={set('result')} />
          <Filter label="Domain" value={f.domain} options={o?.domains || []} onChange={set('domain')} />
          <Filter label="Seller" value={f.seller} options={(o?.sellers || []).map(pair)} onChange={set('seller')} />
          <Filter label="Buyer app" value={f.bap} options={o?.baps || []} onChange={set('bap')} />
          <Filter label="Date" value={f.date} options={DATES} onChange={set('date')} />
          <StageFilter value={f.stages} onChange={set('stages')} />
          <div className="ol-right">
            {filtered && <button type="button" className="ol-btn sm" onClick={() => { setTyped(''); setF(NONE); setPage(1); setPicked([]); }}>Clear filters</button>}
            <button type="button" className="ol-btn sm" disabled={busy || !total} onClick={exportCsv}><Download size={14} /> Export CSV</button>
            <button type="button" className="ol-btn sm danger" disabled={busy || !total || q.isFetching} onClick={removeMatching}><Trash2 size={14} /> {filtered ? `Delete ${total} matching` : `Delete all ${total}`}</button>
          </div>
        </div>
        {picked.length > 0 && (
          <div className="ol-bulk"><span>{picked.length} selected</span>
            <button type="button" className="ol-btn sm danger" disabled={busy} onClick={() => remove({ ids: picked }, picked.length, 'The selected transactions.')}><Trash2 size={14} /> Delete selected</button>
            <button type="button" className="ol-btn sm" onClick={() => setPicked([])}>Clear</button>
          </div>
        )}
        {q.isLoading && <p className="ol-empty">Loading…</p>}
        {q.isError && <div className="ol-alert bad ol-pad"><AlertCircle size={18} /><span>Could not load the transactions: {ondcErrorMessage(q.error)}</span></div>}
        {data && !rows.length && <div className="ol-empty"><span><Search size={22} /></span><h4>No records found</h4><p>Try adjusting your search or filters.</p></div>}
        {rows.length > 0 && (
          <>
            <div className="ol-scroll">
              <table className="ol-tbl">
                <thead>
                  <tr>
                    <th><input type="checkbox" className="ol-check" checked={allHere} onChange={toggleAll} aria-label="Select all on this page" /></th>
                    <SortTh id="transaction" label="Transaction ID" sort={sort} onSort={sortBy} />
                    <SortTh id="seller" label="Seller" sort={sort} onSort={sortBy} />
                    <SortTh id="buyer" label="Buyer app" sort={sort} onSort={sortBy} />
                    {STAGES.map(([k, label]) => <th key={k}>{label}</th>)}
                    <SortTh id="amount" label="Amount" sort={sort} onSort={sortBy} right />
                    <SortTh id="updated" label="Updated" sort={sort} onSort={sortBy} />
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>{rows.map((r) => <Row key={r.id} txn={r} picked={picked.includes(r.id)} onPick={toggle} onView={setOpen} />)}</tbody>
              </table>
            </div>
            <ListPager page={Math.min(page, pages)} size={PAGE_SIZE} total={total} onPage={setPage} />
          </>
        )}
      </div>
      {open !== null && <TxnDrawer key={open} id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
