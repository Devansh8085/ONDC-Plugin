import { useLocation } from 'react-router-dom';
import { OndcIssuesTable } from './OndcIssuesTable';
import { OndcIssueDetail } from './OndcIssueDetail';

// /admin/ondc/issues -> queue, /admin/ondc/issues/:issueId -> detail
export function AdminOndcIssues() {
  const { pathname } = useLocation();
  const match = pathname.match(/\/admin\/ondc\/issues\/([^/]+)/);
  if (match) return <OndcIssueDetail issueId={decodeURIComponent(match[1])} />;
  return <OndcIssuesTable />;
}

