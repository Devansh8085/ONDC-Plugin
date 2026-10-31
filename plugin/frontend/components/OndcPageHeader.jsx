import React from 'react';
import { useOndcStatus } from '../api';
import { PageHeader } from './ondcUi';
import { ONDC_BASE } from './constants';

/*
 * One title bar across every ONDC console page, with the node's health beside the actions — seen on
 * every screen rather than only on the dashboard, because an unconfigured node looks identical to a
 * quiet one.
 */
export function OndcNodePill() {
  const status = useOndcStatus();
  const ready = status.data?.ready;
  const env = status.data?.node?.environment;
  const domain = status.data?.node?.domain;
  const color = status.isLoading ? '#A8957F' : status.isError ? '#DC2626' : ready ? '#16A34A' : '#C2A14A';
  return (
    <span className="o-node" title={env ? `${env}${domain ? ` · ${domain}` : ''}` : undefined}>
      <i style={{ background: color, boxShadow: `0 0 0 3px ${color}33` }} aria-hidden="true" />
      {status.isLoading ? 'Checking…' : status.isError ? 'Node unreachable' : ready ? 'Ready to transact' : 'Needs attention'}
      {env && <span className="text-[#6B5440] font-medium uppercase tracking-wider text-[10.5px]">· {env}</span>}
    </span>
  );
}

export function OndcPageHeader({ title, subtitle, actions, backTo, backLabel }) {
  const crumbs = title === 'ONDC network' ? [['ONDC network']] : [['ONDC network', ONDC_BASE], [title]];
  return (
    <PageHeader
      crumbs={crumbs}
      title={title}
      subtitle={subtitle}
      actions={actions}
      backTo={backTo}
      backLabel={backLabel}
      titleAside={<OndcNodePill />}
    />
  );
}
