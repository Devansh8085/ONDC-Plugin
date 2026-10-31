import { lazy } from 'react';
import { Navigate } from 'react-router-dom';
import { Lock, Network } from 'lucide-react';
import { useOndcSetup } from './setupState';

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

const MAPPING_ID = 'ondc-mapping';

const Pending = () => (
  <div className="o-card max-w-lg mx-auto mt-10 p-8 text-center">
    <span className="o-ico gold mx-auto !w-14 !h-14"><Lock size={24} /></span>
    <h2 className="mt-4 font-display text-[22px] text-[#352414]">ONDC setup is pending</h2>
    <p className="mt-2 text-[13.5px] text-[#6B5440]">An admin needs to finish the Setup wizard before the ONDC console opens.</p>
  </div>
);

/** Shows a console page only once setup is finished; the wizard and the data mapping (which setup may need) are always open. */
const Gate = ({ id, children }) => {
  const setup = useOndcSetup();
  if (id === SETUP_ID || id === MAPPING_ID || setup.completed) return children;
  if (setup.loading) return null;
  return setup.canSetup ? <Navigate to={SETUP_ROUTE} replace /> : <Pending />;
};

// named export → the default export React.lazy expects, gated, inside the .ondc-ui wrapper that scopes the console's look
const page = (id, load, name) => lazy(() => load().then((m) => {
  const Screen = m[name];
  return { default: (props) => <div className="ondc-ui"><Gate id={id}><Screen {...props} /></Gate></div> };
}));

// first-run setup wizard: admins only (it reads server config and can change the database structure)
const SETUP = { id: SETUP_ID, label: 'Setup wizard', route: SETUP_ROUTE, component: page(SETUP_ID, () => import('./components/OndcInstallPage'), 'OndcInstallPage') };

const PAGES = [
  { id: 'ondc-dashboard', label: 'Dashboard', route: '/admin/ondc', component: page('ondc-dashboard', () => import('./components/AdminOndcDashboard'), 'AdminOndcDashboard') },
  { id: 'ondc-monitor', label: 'Request Monitor', route: '/admin/ondc/monitor', component: page('ondc-monitor', () => import('./components/AdminOndcMonitor'), 'AdminOndcMonitor') },
  { id: 'ondc-logs', label: 'Transaction Logs', route: '/admin/ondc/logs', component: page('ondc-logs', () => import('./components/OndcLogsTab'), 'OndcLogsTab') },
  { id: 'ondc-catalogue', label: 'Catalogue', route: '/admin/ondc/catalogue', component: page('ondc-catalogue', () => import('./components/AdminOndcCatalogue'), 'AdminOndcCatalogue') },
  { id: 'ondc-orders', label: 'Orders', route: '/admin/ondc/orders', component: page('ondc-orders', () => import('./components/AdminOndcOrders'), 'AdminOndcOrders') },
  { id: 'ondc-issues', label: 'IGM Issues', route: '/admin/ondc/issues', component: page('ondc-issues', () => import('./components/AdminOndcIssues'), 'AdminOndcIssues') },
  { id: 'ondc-settlements', label: 'Settlements', route: '/admin/ondc/settlements', component: page('ondc-settlements', () => import('./components/AdminOndcSettlements'), 'AdminOndcSettlements') },
  { id: 'ondc-endpoints', label: 'API Status', route: '/admin/ondc/endpoints', component: page('ondc-endpoints', () => import('./components/AdminOndcEndpoints'), 'AdminOndcEndpoints') },
  { id: 'ondc-settings', label: 'Settings', route: '/admin/ondc/settings', component: page('ondc-settings', () => import('./components/OndcSettingsPage'), 'OndcSettingsPage') }
];

// how the plugin reads this site's tables (ondc.mapping.json): admins only, like the wizard
const MAPPING = { id: MAPPING_ID, label: 'Data mapping', route: '/admin/ondc/mapping', component: page('ondc-mapping', () => import('./components/OndcMappingPage'), 'OndcMappingPage') };

const OWN_IDS = new Set([...PAGES, MAPPING, SETUP].map((p) => p.id));

export default {
  key: 'ondc',
  name: 'ONDC network',

  // every page needs the 'ondc' permission (the backend half of the plugin adds it to Staff & roles)
  pages: [...PAGES.map((p) => ({ ...p, permission: 'ondc' })), { ...MAPPING, permission: 'admin' }, { ...SETUP, permission: 'admin' }],

  // sidebar: until setup is finished only the wizard is listed
  useNavFilter: () => {
    const setup = useOndcSetup();
    return (id) => setup.completed || id === SETUP_ID || id === MAPPING_ID || !OWN_IDS.has(id);
  },

  // sidebar group, shown under "Sales channels"
  nav: { key: 'ondc', label: 'ONDC network', icon: Network, children: [...PAGES, MAPPING, SETUP].map(({ id, label }) => ({ id, label })) },

  // older URLs that should keep working: [page id, path]
  aliases: [
    ['ondc-dashboard', '/admin/ondc/dashboard'],
    ['ondc-dashboard', '/admin/ondc/buyer-app-terms'],
    ['ondc-dashboard', '/admin/ondc/bap-terms'],
    ['ondc-catalogue', '/admin/ondc/visibility']
  ]
};
