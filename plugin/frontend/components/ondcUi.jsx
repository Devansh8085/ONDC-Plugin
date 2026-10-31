import React from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import '../ondc.css';

// Building blocks shared by every ONDC console screen, in the console's own green/gold look (ondc.css).
// The plugin owns these, so its screens look the same whichever website it is installed in.

export const cn = (...parts) => parts.filter(Boolean).join(' ');

/** Plain white card. */
export const Card = React.forwardRef(({ className = '', children, ...rest }, ref) => (
  <div ref={ref} {...rest} className={cn('o-card', className)}>{children}</div>
));

/** Page title row: breadcrumb, big title, subtitle, and actions on the right. */
export const PageHeader = ({ title, subtitle, actions, titleAside, backTo, backLabel = 'Back', crumbs }) => (
  <div className="o-ph">
    <div className="min-w-0">
      {crumbs && (
        <nav className="o-crumbs" aria-label="Breadcrumb">
          {crumbs.map(([label, to], i) => (
            <React.Fragment key={label}>
              {i > 0 && <ChevronRight size={13} aria-hidden="true" />}
              {to ? <Link to={to}>{label}</Link> : <b>{label}</b>}
            </React.Fragment>
          ))}
        </nav>
      )}
      <div className="flex items-center gap-3 min-w-0">
        {backTo && (
          <Link to={backTo} aria-label={backLabel} title={backLabel} className="o-btn o-btn-g o-btn-sm !px-0 w-9 flex-shrink-0">
            <ArrowLeft size={16} />
          </Link>
        )}
        <h1 className="truncate">{title}</h1>
      </div>
      {subtitle && <p>{subtitle}</p>}
    </div>
    {(actions || titleAside) && (
      <div className="o-acts">
        {titleAside}
        {actions}
      </div>
    )}
  </div>
);

export const EmptyState = ({ icon: Icon, title, text, action }) => (
  <div className="o-empty">
    {Icon && <div className="o-ei"><Icon size={24} /></div>}
    <h4>{title}</h4>
    {text && <p className="max-w-sm mx-auto">{text}</p>}
    {action && <div className="mt-4">{action}</div>}
  </div>
);

export const Spinner = ({ label, className = '' }) => (
  <p className={cn('flex items-center gap-2 text-[13px] text-[#6B5440] py-3', className)}>
    <span className="o-spin" aria-hidden="true" />
    {label || 'Loading…'}
  </p>
);

const NOTE_TONES = { error: 'bad', warn: 'warn', ok: 'ok', info: 'neu', sky: 'info', gold: 'gold' };

/** Inline coloured message strip. */
export const Note = ({ tone = 'info', icon: Icon, children, className = '' }) => (
  <div className={cn('o-alert', NOTE_TONES[tone] || 'neu', className)}>
    {Icon && <Icon size={16} className="flex-shrink-0 mt-0.5" />}
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

export const ErrorNote = ({ children, className }) => (
  <Note tone="error" icon={AlertTriangle} className={className}>{children}</Note>
);

/** Card with a title row. */
export const Section = ({ title, subtitle, icon: Icon, actions, children, className = '', bodyClassName = '', flush = false }) => (
  <Card className={cn('overflow-hidden', className)}>
    {(title || actions) && (
      <div className={cn('o-card-h', flush && 'pb-4 border-b border-[#EAE0CE]')}>
        <div className="min-w-0 flex items-start gap-3">
          {Icon && <span className="o-ico"><Icon size={17} /></span>}
          <div className="min-w-0">
            <h2>{title}</h2>
            {subtitle && <div className="o-sub">{subtitle}</div>}
          </div>
        </div>
        {actions && <div className="flex items-center gap-2 flex-shrink-0 flex-wrap justify-end">{actions}</div>}
      </div>
    )}
    <div className={flush ? '' : cn('o-card-b', bodyClassName)}>{children}</div>
  </Card>
);

const TILE_TONE = { warn: 'gold', bad: 'red', info: 'blue', or: 'or', neu: 'neu' };

/** Headline number: icon, label, big value, a line underneath. `to` makes the whole tile a link. */
export const Tile = ({ label, value, hint, tone, icon: Icon, to }) => {
  const body = (
    <>
      <div className="o-top">
        {Icon && <span className={cn('o-ico', TILE_TONE[tone])}><Icon size={18} /></span>}
        <span className="truncate">{label}</span>
      </div>
      <div className={cn('o-val', tone === 'bad' ? 'text-[#DC2626]' : tone === 'warn' ? 'text-[#B45309]' : '')}>{value}</div>
      {hint && <div className="o-foot">{hint}</div>}
    </>
  );
  return to
    ? <Link to={to} className="o-card o-kpi o-hov">{body}</Link>
    : <div className="o-card o-kpi o-hov">{body}</div>;
};

const BADGE_TONES = {
  green: 'b-ok', amber: 'b-warn', red: 'b-bad', sky: 'b-info', violet: 'b-pur',
  gray: 'b-neu', crimson: 'b-or', gold: 'b-gold', dark: 'b-dark'
};

export const Badge = ({ tone = 'gray', className = '', children, title, dot = false }) => (
  <span title={title} className={cn('o-badge', dot && 'dot', BADGE_TONES[tone] || 'b-neu', className)}>
    {children}
  </span>
);

export const smallInput = 'o-inp sm';

export const btn = {
  primary: 'o-btn o-btn-p o-btn-sm',
  secondary: 'o-btn o-btn-g o-btn-sm',
  outline: 'o-btn o-btn-o o-btn-sm',
  danger: 'o-btn o-btn-dl o-btn-sm',
  dark: 'o-btn o-btn-dark o-btn-sm',
  success: 'o-btn o-btn-p o-btn-sm',
  gold: 'o-btn o-btn-gold o-btn-sm',
  chip: (active) => cn('o-chip', active && 'on')
};

/** Table header cell (tables carry class o-tbl, which styles it). */
export const Th = ({ children, className = '' }) => <th className={className}>{children}</th>;

/** "Showing 1–25 of 340  ‹ 1 / 14 ›" pager under a server-paged table. */
export const Pager = ({ page, pageSize, total, onPage }) => {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="o-pager">
      <span className="tabular-nums">
        Showing {total ? (page * pageSize + 1).toLocaleString('en-IN') : 0}–{Math.min((page + 1) * pageSize, total).toLocaleString('en-IN')} of {total.toLocaleString('en-IN')}
      </span>
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => onPage(Math.max(0, page - 1))} disabled={page === 0} aria-label="Previous page"><ChevronLeft size={15} /></button>
        <span className="tabular-nums px-2 font-semibold text-[#352414]">{page + 1} / {pages}</span>
        <button type="button" onClick={() => onPage(Math.min(pages - 1, page + 1))} disabled={page >= pages - 1} aria-label="Next page"><ChevronRight size={15} /></button>
      </div>
    </div>
  );
};

/** The node's identity as read from the server environment — unset reads "Not configured", never a placeholder. */
export const NodeIdentityGrid = ({ node, withPhone = false }) => {
  const rows = [
    ['Subscriber ID', node.subscriber_id, 'BPP_SUBSCRIBER_ID'],
    ['Callback URL', node.base_uri, 'BPP_BASE_URI'],
    ['Unique key ID', node.unique_key_id, 'BPP_UNIQUE_KEY_ID'],
    ['Registry', node.registry_url, 'ONDC_REGISTRY_URL'],
    ['Seller', node.seller_name, 'SELLER_NAME'],
    ['Seller code', node.seller_code, 'SELLER_CODE'],
    ['City code', node.seller_city, 'SELLER_CITY'],
    ['Support email', node.support_email, 'SELLER_SUPPORT_EMAIL'],
    ...(withPhone ? [['Support phone', node.support_phone, 'SELLER_SUPPORT_PHONE']] : []),
    ['Domain', node.domain, null],
    ['Contract version', node.core_version, null],
    ['Environment', node.environment, null]
  ];
  return (
    <dl className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
      {rows.map(([label, value, envVar]) => (
        <div key={label} className="o-dl-cell min-w-0">
          <dt className="text-[12px] font-medium text-[#6B5440]">{label}</dt>
          {value ? (
            <dd className="text-[13.5px] font-semibold text-[#352414] mt-0.5 break-all">{value}</dd>
          ) : (
            <dd className="text-[13px] font-semibold text-[#B45309] mt-0.5">
              Not configured{envVar && <span className="font-normal text-[#6B5440]"> — set {envVar}</span>}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
};

/** On/off switch. */
export const Switch = ({ on, onClick, disabled, title, label }) => (
  <button type="button" onClick={onClick} disabled={disabled} aria-pressed={on} title={title} aria-label={label || title}
    className={cn('o-sw', on && 'on')} />
);

export const dateOnly = (s) => (s ? String(s).slice(0, 10) : '—');
export const dateTime = (s) => (s ? String(s).slice(0, 19).replace('T', ' ') : '—');
export const n = (v) => Number(v || 0).toLocaleString('en-IN');
