import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ExternalLink, Package, Power, PowerOff } from 'lucide-react';
import { Card, EmptyState } from './ondcUi';
import { notify } from '../host';
import {
  ondcErrorMessage,
  useBulkToggleOndcProducts,
  useOndcCatalog,
  useToggleOndcProduct
} from '../api';
import { ErrorNote, Note, Spinner, Switch, Th, btn } from './ondcUi';

/*
 * What would actually go on the network, and what is holding items back.
 *
 * This reads the LIVE products rows — there is no separate ONDC catalogue copy, so price and stock
 * can never drift from the storefront. Items are held back locally rather than published and
 * rejected: a rejection takes a round trip, arrives as an opaque code and counts against quality.
 */
export function OndcCatalogTab() {
  const [filter, setFilter] = useState('all');
  const [selected, setSelected] = useState([]);
  const { data, isLoading, isError } = useOndcCatalog(filter);
  const toggle = useToggleOndcProduct();
  const bulkToggle = useBulkToggleOndcProducts();

  const items = data?.items || [];
  const allShown = items.map((i) => i.id);
  const allSelected = allShown.length > 0 && selected.length === allShown.length;

  const onFail = (err) => notify({ type: 'error', title: 'Could not update ONDC visibility', text: ondcErrorMessage(err) });
  const bulk = (enabled) => bulkToggle.mutate({ productIds: selected, enabled }, {
    onSuccess: (res) => {
      setSelected([]);
      notify({ title: enabled ? 'Offered on ONDC' : 'Withheld from ONDC', text: `${res?.updated ?? selected.length} product(s) updated.` });
    },
    onError: onFail
  });

  if (isError) return <ErrorNote>Could not load the catalogue.</ErrorNote>;

  const filters = [
    ['all', 'All', data?.total],
    ['publishable', 'Ready', data?.publishable],
    ['blocked', 'Needs attention', data?.blocked],
    ['disabled', 'Off ONDC', data?.disabled]
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex gap-1.5 flex-wrap">
          {filters.map(([id, label, count]) => (
            <button key={id} type="button" onClick={() => { setFilter(id); setSelected([]); }} className={btn.chip(filter === id)}>
              {label}
              {count !== undefined && <span className={`text-[10px] px-1.5 rounded-md tabular-nums ${filter === id ? 'bg-white/15' : 'bg-[#F4EEE4]'}`}>{count}</span>}
            </button>
          ))}
        </div>
        <p className="text-xs text-[#6B5440]/70">
          Published products only. Fix blocked items in <Link to="/admin/products" className="text-[#C20018] font-semibold hover:underline">Products</Link>.
        </p>
      </div>

      {selected.length > 0 && (
        <div className="flex items-center gap-2 bg-[#352414] text-white rounded-xl px-4 py-2.5 text-xs flex-wrap">
          <span className="font-semibold mr-1">{selected.length} selected</span>
          <button type="button" onClick={() => bulk(true)} disabled={bulkToggle.isPending}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold disabled:opacity-50">
            <Power size={13} /> Offer on ONDC
          </button>
          <button type="button" onClick={() => bulk(false)} disabled={bulkToggle.isPending}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-white/15 hover:bg-white/25 font-semibold disabled:opacity-50">
            <PowerOff size={13} /> Withhold
          </button>
          <button type="button" onClick={() => setSelected([])} className="ml-auto underline">Clear</button>
        </div>
      )}

      <p className="text-[11px] text-[#6B5440]/60">Withholding a product affects the ONDC network only — it stays live on the website.</p>

      {data?.placeholder_note && (
        <Note tone={data.placeholders_active ? 'warn' : 'info'} icon={AlertTriangle}>{data.placeholder_note}</Note>
      )}

      {isLoading && <Spinner />}

      {data && items.length === 0 && (
        <Card>
          <EmptyState icon={Package} title="Nothing here"
            text={filter === 'blocked' ? 'No blocked items — every published product passes the ONDC field checks.' : 'No products match this filter.'} />
        </Card>
      )}

      {items.length > 0 && (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto admin-scroll">
            <table className="o-tbl w-full text-sm min-w-[780px]">
              <thead>
                <tr className="bg-[#FBF8F2]/70 border-b border-[#5A4430]/10">
                  <th className="px-3 py-2.5 w-10">
                    <input type="checkbox" checked={allSelected} onChange={(e) => setSelected(e.target.checked ? allShown : [])}
                      aria-label="Select all shown" className="accent-[#C20018] cursor-pointer" />
                  </th>
                  {['Product', 'SKU', 'Category', 'Price', 'Stock', 'ONDC', 'Status'].map((h) => <Th key={h}>{h}</Th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#5A4430]/10">
                {items.map((item) => {
                  const placeholders = item.placeholders || [];
                  const issues = item.issues || [];
                  return (
                    <tr key={item.id} className={`align-top ${item.ondc_enabled ? '' : 'bg-[#FBF8F2]/50'}`}>
                      <td className="px-3 py-3">
                        <input type="checkbox" checked={selected.includes(item.id)} aria-label={`Select ${item.name}`} className="accent-[#C20018] cursor-pointer"
                          onChange={(e) => setSelected((prev) => (e.target.checked ? [...prev, item.id] : prev.filter((x) => x !== item.id)))} />
                      </td>
                      <td className="px-4 py-3">
                        <Link to={`/admin/products/edit/${item.id}`} className="font-semibold text-[#352414] hover:text-[#C20018] inline-flex items-center gap-1">
                          {item.name} <ExternalLink size={11} className="opacity-50" />
                        </Link>
                        {item.publishable && placeholders.length > 0 && (
                          <p className="text-[11px] text-amber-800 mt-1">Using defaults for: {placeholders.join(', ')}</p>
                        )}
                        {!item.publishable && (
                          <ul className="mt-1.5 space-y-0.5">
                            {issues.map((iss) => <li key={iss} className="text-[11px] text-amber-800 flex items-start gap-1"><span aria-hidden="true">•</span>{iss}</li>)}
                          </ul>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#6B5440] font-mono">{item.sku ?? '—'}</td>
                      <td className="px-4 py-3 text-xs text-[#6B5440]">{item.category_id ?? '—'}</td>
                      <td className="px-4 py-3 text-xs text-[#352414] tabular-nums">{item.price_paise != null ? `₹${item.price_paise}` : '—'}</td>
                      <td className="px-4 py-3 text-xs text-[#352414] tabular-nums">{item.stock ?? '—'}</td>
                      <td className="px-4 py-3">
                        <Switch on={item.ondc_enabled} disabled={toggle.isPending}
                          onClick={() => toggle.mutate({ productId: item.id, enabled: !item.ondc_enabled }, { onError: onFail })}
                          title={item.ondc_enabled ? 'Offered on ONDC — click to withhold (stays live on the website)' : 'Withheld from ONDC — click to offer'} />
                      </td>
                      <td className="px-4 py-3">
                        {!item.ondc_enabled ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#6B5440] bg-[#5A4430]/5 ring-1 ring-inset ring-[#5A4430]/15 rounded-full px-2 py-0.5"><PowerOff size={11} /> Off ONDC</span>
                        ) : item.publishable ? (
                          placeholders.length > 0 ? (
                            // Ready only because defaults are standing in — say so.
                            <span title={`Placeholder values: ${placeholders.join(', ')}`} className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800 bg-amber-50 ring-1 ring-inset ring-amber-200 rounded-full px-2 py-0.5">
                              <CheckCircle2 size={11} /> Ready · {placeholders.length} placeholder{placeholders.length === 1 ? '' : 's'}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800 bg-emerald-50 ring-1 ring-inset ring-emerald-200 rounded-full px-2 py-0.5"><CheckCircle2 size={11} /> Ready</span>
                          )
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800 bg-amber-50 ring-1 ring-inset ring-amber-200 rounded-full px-2 py-0.5">
                            <AlertTriangle size={11} /> {issues.length} issue{issues.length === 1 ? '' : 's'}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
