import React, { useState } from 'react';
import { Activity, AlertTriangle, ArrowLeftRight, CheckCircle2, Link2, PackageCheck, PackagePlus, RefreshCw, Sparkles } from 'lucide-react';
import { useOndcBridge, ondcErrorMessage } from '../api';
import { OndcBridgeMap } from './OndcBridgeMap';
import { OndcAiPanel } from './OndcAiPanel';
import { Pill, useListFont } from './OndcListKit';
import { useOndcSetup } from '../setupState';
import { ErrorNote, Section, Spinner, cn, n } from './ondcUi';

/*
 * Switch: the MetaConsole Switch inside this website, in four parts — its live map and what it is
 * doing, what is still missing, what was set up, and MetaConsole AI to fix what is missing.
 * Everything comes from /health/bridge.
 */
const PRODUCT_DATA = 'Product data needed for ONDC';
const DIRECTION = { out: ['warn', 'Website → ONDC'], in: ['bad', 'ONDC → website'], both: ['info', 'Both ways'] };
/** "name — what it is" or "path: what it says" as [name, text]. */
const parts = (item) => {
  const hit = /^(\S+?)(?: — |: )(.+)$/.exec(item);
  return hit ? [hit[1], hit[2]] : [null, item];
};

const Tile = ({ icon: Icon, tone, label, value, hint, active, onClick }) => (
  <button type="button" className={`ol-card ol-kpi${active ? ' on' : ''}`} aria-pressed={active} onClick={onClick}>
    <span className="ol-kpi-top"><span className={`ol-kpi-ic ${tone}`}><Icon size={18} /></span>{label}</span>
    <span className="ol-kpi-val">{value}</span>
    <span className="ol-small">{hint}</span>
  </button>
);

const Items = ({ items }) => (
  <ul className="sw-items">
    {items.map((item) => {
      const [name, text] = parts(item);
      return <li key={item}>{name && <code>{name}</code>}<span>{text}</span></li>;
    })}
  </ul>
);

const Doing = ({ ops }) => (
  <Section title="What the switch is doing" icon={Activity} subtitle="Right now, with live numbers from your tables.">
    <ul className="sw-grid">
      {ops.map((op) => {
        const [tone, label] = DIRECTION[op.dir];
        return (
          <li key={op.id} className="sw-box">
            <div className="sw-box-h"><b>{op.label}</b><Pill tone={tone}>{label}</Pill></div>
            <p>{op.now}</p>
            <p className="ol-small">{op.does}</p>
          </li>
        );
      })}
    </ul>
  </Section>
);

const Missing = ({ list, onFix }) => (
  <Section title="What is still missing" icon={AlertTriangle} subtitle={list.length ? 'Not broken, but these limit what reaches ONDC.' : 'Your website gives the switch everything it needs.'}>
    {!list.length && <p className="sw-ok"><CheckCircle2 size={18} /> Everything the switch needs is in place.</p>}
    <ul className="sw-grid wide">
      {list.map((m) => (
        <li key={m.label} className="sw-box">
          <div className="sw-box-h"><b>{m.label}</b><Pill tone={m.tone === 'info' ? 'info' : 'warn'}>{m.items ? m.items.length : 1}</Pill></div>
          <p className="ol-small">{m.detail}</p>
          {m.items && <Items items={m.items} />}
          {onFix && <button type="button" className="ol-btn sm sw-fix" onClick={() => onFix(m.label === PRODUCT_DATA ? 'catalog' : 'mapping')}><Sparkles size={14} /> Fix with MetaConsole AI</button>}
        </li>
      ))}
    </ul>
  </Section>
);

const SetUp = ({ story, mapped }) => (
  <div className="sw-cols">
    <Section flush title="What your website already had" icon={CheckCircle2} subtitle={`${story.had.length} part(s) the switch works with directly${mapped ? ', through your data mapping' : ''}.`}>
      <div className="ol-scroll">
        <table className="ol-tbl">
          <thead><tr><th>Part</th><th>Table</th><th>In use</th></tr></thead>
          <tbody>
            {story.had.map((h) => (
              <tr key={h.label}><td><b>{h.label}</b></td><td><span className="ol-mono">{h.tables.join(' + ')}</span></td><td>{h.detail}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
    <Section title="What was added for ONDC" icon={PackagePlus} subtitle="Added next to your tables. Nothing your website uses was changed.">
      <div className="sw-added">
        {story.added.map((a) => (
          <div key={a.label}>
            <div className="sw-box-h"><b>{a.label}</b>{a.items && <Pill>{a.items.length}</Pill>}</div>
            <p className="ol-small">{a.detail}</p>
            {a.items && a.items.length > 0 && (a.items.every((i) => !parts(i)[0])
              ? <ul className="sw-chips">{a.items.map((i) => <li key={i} className="ol-mono">{i}</li>)}</ul>
              : <Items items={a.items} />)}
          </div>
        ))}
      </div>
    </Section>
  </div>
);

export function OndcHealthPage() {
  useListFont();
  const bridge = useOndcBridge();
  // MetaConsole AI is for admins; "Fix with MetaConsole AI" opens the right tab of it
  const { canSetup: admin } = useOndcSetup();
  const [tab, setTab] = useState('map');
  const [aiTab, setAiTab] = useState('catalog');
  const b = bridge.data;
  const openAi = (which) => { setAiTab(which); setTab('ai'); };
  const refresh = (
    <button type="button" className="ol-btn" onClick={bridge.refetch} disabled={bridge.isFetching}>
      <RefreshCw size={14} className={bridge.isFetching ? 'animate-spin' : ''} /> {bridge.isFetching ? 'Reading…' : 'Refresh'}
    </button>
  );
  return (
    <div className="ol sw">
      <div className="ol-ph row">
        <div><h1>Switch</h1><p>How the MetaConsole Switch connects your website to ONDC</p></div>
        {refresh}
      </div>
      {bridge.isLoading && <Spinner label="Reading your website…" />}
      {bridge.isError && <ErrorNote>{ondcErrorMessage(bridge.error, 'Could not read the switch.')}</ErrorNote>}
      {b && <Board b={b} bridge={bridge} admin={admin} tab={tab} setTab={setTab} aiTab={aiTab} setAiTab={setAiTab} openAi={openAi} />}
    </div>
  );
}

function Board({ b, bridge, admin, tab, setTab, aiTab, setAiTab, openAi }) {
  const s = b.story;
  const connected = b.website.filter((w) => w.connected).length;
  const traffic = b.ondc.reduce((sum, o) => sum + o.messages_7d, 0);
  const gaps = s.missing.some((m) => m.label === PRODUCT_DATA);
  const held = s.counts.offered - s.counts.publishable;
  const tabs = [['map', 'Live map', ArrowLeftRight], ['missing', `Still missing (${s.missing.length})`, AlertTriangle], ['setup', 'What was set up', PackagePlus], ...(admin ? [['ai', 'MetaConsole AI', Sparkles]] : [])];
  return (
    <>
      <div className="ol-kpis">
        <Tile icon={Link2} tone="green" label="Website parts connected" value={`${connected} of ${b.website.length}`} hint={b.connector === 'mapping' ? 'through your data mapping' : 'standard layout'} active={tab === 'setup'} onClick={() => setTab('setup')} />
        <Tile icon={PackageCheck} tone={held ? 'gold' : 'green'} label="Products ready for ONDC" value={`${n(s.counts.publishable)} of ${n(s.counts.offered)}`} hint={held ? `${n(held)} held back` : 'none held back'} active={tab === 'ai'} onClick={() => setTab(admin ? 'ai' : 'missing')} />
        <Tile icon={AlertTriangle} tone={s.missing.length ? 'red' : 'green'} label="Still missing" value={s.missing.length} hint={s.missing.length ? 'limits what reaches ONDC' : 'nothing'} active={tab === 'missing'} onClick={() => setTab('missing')} />
        <Tile icon={Activity} tone="blue" label="ONDC messages" value={n(traffic)} hint="last 7 days" active={tab === 'map'} onClick={() => setTab('map')} />
      </div>

      <div className="sw-tabs" role="tablist" aria-label="Switch">
        {tabs.map(([id, label, Icon]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={cn(tab === id && 'on')} onClick={() => setTab(id)}><Icon size={15} /> {label}</button>
        ))}
      </div>

      <div className="sw-body">
        {tab === 'map' && <><OndcBridgeMap bridge={bridge} /><Doing ops={b.switch} /></>}
        {tab === 'missing' && <Missing list={s.missing} onFix={admin ? openAi : null} />}
        {tab === 'setup' && <SetUp story={s} mapped={b.connector === 'mapping'} />}
        {/* hidden, not removed: a draft being reviewed survives a look at another tab */}
        {admin && <div hidden={tab !== 'ai'}><OndcAiPanel tab={aiTab} onTab={setAiTab} onFixed={bridge.refetch} missing={gaps} /></div>}
      </div>
    </>
  );
}
