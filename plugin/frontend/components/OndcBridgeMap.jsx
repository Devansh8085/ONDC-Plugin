import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BadgeIndianRupee, Boxes, FolderTree, Globe, Headset, History, Image, IndianRupee, LifeBuoy, ListOrdered, Maximize2, Minimize2, NotebookText, Package, Pause, Play, Radar, ReceiptText, RefreshCw,
  RotateCcw, Search, ShoppingBag, Smartphone, Star, Store, Tags, Truck, Undo2, Warehouse
} from 'lucide-react';
import { ondcErrorMessage, ondcLiveApi } from '../api';
import { MessageUsage, WebsiteUsage } from './OndcUsage';
import { cn, n } from './ondcUi';

/*
 * The live map, read left to right: your website, the MetaConsole Switch, ONDC, buyer apps. The boxes and
 * links come from /health/bridge (the connector that is running); everything that moves comes from
 * /health/bridge/live, asked every few seconds. A moving dot is one real message (or a replay, and then it
 * says so), and a box's dot says whether its tables could be read a moment ago.
 */
const W = 1400;
const TOP = 104;
const COL = { web: 24, sw: 396, ondc: 768, app: 1140 };
const NODE_W = 236;
const NODE_H = 58;
const POLL_MS = 3000;
const MAX_APPS = 5;
const HUE = { in: '#60A5FA', out: '#FBBF24', ok: '#34D399', bad: '#F87171', idle: '#71717A' };
const DIR_LABEL = { out: 'Website → ONDC', in: 'ONDC → website', both: 'Both ways' };

const PARTS = { sellers: Store, products: Package, categories: FolderTree, images: Image, variants: Tags, stock: Warehouse, ledger: NotebookText, orders: ReceiptText, orderLines: ListOrdered, statusHistory: History, shipments: Truck };
const OPS = {
  catalog: ['Send products', Boxes], quote: ['Price and stock', IndianRupee], order: ['Save new orders', ShoppingBag],
  status: ['Keep status in step', RefreshCw], restock: ['Put stock back', Undo2], tracking: ['Share tracking', Truck], desk: ['Complaints, payments', Headset]
};
const CALLS = {
  search: ['Product search', Search], select: ['Price quote', IndianRupee], confirm: ['New order', ShoppingBag], status: ['Order status', Truck], cancel: ['Cancel and return', Undo2],
  issue: ['Complaints', LifeBuoy], feedback: ['Ratings, support', Star], settle: ['Settlement', BadgeIndianRupee]
};
const opName = (id) => OPS[id]?.[0] || id;
const callName = (o) => CALLS[o.id]?.[0] || o.label;
const PERIODS = { day: '24 hours', week: '7 days' };

const clip = (text, max) => (String(text).length > max ? `${String(text).slice(0, max - 1)}…` : String(text));
const ago = (iso, now) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (Number.isNaN(s)) return '—';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return s < 172800 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
/* ───────────── where everything is ───────────── */

const layoutOf = (b, apps) => {
  const tallest = Math.max(b.website.length, b.switch.length, b.ondc.length);
  const span = tallest * NODE_H + (tallest - 1) * 14;
  const nodes = {};
  /** A column of boxes, centred, with an even gap. */
  const column = (kind, list) => {
    const gap = list.length > 1 ? Math.min(70, (span - list.length * NODE_H) / (list.length - 1)) : 0;
    const top = TOP + (span - list.length * NODE_H - (list.length - 1) * gap) / 2;
    list.forEach((node, i) => { nodes[`${kind}:${node.id}`] = { ...node, key: `${kind}:${node.id}`, kind, x: COL[kind], y: top + i * (NODE_H + gap), h: NODE_H }; });
  };
  column('web', b.website.map((w) => ({ id: w.id, label: w.label, Icon: PARTS[w.id] || Globe, data: { parts: [w], connected: w.connected } })));
  column('sw', b.switch.map((s) => ({ id: s.id, label: OPS[s.id]?.[0] || s.label, Icon: OPS[s.id]?.[1] || Globe, data: s })));
  column('ondc', b.ondc.map((o) => ({ id: o.id, label: CALLS[o.id]?.[0] || o.label, Icon: CALLS[o.id]?.[1] || Globe, data: o })));
  const shown = apps.slice(0, MAX_APPS);
  const rest = apps.slice(MAX_APPS);
  const sum = (key) => rest.reduce((s, a) => s + a[key], 0);
  const add = (key) => rest.reduce((o, a) => { for (const [k, v] of Object.entries(a[key])) o[k] = (o[k] || 0) + v; return o; }, {});
  const more = rest.length ? [{ id: '*', more: rest.length, messages: sum('messages'), messages_day: sum('messages_day'), failed: sum('failed'), last_at: rest.map((a) => a.last_at).sort().pop(), actions: add('actions'), actions_day: add('actions_day') }] : [];
  const list = [...shown, ...more];
  column('app', list.map((a) => ({ id: a.id, label: a.more ? `${a.more} more` : a.test ? 'Workbench test' : a.id, Icon: Smartphone, data: a })));

  const links = new Map(b.links.map((l) => [`${l.from}>${l.to}`, l]));
  for (const a of list) {
    for (const o of b.ondc) {
      const week = o.calls.reduce((s, x) => s + (a.actions[x] || 0), 0);
      if (week) links.set(`${o.id}>${a.id}`, { from: `ondc:${o.id}`, to: `app:${a.id}`, dir: 'both', active: true, week, day: o.calls.reduce((s, x) => s + (a.actions_day[x] || 0), 0) });
    }
  }
  return { nodes, links: [...links.values()], H: TOP + span + 30, span, shownApps: new Set(shown.map((a) => a.id)) };
};

const curve = (a, z) => {
  const x1 = a.x + NODE_W;
  const y1 = a.y + a.h / 2;
  const x2 = z.x;
  const y2 = z.y + z.h / 2;
  const dx = (x2 - x1) * 0.5;
  return [x1, y1, x1 + dx, y1, x2 - dx, y2, x2, y2];
};
const pathOf = ([x1, y1, a, b, c, d, x2, y2]) => `M${x1},${y1} C${a},${b} ${c},${d} ${x2},${y2}`;
const pointAt = (p, t) => {
  const u = 1 - t;
  const f = (i) => u * u * u * p[i] + 3 * u * u * t * p[i + 2] + 3 * u * t * t * p[i + 4] + t * t * t * p[i + 6];
  return [f(0), f(1)];
};

/** The links one message travels, as steps: each step is a list of [link, backwards]. */
const routeOf = (event, layout, b) => {
  const group = b.ondc.find((o) => o.calls.includes(event.action));
  if (!group) return [];
  const { links, nodes } = layout;
  const ondc = `ondc:${group.id}`;
  const app = event.bap_id ? `app:${layout.shownApps.has(event.bap_id) ? event.bap_id : '*'}` : null;
  const toApp = links.filter((l) => l.from === ondc && l.to === app);
  const toSwitch = links.filter((l) => l.to === ondc && l.active);
  const ops = new Set(toSwitch.map((l) => l.from));
  const site = (dirs) => links.filter((l) => ops.has(l.to) && l.active && dirs.includes(l.dir) && nodes[l.from]);
  if (event.dir === 'in') return [toApp.map((l) => [l, true]), toSwitch.map((l) => [l, true])].filter((s) => s.length);
  // an answer is built from what the switch reads; what it wrote is on its way to the tables meanwhile
  const reads = site(['out', 'both']).map((l) => [l, false]);
  const writes = event.failed ? [] : site(['in']).map((l) => [l, true]);
  return [reads, [...toSwitch.map((l) => [l, false]), ...writes], toApp.map((l) => [l, false])].filter((s) => s.length);
};

/* ───────────── packets: drawn on a canvas over the picture ───────────── */

const STEP_MS = 850;
function usePackets(canvasRef, layout, running) {
  const list = useRef([]);
  const frame = useRef(0);
  const hits = useRef({});
  const still = useRef(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  const draw = useRef(() => {});
  draw.current = () => {
    frame.current = 0;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) { canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio); }
    const g = canvas.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    const k = (w * ratio) / W;
    g.setTransform(k, 0, 0, k, 0, 0);
    g.globalCompositeOperation = 'lighter';
    const now = performance.now();
    list.current = list.current.filter((p) => now < p.start + p.steps.length * STEP_MS);
    for (const p of list.current) {
      const spent = now - p.start;
      if (spent < 0) continue;
      const step = Math.min(p.steps.length - 1, Math.floor(spent / STEP_MS));
      const raw = (spent - step * STEP_MS) / STEP_MS;
      const t = raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2;
      for (const [link, back] of p.steps[step]) {
        const a = layout.nodes[link.from];
        const z = layout.nodes[link.to];
        if (!a || !z) continue;
        const c = curve(a, z);
        for (let i = 14; i >= 0; i -= 1) {
          const at = t - i * 0.018;
          if (at < 0) continue;
          const [x, y] = pointAt(c, back ? 1 - at : at);
          g.globalAlpha = (1 - i / 15) * (i ? 0.45 : 1);
          g.fillStyle = p.color;
          g.beginPath();
          g.arc(x, y, i ? 4.2 - i * 0.22 : 5.2, 0, 7);
          g.fill();
        }
        const [x, y] = pointAt(c, back ? 1 - t : t);
        const glow = g.createRadialGradient(x, y, 0, x, y, 22);
        glow.addColorStop(0, `${p.color}AA`);
        glow.addColorStop(1, `${p.color}00`);
        g.globalAlpha = 1;
        g.fillStyle = glow;
        g.beginPath();
        g.arc(x, y, 22, 0, 7);
        g.fill();
        if (raw > 0.86) hits.current[back ? link.from : link.to] = { at: now, color: p.color };
      }
    }
    // a ring spreads from a box a packet has just reached
    for (const [key, hit] of Object.entries(hits.current)) {
      const age = (now - hit.at) / 700;
      const node = layout.nodes[key];
      if (age >= 1 || !node) { delete hits.current[key]; continue; }
      g.globalAlpha = (1 - age) * 0.9;
      g.strokeStyle = hit.color;
      g.lineWidth = 2;
      const r = age * 10;
      g.beginPath();
      g.roundRect(node.x - r, node.y - r, NODE_W + 2 * r, node.h + 2 * r, 14 + r);
      g.stroke();
    }
    if (list.current.length || Object.keys(hits.current).length) frame.current = requestAnimationFrame(() => draw.current());
  };

  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  useEffect(() => { if (!running) { list.current = []; } }, [running]);
  return (steps, color, delay = 0) => {
    if (!steps.length || still.current || list.current.length > 120) return;
    list.current.push({ steps, color, start: performance.now() + delay });
    if (!frame.current) frame.current = requestAnimationFrame(() => draw.current());
  };
}

/* ───────────── the live feed ───────────── */

function useLive(paused, onEvents) {
  const [state, setState] = useState({ data: null, error: '', events: [], at: 0 });
  const last = useRef(0);
  const handler = useRef(onEvents);
  useEffect(() => { handler.current = onEvents; });
  const ask = useRef(async () => {});
  ask.current = async (probe = false) => {
    const first = !last.current;
    const data = await ondcLiveApi.get({ after: last.current, probe });
    const fresh = data.events.filter((e) => e.id > last.current);
    if (fresh.length) last.current = fresh[fresh.length - 1].id;
    setState((s) => ({ data, error: '', events: [...fresh].reverse().concat(s.events).slice(0, 40), at: Date.now() }));
    if (fresh.length) handler.current(fresh, first);
  };
  useEffect(() => {
    if (paused) return undefined;
    let timer = null;
    let off = false;
    const loop = async () => {
      if (!document.hidden) {
        try { await ask.current(); } catch (err) { if (!off) setState((s) => ({ ...s, error: ondcErrorMessage(err, 'No answer from the server') })); }
      }
      if (!off) timer = setTimeout(loop, POLL_MS);
    };
    loop();
    return () => { off = true; clearTimeout(timer); };
  }, [paused]);
  return { ...state, probe: () => ask.current(true) };
}

/* ───────────── drawing ───────────── */

/** [state, one plain line] of a box. */
const health = (node, live, now, period) => {
  const d = node.data;
  if (node.kind === 'web') {
    const [part] = d.parts;
    if (!part.connected) return ['idle', 'Not connected'];
    if (live && part.tables.some((x) => !live.probes.tables[x]?.ok)) return ['bad', 'A table could not be read'];
    const used = (live?.usage.rows || []).filter((x) => x.part === node.id);
    const runs = used.reduce((s, x) => s + x[period].runs, 0);
    const rows = used.reduce((s, x) => s + x[period].read + x[period].written, 0);
    return runs ? ['ok', `Used ${n(runs)}× · ${n(rows)} rows`] : [live ? 'ok' : 'idle', 'Connected, not used yet'];
  }
  if (node.kind === 'sw') {
    if (d.working === false) return ['idle', 'Not connected'];
    const runs = node.id === 'desk' ? d.messages || 0 : (live?.usage.rows || []).filter((x) => x.op === node.id && !x.part).reduce((s, x) => s + x[period].runs, 0);
    return runs ? ['ok', node.id === 'desk' ? `${n(runs)} messages` : `Ran ${n(runs)}×`] : [live ? 'ok' : 'idle', 'Ready, not used yet'];
  }
  if (node.kind === 'ondc') {
    const t = (live?.traffic || []).filter((x) => d.calls.includes(x.action));
    const bad = t.reduce((s, x) => s + (period === 'day' ? x.failed : x.failed_week), 0);
    const all = t.reduce((s, x) => s + x[period], 0);
    return bad ? ['bad', `${n(bad)} of ${n(all)} failed`] : [all ? 'ok' : 'idle', all ? `${n(all)} messages` : 'Not used yet'];
  }
  const all = period === 'day' ? d.messages_day : d.messages;
  return period === 'day' && d.failed ? ['bad', `${n(d.failed)} of ${n(all)} failed`] : [all ? 'ok' : 'idle', `${n(all)} messages · ${ago(d.last_at, now)}`];
};

function Box({ node, live, now, period, selected, dim, onSelect }) {
  const [state, note] = health(node, live, now, period);
  const { Icon } = node;
  return (
    <g className={cn('lm-node', selected && 'on')} role="button" tabIndex={0} aria-label={`${node.label}: ${note}`} aria-pressed={selected} opacity={dim ? 0.28 : 1}
      onClick={() => onSelect(node.key)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(node.key); } }}>
      <title>{`${node.kind === 'app' && !node.data.more ? node.data.id : node.label} — ${note}`}</title>
      <rect className="lm-box" x={node.x} y={node.y} width={NODE_W} height={node.h} rx={16} />
      <rect x={node.x + 11} y={node.y + 11} width={36} height={36} rx={11} className="lm-ic" />
      <Icon x={node.x + 20} y={node.y + 20} size={18} color={state === 'idle' ? '#A1A1AA' : '#FAFAFA'} strokeWidth={1.9} aria-hidden="true" />
      <text x={node.x + 59} y={node.y + 26} className="lm-t">{clip(node.label, 21)}</text>
      <circle cx={node.x + 63} cy={node.y + 41} r={4} fill={HUE[state]} />
      <text x={node.x + 73} y={node.y + 45} className="lm-n" fill={state === 'bad' ? HUE.bad : '#A1A1AA'}>{clip(note, 26)}</text>
    </g>
  );
}

/** How often a chosen link was used. */
const Count = ({ at: [x, y], value }) => {
  const text = `${n(value)}×`;
  const w = 16 + text.length * 7.4;
  return <g><rect x={x - w / 2} y={y - 12} width={w} height={24} rx={12} fill="#FAFAFA" /><text x={x} y={y + 5} textAnchor="middle" className="lm-ct">{text}</text></g>;
};

const Head = ({ x, step, title, hint }) => (
  <g>
    <circle cx={x + 14} cy={46} r={14} className="lm-step" />
    <text x={x + 14} y={51} textAnchor="middle" className="lm-sn">{step}</text>
    <text x={x + 40} y={43} className="lm-h">{title}</text>
    <text x={x + 40} y={63} className="lm-n" fill="#A1A1AA">{hint}</text>
  </g>
);

export function OndcBridgeMap({ bridge }) {
  const b = bridge.data;
  const [paused, setPaused] = useState(false);
  const [period, setPeriod] = useState('day');
  const [selected, setSelected] = useState(null);
  const [full, setFull] = useState(false);
  const [testing, setTesting] = useState(false);
  const [replaying, setReplaying] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const canvasRef = useRef(null);
  const boxRef = useRef(null);
  const layoutRef = useRef(null);
  const sendRef = useRef(() => {});

  const play = (events, gap, label) => {
    if (!layoutRef.current) return;
    events.forEach((e, i) => sendRef.current(routeOf(e, layoutRef.current, b), e.failed ? HUE.bad : e.dir === 'in' ? HUE.in : HUE.out, i * gap));
    if (label) {
      setReplaying(label);
      setTimeout(() => setReplaying(''), events.length * gap + 2600);
    }
  };
  const live = useLive(paused, (fresh, first) => {
    if (first) setTimeout(() => play(fresh.slice(-12), 420, 'Replaying the last messages'), 300);
    else play(fresh, 260, '');
  });
  const data = live.data;
  const apps = data?.apps;
  const layout = useMemo(() => (b ? layoutOf(b, apps || []) : null), [b, apps]);
  const send = usePackets(canvasRef, layout || { nodes: {} }, !paused);
  useEffect(() => { layoutRef.current = layout; sendRef.current = send; });

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === boxRef.current);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);

  if (!b || !layout) return null;
  const { nodes, links, H, span } = layout;
  const sumOf = (calls) => (data?.traffic || []).filter((x) => calls.includes(x.action)).reduce((s, x) => s + x[period], 0);
  for (const nd of Object.values(nodes)) {
    if (nd.kind !== 'sw') continue;
    const desk = nd.id === 'desk';
    nd.data = {
      ...nd.data,
      working: desk || links.some((l) => l.to === nd.key && l.active && (nd.id !== 'tracking' || l.from === 'web:shipments')),
      messages: desk ? links.filter((l) => l.from === nd.key).reduce((s, l) => s + sumOf(nodes[l.to]?.data.calls || []), 0) : 0
    };
  }
  /** How often a link was used in the period. */
  const useOf = (l) => {
    if (!l.active) return 0;
    if (l.to.startsWith('app:')) return l[period];
    if (l.to.startsWith('ondc:')) return sumOf(nodes[l.to].data.calls);
    return (data?.usage.rows || []).filter((x) => `web:${x.part}` === l.from && `sw:${x.op}` === l.to).reduce((s, x) => s + x[period].runs, 0);
  };
  const linked = new Set(links.filter((l) => l.from === selected || l.to === selected).flatMap((l) => [l.from, l.to]));
  const isLit = (key) => !selected || key === selected || linked.has(key);
  const sel = nodes[selected];
  const lost = Boolean(live.error);
  const traffic = data?.traffic || [];
  const today = traffic.reduce((s, t) => s + t[period], 0);
  const failed = traffic.reduce((s, t) => s + (period === 'day' ? t.failed : t.failed_week), 0);
  const timed = traffic.filter((t) => t.ms !== null && t.day);
  const avg = timed.length ? Math.round(timed.reduce((s, t) => s + t.ms * t.day, 0) / timed.reduce((s, t) => s + t.day, 0)) : null;
  const lastAt = live.events[0]?.at;
  const status = paused ? ['idle', 'Paused'] : lost ? ['bad', 'Connection lost, trying again'] : data ? ['ok', 'Live'] : ['idle', 'Connecting…'];
  const select = (k) => setSelected(k === selected ? null : k);

  const test = async () => {
    setTesting(true);
    try { await live.probe(); } catch { /* the next look reports it */ }
    setTimeout(() => setTesting(false), 1400);
  };
  const fullscreen = () => { if (full) document.exitFullscreen?.(); else boxRef.current?.requestFullscreen?.().catch(() => {}); };

  return (
    <>
    <section ref={boxRef} className={cn('lm', full && 'full', lost && 'lost')} aria-label="Live map of the MetaConsole Switch">
      <header className="lm-bar">
        <div className="lm-title"><span className={`lm-live ${status[0]}`}><i />{status[1]}</span><b>Live map</b>{replaying && <em>{replaying}</em>}</div>
        <div className="lm-btns">
          <span className="lm-seg" role="group" aria-label="Period">{Object.entries(PERIODS).map(([k, label]) => <button key={k} type="button" aria-pressed={period === k} className={period === k ? 'on' : ''} onClick={() => setPeriod(k)}>{label}</button>)}</span>
          <button type="button" onClick={test} disabled={testing || paused}><Radar size={15} className={testing ? 'animate-spin' : ''} /> {testing ? 'Testing…' : 'Test connections'}</button>
          <button type="button" onClick={() => play([...live.events].reverse().slice(-12), 420, 'Replaying the last messages')} disabled={!live.events.length || Boolean(replaying)}><RotateCcw size={15} /> Replay</button>
          <button type="button" onClick={() => setPaused(!paused)}>{paused ? <><Play size={15} /> Resume</> : <><Pause size={15} /> Pause</>}</button>
          <button type="button" onClick={fullscreen} aria-label={full ? 'Leave full screen' : 'Full screen'}>{full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
        </div>
      </header>

      <dl className="lm-hud">
        <div><dt>Messages in {PERIODS[period]}</dt><dd>{data ? n(today) : '—'}</dd></div>
        <div><dt>Delivered</dt><dd className={today && failed / today > 0.05 ? 'bad' : ''}>{today ? `${(100 - (failed / today) * 100).toFixed(failed ? 1 : 0)}%` : '—'}</dd></div>
        <div><dt>Average answer</dt><dd>{avg === null ? '—' : `${n(avg)} ms`}</dd></div>
        <div><dt>Last message</dt><dd>{lastAt ? ago(lastAt, now) : '—'}</dd></div>
        <div className="wide"><dt>This node</dt><dd>{data ? data.node.checks.map((x) => <span key={x.label} className={x.ok ? 'ok' : 'bad'}>{x.ok ? '✓' : '✗'} {x.label}</span>) : '—'}</dd></div>
      </dl>

      <div className="lm-body">
        <div className="lm-stage">
          <div className="lm-pic">
            <svg viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Website tables, switch, ONDC calls and buyer apps">
              <rect x={COL.sw - 18} y={TOP - 18} width={NODE_W + 36} height={span + 36} rx={24} className="lm-zone" />
              <Head x={COL.web} step={1} title="Your website" hint={`${b.website.filter((w) => w.connected).length} of ${b.website.length} parts connected`} />
              <Head x={COL.sw} step={2} title="Switch" hint="Connects the two" />
              <Head x={COL.ondc} step={3} title="ONDC" hint={data ? `${n(today)} messages in ${PERIODS[period]}` : 'Reading…'} />
              <Head x={COL.app} step={4} title="Buyer apps" hint={apps ? `${n(apps.length)} in the last 7 days` : 'Reading…'} />

              {links.map((l) => {
                const a = nodes[l.from];
                const z = nodes[l.to];
                if (!a || !z) return null;
                const chosen = selected && (l.from === selected || l.to === selected);
                const used = useOf(l);
                const flows = used > 0;
                const d = pathOf(curve(a, z));
                return (
                  <g key={`${l.from}>${l.to}`} opacity={!selected || chosen ? 1 : 0.12} className="lm-link">
                    <path d={d} fill="none" stroke={chosen ? '#FAFAFA' : flows ? '#63636E' : '#33333A'} strokeWidth={flows ? Math.min(4.5, 1.4 + Math.log10(used + 1)) : 1.3} strokeDasharray={l.active ? undefined : '4 7'} />
                    {chosen && flows && <Count at={pointAt(curve(a, z), 0.5)} value={used} />}
                    {flows && !paused && !lost && <path className="lm-flow" d={d} fill="none" stroke={chosen ? '#FAFAFA' : '#8E8E98'} strokeWidth={2.2} />}
                  </g>
                );
              })}
              {Object.values(nodes).map((nd) => <Box key={nd.key} node={nd} live={data} now={now} period={period} selected={selected === nd.key} dim={!isLit(nd.key)} onSelect={select} />)}
              {apps && !apps.length && <text x={COL.app} y={TOP + span / 2} className="lm-n" fill="#A1A1AA">No buyer app has called yet</text>}
            </svg>
            <canvas ref={canvasRef} aria-hidden="true" />
          </div>
          <div className="lm-key">
            <span><i style={{ background: HUE.in }} />From a buyer app</span>
            <span><i style={{ background: HUE.out }} />From your website</span>
            <span><i style={{ background: HUE.bad }} />Failed</span>
            <span>Each moving dot is one real message. Click a box to see its details.</span>
          </div>
        </div>

        <aside className="lm-side">
          {sel ? <Detail node={sel} bridge={b} layout={layout} live={data} now={now} period={period} onSelect={setSelected} onClose={() => setSelected(null)} /> : (
            <>
              <h4>Latest messages</h4>
              <ol className="lm-feed" aria-live="off">
                {live.events.map((e) => (
                  <li key={e.id}>
                    <button type="button" onClick={() => play([e], 0, `Replaying ${e.action}`)} title="Replay this message on the map">
                      <i style={{ background: e.failed ? HUE.bad : e.dir === 'in' ? HUE.in : HUE.out }} />
                      <span><b>{e.dir === 'in' ? '←' : '→'} {e.action}</b><small>{e.bap_id || 'unknown buyer app'}</small></span>
                      <span className="r"><small>{ago(e.at, now)}</small><small className={e.failed ? 'bad' : ''}>{e.failed ? e.error_code || 'failed' : e.ms === null ? '' : `${n(e.ms)} ms`}</small></span>
                    </button>
                  </li>
                ))}
                {data && !live.events.length && <li className="none">No messages yet. Run a Workbench flow and watch it arrive here.</li>}
              </ol>
            </>
          )}
        </aside>
      </div>
    </section>
    <WebsiteUsage bridge={b} live={data} period={period} opName={opName} />
    <MessageUsage bridge={b} live={data} period={period} callName={callName} />
    </>
  );
}

function Detail({ node, bridge, layout, live, now, period, onSelect, onClose }) {
  const d = node.data;
  const near = layout.links.filter((l) => l.from === node.key || l.to === node.key).map((l) => ({ key: l.from === node.key ? l.to : l.from, dir: l.dir, active: l.active })).filter((o) => layout.nodes[o.key]);
  const used = (live?.usage.rows || []).filter((x) => x.part && (node.kind === 'web' ? x.part === node.id : node.kind === 'sw' && x.op === node.id) && x[period].runs > 0);
  const traffic = node.kind === 'ondc' ? (live?.traffic || []).filter((t) => d.calls.includes(t.action)) : [];
  return (
    <div className="lm-detail">
      <div className="lm-detail-h"><div><small>{{ web: 'Your website', sw: 'Switch', ondc: 'ONDC', app: 'Buyer app' }[node.kind]}</small><h4>{node.kind === 'app' && !d.more ? d.id : node.label}</h4></div><button type="button" onClick={onClose} aria-label="Close details">✕</button></div>

      {node.kind === 'web' && (
        <>
          {d.parts.map((part) => (
            <div key={part.id} className="lm-part">
              <b>{part.label}</b>
              {part.connected ? part.tables.map((x) => {
                const p = live?.probes.tables[x];
                return <div key={x} className="lm-row"><code>{x}</code><span className={p ? (p.ok ? 'ok' : 'bad') : 'bad'}>{p ? (p.ok ? `read in ${p.ms} ms` : p.error) : live ? 'missing' : '—'}</span></div>;
              }) : <p>Not connected. The switch skips this part.</p>}
              {part.connected && part.rows !== null && <div className="lm-row"><span>Rows</span><b>{n(part.rows)}</b></div>}
              {part.connected && part.fields.length > 0 && <details><summary>{part.fields.length} column(s) used</summary><ul className="lm-fields">{part.fields.map((x) => <li key={`${x.canonical}${x.source}`}>{x.canonical === x.source ? x.canonical : <>{x.canonical} <i>←</i> {x.source}</>}</li>)}</ul></details>}
            </div>
          ))}
          {live && <p className="lm-when">Checked {ago(live.probes.at, now)}</p>}
        </>
      )}
      {used.length > 0 && (
        <>
          <h5>Used in {PERIODS[period]}</h5>
          {used.map((x) => <div key={x.op + x.part} className="lm-row"><span>{node.kind === 'web' ? opName(x.op) : bridge.website.find((w) => w.id === x.part)?.label || x.part}</span><span><b>{n(x[period].runs)}×</b>{x[period].read > 0 && ` · ${n(x[period].read)} read`}{x[period].written > 0 && ` · ${n(x[period].written)} written`}</span></div>)}
        </>
      )}
      {node.kind === 'sw' && <>{d.now && <p className="now">{d.now}</p>}<p>{d.does}</p><div className="lm-row"><span>Direction</span><b>{DIR_LABEL[d.dir]}</b></div></>}
      {node.kind === 'ondc' && (
        <>
          <p>{d.carries}</p>
          {traffic.map((t) => <div key={t.action} className="lm-row"><code>{t.action}</code><span>{n(t.day)} in 24 h · {n(t.week)} in 7 d{t.ms !== null && ` · ${n(t.ms)} ms`}{t.failed > 0 && <b className="bad"> · {n(t.failed)} failed</b>}</span></div>)}
          {!traffic.length && <p>No message in the last 7 days.</p>}
        </>
      )}
      {node.kind === 'app' && (
        <>
          <div className="lm-row"><span>Messages in 7 days</span><b>{n(d.messages)}</b></div>
          <div className="lm-row"><span>Failed in 24 h</span><b className={d.failed ? 'bad' : 'ok'}>{n(d.failed)}</b></div>
          {d.last_at && <div className="lm-row"><span>Last seen</span><span>{ago(d.last_at, now)}</span></div>}
          <h5>Calls</h5>
          <ul className="lm-fields">{Object.entries(d.actions).sort((x, y) => y[1] - x[1]).map(([a, c]) => <li key={a}>{a} <i>{n(c)}</i></li>)}</ul>
        </>
      )}
      {near.length > 0 && <><h5>Connected to</h5><div className="lm-near">{near.map((o) => <button key={o.key} type="button" onClick={() => onSelect(o.key)}><i style={{ background: o.active ? HUE.ok : HUE.idle }} />{clip(layout.nodes[o.key].label, 26)}</button>)}</div></>}
      {node.kind === 'web' && d.parts.some((p) => !p.connected) && bridge.connector === 'mapping' && <p className="lm-when">Connect a missing part from the MetaConsole AI tab, Data mapping.</p>}
    </div>
  );
}
