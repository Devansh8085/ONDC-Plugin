import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { ondcErrorMessage, ondcWorkbenchApi, useOndcQuery } from '../api';
import { useOndcSetup } from '../setupState';
import { Badge, EmptyState, ErrorNote, Note, Section, Spinner, btn, cn } from './ondcUi';
import { OndcPageHeader } from './OndcPageHeader';
import { ONDC_BASE } from './constants';

/*
 * Workbench: ONDC's official test flows, played against this node by a test buyer, and a check of
 * the calls that came from ONDC's own site. Not available on the production network.
 */
const STATUS = {
  passed: ['green', 'Passed'], failed: ['red', 'Failed'], incomplete: ['amber', 'Incomplete'], not_offered: ['gray', 'Not offered'],
  running: ['sky', 'Running'], queued: ['gray', 'Queued'], pending: ['gray', 'Waiting'], skipped: ['amber', 'Skipped'], unsupported: ['amber', 'Not supported']
};
const StatusBadge = ({ status }) => { const [tone, label] = STATUS[status] || ['gray', 'Not run']; return <Badge tone={tone} dot>{label}</Badge>; };

const DOMAINS = { 'ONDC:RET10': 'Grocery', 'ONDC:RET12': 'Fashion', 'ONDC:RET16': 'Home & Kitchen' };
const domainName = (id) => DOMAINS[id] || id;
const flowName = (id) => id.replaceAll('_', ' ').replace(/\(v-/, ' (v');
const pretty = (v) => JSON.stringify(v, null, 2);

const Tabs = ({ label, items, value, onChange }) => (
  <div className="flex gap-2 flex-wrap" role="group" aria-label={label}>
    {items.map(([key, text]) => <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)} className={btn.chip(value === key)}>{text}</button>)}
  </div>
);

const Progress = ({ done, total, label }) => (
  <div className="o-bar" role="progressbar" aria-label={label} aria-valuenow={done} aria-valuemin={0} aria-valuemax={total}><span style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div>
);

const Json = ({ title, value }) => (
  <details className="border border-[#EAE0CE] rounded-xl min-w-0">
    <summary className="px-3 py-2 text-[12.5px] font-semibold text-[#352414] cursor-pointer">{title}</summary>
    <pre tabIndex={0} className="max-h-96 overflow-auto whitespace-pre-wrap break-all px-3 pb-3 font-mono text-[12px] text-[#352414]">{typeof value === 'string' ? value : pretty(value)}</pre>
  </details>
);

const Issues = ({ issues }) => (issues.length ? (
  <ul className="space-y-1.5">
    {issues.map((i, n) => (
      <li key={n} className="o-alert bad !py-2">
        <div className="min-w-0"><b>{i.rule}</b> ({i.layer}): {i.message}{i.path && <span className="block break-all font-mono text-[11.5px]">{i.path}</span>}</div>
      </li>
    ))}
  </ul>
) : null);

/* ---------- one flow, step by step ---------- */

const StepRow = ({ session, step, index, onSession }) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inputs, setInputs] = useState(null);
  const [payload, setPayload] = useState(null);
  const running = session.verdict === 'running';
  const current = session.current === index;
  const buyer = step.owner === 'BAP';

  const act = async (fn) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (err) { setError(err instanceof SyntaxError ? `Not valid JSON: ${err.message}` : ondcErrorMessage(err)); } finally { setBusy(false); }
  };
  const build = () => act(async () => {
    const r = await ondcWorkbenchApi.build(session.id, index, inputs === null ? undefined : JSON.parse(inputs));
    setInputs(pretty(r.inputs));
    setPayload(pretty(r.payload));
  });
  const send = () => act(async () => onSession(await ondcWorkbenchApi.send(session.id, index, JSON.parse(payload))));
  const run = (call) => act(async () => onSession(await call(session.id, index)));

  const notes = [step.checked > 0 && `${step.checked} checks`, step.issues.length > 0 && `${step.issues.length} issues`, step.not_checked.length > 0 && `${step.not_checked.length} not checked`].filter(Boolean).join(', ');
  const detail = step.request || step.callback || step.issues.length > 0;
  return (
    <li className="px-5 py-3.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="w-6 text-right text-[12px] tabular-nums text-[#6B5440]">{index + 1}</span>
        <div className="min-w-0 flex-1 basis-48">
          <p className="break-all text-[13.5px] font-semibold text-[#352414]">{step.action_id}</p>
          <p className="text-[12px] text-[#6B5440]">{buyer ? 'Buyer sends' : 'Shop answers'} {step.api}{notes && `. ${notes}`}</p>
        </div>
        <StatusBadge status={current && (running || busy) ? 'running' : step.status} />
        {detail && <button type="button" className={btn.secondary} onClick={() => setOpen(!open)} aria-expanded={open}>{open ? 'Hide' : 'Details'}</button>}
      </div>

      {current && !running && (
        <div className="mt-3 space-y-3 sm:pl-10">
          {buyer && payload !== null && (
            <div className="grid gap-3 lg:grid-cols-2">
              {[['Inputs (change, then build again)', inputs, setInputs], ['Payload to send', payload, setPayload]].map(([label, value, set]) => (
                <label key={label} className="text-[12px] font-semibold text-[#352414]">{label}
                  <textarea className="o-inp mono mt-1 !h-64 !p-3 !text-[12px]" value={value || ''} onChange={(e) => set(e.target.value)} spellCheck={false} />
                </label>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {buyer && <button type="button" className={payload === null ? btn.primary : btn.secondary} disabled={busy} onClick={build}>{payload === null ? 'Build payload' : 'Build again'}</button>}
            {buyer && payload !== null && <button type="button" className={btn.primary} disabled={busy} onClick={send}>{busy ? 'Sending…' : 'Send'}</button>}
            {!buyer && step.seller_action && <button type="button" className={btn.primary} disabled={busy} onClick={() => run(ondcWorkbenchApi.seller)}>{busy ? 'Working…' : `Seller: ${step.seller_action.replace(/^(state|issue):/, '').replace(/_/g, ' ')}`}</button>}
            <button type="button" className={btn.secondary} disabled={busy} onClick={() => run(ondcWorkbenchApi.skip)}>Skip</button>
          </div>
          {!buyer && step.unsolicited && !step.seller_action && <p className="text-[12px] text-[#92400E]">The plugin has no action for this step. Skip it; it counts as not supported.</p>}
        </div>
      )}
      {error && <ErrorNote className="mt-3">{error}</ErrorNote>}
      {open && (
        <div className="mt-3 space-y-2 sm:pl-10">
          <Issues issues={step.issues} />
          {step.request && <Json title="Request sent" value={step.request} />}
          {step.ack && <Json title="ACK / NACK" value={step.ack} />}
          {step.callback && <Json title="Answer received" value={step.callback} />}
          {step.not_checked.length > 0 && <Json title="Rules that could not be checked" value={step.not_checked} />}
        </div>
      )}
    </li>
  );
};

const SessionView = ({ id, onClose }) => {
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  const running = s?.verdict === 'running';

  useEffect(() => {
    let alive = true;
    const load = () => ondcWorkbenchApi.session(id).then((d) => { if (alive) setS(d); }).catch((err) => { if (alive) setError(ondcErrorMessage(err)); });
    load();
    const t = running ? setInterval(load, 800) : null;
    return () => { alive = false; clearInterval(t); };
  }, [id, running]);

  const auto = async () => {
    setError('');
    try { const d = await ondcWorkbenchApi.auto(id); setS({ ...d, verdict: 'running' }); } catch (err) { setError(ondcErrorMessage(err)); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([pretty(s)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `workbench-${s.domain.replace(':', '-')}-${s.flow_id.replace(/[^A-Za-z0-9_-]+/g, '_')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const done = s ? s.steps.filter((x) => x.status !== 'pending').length : 0;
  return (
    <div className="space-y-4">
      <button type="button" onClick={onClose} className={btn.secondary}><ArrowLeft size={14} /> All flows</button>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!s && !error && <Spinner />}
      {s && (
        <Section flush title={flowName(s.flow_id)} subtitle={`${domainName(s.domain)}. ${done} of ${s.steps.length} steps. ${s.transaction_id}`}
          actions={<><StatusBadge status={s.verdict} /><button type="button" className={btn.secondary} onClick={download}>Download JSON</button><button type="button" className={btn.primary} disabled={s.current < 0 || running} onClick={auto}>{running ? 'Running…' : 'Run all steps'}</button></>}>
          <div className="px-5 pt-4"><Progress done={done} total={s.steps.length} label="Steps finished" /></div>
          <ol className="divide-y divide-[#EAE0CE]">{s.steps.map((step, i) => <StepRow key={`${step.action_id}-${i}`} session={s} step={step} index={i} onSession={setS} />)}</ol>
        </Section>
      )}
      {s && s.extra.length > 0 && <Json title="Answers the flow did not expect at that moment" value={s.extra} />}
    </div>
  );
};

/* ---------- all flows of a category ---------- */

const FILTERS = [['all', 'All'], ['passed', 'Passed'], ['failed', 'Failed'], ['incomplete', 'Incomplete'], ['not_offered', 'Not offered']];

const TestHere = ({ info }) => {
  const { canSetup } = useOndcSetup();
  const [domainId, setDomain] = useState(() => (info.domains.find((d) => d.sellable) || info.domains[0])?.domain || '');
  const [sessionId, setSessionId] = useState(null);
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [active, setActive] = useState(false);
  const runs = useOndcQuery('wb-runs', ondcWorkbenchApi.runs, { refetchInterval: active ? 1000 : 0, keepPrevious: true });
  const data = useOndcQuery('wb-data', ondcWorkbenchApi.testData, { keepPrevious: true });
  const live = (runs.data || []).find((r) => !r.finished_at);
  useEffect(() => { setActive(Boolean(live)); }, [live]);

  const act = async (fn) => { setError(''); try { await fn(); } catch (err) { setError(ondcErrorMessage(err)); } };
  const start = (flowId) => act(async () => setSessionId((await ondcWorkbenchApi.start(domainId, flowId)).id));
  const runAll = () => act(async () => { await ondcWorkbenchApi.startRun(domainId); await runs.refetch(); });
  const remove = () => act(async () => {
    const t = await ondcWorkbenchApi.testData();
    if (!window.confirm(`Delete ${t.orders} test orders, ${t.issues} test issues and ${t.transactions} test transactions?\n\nOnly rows of ${info.test_bap_id} are deleted.`)) return;
    await ondcWorkbenchApi.deleteTestData();
    await data.refetch();
  });

  if (sessionId) return <SessionView id={sessionId} onClose={() => { setSessionId(null); data.refetch(); }} />;
  const domain = info.domains.find((d) => d.domain === domainId);
  if (!domain) return <Note tone="warn">No Workbench flows for the domains in ONDC_DOMAINS.</Note>;

  const run = (runs.data || []).find((r) => r.domain === domainId);
  const stateOf = (id) => run?.flows.find((f) => f.flow_id === id)?.verdict || (run?.live?.flow_id === id ? 'running' : run && !run.finished_at ? 'queued' : 'idle');
  const count = (key) => (key === 'all' ? domain.flows.length : domain.flows.filter((f) => stateOf(f.id) === key).length);
  const mandatory = domain.flows.filter((f) => f.mandatory);
  const passed = run ? run.flows.filter((f) => f.mandatory && f.verdict === 'passed' && !f.not_checked).length : 0;
  const ready = Boolean(run?.finished_at && !run.error && passed === mandatory.length);
  const visible = domain.flows.filter((f) => filter === 'all' || stateOf(f.id) === filter);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs label="Category" value={domainId} onChange={(d) => { setDomain(d); setFilter('all'); }} items={info.domains.map((d) => [d.domain, `${domainName(d.domain)} (${d.sellable})`])} />
        <button type="button" className={btn.primary} disabled={Boolean(live) || !domain.sellable || !info.enabled} onClick={runAll}>{live ? 'Testing…' : `Test all ${domainName(domainId)} flows`}</button>
      </div>
      {!info.enabled && <Note tone="warn">ONDC is off on this server. Set ONDC_ENABLED=true in the plugin .env and restart the backend.</Note>}
      {domain.error && <ErrorNote>{domain.error}</ErrorNote>}
      {!domain.sellable && !domain.error && <Note tone="warn">No {domainName(domainId)} product can be bought on ONDC, so these tests cannot run. <Link className="underline font-semibold" to={`${ONDC_BASE}/catalogue`}>See the Catalogue page</Link>.</Note>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {live && (
        <div className="o-card p-4 space-y-2">
          <p className="text-[13px] text-[#352414]" role="status"><b>{domainName(live.domain)}</b>{live.live ? `: ${flowName(live.live.flow_id)}, step ${Math.min(live.live.done + 1, live.live.total)} of ${live.live.total}.` : '.'} {live.flows.length} of {live.total} flows done.</p>
          <Progress done={live.flows.length} total={live.total} label="Flows finished" />
        </div>
      )}
      {run?.finished_at && (
        <Note tone={ready ? 'ok' : 'info'}>
          <b>{ready ? 'Ready for the official run.' : 'Not ready yet.'}</b> {passed} of {mandatory.length} mandatory flows fully pass.
          {count('not_offered') > 0 && ` ${count('not_offered')} are not offered by this plugin; ask ONDC whether you need them.`}
          {ready && ' This is not a certification: the live URL, SSL and ONDC’s review are not tested here.'}
          {run.error && ` The run stopped: ${run.error}`}
        </Note>
      )}

      <Section flush title="Flows" actions={<Tabs label="Result" value={filter} onChange={setFilter} items={FILTERS.map(([k, l]) => [k, `${l} ${count(k)}`])} />}>
        <ul className="divide-y divide-[#EAE0CE]">
          {visible.map((f) => {
            const r = run?.flows.find((x) => x.flow_id === f.id);
            const extra = r ? [r.issues > 0 && `${r.issues} issues`, r.unsupported > 0 && `${r.unsupported} not supported`, r.not_checked > 0 && `${r.not_checked} rules not checked`, r.before && r.before !== r.verdict && `was ${r.before}`].filter(Boolean).join(', ') : '';
            return (
              <li key={f.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
                <div className="min-w-0 flex-1 basis-56" title={f.description}>
                  <p className="text-[13.5px] font-semibold text-[#352414]">{flowName(f.id)}</p>
                  <p className="text-[12px] text-[#6B5440]">{f.mandatory ? 'Mandatory' : 'Optional'}, {f.steps} steps{extra && `. ${extra}`}</p>
                  {r?.failed_step && <p className="text-[12px] text-[#B91C1C]">{r.failed_step}: {r.reason}</p>}
                </div>
                <StatusBadge status={stateOf(f.id)} />
                <div className="flex gap-2">
                  {r?.session_id && <button type="button" className={btn.secondary} onClick={() => setSessionId(r.session_id)}>View</button>}
                  <button type="button" className={btn.secondary} disabled={Boolean(live) || !info.enabled} onClick={() => start(f.id)} aria-label={`Start ${flowName(f.id)}`}>Start</button>
                </div>
              </li>
            );
          })}
          {!visible.length && <li><EmptyState title="No flow has this result" /></li>}
        </ul>
      </Section>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-[12.5px] text-[#6B5440]">Test rows are kept in the plugin&apos;s own tables, marked {info.test_bap_id}, and show in the ONDC lists and totals until you delete them. No store order is created, stock is not reduced, no shipment is booked and nothing is sent to ONDC.</p>
        {canSetup && <button type="button" className={btn.danger} disabled={Boolean(live) || !data.data?.transactions} onClick={remove}>Delete test data ({data.data?.transactions || 0})</button>}
      </div>
    </div>
  );
};

/* ---------- calls from ONDC's own site ---------- */

const Official = ({ info }) => {
  const [txn, setTxn] = useState('');
  const list = useOndcQuery('wb-official', ondcWorkbenchApi.official);
  const detail = useOndcQuery(`wb-official:${txn}`, () => ondcWorkbenchApi.officialTxn(txn), { enabled: Boolean(txn) });
  return (
    <div className="space-y-5">
      <Section title="Official ONDC test" subtitle="The final run happens on ONDC's own site. ONDC must reach this server from the internet, so use the preprod server, not localhost."
        actions={<><a className={btn.secondary} href="https://workbench.ondc.tech/home" target="_blank" rel="noreferrer">Open ONDC Workbench</a><a className={btn.secondary} href="https://pramaan.ondc.org" target="_blank" rel="noreferrer">Open Pramaan</a></>}>
        <dl className="grid gap-3 sm:grid-cols-2">
          {[['Subscriber ID', info.subscriber_id], ['Subscriber URL', info.subscriber_url]].map(([k, v]) => <div key={k} className="o-dl-cell"><dt className="text-[12px] text-[#6B5440]">{k}</dt><dd className="select-all break-all text-[13.5px] font-semibold text-[#352414]">{v || 'Not configured'}</dd></div>)}
        </dl>
      </Section>
      <Section flush title="Calls from buyer apps" subtitle="Check our answers against ONDC's rules.">
        {list.isLoading && <div className="px-5"><Spinner /></div>}
        {list.isError && <div className="p-5"><ErrorNote>{ondcErrorMessage(list.error)}</ErrorNote></div>}
        {list.data && !list.data.length && <EmptyState title="No calls yet" />}
        <ul className="divide-y divide-[#EAE0CE]">
          {(list.data || []).map((r) => {
            const open = txn === r.transaction_id;
            return (
              <li key={r.transaction_id} className="px-5 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1"><p className="break-all text-[13.5px] font-semibold text-[#352414]">{r.bap_id}</p><p className="break-all text-[12px] text-[#6B5440]">{r.domain}, {r.calls} calls, {r.transaction_id}</p></div>
                  <button type="button" className={btn.secondary} aria-expanded={open} onClick={() => setTxn(open ? '' : r.transaction_id)}>{open ? 'Hide' : 'Check'}</button>
                </div>
                {open && (
                  <div className="space-y-4 pt-3">
                    {detail.isLoading && <Spinner />}
                    {detail.isError && <ErrorNote>{ondcErrorMessage(detail.error)}</ErrorNote>}
                    {(detail.data || []).map((c) => (
                      <div key={c.id} className="space-y-2">
                        <p className="text-[13px] text-[#352414]">{c.direction === 'BAP' ? 'Buyer sent' : 'We sent'} <b>{c.action}</b> {c.response_ack || c.http_status || ''}{c.check && `. ${c.check.issues.length} issues in ${c.check.checked} checks${c.check.notChecked.length ? `, ${c.check.notChecked.length} not checked` : ''}`}</p>
                        {c.check && <Issues issues={c.check.issues} />}
                        <Json title="JSON" value={c.payload} />
                      </div>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Section>
    </div>
  );
};

export function OndcWorkbenchPage() {
  const [tab, setTab] = useState('here');
  const info = useOndcQuery('workbench', ondcWorkbenchApi.info, { keepPrevious: true });
  return (
    <div className="space-y-6">
      <OndcPageHeader title="Workbench" subtitle="Run ONDC's official test flows on this server."
        actions={<button type="button" className={btn.secondary} disabled={info.isFetching} onClick={() => info.refetch()}>{info.isFetching ? 'Refreshing…' : 'Refresh'}</button>} />
      <div className={cn('flex')}><Tabs label="Where to test" value={tab} onChange={setTab} items={[['here', 'Test here'], ['official', 'Official ONDC test']]} /></div>
      {info.isLoading && <Spinner />}
      {info.isError && <ErrorNote>Could not load the Workbench: {ondcErrorMessage(info.error)}</ErrorNote>}
      {info.data && (tab === 'here' ? <TestHere info={info.data} /> : <Official info={info.data} />)}
    </div>
  );
}
