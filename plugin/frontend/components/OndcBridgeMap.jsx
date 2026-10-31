import React, { useMemo, useState } from 'react';
import { ArrowLeftRight, BrainCircuit, Globe, Network } from 'lucide-react';
import { useOndcBridge, ondcErrorMessage } from '../api';
import { ErrorNote, Section, Spinner, cn, n } from './ondcUi';

/*
 * Workflow brain: the MetaConsole Switch between this website and ONDC, drawn like a neural network.
 * Left: the website's own tables (live row counts). Centre: the switch's operations. Right: the ONDC
 * calls they serve (messages in the last 7 days). Lines flow in the direction data moves. Everything
 * comes from /health/bridge, i.e. from the connector that is actually running (native or mapping).
 */

const W = 1100;
const TOP = 74;
const COL = { web: 20, sw: 425, ondc: 830 };
const NODE_W = 250;
const DIR_COLOR = { out: '#C2A14A', in: '#C20018', both: '#8A6D24' };
const DIR_LABEL = { out: 'website → ONDC', in: 'ONDC → website', both: 'both ways' };

const clip = (text, max) => (String(text).length > max ? `${String(text).slice(0, max - 1)}…` : String(text));

// spread `count` nodes of height h evenly over `span`
const spread = (count, h, span) => {
  if (count <= 1) return [TOP + (span - h) / 2];
  const gap = (span - count * h) / (count - 1);
  return Array.from({ length: count }, (_, i) => TOP + i * (h + gap));
};

const STYLE = `
.o-flow { stroke-dasharray: 6 9; animation: o-flow-move 1.6s linear infinite; }
.o-flow.rev { animation-direction: reverse; }
@keyframes o-flow-move { to { stroke-dashoffset: -30; } }
.o-bnode { cursor: pointer; outline: none; }
.o-bnode:focus-visible rect.o-bnode-box { stroke: #C20018; stroke-width: 2.5; }
@media (prefers-reduced-motion: reduce) { .o-flow { animation: none; } }
`;

function Node({ node, x, y, h, kind, selected, dim, onSelect }) {
  const fill = kind === 'sw' ? '#2B1B10' : '#FFFFFF';
  const ink = kind === 'sw' ? '#FBF8F2' : '#352414';
  const sub = kind === 'sw' ? 'rgba(251,248,242,.65)' : '#6B5440';
  const stroke = selected ? '#C20018' : kind === 'sw' ? 'rgba(194,161,74,.55)' : '#EAE0CE';
  return (
    <g
      className="o-bnode"
      role="button"
      tabIndex={0}
      aria-label={`${node.label}: ${node.sub}`}
      onClick={() => onSelect(node.key)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(node.key); } }}
      opacity={dim ? 0.32 : 1}
      style={{ transition: 'opacity .2s' }}
    >
      <title>{`${node.label} — ${node.sub}`}</title>
      <rect className="o-bnode-box" x={x} y={y} width={NODE_W} height={h} rx={14} fill={fill} stroke={stroke} strokeWidth={selected ? 2.5 : 1.2}
        style={{ filter: selected ? 'drop-shadow(0 10px 18px rgba(194,0,24,.25))' : 'drop-shadow(0 4px 10px rgba(53,36,20,.08))' }} />
      {kind !== 'sw' && <rect x={x} y={y + 12} width={4} height={h - 24} rx={2} fill={node.connected === false ? '#DCCDB4' : kind === 'web' ? '#C2A14A' : '#C20018'} />}
      <text x={x + 16} y={y + h / 2 - 5} fill={ink} fontSize="13.5" fontWeight="700" fontFamily="Karla, system-ui, sans-serif">{clip(node.label, 21)}</text>
      <text x={x + 16} y={y + h / 2 + 13} fill={sub} fontSize="11" fontFamily="ui-monospace, Menlo, Consolas, monospace">{clip(node.sub, 32)}</text>
      {node.badge !== undefined && node.badge !== null && (
        <g>
          <rect x={x + NODE_W - 62} y={y + 9} width={50} height={20} rx={10} fill={kind === 'sw' ? 'rgba(194,161,74,.18)' : '#F4EEE4'} />
          <text x={x + NODE_W - 37} y={y + 23} textAnchor="middle" fill={kind === 'sw' ? '#C2A14A' : '#6B5440'} fontSize="11" fontWeight="800" fontFamily="Karla, system-ui, sans-serif">{node.badge}</text>
        </g>
      )}
    </g>
  );
}

// `bridge` may be passed in by a page that already loaded it; otherwise the map loads its own
export function OndcBridgeMap({ bridge: given } = {}) {
  const own = useOndcBridge({ enabled: !given });
  const bridge = given || own;
  const [selected, setSelected] = useState(null);
  const b = bridge.data;

  const layout = useMemo(() => {
    if (!b) return null;
    const webH = 54;
    const span = b.website.length * webH + (b.website.length - 1) * 14;
    const H = TOP + span + 56;
    const nodes = {};
    spread(b.website.length, webH, span).forEach((y, i) => {
      const w = b.website[i];
      nodes[`web:${w.id}`] = {
        key: `web:${w.id}`, kind: 'web', x: COL.web, y, h: webH, data: w, connected: w.connected, label: w.label,
        sub: w.tables.length ? w.tables.join(' + ') : 'not connected', badge: w.rows === null ? null : n(w.rows)
      };
    });
    spread(b.switch.length, 62, span).forEach((y, i) => {
      const s = b.switch[i];
      nodes[`sw:${s.id}`] = { key: `sw:${s.id}`, kind: 'sw', x: COL.sw, y, h: 62, data: s, label: s.label, sub: s.op, badge: { out: '→', in: '←', both: '⇄' }[s.dir] };
    });
    spread(b.ondc.length, 66, span).forEach((y, i) => {
      const o = b.ondc[i];
      nodes[`ondc:${o.id}`] = { key: `ondc:${o.id}`, kind: 'ondc', x: COL.ondc, y, h: 66, data: o, label: o.label, sub: o.calls.filter((c) => c.startsWith('on_')).join(' · '), badge: n(o.messages_7d) };
    });
    return { nodes, H, span };
  }, [b]);

  if (bridge.isLoading) return <Section title="Workflow brain"><Spinner label="Reading the switch…" /></Section>;
  if (bridge.isError) return <Section title="Workflow brain"><ErrorNote>{ondcErrorMessage(bridge.error, 'Could not read the switch.')}</ErrorNote></Section>;
  if (!b || !layout) return null;

  const { nodes, H, span } = layout;
  const linked = new Set(b.links.filter((l) => l.from === selected || l.to === selected).flatMap((l) => [l.from, l.to]));
  // a switch node also lights up the far side through itself
  if (selected?.startsWith('sw:')) linked.add(selected);
  const isLit = (key) => !selected || key === selected || linked.has(key);
  const sel = nodes[selected];

  const edge = (l) => {
    const a = nodes[l.from];
    const z = nodes[l.to];
    if (!a || !z) return null;
    const x1 = a.x + NODE_W;
    const y1 = a.y + a.h / 2;
    const x2 = z.x;
    const y2 = z.y + z.h / 2;
    const dx = (x2 - x1) * 0.55;
    const lit = !selected || l.from === selected || l.to === selected;
    const color = l.active ? DIR_COLOR[l.dir] : '#DCCDB4';
    return (
      <g key={`${l.from}>${l.to}`} opacity={lit ? 1 : 0.1} style={{ transition: 'opacity .2s' }}>
        <path d={`M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`} fill="none" stroke={color} strokeOpacity={0.22} strokeWidth={lit && selected ? 5 : 3} />
        {l.active && (
          <path d={`M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`} fill="none" stroke={color} strokeWidth={lit && selected ? 2.2 : 1.5}
            className={cn('o-flow', l.dir === 'in' && 'rev')} />
        )}
        <circle cx={x1} cy={y1} r={3.5} fill={color} />
        <circle cx={x2} cy={y2} r={3.5} fill={color} />
      </g>
    );
  };

  const connectedCount = b.website.filter((w) => w.connected).length;
  const traffic = b.ondc.reduce((s, o) => s + o.messages_7d, 0);

  return (
    <Section
      title="Workflow brain"
      icon={BrainCircuit}
      subtitle={`What the MetaConsole Switch manages right now: ${connectedCount} of ${b.website.length} website parts connected through the ${b.connector === 'mapping' ? 'data mapping' : 'standard layout (native)'}, ${n(traffic)} ONDC message(s) in the last 7 days. Click any node.`}
    >
      <style>{STYLE}</style>
      <div className="flex flex-wrap gap-x-5 gap-y-2 mb-3 text-[12px] text-[#6B5440]">
        {Object.entries(DIR_LABEL).map(([dir, label]) => (
          <span key={dir} className="inline-flex items-center gap-2"><i className="inline-block w-6 h-[3px] rounded" style={{ background: DIR_COLOR[dir] }} />{label}</span>
        ))}
        <span className="inline-flex items-center gap-2"><i className="inline-block w-6 h-[3px] rounded bg-[#DCCDB4]" />not connected</span>
      </div>

      <div className="overflow-x-auto -mx-1 px-1">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[760px] h-auto block" role="img" aria-label="Website tables connected through the MetaConsole Switch to ONDC calls">
          <defs>
            <linearGradient id="o-brain" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#352414" />
              <stop offset="1" stopColor="#1C1109" />
            </linearGradient>
            <radialGradient id="o-glow" cx="0.5" cy="0.4" r="0.6">
              <stop offset="0" stopColor="#C20018" stopOpacity="0.35" />
              <stop offset="1" stopColor="#C20018" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* column headers */}
          {[[COL.web, 'Your website', Globe, '#C2A14A'], [COL.sw, 'MetaConsole Switch', BrainCircuit, '#C20018'], [COL.ondc, 'ONDC network', Network, '#C20018']].map(([x, title, Icon, color]) => (
            <g key={title}>
              <rect x={x} y={8} width={NODE_W} height={42} rx={21} fill={x === COL.sw ? '#C20018' : '#FBF8F2'} stroke={x === COL.sw ? '#C20018' : '#EAE0CE'} />
              <foreignObject x={x + 14} y={19} width={20} height={20}><Icon size={18} color={x === COL.sw ? '#fff' : color} /></foreignObject>
              <text x={x + 42} y={34} fill={x === COL.sw ? '#fff' : '#352414'} fontSize="15" fontWeight="800" fontFamily="Karla, system-ui, sans-serif">{title}</text>
            </g>
          ))}

          {/* the switch: a dark "brain" behind its operations */}
          <rect x={COL.sw - 18} y={TOP - 14} width={NODE_W + 36} height={span + 46} rx={26} fill="url(#o-brain)" />
          <rect x={COL.sw - 18} y={TOP - 14} width={NODE_W + 36} height={span + 46} rx={26} fill="url(#o-glow)" />
          <text x={COL.sw + NODE_W / 2} y={TOP + span + 23} textAnchor="middle" fill="rgba(194,161,74,.8)" fontSize="10.5" fontWeight="800" letterSpacing="2" fontFamily="Karla, system-ui, sans-serif">
            {b.connector === 'mapping' ? 'MAPPING CONNECTOR' : 'NATIVE CONNECTOR'}
          </text>

          {b.links.map(edge)}

          {Object.values(nodes).map((nd) => (
            <Node key={nd.key} node={nd} x={nd.x} y={nd.y} h={nd.h} kind={nd.kind} selected={selected === nd.key}
              dim={(nd.kind === 'web' && !nd.connected) || !isLit(nd.key)} onSelect={(k) => setSelected(k === selected ? null : k)} />
          ))}
        </svg>
      </div>

      {sel ? <Detail node={sel} bridge={b} nodes={nodes} onSelect={setSelected} /> : (
        <p className="mt-3 text-[12.5px] text-[#A8957F]">Click a table, a switch operation or an ONDC call to see exactly what flows through it.</p>
      )}
    </Section>
  );
}

function Detail({ node, bridge, nodes, onSelect }) {
  const links = bridge.links.filter((l) => l.from === node.key || l.to === node.key);
  const others = links.map((l) => ({ key: l.from === node.key ? l.to : l.from, dir: l.dir, active: l.active }));
  const chip = (o) => {
    const target = nodes[o.key];
    if (!target) return null;
    return (
      <button key={o.key} type="button" onClick={() => onSelect(o.key)}
        className="inline-flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-full border border-[#EAE0CE] bg-white hover:border-[#C20018]">
        <i className="inline-block w-2 h-2 rounded-full" style={{ background: o.active ? DIR_COLOR[o.dir] : '#DCCDB4' }} />
        {target.label}
      </button>
    );
  };
  const d = node.data;

  return (
    <div className="mt-4 rounded-2xl border border-[#EAE0CE] bg-[#FBF8F2] p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10.5px] font-bold uppercase tracking-[0.16em] text-[#A8957F]">
            {node.kind === 'web' ? 'Website' : node.kind === 'sw' ? 'MetaConsole Switch' : 'ONDC network'}
          </p>
          <h3 className="font-display text-[20px] text-[#352414] leading-tight">{node.label}</h3>
        </div>
        {node.kind === 'web' && d.rows !== null && <span className="text-[12px] font-bold px-3 py-1 rounded-full bg-white border border-[#EAE0CE]">{n(d.rows)} rows</span>}
        {node.kind === 'ondc' && <span className="text-[12px] font-bold px-3 py-1 rounded-full bg-white border border-[#EAE0CE]">{n(d.messages_7d)} messages · 7 days</span>}
        {node.kind === 'sw' && <span className="inline-flex items-center gap-1.5 text-[12px] font-bold px-3 py-1 rounded-full bg-white border border-[#EAE0CE]"><ArrowLeftRight size={13} /> {DIR_LABEL[d.dir]}</span>}
      </div>

      {node.kind === 'web' && (
        <>
          <p className="mt-2 text-[12.5px] text-[#6B5440]">
            {d.connected ? <>Tables: {d.tables.map((t) => <code key={t} className="mx-0.5 px-1.5 py-0.5 rounded bg-white border border-[#EAE0CE] text-[11.5px]">{t}</code>)}</> : d.note}
            {d.connected && d.note ? <> · {d.note}</> : null}
          </p>
          {d.fields.length > 0 && (
            <div className="mt-3">
              <p className="text-[11.5px] font-bold text-[#352414] mb-1.5">{d.fields.length} field(s) the switch uses · <span className="font-normal text-[#6B5440]">plugin field ← your column</span></p>
              <div className="flex flex-wrap gap-1.5 max-h-48 overflow-auto">
                {d.fields.map((f) => (
                  <span key={`${f.canonical}${f.source}`} className="text-[11.5px] font-mono px-2 py-0.5 rounded-md bg-white border border-[#EAE0CE]">
                    {f.canonical === f.source ? f.canonical : <>{f.canonical} <span className="text-[#C20018]">←</span> {f.source}</>}
                  </span>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      {node.kind === 'sw' && (
        <>
          {d.now && <p className="mt-2 text-[13.5px] font-semibold text-[#C20018]">Right now: {d.now}</p>}
          <p className="mt-1.5 text-[13px] text-[#352414]">{d.does} <code className="ml-1 text-[11.5px] text-[#6B5440]">{d.op}</code></p>
        </>
      )}
      {node.kind === 'ondc' && (
        <>
          <p className="mt-2 text-[13px] text-[#352414]">Carries: {d.carries}</p>
          <p className="mt-1 text-[12px] text-[#6B5440]">Calls: {d.calls.map((c) => <code key={c} className="mx-0.5 text-[11.5px]">/{c}</code>)}</p>
        </>
      )}

      {others.length > 0 && (
        <div className="mt-3">
          <p className="text-[11.5px] font-bold text-[#352414] mb-1.5">{node.kind === 'sw' ? 'Connects' : node.kind === 'web' ? 'Used by' : 'Served by'}</p>
          <div className="flex flex-wrap gap-1.5">{others.map(chip)}</div>
        </div>
      )}
    </div>
  );
}
