import React from 'react';
import { useLocation } from 'react-router-dom';
import { AdminOndcConsole } from './AdminOndcDashboard';

/*
 * One component per sidebar page, each rendering the console's own page for that tab — so every
 * page gets its title and subtitle, Orders carries the buyer-apps (block) panel and Catalogue the
 * incremental-refresh panel, exactly as the console lays them out. Detail ids come from the URL.
 */
const consolePage = (tab) => function OndcConsolePage() {
  const { pathname } = useLocation();
  return <AdminOndcConsole tab={tab} pathname={pathname} />;
};

export const DashboardPage = consolePage('ondc-dashboard');
export const MonitorPage = consolePage('ondc-monitor');
export const LogsPage = consolePage('ondc-logs');
export const CataloguePage = consolePage('product-visibility');
export const OrdersPage = consolePage('ondc-orders-management');
export const IssuesPage = consolePage('ondc-issues');
export const SettlementsPage = consolePage('ondc-settlements');
export const EndpointsPage = consolePage('ondc-endpoints');
export const SettingsPage = consolePage('ondc-settings');
