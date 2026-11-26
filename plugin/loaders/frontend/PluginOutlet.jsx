import React, { Suspense } from 'react';
import { PLUGINS, pluginPage } from './index';

/*
 * Renders the plugin page for an admin tab, or null when no plugin owns that tab.
 * Used where an admin router has no case for plugin pages of its own:
 *   {renderPage() || <PluginOutlet tab={activeTab} onNavigate={setActiveTab} />}
 */
const Loading = () => (
  <p className="ondc-root min-h-[40vh] flex items-center justify-center gap-2 text-[13.5px] text-bark/70">
    <span className="w-4 h-4 rounded-full border-2 border-crimson border-t-transparent animate-spin" /> Loading…
  </p>
);

export function PluginOutlet({ tab, onNavigate }) {
  const page = pluginPage(tab);
  if (!page) return null;
  const Page = page.component;
  const Shell = PLUGINS.find((p) => (p.pages || []).some((x) => x.id === page.id))?.shell;
  const body = <Suspense fallback={<Loading />}><Page onNavigate={onNavigate} /></Suspense>;
  // a plugin with its own frame covers the admin panel's
  return Shell ? <Suspense fallback={<Loading />}><Shell overlay>{body}</Shell></Suspense> : body;
}
