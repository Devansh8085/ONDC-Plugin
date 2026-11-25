import { useLocation } from 'react-router-dom';
import { OndcOrdersPanel } from './OndcNetworkTab';
import { OndcOrderDetail } from './OndcOrderDetail';

// /admin/ondc/orders -> list, /admin/ondc/orders/:orderId -> detail
export function AdminOndcOrders() {
  const { pathname } = useLocation();
  const match = pathname.match(/\/admin\/ondc\/orders\/([^/]+)/);
  if (match && match[1] !== 'view') return <OndcOrderDetail orderId={decodeURIComponent(match[1])} />;
  return <OndcOrdersPanel />;
}

