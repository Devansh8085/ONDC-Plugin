/*
 * Admin plugins. Any folder here with a plugin.jsx is picked up at build time — drop a plugin
 * folder in (e.g. plugins/ondc) and its pages, sidebar group and permissions appear in the
 * admin panel. Delete the folder and they're gone; nothing else in the app names a plugin.
 *
 * A plugin.jsx default-exports:
 *   { key, name,
 *     pages:   [{ id, label, route, permission, component }],   component may be React.lazy
 *     shell?:  component (lazy or not), the plugin's own frame around its pages (instead of the admin layout)
 *     nav:     { key, label, icon, children: [{ id, label }] },  sidebar group under "Sales channels"
 *     aliases: [[pageId, path]],                                  extra URLs for a page
 *     useNavFilter?: () => (pageId) => boolean }                  hook: hide sidebar items for now (e.g. until setup is done)
 *
 * A plugin can also arrive as ONE folder (a package, see backend/src/plugins/installer.js). While one
 * is waiting, admins get a sidebar entry named after it that opens its install page (PluginWelcome.jsx).
 */
import { lazy, useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import api from '../services/api';

const found = import.meta.glob('./*/plugin.jsx', { eager: true });

export const PLUGINS = Object.values(found).map((m) => m.default).filter(Boolean);

/* ---------- packages waiting to be installed ---------- */

let pending = [];
let pendingLoaded = null;
const pendingListeners = new Set();

const loadPending = () => {
  if (!pendingLoaded) {
    // admins only: anyone else gets 403 and simply sees no install entry
    pendingLoaded = api.get('/plugins/pending')
      .then(({ data }) => { pending = Array.isArray(data) ? data : []; })
      .catch(() => { pending = []; })
      .then(() => {
        INSTALL_NAV.label = pending[0]?.name || 'New plugin';
        pendingListeners.forEach((fn) => fn(pending));
      });
  }
  return pendingLoaded;
};

/** Hook: packages waiting to be installed ([] for non-admins). */
export function usePendingPlugins() {
  const [list, setList] = useState(pending);
  useEffect(() => {
    pendingListeners.add(setList);
    loadPending();
    setList(pending);
    return () => pendingListeners.delete(setList);
  }, []);
  return list;
}

export const INSTALL_PAGE_ID = 'plugin-install';
export const INSTALL_ROUTE = '/admin/plugins/install';

// one sidebar group per site, named after the waiting package; hidden when nothing waits
const INSTALL_NAV = { key: 'plugin-install', label: 'New plugin', icon: Sparkles, children: [{ id: INSTALL_PAGE_ID, label: 'Install & set up' }] };
const INSTALL_PAGE = {
  id: INSTALL_PAGE_ID, label: 'Install plugin', route: INSTALL_ROUTE, permission: 'admin',
  component: lazy(() => import('./PluginWelcome').then((m) => ({ default: m.PluginInstallPage })))
};
const useInstallFilter = () => {
  const list = usePendingPlugins();
  return (id) => id !== INSTALL_PAGE_ID || list.length > 0;
};

/* ---------- what the admin panel reads ---------- */

export const PLUGIN_PAGES = [...PLUGINS.flatMap((p) => p.pages || []), INSTALL_PAGE];
export const PLUGIN_NAV = [INSTALL_NAV, ...PLUGINS.map((p) => p.nav).filter(Boolean)];
export const PLUGIN_ALIASES = PLUGINS.flatMap((p) => p.aliases || []);

export const pluginPage = (id) => PLUGIN_PAGES.find((p) => p.id === id) || null;

// Plugins are fixed at build time, so calling each one's hook in this order is stable across renders.
const NAV_FILTER_HOOKS = [useInstallFilter, ...PLUGINS.map((p) => p.useNavFilter).filter(Boolean)];

/** Hook: (pageId) => whether the sidebar should list that page right now. */
export function usePluginNavFilter() {
  const filters = NAV_FILTER_HOOKS.map((useFilter) => useFilter());
  return (id) => filters.every((allow) => allow(id));
}
