import React, { useEffect, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { Activity, ArrowLeft, ArrowLeftRight, Boxes, FileText, FlaskConical, LayoutDashboard, LifeBuoy, Menu, PanelLeftClose, PanelLeftOpen, Plug, Receipt, ScrollText, Settings, ShoppingBag, Store, Users, Wand2, Waypoints, X } from 'lucide-react';
import logo from '../ondc-logo.png';
import { useOndcSetup } from '../setupState';
import { ADMIN_HOME, ONDC_BASE } from './constants';
import { PageLoader } from './OndcLoader';
import { ErrorNote, btn, cn } from './ondcUi';

/*
 * The ONDC dashboard's own frame: its sidebar and a mobile top bar, in place of the admin panel's.
 * Every plugin page renders inside it. `overlay` covers a host layout that cannot be left out.
 */
const GROUPS = [
  ['Overview', [['Dashboard', '', LayoutDashboard]]],
  ['Selling', [['Orders', '/orders', ShoppingBag], ['Catalogue', '/catalogue', Boxes], ['Providers', '/providers', Store], ['IGM Issues', '/issues', LifeBuoy], ['Settlements', '/settlements', Receipt]]],
  ['Network', [['Buyer Apps', '/buyer-apps', Users], ['Request Monitor', '/monitor', Activity], ['Transaction Logs', '/transactions', ArrowLeftRight], ['API Logs', '/logs', FileText], ['API Status', '/endpoints', Plug]]],
  ['Testing', [['Workbench', '/workbench', FlaskConical]]],
  ['Configuration', [['BPP Terms', '/terms', ScrollText], ['Switch', '/switch', Waypoints], ['Settings', '/settings', Settings]]]
];
// the menu stays as it was left, on this browser
const MINI_KEY = 'ondc_menu_mini';
const readMini = () => { try { return localStorage.getItem(MINI_KEY) === '1'; } catch { return false; } };

// what the bubble beside a folded menu item says under its name
const HINTS = {
  Dashboard: 'Node health and today’s numbers', Orders: 'Orders from buyer apps', Catalogue: 'Products offered on ONDC', Providers: 'Sellers, on or off',
  'IGM Issues': 'Buyer complaints and deadlines', Settlements: 'Payments and reconciliation', 'Buyer Apps': 'Business per buyer app, and blocking', 'Request Monitor': 'Live traffic per endpoint',
  'Transaction Logs': 'From search to track', 'API Logs': 'Every message, in and out', 'API Status': 'What this node implements', Workbench: 'Run ONDC’s test flows',
  'BPP Terms': 'Terms sent with every order', Switch: 'How the plugin is connected', Settings: 'Node profile and storage', 'Setup wizard': 'Finish the setup',
  'Back to admin panel': 'Leave the ONDC dashboard', 'Expand menu': 'Show the names again', 'Collapse menu': 'Keep only the icons'
};

/** A message bubble at the right of `at` (a menu item). Only for the eye: the item itself carries the name. */
const Bubble = ({ tip }) => (
  <div key={tip.label} className="o-bubble" style={{ top: tip.top, left: tip.left }} aria-hidden="true">
    <span className="o-bubble-ic"><tip.Icon size={16} strokeWidth={2} /></span>
    <span><b>{tip.label}</b>{HINTS[tip.label] && <small>{HINTS[tip.label]}</small>}</span>
  </div>
);

// until setup is finished only the wizard can be opened
const SETUP_GROUPS = [['Setup', [['Setup wizard', '/install', Wand2]]]];

const Brand = () => (
  <Link to={ONDC_BASE} className="o-shell-brand">
    <img src={logo} alt="ONDC, Open Network for Digital Commerce" width="594" height="244" />
  </Link>
);

/* One broken page must not take the menu with it; opening another page clears the error. */
class PageBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="space-y-4">
        <ErrorNote>This page could not be shown. Reload it, or open another page from the menu.</ErrorNote>
        <button type="button" className={btn.secondary} onClick={() => window.location.reload()}>Reload page</button>
      </div>
    );
  }
}

export default function OndcShell({ children, overlay = false }) {
  const { pathname } = useLocation();
  const setup = useOndcSetup();
  const [open, setOpen] = useState(false);
  const [mini, setMini] = useState(readMini);
  const [tip, setTip] = useState(null);
  /** Pointer and keyboard handlers that show the bubble of a menu item. */
  const tipFor = (label, Icon, show = mini) => {
    if (!show) return {};
    const on = (e) => {
      if (window.innerWidth < 1024) return;
      const r = e.currentTarget.getBoundingClientRect();
      setTip({ label, Icon, top: r.top + r.height / 2, left: r.right + 14 });
    };
    const off = () => setTip(null);
    return { onPointerEnter: (e) => { if (e.pointerType === 'mouse') on(e); }, onPointerLeave: off, onFocus: (e) => { if (e.currentTarget.matches(':focus-visible')) on(e); }, onBlur: off };
  };
  const toggleMini = () => {
    setTip(null);
    const next = !mini;
    setMini(next);
    try { localStorage.setItem(MINI_KEY, next ? '1' : '0'); } catch { /* not remembered */ }
  };

  useEffect(() => { setOpen(false); setTip(null); window.scrollTo(0, 0); document.getElementById('ondc-main')?.scrollTo(0, 0); }, [pathname]);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const unfinished = setup.canSetup ? SETUP_GROUPS : [];
  const groups = setup.loading ? [] : setup.completed ? GROUPS : unfinished;
  return (
    <div className={cn('ondc-ui o-shell', overlay && 'overlay', mini && 'mini')}>
      <header className="o-shell-top">
        <button type="button" onClick={() => setOpen(true)} aria-label="Open ONDC menu" aria-expanded={open}><Menu size={20} /></button>
        <Brand />
      </header>
      {open && <div className="o-shell-dim" onClick={() => setOpen(false)} aria-hidden="true" />}

      <aside className={cn('o-shell-side', open && 'open')}>
        <div className="o-shell-head">
          <Brand />
          <button type="button" className="o-shell-fold" onClick={toggleMini} aria-label={mini ? 'Expand menu' : 'Collapse menu'} aria-expanded={!mini} {...tipFor(mini ? 'Expand menu' : 'Collapse menu', mini ? PanelLeftOpen : PanelLeftClose, true)}>{mini ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</button>
          <button type="button" className="o-shell-x" onClick={() => setOpen(false)} aria-label="Close ONDC menu"><X size={18} /></button>
        </div>
        <nav aria-label="ONDC" onScroll={() => setTip(null)}>
          {groups.map(([title, items]) => (
            <div key={title} className="o-shell-group">
              <p>{title}</p>
              {items.map(([label, path, Icon]) => (
                <NavLink key={path} to={`${ONDC_BASE}${path}`} end={path === ''} {...tipFor(label, Icon)} className={({ isActive }) => cn('o-shell-link', isActive && 'on')}>
                  <Icon size={18} strokeWidth={1.75} aria-hidden="true" /><span>{label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <Link to={ADMIN_HOME} className="o-shell-link o-shell-back" {...tipFor('Back to admin panel', ArrowLeft)}><ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" /><span>Back to admin panel</span></Link>
      </aside>

      {tip && <Bubble tip={tip} />}
      <PageLoader key={pathname} />
      <main id="ondc-main" className="o-shell-main"><PageBoundary key={pathname}>{children}</PageBoundary></main>
    </div>
  );
}
