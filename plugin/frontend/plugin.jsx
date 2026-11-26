import { Suspense, lazy } from 'react';
import { Navigate } from 'react-router-dom';
import { Lock, Network } from 'lucide-react';
import { useOndcSetup } from './setupState';
import { FrameFallback, PageFallback } from './components/OndcLoader';
// every Tailwind class the console uses, built into the plugin (tools/build-css.cjs): works on sites without Tailwind
import './ondc.tw.css';

/*
 * ONDC plugin manifest — read by src/plugins/index.js, which adds everything here to the admin panel:
 * the sidebar group, one URL per page, and the permission each page needs.
 *
 * Screens load lazily, so a site that never opens the ONDC console doesn't download it.
 *
 * Until an admin finishes the Setup wizard, every page except the wizard is hidden from the
 * sidebar and opening one sends an admin to the wizard (other staff see "setup pending").
 * The server enforces the same lock on the console API.
 */

const SETUP_ID = 'ondc-install';
const SETUP_ROUTE = '/admin/ondc/install';

const Pending = () => (
  <div className="o-card max-w-lg mx-auto mt-10 p-8 text-center">
    <span className="o-ico gold mx-auto !w-14 !h-14"><Lock size={24} /></span>
    <h2 className="mt-4 font-display text-[22px] text-[#352414]">ONDC setup is pending</h2>
    <p className="mt-2 text-[13.5px] text-[#6B5440]">An admin needs to finish the Setup wizard before the ONDC console opens.</p>
  </div>
);

/** Shows a console page only once setup is finished; the wizard only until then (it is closed for good after). */
const Gate = ({ id, children }) => {
  const setup = useOndcSetup();
  if (id === SETUP_ID) {
    if (setup.loading) return <PageFallback />;
    return setup.completed ? <Navigate to="/admin/ondc" replace /> : children;
  }
  if (setup.completed) return children;
  if (setup.loading) return <PageFallback />;
  return setup.canSetup ? <Navigate to={SETUP_ROUTE} replace /> : <Pending />;
};

// named export → the default export React.lazy expects, gated, inside the .ondc-ui wrapper that scopes the console's look
const page = (id, load, name) => {
  const Screen = lazy(() => load().then((m) => ({ default: m[name] })));
  return (props) => <div className="ondc-ui"><Suspense fallback={<PageFallback />}><Gate id={id}><Screen {...props} /></Gate></Suspense></div>;
};

const Shell = lazy(() => import('./components/OndcShell'));
const Frame = (props) => <Suspense fallback={<FrameFallback />}><Shell {...props} /></Suspense>;

// first-run setup wizard: admins only (it reads server config and can change the database structure)
const SETUP = { id: SETUP_ID, label: 'Setup wizard', route: SETUP_ROUTE, component: page(SETUP_ID, () => import('./components/OndcInstallPage'), 'OndcInstallPage') };

const PAGES = [
  { id: 'ondc-dashboard', label: 'Dashboard', route: '/admin/ondc', component: page('ondc-dashboard', () => import('./components/consolePages'), 'DashboardPage') },
  { id: 'ondc-health', label: 'Switch', route: '/admin/ondc/switch', component: page('ondc-health', () => import('./components/OndcHealthPage'), 'OndcHealthPage') },
  { id: 'ondc-monitor', label: 'Request Monitor', route: '/admin/ondc/monitor', component: page('ondc-monitor', () => import('./components/consolePages'), 'MonitorPage') },
  { id: 'ondc-transactions', label: 'Transaction Logs', route: '/admin/ondc/transactions', component: page('ondc-transactions', () => import('./components/OndcTransactionsPage'), 'OndcTransactionsPage') },
  { id: 'ondc-logs', label: 'API Logs', route: '/admin/ondc/logs', component: page('ondc-logs', () => import('./components/consolePages'), 'LogsPage') },
  { id: 'ondc-catalogue', label: 'Catalogue', route: '/admin/ondc/catalogue', component: page('ondc-catalogue', () => import('./components/consolePages'), 'CataloguePage') },
  { id: 'ondc-providers', label: 'Providers', route: '/admin/ondc/providers', component: page('ondc-providers', () => import('./components/OndcProvidersPage'), 'OndcProvidersPage') },
  { id: 'ondc-orders', label: 'Orders', route: '/admin/ondc/orders', component: page('ondc-orders', () => import('./components/consolePages'), 'OrdersPage') },
  { id: 'ondc-buyer-apps', label: 'Buyer Apps', route: '/admin/ondc/buyer-apps', component: page('ondc-buyer-apps', () => import('./components/OndcBuyerAppsPage'), 'OndcBuyerAppsPage') },
  { id: 'ondc-issues', label: 'IGM Issues', route: '/admin/ondc/issues', component: page('ondc-issues', () => import('./components/consolePages'), 'IssuesPage') },
  { id: 'ondc-settlements', label: 'Settlements', route: '/admin/ondc/settlements', component: page('ondc-settlements', () => import('./components/consolePages'), 'SettlementsPage') },
  { id: 'ondc-endpoints', label: 'API Status', route: '/admin/ondc/endpoints', component: page('ondc-endpoints', () => import('./components/consolePages'), 'EndpointsPage') },
  { id: 'ondc-terms', label: 'BPP Terms', route: '/admin/ondc/terms', component: page('ondc-terms', () => import('./components/OndcTermsPage'), 'OndcTermsPage') },
  { id: 'ondc-workbench', label: 'Workbench', route: '/admin/ondc/workbench', component: page('ondc-workbench', () => import('./components/OndcWorkbenchPage'), 'OndcWorkbenchPage') },
  { id: 'ondc-settings', label: 'Settings', route: '/admin/ondc/settings', component: page('ondc-settings', () => import('./components/consolePages'), 'SettingsPage') }
];

const OWN_IDS = new Set([...PAGES, SETUP].map((p) => p.id));

export default {
  key: 'ondc',
  name: 'ONDC network',

  // every page needs the 'ondc' permission (the backend half of the plugin adds it to Staff & roles)
  pages: [...PAGES.map((p) => ({ ...p, permission: 'ondc' })), { ...SETUP, permission: 'admin' }],

  // sidebar: until setup is finished only the wizard is listed; after it, only the console (the wizard is closed)
  useNavFilter: () => {
    const setup = useOndcSetup();
    return (id) => {
      if (!OWN_IDS.has(id)) return true;
      if (id === SETUP_ID) return !setup.completed;
      return setup.completed;
    };
  },

  // the ONDC dashboard has its own frame and menu; the admin panel only links to it
  shell: Frame,

  // sidebar group, shown under "Sales channels"
  nav: { key: 'ondc', label: 'ONDC network', icon: Network, children: [{ id: 'ondc-dashboard', label: 'Open ONDC dashboard' }, { id: SETUP_ID, label: SETUP.label }] },

  // older URLs that should keep working: [page id, path]
  aliases: [
    ['ondc-health', '/admin/ondc/health'],
    ['ondc-dashboard', '/admin/ondc/dashboard'],
    ['ondc-buyer-apps', '/admin/ondc/buyer-app-terms'],
    // the analytics live on the Buyer apps page
    ['ondc-buyer-apps', '/admin/ondc/buyer-analytics'],
    ['ondc-terms', '/admin/ondc/bpp-terms'],
    ['ondc-buyer-apps', '/admin/ondc/bap-terms'],
    ['ondc-catalogue', '/admin/ondc/visibility']
  ]
};
