import React, { useEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';

/** Shared pieces of the console's list pages (API logs, Transaction logs, IGM): the .ol look in ondc.css. */
const FONT = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap';

export function useListFont() {
  useEffect(() => {
    if (document.querySelector(`link[href="${FONT}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = FONT;
    document.head.appendChild(link);
  }, []);
}

const valid = (iso) => Boolean(iso) && !Number.isNaN(Date.parse(iso));
export const day = (iso) => (valid(iso) ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : iso || '—');
export const clock = (iso) => (valid(iso) ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase() : '');

/** A cell a spreadsheet must not run as a formula. */
const csvCell = (v) => { const s = String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };
export const csvOf = (head, rows) => `﻿${[head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
export const saveFile = (name, text, type) => {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/** tone: ok | info | bad | warn | neu */
export const Pill = ({ children, tone = 'neu', title }) => <span className={`ol-badge ${tone}`} title={title}>{children}</span>;

/** options: plain values, or [value, label] pairs. */
export const Filter = ({ label, value, options, onChange }) => (
  <select className="ol-inp ol-sel" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
    <option value="">{label}: All</option>
    {options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, o]; return <option key={v} value={v}>{l}</option>; })}
  </select>
);

/** One sortable heading. */
export const SortTh = ({ id, label, sort, onSort, right }) => (
  <th className={`${sort.key === id ? 'sorted' : ''}${right ? ' r' : ''}`} aria-sort={sort.key === id ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
    <button type="button" onClick={() => onSort(id)}>{label}<i aria-hidden="true">{sort.key === id ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</i></button>
  </th>
);

/** Pages count from 1. */
export const ListPager = ({ page, size, total, onPage }) => {
  const pages = Math.max(1, Math.ceil(total / size));
  const near = [];
  for (let p = Math.max(1, page - 2); p <= Math.min(pages, page + 2); p += 1) near.push(p);
  return (
    <div className="ol-foot">
      <span>Showing <b>{((page - 1) * size + 1).toLocaleString('en-IN')}–{Math.min(total, page * size).toLocaleString('en-IN')}</b> of <b>{total.toLocaleString('en-IN')}</b></span>
      <div className="ol-pager">
        <button type="button" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page"><ChevronLeft size={14} /></button>
        {near[0] > 1 && <button type="button" onClick={() => onPage(1)}>1</button>}
        {near[0] > 2 && <span>…</span>}
        {near.map((p) => <button key={p} type="button" className={p === page ? 'on' : ''} aria-current={p === page ? 'page' : undefined} onClick={() => onPage(p)}>{p}</button>)}
        {near[near.length - 1] < pages - 1 && <span>…</span>}
        {near[near.length - 1] < pages && <button type="button" onClick={() => onPage(pages)}>{pages}</button>}
        <button type="button" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page"><ChevronRight size={14} /></button>
      </div>
    </div>
  );
};

export const DATES = [['today', 'Today'], ['2', 'Last 48 h'], ['3', 'Last 72 h'], ['7', 'Last 7 days'], ['30', 'Last 30 days']];
export const short = (id) => (id && id.length > 13 ? `${id.slice(0, 13)}…` : id || '—');
export const sinceOf = (v) => {
  if (!v) return undefined;
  if (v === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); }
  // to the hour, so the same view is not a new request on every render
  return new Date((Math.floor(Date.now() / 3600000) - Number(v) * 24) * 3600000).toISOString();
};

export const Facts = ({ rows }) => <dl className="ol-dl">{rows.map(([k, v, mono]) => <React.Fragment key={k}><dt>{k}</dt><dd className={mono ? 'ol-mono' : undefined}>{v ?? '—'}</dd></React.Fragment>)}</dl>;

/** JSON with keys, strings and numbers coloured; built from text nodes, never from HTML. */
export const JsonView = ({ value }) => {
  const text = JSON.stringify(value, null, 2) || 'null';
  if (text.length > 100000) return <pre className="ol-json">{text}</pre>;
  const out = [];
  let at = 0;
  for (const m of text.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?|-?\b\d+(?:\.\d+)?\b/g)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    const kind = m[1] ? (m[2] ? 'k' : 's') : 'n';
    out.push(<span key={m.index} className={kind}>{m[1] || m[0]}</span>);
    if (m[2]) out.push(m[2]);
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return <pre className="ol-json">{out}</pre>;
};

/** A panel from the right. Escape and a click beside it close it; Tab stays inside. */
export const Drawer = ({ label, title, sub, children, footer, onClose }) => {
  const closeRef = useRef(null);
  const boxRef = useRef(null);
  useEffect(() => {
    const before = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => { document.body.style.overflow = overflow; before?.focus?.(); };
  }, []);
  const onKey = (e) => {
    if (e.key === 'Escape') { onClose(); return; }
    if (e.key !== 'Tab') return;
    const all = [...boxRef.current.querySelectorAll('button:not(:disabled), a[href]')];
    const [first, last] = [all[0], all[all.length - 1]];
    if (document.activeElement === (e.shiftKey ? first : last)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  };
  return (
    <div className="ol-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="ol-drawer" role="dialog" aria-modal="true" aria-label={label} ref={boxRef} onKeyDown={onKey}>
        <div className="ol-drawer-h">
          <div><h3>{title}</h3>{sub && <div className="ol-drawer-sub">{sub}</div>}</div>
          <button type="button" className="ol-btn ic" ref={closeRef} onClick={onClose} aria-label="Close panel"><X size={16} /></button>
        </div>
        <div className="ol-drawer-b">{children}</div>
        <div className="ol-drawer-f">{footer}</div>
      </aside>
    </div>
  );
};
