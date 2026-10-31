import React from 'react';
import { Link } from 'react-router-dom';
import { Activity, ArrowLeftRight, Boxes, ChevronRight, LayoutDashboard, LifeBuoy, Plug, Receipt, Settings, ShoppingBag, Users } from 'lucide-react';
import { Section } from './ondcUi';
import { OndcPageHeader } from './OndcPageHeader';
import { OndcOverviewTab } from './OndcOverviewTab';
import { OndcRequestMonitorTab } from './OndcRequestMonitorTab';
import { OndcLogsTab } from './OndcLogsTab';
import { OndcCatalogTab } from './OndcCatalogTab';
import { OndcIncrementalPanel } from './OndcIncrementalPanel';
import { OndcBuyerAppsPanel, OndcOrdersPanel, OndcSettlementsPanel } from './OndcNetworkTab';
import { OndcOrderDetail } from './OndcOrderDetail';
import { OndcIssuesTable, IssuesLiveButton, useIssuesQueue } from './OndcIssuesTable';
import { OndcIssueDetail } from './OndcIssueDetail';
import { OndcApiTab } from './OndcApiTab';
import { OndcSettingsPage } from './OndcSettingsPage';
import { useNow } from './igm';
import { ONDC_BASE } from './constants';

/*
 * ONDC operator console — the admin side of the ONDC network node (ported from MP Heritage's
 * /ondc portal). Every page sits under /admin/ondc and inside the admin panel's own sidebar
 * ("ONDC network" group); access is the `ondc` permission (the `ondc_ops` role has it).
 *
 * These are BROWSER routes for the operator UI. They have nothing to do with the ONDC protocol
 * endpoints the network calls; the data comes from /api/ondc-admin/*.
 */

// tab id → path; AdminDashboard maps URLs to tab ids with these
export const ONDC_TAB_ROUTES = {
  'ondc-dashboard': ONDC_BASE,
  'ondc-orders-management': `${ONDC_BASE}/orders`,
  'ondc-issues': `${ONDC_BASE}/issues`,
  'product-visibility': `${ONDC_BASE}/catalogue`,
  'ondc-bap-terms': `${ONDC_BASE}/buyer-apps`,
  'ondc-settlements': `${ONDC_BASE}/settlements`,
  'ondc-monitor': `${ONDC_BASE}/monitor`,
  'ondc-logs': `${ONDC_BASE}/logs`,
  'ondc-endpoints': `${ONDC_BASE}/endpoints`,
  'ondc-settings': `${ONDC_BASE}/settings`
};

// Older ONDC URLs that should keep working
export const ONDC_ROUTE_ALIASES = [
  ['ondc-dashboard', `${ONDC_BASE}/dashboard`],
  ['product-visibility', `${ONDC_BASE}/visibility`],
  ['ondc-bap-terms', `${ONDC_BASE}/buyer-app-terms`],
  ['ondc-bap-terms', `${ONDC_BASE}/bap-terms`],
  ['ondc-orders-management', '/admin/orders/ondc']
];

// Quick links shown on the console dashboard
const SHORTCUTS = [
  { tab: 'ondc-orders-management', label: 'Orders', hint: 'Orders from buyer apps', icon: ShoppingBag },
  { tab: 'ondc-issues', label: 'IGM issues', hint: 'Complaints and their clock', icon: LifeBuoy, tone: 'or' },
  { tab: 'product-visibility', label: 'Catalogue', hint: 'What goes out in on_search', icon: Boxes },
  { tab: 'ondc-bap-terms', label: 'Buyer apps', hint: 'Terms and the block switch', icon: Users, tone: 'blue' },
  { tab: 'ondc-settlements', label: 'Settlements', hint: 'RSF reconciliation', icon: Receipt, tone: 'gold' },
  { tab: 'ondc-monitor', label: 'Request monitor', hint: 'Live endpoint traffic', icon: Activity, tone: 'blue' },
  { tab: 'ondc-logs', label: 'Transaction logs', hint: 'Every Beckn message', icon: ArrowLeftRight },
  { tab: 'ondc-endpoints', label: 'API status', hint: 'What this node implements', icon: Plug, tone: 'gold' },
  { tab: 'ondc-settings', label: 'Settings', hint: 'Node profile, storage', icon: Settings, tone: 'neu' }
];

const Shortcuts = () => (
  <Section title="Quick access" subtitle="Jump to any part of the ONDC console.">
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2 gap-3">
      {SHORTCUTS.map(({ tab, label, hint, icon: Icon, tone }) => (
        <Link key={tab} to={ONDC_TAB_ROUTES[tab]} className="o-act group">
          <span className={`o-ico ${tone || ''}`}><Icon size={17} /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-semibold text-[#352414]">{label}</span>
            <span className="block text-[12px] text-[#6B5440] truncate">{hint}</span>
          </span>
          <ChevronRight size={16} className="text-[#A8957F] group-hover:text-[#C20018] group-hover:translate-x-0.5 transition" />
        </Link>
      ))}
    </div>
  </Section>
);

const Page = ({ title, subtitle, actions, children }) => (
  <div className="space-y-6">
    <OndcPageHeader title={title} subtitle={subtitle} actions={actions} />
    {children}
  </div>
);

const IssuesPage = () => {
  const query = useIssuesQueue();
  const now = useNow();
  return (
    <Page title="IGM issues" subtitle="Buyer complaints raised through the network. ONDC holds sellers to a response clock."
      actions={<IssuesLiveButton query={query} now={now} />}>
      <OndcIssuesTable query={query} />
    </Page>
  );
};

const DashboardPage = () => (
  <Page title="ONDC network" subtitle="Go-live readiness and headline numbers for the node.">
    <OndcOverviewTab shortcuts={<Shortcuts />} />
  </Page>
);

/** Detail id from a path like /admin/ondc/orders/<id> (but not /orders/view/<id>, the store order). */
const detailId = (pathname, segment) => {
  const m = pathname.match(new RegExp(`^${ONDC_BASE}/${segment}/([^/]+)/?$`));
  if (!m || m[1] === 'view') return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
};

/** The console: picks the page for the current ONDC tab (and detail id from the URL). */
export const AdminOndcConsole = ({ tab, pathname = '' }) => {
  switch (tab) {
    case 'ondc-orders-management': {
      const id = detailId(pathname, 'orders');
      if (id) return <OndcOrderDetail key={id} orderId={id} />;
      return (
        <Page title="ONDC orders" subtitle="Orders placed through buyer apps. They also appear in your normal Orders list.">
          <OndcOrdersPanel />
          <OndcBuyerAppsPanel />
        </Page>
      );
    }
    case 'ondc-issues': {
      const id = detailId(pathname, 'issues');
      if (id) return <OndcIssueDetail key={id} issueId={id} />;
      return <IssuesPage />;
    }
    case 'product-visibility':
      return (
        <Page title="ONDC catalogue" subtitle="Which products go out in on_search, and what is holding the rest back.">
          <OndcIncrementalPanel />
          <OndcCatalogTab />
        </Page>
      );
    case 'ondc-bap-terms':
      return (
        <Page title="Buyer apps" subtitle="Every buyer app that has called this node, whether it accepted our terms, and the block switch.">
          <OndcBuyerAppsPanel />
        </Page>
      );
    case 'ondc-settlements':
      return (
        <Page title="Settlements" subtitle="Reconciliation (RSF) records against ONDC orders — the money trail.">
          <OndcSettlementsPanel />
        </Page>
      );
    case 'ondc-monitor':
      return (
        <Page title="Request monitor" subtitle="Every ONDC endpoint — what arrived, what we sent back, and what the buyer app made of it.">
          <OndcRequestMonitorTab />
        </Page>
      );
    case 'ondc-logs':
      return (
        <Page title="Transaction logs" subtitle="Every inbound and outbound Beckn message — the single source of network truth.">
          <OndcLogsTab />
        </Page>
      );
    case 'ondc-endpoints':
      return (
        <Page title="API status" subtitle="Which Beckn endpoints this node implements, how far each one goes, and what is left to build.">
          <OndcApiTab />
        </Page>
      );
    case 'ondc-settings':
      return (
        <Page title="ONDC settings" subtitle="Node profile and storage maintenance.">
          <OndcSettingsPage />
        </Page>
      );
    case 'ondc-dashboard':
    default:
      return <DashboardPage />;
  }
};

/** Kept for existing imports: the console's dashboard page. */
export const AdminOndcDashboard = () => <AdminOndcConsole tab="ondc-dashboard" />;

export const ONDC_PAGE_ICONS = { 'ondc-dashboard': LayoutDashboard };
