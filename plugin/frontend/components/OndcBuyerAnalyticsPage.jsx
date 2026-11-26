import React, { useState } from 'react';
import { AlertCircle, BarChart3, Download, Eye, IndianRupee, ShoppingCart, Store, TrendingUp } from 'lucide-react';
import { formatPaise, ondcBuyerAnalyticsApi, ondcErrorMessage, useOndcQuery } from '../api';
import { Drawer, Facts, Filter, Pill, SortTh, clock, csvOf, day, saveFile, useListFont } from './OndcListKit';

/*
 * Buyer app analytics: which buyer apps bring business, how far their shoppers get (search → cart → checkout → order),
 * what they buy and leave in the cart, where they come from, and how reliably this node answers them.
 * Read-only (backend/buyerAnalytics.js). The Workbench's test buyer is left out unless asked for.
 */
const PERIODS = [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months'], ['0', 'All time']];
const n = (v) => Number(v || 0).toLocaleString('en-IN');
const pctText = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const ms = (v) => (v === null || v === undefined ? '—' : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`);

const Tile = ({ icon: Icon, tone, label, value, hint }) => (
  <div className="ol-card ol-kpi">
    <span className="ol-kpi-top"><span className={`ol-kpi-ic ${tone}`}><Icon size={18} /></span>{label}</span>
    <span className="ol-kpi-val">{value}</span>
    <span className="ol-small">{hint}</span>
  </div>
);

/** Share of the largest value, as a thin bar (one series, one hue). */
const Share = ({ value, of }) => <span className="us-bar" aria-hidden="true"><i style={{ width: `${of ? Math.max(2, (value / of) * 100) : 0}%` }} /></span>;

/** Search → cart → checkout → order, each step with its share of the step before. */
const Funnel = ({ steps }) => {
  const top = Math.max(1, ...steps.map((s) => s.transactions));
  return (
    <ol className="ba-funnel">
      {steps.map((s, i) => {
        const prev = i ? steps[i - 1].transactions : null;
        const kept = prev && s.transactions <= prev ? Math.round((s.transactions / prev) * 100) : null;
        return (
          <li key={s.step}>
            <span className="ba-fl">{s.label}</span>
            <span className="ba-ft" title={`${s.label}: ${n(s.transactions)} transaction(s)`}><i style={{ width: `${Math.max(1.5, (s.transactions / top) * 100)}%` }} /></span>
            <span className="ba-fv"><b>{n(s.transactions)}</b>{kept !== null && <small>{kept}% of the step before</small>}</span>
          </li>
        );
      })}
    </ol>
  );
};

/** Orders per day: one bar a day, baseline at zero, the value on hover. */
const OrdersPerDay = ({ days }) => {
  const top = Math.max(0, ...days.map((d) => d.orders));
  if (!top) return <p className="ol-muted">No orders in this period.</p>;
  return (
    <figure className="ba-chart" aria-label="Orders per day">
      <div className="ba-yt"><span>{n(top)}</span><span>0</span></div>
      <div className="ba-bars" role="list">
        {days.map((d) => {
          const tip = `${day(`${d.day}T00:00:00Z`)}: ${n(d.orders)} order(s), ${formatPaise(d.sales_paise)}`;
          return <span key={d.day} role="listitem" className="ba-b" tabIndex={0} aria-label={tip} data-tip={tip}><i style={{ height: `${d.orders ? Math.max(3, (d.orders / top) * 100) : 0}%` }} /></span>;
        })}
      </div>
      <figcaption className="ba-xt"><span>{day(`${days[0].day}T00:00:00Z`)}</span><span>{day(`${days[days.length - 1].day}T00:00:00Z`)}</span></figcaption>
    </figure>
  );
};

const Block = ({ title, children }) => <section className="ba-sec"><h4>{title}</h4>{children}</section>;

const AppDrawer = ({ bapId, scope, onClose }) => {
  const q = useOndcQuery(`buyer-analytics:${bapId}:${JSON.stringify(scope)}`, () => ondcBuyerAnalyticsApi.detail(bapId, scope));
  const d = q.data;
  const a = d?.app;
  return (
    <Drawer label="Buyer app analytics" title={bapId} sub={d ? (d.period.days ? `Last ${d.period.days} day(s)` : 'All time') : null} onClose={onClose}
      footer={<button type="button" className="ol-btn" onClick={onClose}>Close</button>}>
      {q.isLoading && <p className="ol-muted">Loading…</p>}
      {q.isError && <div className="ol-alert bad"><AlertCircle size={18} /><span>{ondcErrorMessage(q.error)}</span></div>}
      {d && d.empty && <p className="ol-muted">This buyer app sent nothing in this period.</p>}
      {a && (
        <>
          <Facts rows={[
            ['Orders', `${n(a.orders)} (${n(a.completed)} completed, ${n(a.cancelled)} cancelled)`],
            ['Sales', `${formatPaise(a.sales_paise)} (cancelled orders left out)`],
            ['Average order', a.average_paise === null ? '—' : formatPaise(a.average_paise)],
            ['Carts that became orders', pctText(a.conversion)],
            ['Transactions', n(a.transactions)],
            ['Messages that failed', `${pctText(a.error_rate)} of ${n(a.messages)}`],
            ['Average answer time', ms(a.response_ms)],
            ['Last seen', a.last_at ? `${day(a.last_at)}, ${clock(a.last_at)}` : '—'],
          ]} />
          <Block title="From search to order"><Funnel steps={d.funnel} /></Block>
          <Block title="Orders per day"><OrdersPerDay days={d.days} /></Block>
          <Block title="Products ordered">
            {d.products.length ? (
              <div className="ol-scroll"><table className="ol-tbl ba-mini"><thead><tr><th>Product</th><th className="r">Qty</th><th className="r">Orders</th><th className="r">Sales</th></tr></thead>
                <tbody>{d.products.map((p) => <tr key={p.id}><td><div className="ol-clip" title={p.id}>{p.title}</div></td><td className="r">{n(p.qty)}</td><td className="r">{n(p.orders)}</td><td className="r nw">{formatPaise(p.sales_paise)}</td></tr>)}</tbody></table></div>
            ) : <p className="ol-muted">None yet.</p>}
          </Block>
          <Block title="Left in the cart (never ordered)">
            {d.left_in_cart.length ? (
              <div className="ol-scroll"><table className="ol-tbl ba-mini"><thead><tr><th>Product</th><th className="r">Carts</th></tr></thead>
                <tbody>{d.left_in_cart.map((p) => <tr key={p.id}><td><div className="ol-clip" title={p.id}>{p.title}</div></td><td className="r">{n(p.carts)}</td></tr>)}</tbody></table></div>
            ) : <p className="ol-muted">Nothing: every cart became an order.</p>}
            {d.payloads_capped && <p className="ol-small">Counted from the latest {n(d.payloads_read)} carts.</p>}
          </Block>
          <Block title="Cities">
            {d.cities.map((c) => <div key={c.city} className="ba-row"><span>{c.city}</span><b>{n(c.transactions)}</b><Share value={c.transactions} of={d.cities[0].transactions} /></div>)}
          </Block>
          {d.cancellations.length > 0 && (
            <Block title="Why orders were cancelled">
              {d.cancellations.map((c) => <div key={c.reason} className="ba-row"><span>{c.reason}</span><b>{n(c.orders)}</b><Share value={c.orders} of={d.cancellations[0].orders} /></div>)}
            </Block>
          )}
          {d.errors.length > 0 && (
            <Block title="Errors">
              {d.errors.map((e) => <div key={`${e.type}${e.code}`} className="ba-row"><span>{e.type}{e.code ? ` (${e.code})` : ''}</span><b>{n(e.messages)}</b><Share value={e.messages} of={d.errors[0].messages} /></div>)}
            </Block>
          )}
        </>
      )}
    </Drawer>
  );
};

const COLS = {
  app: (r) => r.bap_id, search: (r) => r.steps.search, cart: (r) => r.steps.select, init: (r) => r.steps.init, orders: (r) => r.orders,
  conversion: (r) => r.conversion ?? -1, sales: (r) => r.sales_paise, average: (r) => r.average_paise ?? -1, cancel: (r) => r.cancel_rate ?? -1,
  errors: (r) => r.error_rate ?? -1, speed: (r) => r.response_ms ?? Infinity, seen: (r) => r.last_at || '',
};

export function OndcBuyerAnalyticsPage() {
  useListFont();
  const [f, setF] = useState({ days: '30', domain: '', city: '', tests: '' });
  const [sort, setSort] = useState({ key: 'sales', dir: 'desc' });
  const [open, setOpen] = useState(null);
  const set = (k) => (v) => setF((x) => ({ ...x, [k]: v }));
  const q = useOndcQuery(`buyer-analytics:${JSON.stringify(f)}`, () => ondcBuyerAnalyticsApi.list(f), { keepPrevious: true, refetchInterval: 60000 });
  const data = q.data;
  const t = data?.totals;
  const by = COLS[sort.key];
  const rows = [...(data?.rows || [])].sort((a, b) => {
    const x = by(a); const y = by(b);
    const c = typeof x === 'string' ? x.localeCompare(y) : x - y;
    return sort.dir === 'asc' ? c : -c;
  });
  const sortBy = (key) => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }));
  const scope = { days: f.days, domain: f.domain, city: f.city };
  const period = PERIODS.find(([k]) => k === f.days)?.[1] || '';

  const exportCsv = () => {
    const head = ['Buyer app', 'Searches', 'Carts', 'Checkouts', 'Orders', 'Cancelled', 'Carts to orders %', 'Sales (INR)', 'Average order (INR)', 'Failed messages %', 'Average answer (ms)', 'Last seen'];
    const body = rows.map((r) => [r.bap_id, r.steps.search, r.steps.select, r.steps.init, r.orders, r.cancelled, r.conversion ?? '', (r.sales_paise / 100).toFixed(2), r.average_paise === null ? '' : (r.average_paise / 100).toFixed(2), r.error_rate ?? '', r.response_ms ?? '', r.last_at || '']);
    saveFile(`ondc-buyer-apps-${new Date().toISOString().slice(0, 10)}.csv`, csvOf(head, body), 'text/csv');
  };

  return (
    <div className="ol">
      <div className="ol-ph"><h1>Buyer app analytics</h1><p>Which buyer apps bring business, and how far their shoppers get</p></div>
      <div className="ol-kpis">
        <Tile icon={Store} tone="" label="Buyer apps" value={n(t?.apps)} hint={period} />
        <Tile icon={ShoppingCart} tone="blue" label="Carts" value={n(t?.carts)} hint={`${n(t?.searches)} searches`} />
        <Tile icon={TrendingUp} tone="green" label="Orders" value={n(t?.orders)} hint={`${pctText(t?.conversion)} of carts · ${n(t?.cancelled)} cancelled`} />
        <Tile icon={IndianRupee} tone="gold" label="Sales" value={t ? formatPaise(t.sales_paise) : '—'} hint="cancelled orders left out" />
      </div>
      <div className="ol-card">
        <div className="ol-bar">
          <select className="ol-inp ol-sel" aria-label="Period" value={f.days} onChange={(e) => set('days')(e.target.value)}>
            {PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <Filter label="Domain" value={f.domain} options={data?.options.domains || []} onChange={set('domain')} />
          <Filter label="City" value={f.city} options={data?.options.cities || []} onChange={set('city')} />
          <label className="ol-small ba-check"><input type="checkbox" className="ol-check" checked={f.tests === '1'} onChange={(e) => set('tests')(e.target.checked ? '1' : '')} /> Include Workbench tests</label>
          <div className="ol-right">
            <button type="button" className="ol-btn sm" disabled={!rows.length} onClick={exportCsv}><Download size={14} /> Export CSV</button>
          </div>
        </div>
        {q.isLoading && <p className="ol-empty">Loading…</p>}
        {q.isError && <div className="ol-alert bad ol-pad"><AlertCircle size={18} /><span>Could not load the analytics: {ondcErrorMessage(q.error)}</span></div>}
        {data && !rows.length && (
          <div className="ol-empty"><span><BarChart3 size={22} /></span><h4>No buyer app activity in this period</h4>
            <p>{f.tests ? 'Try a longer period.' : 'Real buyer apps appear here once they call this node. Tick “Include Workbench tests” to see test traffic.'}</p></div>
        )}
        {rows.length > 0 && (
          <div className="ol-scroll">
            <table className="ol-tbl">
              <thead>
                <tr>
                  <SortTh id="app" label="Buyer app" sort={sort} onSort={sortBy} />
                  <SortTh id="search" label="Searches" sort={sort} onSort={sortBy} right />
                  <SortTh id="cart" label="Carts" sort={sort} onSort={sortBy} right />
                  <SortTh id="init" label="Checkouts" sort={sort} onSort={sortBy} right />
                  <SortTh id="orders" label="Orders" sort={sort} onSort={sortBy} right />
                  <SortTh id="conversion" label="Carts → orders" sort={sort} onSort={sortBy} right />
                  <SortTh id="sales" label="Sales" sort={sort} onSort={sortBy} right />
                  <SortTh id="average" label="Avg order" sort={sort} onSort={sortBy} right />
                  <SortTh id="cancel" label="Cancelled" sort={sort} onSort={sortBy} right />
                  <SortTh id="errors" label="Failed" sort={sort} onSort={sortBy} right />
                  <SortTh id="speed" label="Answer time" sort={sort} onSort={sortBy} right />
                  <SortTh id="seen" label="Last seen" sort={sort} onSort={sortBy} />
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.bap_id}>
                    <td><div className="ol-clip" title={r.bap_id}>{r.bap_id}</div>{(r.test || r.blocked) && <div>{r.test && <Pill>Workbench test</Pill>}{r.blocked && <Pill tone="bad">Blocked</Pill>}</div>}</td>
                    <td className="r">{n(r.steps.search)}</td>
                    <td className="r">{n(r.steps.select)}</td>
                    <td className="r">{n(r.steps.init)}</td>
                    <td className="r"><b>{n(r.orders)}</b></td>
                    <td className="r">{pctText(r.conversion)}</td>
                    <td className="r nw"><b>{formatPaise(r.sales_paise)}</b></td>
                    <td className="r nw">{r.average_paise === null ? '—' : formatPaise(r.average_paise)}</td>
                    <td className="r">{n(r.cancelled)}{r.cancel_rate !== null && <div className="ol-small">{r.cancel_rate}%</div>}</td>
                    <td className="r">{pctText(r.error_rate)}</td>
                    <td className="r nw">{ms(r.response_ms)}</td>
                    <td className="nw">{r.last_at ? <><div>{day(r.last_at)}</div><div className="ol-small">{clock(r.last_at)}</div></> : '—'}</td>
                    <td><button type="button" className="ol-btn sm" onClick={() => setOpen(r.bap_id)}><Eye size={14} /> View</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {data && data.days.some((d) => d.orders) && (
        <div className="ol-card ol-pad ba-gap">
          <h4 className="ba-h">Orders per day, all buyer apps</h4>
          <OrdersPerDay days={data.days} />
        </div>
      )}
      {open !== null && <AppDrawer key={open} bapId={open} scope={scope} onClose={() => setOpen(null)} />}
    </div>
  );
}

export default OndcBuyerAnalyticsPage;
