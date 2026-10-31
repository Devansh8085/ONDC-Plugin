import React, { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowDownUp, ChevronRight, Inbox, RefreshCw, Search, ShieldCheck, Timer, X } from 'lucide-react';
import { Card } from './ondcUi';
import { ondcAdminApi, useOndcIssues, useOndcQuery } from '../api';
import { IssueStatusBadge, SlaChip, SlaRing } from './OndcIssueBits';
import { STATUS_LABEL, formatWhen, initials, isSettled, slaOf, timeAgo, turnOf, useNow, windowUsed } from './igm';
import { cn, btn } from './ondcUi';
import { ONDC_BASE } from './constants';

/*
 * The complaint queue, ordered as ONDC scores us: what is still open and closest to its deadline
 * matters more than what arrived most recently. Filters live in the URL, so opening an issue and
 * coming back lands on the same view, and a filtered queue can be shared as a link.
 */
const BUCKETS = ['active', 'overdue', 'settled', 'all'];
const SORTS = [
  { value: 'newest', label: 'Newest first' },
  { value: 'deadline', label: 'Deadline first' },
  { value: 'oldest', label: 'Oldest first' }
];

/** Buyer replies arrive by callback; poll so the queue is not stale on a wall screen. */
const REFRESH_MS = 60000;

const raisedAt = (issue) => {
  const t = Date.parse(issue.created_at);
  return Number.isNaN(t) ? 0 : t;
};

/** The "Live" refresh pill — the console puts it in the page title bar. */
export function IssuesLiveButton({ query, now }) {
  const { refetch, isFetching, dataUpdatedAt } = query;
  return (
    <button type="button" onClick={() => refetch()} disabled={isFetching}
      title={dataUpdatedAt ? `Updated ${timeAgo(new Date(dataUpdatedAt).toISOString(), now)} · refreshes every minute` : undefined}
      className={btn.secondary}>
      <span className="relative flex h-2 w-2">
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
        <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
      </span>
      Live
      <RefreshCw size={13} className={isFetching ? 'animate-spin' : ''} />
    </button>
  );
}

export function useIssuesQueue() {
  return useOndcIssues(REFRESH_MS);
}

export function OndcIssuesTable({ query: external }) {
  const own = useOndcQuery('issues', ondcAdminApi.issues, { enabled: !external, refetchInterval: REFRESH_MS });
  const query = external || own;
  const { data, isLoading, isError, refetch } = query;
  const now = useNow();
  const [params, setParams] = useSearchParams();

  const bucket = BUCKETS.includes(params.get('view')) ? params.get('view') : 'active';
  const sort = SORTS.some((s) => s.value === params.get('sort')) ? params.get('sort') : 'newest';
  const status = params.get('status') ?? '';
  const category = params.get('category') ?? '';
  const q = params.get('q') ?? '';

  /** Change one filter; drop it from the URL when it is back to its default. */
  const setParam = (key, value, fallback = '') => {
    const next = new URLSearchParams(params);
    if (!value || value === fallback) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  };

  const all = useMemo(() => (Array.isArray(data) ? data : []), [data]);

  const counts = useMemo(() => {
    let active = 0; let overdue = 0; let soon = 0; let settled = 0;
    const byStatus = {};
    all.forEach((issue) => {
      byStatus[issue.status] = (byStatus[issue.status] ?? 0) + 1;
      if (isSettled(issue.status)) { settled += 1; return; }
      active += 1;
      const kind = slaOf(issue, now).kind;
      if (kind === 'overdue') overdue += 1;
      if (kind === 'soon') soon += 1;
    });
    return { all: all.length, active, overdue, soon, settled, byStatus };
  }, [all, now]);

  const categories = useMemo(() => [...new Set(all.map((i) => i.category).filter(Boolean))].sort(), [all]);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const rows = all.filter((issue) => {
      if (bucket === 'active' && isSettled(issue.status)) return false;
      if (bucket === 'settled' && !isSettled(issue.status)) return false;
      if (bucket === 'overdue' && slaOf(issue, now).kind !== 'overdue') return false;
      if (status && issue.status !== status) return false;
      if (category && issue.category !== category) return false;
      if (!needle) return true;
      return [issue.issue_id, issue.order_id, issue.short_desc, issue.complainant_name, issue.category, issue.sub_category, issue.bap_id]
        .some((v) => v && String(v).toLowerCase().includes(needle));
    });
    return rows.sort((a, b) => {
      // Real times, not strings: buyer apps send "…Z" and "…+00:00" alike.
      if (sort === 'newest') return raisedAt(b) - raisedAt(a);
      if (sort === 'oldest') return raisedAt(a) - raisedAt(b);
      if (isSettled(a.status) !== isSettled(b.status)) return isSettled(a.status) ? 1 : -1;
      return (a.expected_response_at ?? '').localeCompare(b.expected_response_at ?? '');
    });
  }, [all, bucket, status, category, q, sort, now]);

  const filtered = !!(status || category || q);
  const resolvedPct = counts.all ? Math.round((counts.settled / counts.all) * 100) : 0;

  if (isError) {
    return (
      <div className="flex items-start gap-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-2xl px-4 py-3 text-xs">
        <AlertTriangle size={15} className="flex-shrink-0 mt-px" />
        <div className="flex-1">
          <p className="font-bold">Could not load the issues.</p>
          <p className="mt-0.5">The ONDC service may be unreachable.</p>
        </div>
        <button type="button" onClick={() => refetch()} className="font-bold underline">Try again</button>
      </div>
    );
  }
  if (isLoading) return <QueueSkeleton />;

  return (
    <div className="space-y-5">
      {/* Headline numbers. Each tile is also a filter. */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatTile label="Needs a reply" value={counts.active} hint={counts.soon ? `${counts.soon} due within 6h` : 'open or in progress'}
          icon={Inbox} tone="amber" active={bucket === 'active'} onClick={() => setParam('view', 'active', 'active')} />
        <StatTile label="Overdue" value={counts.overdue} hint={counts.overdue ? 'past the deadline' : 'nothing late'}
          icon={Timer} tone={counts.overdue ? 'red' : 'gray'} alarm={counts.overdue > 0} active={bucket === 'overdue'} onClick={() => setParam('view', 'overdue', 'active')} />
        <StatTile label="Resolved" value={counts.settled} hint={`${resolvedPct}% of all issues`}
          icon={ShieldCheck} tone="emerald" meter={resolvedPct} active={bucket === 'settled'} onClick={() => setParam('view', 'settled', 'active')} />
        <StatTile label="All issues" value={counts.all} hint="raised on the network"
          icon={AlertTriangle} tone="gray" active={bucket === 'all'} onClick={() => setParam('view', 'all', 'active')} />
      </div>

      {/* Toolbar: status pills, search, category, sort */}
      <Card className="p-3 space-y-3">
        <div className="flex items-center gap-1 overflow-x-auto admin-scroll rounded-xl bg-[#FBF8F2] p-1" role="tablist" aria-label="Filter by status">
          <StatusTab label="Any status" count={counts.all} active={!status} onClick={() => setParam('status', '')} />
          {Object.keys(STATUS_LABEL).map((s) => (
            <StatusTab key={s} label={STATUS_LABEL[s]} count={counts.byStatus[s] ?? 0} active={status === s}
              onClick={() => setParam('status', status === s ? '' : s)} />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search size={15} className="text-[#6B5440]/50 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input value={q} onChange={(e) => setParam('q', e.target.value)} placeholder="Search issue, order, buyer or description…" aria-label="Search issues"
              className="w-full h-10 pl-9 pr-9 rounded-xl border border-[#5A4430]/15 bg-white text-sm text-[#352414] placeholder:text-[#6B5440]/40 focus:outline-none focus:border-[#C20018] focus:ring-4 focus:ring-[#C20018]/10 transition" />
            {q && (
              <button type="button" onClick={() => setParam('q', '')} aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-[#6B5440]/50 hover:text-[#352414]">
                <X size={14} />
              </button>
            )}
          </div>
          {categories.length > 1 && (
            <select value={category} onChange={(e) => setParam('category', e.target.value)} aria-label="Filter by category"
              className="h-10 px-3 rounded-xl border border-[#5A4430]/15 bg-white text-xs font-semibold text-[#352414]">
              <option value="">All categories</option>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          <label className="relative">
            <span className="sr-only">Sort</span>
            <ArrowDownUp size={13} className="text-[#6B5440]/50 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <select value={sort} onChange={(e) => setParam('sort', e.target.value, 'newest')}
              className="h-10 pl-8 pr-3 rounded-xl border border-[#5A4430]/15 bg-white text-xs font-semibold text-[#352414]">
              {SORTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
        </div>
      </Card>

      <div className="flex items-center justify-between px-1 text-xs text-[#6B5440]/70">
        <span>Showing <strong className="text-[#352414]">{visible.length}</strong> of {counts.all} issues</span>
        {filtered && (
          <button type="button" className="font-semibold text-[#C20018] hover:underline"
            onClick={() => {
              const next = new URLSearchParams(params);
              ['status', 'category', 'q'].forEach((k) => next.delete(k));
              setParams(next, { replace: true });
            }}>
            Clear filters
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <Card className="px-6 py-14 text-center">
          <span className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-emerald-50 ring-8 ring-emerald-50/60">
            <ShieldCheck size={26} className="text-emerald-600" />
          </span>
          <p className="text-lg font-bold text-[#352414]">
            {all.length === 0 ? 'No complaints yet' : filtered ? 'Nothing matches' : bucket === 'overdue' ? 'Nothing is overdue' : bucket === 'active' ? 'All caught up' : 'No issues here'}
          </p>
          <p className="text-xs text-[#6B5440]/70 mt-1.5 max-w-sm mx-auto">
            {all.length === 0
              ? 'Complaints raised by buyers on ONDC will appear here with their response deadline.'
              : bucket === 'active' && !filtered ? 'Every complaint has been answered. Nice work.' : 'Try another view or clear the filters.'}
          </p>
          {all.length > 0 && (bucket !== 'all' || filtered) && (
            <button type="button" onClick={() => setParams(new URLSearchParams({ view: 'all' }), { replace: true })} className={cn(btn.primary, 'mt-5')}>
              Show all {all.length} issues <ChevronRight size={14} />
            </button>
          )}
        </Card>
      ) : (
        <ul className="space-y-3">
          {visible.map((issue) => <IssueCard key={issue.issue_id} issue={issue} now={now} />)}
        </ul>
      )}
    </div>
  );
}

function IssueCard({ issue, now }) {
  const sla = slaOf(issue, now);
  const used = windowUsed(issue, now);
  // The list row has no resolutions; status alone is enough to say whose move it is.
  const turn = turnOf({ status: issue.status, accepted_resolution_id: null, resolutions: [] });
  const settled = isSettled(issue.status);
  return (
    <li>
      <Link to={`${ONDC_BASE}/issues/${encodeURIComponent(issue.issue_id)}`}
        className={cn('group relative flex items-center gap-4 overflow-hidden rounded-2xl border border-[#5A4430]/10 bg-white pl-5 pr-4 py-4 transition-all',
          'hover:-translate-y-0.5 hover:shadow-[0_12px_30px_-12px_rgba(53,36,20,0.35)] hover:border-[#C20018]/30', settled && 'opacity-90')}>
        <span className={cn('hidden sm:flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-sm font-bold',
          settled ? 'bg-[#F4EEE4] text-[#6B5440]/60' : 'bg-gradient-to-br from-[#C20018] to-[#352414] text-white')}>
          {initials(issue.complainant_name)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <IssueStatusBadge status={issue.status} />
            {issue.category && (
              <span className="rounded-full bg-[#F4EEE4] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#6B5440]">
                {issue.category}{issue.sub_category && <span className="font-mono normal-case tracking-normal"> · {issue.sub_category}</span>}
              </span>
            )}
            {!settled && turn.ours && (
              <span className="rounded-full bg-[#C20018] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">Your move</span>
            )}
          </div>
          <p className="mt-1.5 text-[15px] font-bold text-[#352414] truncate group-hover:text-[#C20018] transition-colors">{issue.short_desc || issue.issue_id}</p>
          <p className="text-[11px] text-[#6B5440]/70 truncate mt-0.5">
            <span className="font-semibold text-[#352414]">{issue.complainant_name ?? 'Buyer'}</span>
            {issue.order_id && <> · order <span className="font-mono">{issue.order_id}</span></>}
            {' · '}
            <span title={formatWhen(issue.created_at)}>raised {timeAgo(issue.created_at, now)}</span>
            {issue.resolution_action && <> · <span className="font-bold text-emerald-700">{issue.resolution_action}</span></>}
          </p>
        </div>
        <div className="flex items-center gap-3 flex-shrink-0">
          <div className="hidden md:flex flex-col items-end gap-1">
            <SlaChip sla={sla} />
            {sla.kind !== 'none' && issue.expected_response_at && <span className="text-[10px] text-[#6B5440]/60">by {formatWhen(issue.expected_response_at)}</span>}
          </div>
          {used != null ? (
            <SlaRing used={used} sla={sla} />
          ) : (
            <span className="flex h-[52px] w-[52px] items-center justify-center rounded-full bg-emerald-50 text-emerald-600"><ShieldCheck size={20} /></span>
          )}
          <ChevronRight size={16} className="text-[#6B5440]/30 group-hover:text-[#C20018] group-hover:translate-x-0.5 transition" />
        </div>
      </Link>
    </li>
  );
}

function StatusTab({ label, count, active, onClick }) {
  return (
    <button type="button" role="tab" aria-selected={active} onClick={onClick}
      className={cn('inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold whitespace-nowrap transition-all',
        active ? 'bg-white text-[#C20018] shadow-sm ring-1 ring-[#5A4430]/10' : count === 0 ? 'text-[#6B5440]/40 hover:text-[#6B5440]' : 'text-[#6B5440] hover:text-[#352414]')}>
      {label}
      <span className={cn('min-w-[18px] px-1 rounded-full text-[10px] tabular-nums text-center', active ? 'bg-[#C20018] text-white' : 'bg-white/80 text-[#6B5440]/70')}>{count}</span>
    </button>
  );
}

const TILE_TONES = {
  amber: 'text-amber-700 bg-amber-50',
  red: 'text-rose-700 bg-rose-50',
  emerald: 'text-emerald-700 bg-emerald-50',
  gray: 'text-[#6B5440] bg-[#F4EEE4]'
};

function StatTile({ label, value, hint, icon: Icon, tone, active, alarm, meter, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active}
      className={cn('text-left bg-white border rounded-2xl p-4 transition-all hover:-translate-y-px shadow-[0_1px_2px_rgba(53,36,20,0.04),0_8px_24px_-12px_rgba(53,36,20,0.12)]',
        active ? 'border-[#C20018] ring-2 ring-[#C20018]/15' : 'border-[#5A4430]/10 hover:border-[#5A4430]/25')}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold text-[#6B5440]/70 uppercase tracking-wider">{label}</span>
        <span className={cn('relative h-8 w-8 rounded-xl flex items-center justify-center', TILE_TONES[tone])}>
          {alarm && <span className="absolute inset-0 rounded-xl bg-rose-400/40 animate-ping" />}
          <Icon size={15} className="relative" />
        </span>
      </div>
      <p className={cn('text-2xl font-bold tabular-nums mt-1', alarm ? 'text-[#DC2626]' : 'text-[#352414]')}>{value}</p>
      <p className="text-[11px] text-[#6B5440]/60 truncate">{hint}</p>
      {meter != null && (
        <div className="mt-2 h-1 rounded-full overflow-hidden bg-[#F4EEE4]">
          <div className="h-full rounded-full bg-emerald-500" style={{ width: `${meter}%` }} />
        </div>
      )}
    </button>
  );
}

function QueueSkeleton() {
  return (
    <div className="space-y-5" aria-busy="true" aria-label="Loading issues">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {Array.from({ length: 4 }, (_, i) => <div key={i} className="h-24 rounded-2xl bg-[#F4EEE4]/70 animate-pulse" />)}
      </div>
      <div className="h-24 rounded-2xl bg-[#F4EEE4]/70 animate-pulse" />
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex items-center gap-4 rounded-2xl border border-[#5A4430]/10 bg-white px-5 py-4">
          <div className="h-11 w-11 rounded-full bg-[#F4EEE4] animate-pulse" />
          <div className="flex-1 space-y-2">
            <div className="h-4 w-28 rounded-full bg-[#F4EEE4] animate-pulse" />
            <div className="h-4 w-2/3 rounded bg-[#F4EEE4] animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-[#F4EEE4] animate-pulse" />
          </div>
          <div className="h-[52px] w-[52px] rounded-full bg-[#F4EEE4] animate-pulse" />
        </div>
      ))}
    </div>
  );
}
