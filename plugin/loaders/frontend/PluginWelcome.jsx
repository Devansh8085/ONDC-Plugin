import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import {
  AlertTriangle, ArrowRight, Check, Folder, Network, PackageCheck, Puzzle, ShieldCheck, ShoppingBag, Sparkles
} from 'lucide-react';
import api from '../services/api';
import { INSTALL_ROUTE, usePendingPlugins } from './index';

/*
 * Install page for a plugin that arrived as ONE folder (a package — see backend/src/plugins/installer.js).
 * While a package waits, admins see a sidebar entry named after it (src/plugins/index.js) that opens
 * this page: what the plugin does, what happens next, and a Start button that moves the package's
 * backend and frontend halves into place. The text comes from the package's plugin.package.json,
 * so nothing here is specific to one plugin.
 */

const ICONS = { network: Network, orders: ShoppingBag, shield: ShieldCheck, sparkles: Sparkles };
const STAGES = ['Copying backend files', 'Copying frontend files', 'Creating database tables', 'Opening the setup wizard'];

const STYLES = `
@keyframes pw-float { 0%,100% { transform: translate3d(0,0,0) } 50% { transform: translate3d(0,-10px,0) } }
@keyframes pw-dash { to { stroke-dashoffset: -40 } }
@keyframes pw-pulse { 0% { transform: scale(1); opacity: .55 } 100% { transform: scale(2.4); opacity: 0 } }
@keyframes pw-rise { from { opacity: 0; transform: translateY(14px) } to { opacity: 1; transform: none } }
@keyframes pw-orbit { to { transform: rotate(360deg) } }
.pw-rise { animation: pw-rise .7s cubic-bezier(.2,.8,.2,1) both }
@media (prefers-reduced-motion: reduce) { .pw-anim, .pw-rise { animation: none !important } }
`;

/* An illustration of the store at the centre of the network, buyer apps around it. */
const NetworkArt = () => {
  const nodes = [[60, 52], [262, 40], [298, 168], [236, 270], [70, 250], [26, 150]];
  return (
    <svg viewBox="0 0 320 310" className="w-full h-full" aria-hidden="true">
      <defs>
        <radialGradient id="pw-core" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#E63946" />
          <stop offset="100%" stopColor="#C20018" />
        </radialGradient>
      </defs>
      <g className="pw-anim" style={{ transformOrigin: '160px 155px', animation: 'pw-orbit 80s linear infinite' }}>
        <circle cx="160" cy="155" r="128" fill="none" stroke="rgba(194,161,74,.25)" strokeDasharray="2 7" />
      </g>
      <circle cx="160" cy="155" r="86" fill="none" stroke="rgba(255,255,255,.08)" />
      {nodes.map(([x, y], i) => (
        <line key={`l${i}`} x1="160" y1="155" x2={x} y2={y} stroke="rgba(194,161,74,.55)" strokeWidth="1.5" strokeDasharray="5 5"
          className="pw-anim" style={{ animation: `pw-dash ${1.6 + i * 0.25}s linear infinite` }} />
      ))}
      {nodes.map(([x, y], i) => (
        <g key={`n${i}`} className="pw-anim" style={{ animation: `pw-float ${4 + i * 0.6}s ease-in-out ${i * 0.3}s infinite` }}>
          <circle cx={x} cy={y} r="17" fill="rgba(255,255,255,.07)" stroke="rgba(255,255,255,.18)" />
          <rect x={x - 7} y={y - 8} width="14" height="16" rx="3" fill="none" stroke="#C2A14A" strokeWidth="1.6" />
          <line x1={x - 3.5} y1={y - 3} x2={x + 3.5} y2={y - 3} stroke="#C2A14A" strokeWidth="1.4" />
        </g>
      ))}
      <circle cx="160" cy="155" r="38" fill="#C20018" opacity=".35" className="pw-anim" style={{ transformOrigin: '160px 155px', animation: 'pw-pulse 2.4s ease-out infinite' }} />
      <circle cx="160" cy="155" r="38" fill="url(#pw-core)" />
      <path d="M146 150 l14-11 14 11 v15 h-28z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
      <rect x="156" y="156" width="8" height="9" fill="#fff" rx="1" />
    </svg>
  );
};

function Installing({ stage, failed }) {
  return (
    <ul className="space-y-3">
      {STAGES.map((label, i) => {
        const done = i < stage;
        const now = i === stage && !failed;
        return (
          <li key={label} className="flex items-center gap-3">
            <span className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 transition ${done ? 'bg-emerald-500 text-white' : now ? 'bg-white/10 ring-2 ring-gold' : 'bg-white/5 ring-1 ring-white/15'}`}>
              {done ? <Check size={15} strokeWidth={3} /> : now ? <span className="w-3.5 h-3.5 rounded-full border-2 border-gold border-t-transparent animate-spin" /> : null}
            </span>
            <span className={`text-[14px] ${done ? 'text-white' : now ? 'text-white font-semibold' : 'text-white/45'}`}>{label}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function PluginWelcome({ pkg, onLater }) {
  const w = pkg.welcome || {};
  const [stage, setStage] = useState(-1); // -1 idle, 0..3 installing, 4 done
  const [error, setError] = useState('');
  const timer = useRef(null);

  useEffect(() => () => clearInterval(timer.current), []);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // wait until both halves are on disk and the backend is serving the plugin. In development nodemon
  // restarts the backend when the new files land — often just after the install answered — so a
  // plain "installed" isn't enough: the setup wizard would open while the server is still down.
  const waitReady = async () => {
    for (let i = 0; i < 40; i += 1) {
      try {
        const { data } = await api.get(`/plugins/${pkg.key}/status`);
        if (data.installed?.backend && data.installed?.frontend && data.running) return true;
      } catch { /* backend restarting */ }
      await sleep(1500);
    }
    return false;
  };

  const start = async () => {
    setError('');
    setStage(0);
    timer.current = setInterval(() => setStage((s) => (s < 2 ? s + 1 : s)), 900);
    let ok = false;
    try {
      await api.post(`/plugins/${pkg.key}/install`, {}, { timeout: 120000 });
      ok = true;
    } catch (err) {
      if (err.response) {
        clearInterval(timer.current);
        setStage(-1);
        setError(err.response.data?.message || 'The install failed.');
        return;
      }
      ok = true; // no response: the backend probably restarted mid-request — waitReady() confirms below
    }
    clearInterval(timer.current);
    setStage(3);
    // give a file-watching dev server a moment to notice the new files and restart, then wait for it
    await sleep(2500);
    if (!ok || !(await waitReady())) {
      setStage(-1);
      setError('Could not confirm the install. Check the backend terminal (is it running?), then reload this page.');
      return;
    }
    setStage(4);
    window.location.assign(pkg.next || '/admin');
  };

  const busy = stage >= 0;

  return (
    <div className="ondc-root space-y-6">
      <style>{STYLES}</style>

      {/* hero */}
      <section className="relative overflow-hidden rounded-[28px] bg-gradient-to-br from-teak via-[#2b1b10] to-[#1c1109] text-white shadow-[0_40px_80px_-40px_rgba(36,21,15,0.9)]">
        <div className="pointer-events-none absolute -top-24 -left-24 w-80 h-80 rounded-full bg-crimson/40 blur-3xl pw-anim" style={{ animation: 'pw-float 9s ease-in-out infinite' }} aria-hidden="true" />
        <div className="pointer-events-none absolute -bottom-28 right-10 w-96 h-96 rounded-full bg-gold/25 blur-3xl pw-anim" style={{ animation: 'pw-float 11s ease-in-out 1s infinite' }} aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0 opacity-40 [mask-image:radial-gradient(ellipse_at_20%_30%,black,transparent_70%)]" aria-hidden="true"
          style={{ backgroundImage: 'radial-gradient(circle at 1px 1px, rgba(255,255,255,0.22) 1px, transparent 0)', backgroundSize: '22px 22px' }} />

        <div className="relative grid lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] gap-8 items-center p-6 sm:p-10 xl:p-14">
          <div className="min-w-0">
            <div className="pw-rise flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-2 h-8 px-3.5 rounded-full bg-white/10 ring-1 ring-white/15 text-[11px] font-bold uppercase tracking-[0.18em] text-gold">
                <span className="relative flex w-2 h-2"><span className="absolute inset-0 rounded-full bg-gold animate-ping" /><span className="relative w-2 h-2 rounded-full bg-gold" /></span>
                {w.eyebrow || 'New plugin ready to install'}
              </span>
              {pkg.version && <span className="h-8 px-3 rounded-full bg-white/5 ring-1 ring-white/10 text-[11px] font-semibold text-white/70 inline-flex items-center">v{pkg.version}</span>}
            </div>

            <p className="pw-rise mt-6 text-[13px] font-bold uppercase tracking-[0.28em] text-white/60" style={{ animationDelay: '.05s' }}>{pkg.name}</p>
            <h1 className="pw-rise mt-2 font-display text-[34px] sm:text-[46px] xl:text-[54px] leading-[1.04] tracking-tight" style={{ animationDelay: '.1s' }}>
              {w.title || `Install ${pkg.name}`}
            </h1>
            {w.tagline && <p className="pw-rise mt-4 max-w-xl text-[15px] sm:text-[17px] leading-relaxed text-white/75" style={{ animationDelay: '.18s' }}>{w.tagline}</p>}

            <div className="pw-rise mt-8" style={{ animationDelay: '.26s' }}>
              {!pkg.canInstall ? (
                <div className="rounded-2xl bg-amber-400/10 ring-1 ring-amber-300/30 p-4 sm:p-5 max-w-xl">
                  <p className="flex items-center gap-2 text-[13.5px] font-bold text-amber-200"><AlertTriangle size={16} /> Can’t install from here</p>
                  <p className="mt-1.5 text-[13px] text-white/75">{pkg.reason}</p>
                </div>
              ) : busy ? (
                <div className="rounded-2xl bg-white/5 ring-1 ring-white/10 p-5 max-w-md">
                  <Installing stage={stage} failed={Boolean(error)} />
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" onClick={start}
                    className="group h-14 px-8 rounded-2xl bg-crimson text-white text-[16px] font-bold inline-flex items-center gap-3 shadow-[0_18px_40px_-14px_rgba(194,0,24,0.9)] hover:bg-crimson-hover hover:-translate-y-0.5 transition">
                    Start <ArrowRight size={19} className="transition-transform group-hover:translate-x-1" />
                  </button>
                  {onLater && (
                    <button type="button" onClick={onLater} className="h-14 px-6 rounded-2xl text-[14px] font-semibold text-white/70 hover:text-white hover:bg-white/5 transition">
                      Not now
                    </button>
                  )}
                </div>
              )}
              {error && <p className="mt-4 max-w-xl rounded-xl bg-crimson/20 ring-1 ring-crimson/40 px-4 py-3 text-[13px] text-white">{error}</p>}
              {pkg.canInstall && !busy && w.note && <p className="mt-4 text-[12.5px] text-white/50">{w.note}</p>}
              <p className="mt-3 inline-flex items-center gap-1.5 text-[11.5px] text-white/40"><Folder size={12} /> Found in {pkg.location}/src/plugins</p>
            </div>
          </div>

          <div className="hidden lg:block relative aspect-square max-w-[380px] w-full justify-self-center">
            <NetworkArt />
          </div>
        </div>
      </section>

      {/* features */}
      {Array.isArray(w.features) && w.features.length > 0 && (
        <section className="grid sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {w.features.map((f, i) => {
            const Icon = ICONS[f.icon] || Puzzle;
            return (
              <article key={f.title} className="pw-rise group relative overflow-hidden rounded-2xl bg-white border border-bark/10 p-5 shadow-[0_1px_2px_rgba(53,36,20,0.04),0_10px_28px_-18px_rgba(53,36,20,0.3)] hover:-translate-y-1 hover:shadow-[0_24px_48px_-24px_rgba(53,36,20,0.45)] transition"
                style={{ animationDelay: `${0.3 + i * 0.07}s` }}>
                <span className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-gold to-crimson origin-left scale-x-0 group-hover:scale-x-100 transition-transform duration-500" />
                <span className="w-11 h-11 rounded-xl bg-crimson/[0.08] text-crimson flex items-center justify-center"><Icon size={20} /></span>
                <h3 className="mt-4 font-display text-[18px] leading-snug text-teak">{f.title}</h3>
                <p className="mt-1.5 text-[13px] leading-relaxed text-bark/80">{f.text}</p>
              </article>
            );
          })}
        </section>
      )}

      {/* what happens next */}
      {Array.isArray(w.steps) && w.steps.length > 0 && (
        <section className="rounded-[24px] bg-[#F4ECDF] border border-bark/10 p-6 sm:p-8">
          <p className="text-[11px] font-bold uppercase tracking-[0.25em] text-crimson">What happens next</p>
          <ol className="mt-5 grid sm:grid-cols-2 lg:grid-cols-5 gap-4 relative">
            {w.steps.map((s, i) => (
              <li key={s.title} className="relative flex lg:flex-col gap-3 lg:gap-0">
                {i < w.steps.length - 1 && <span className="hidden lg:block absolute top-5 left-12 right-0 h-px bg-gradient-to-r from-crimson/40 to-bark/10" aria-hidden="true" />}
                <span className={`relative z-10 w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 font-display text-[16px] ${i === 0 ? 'bg-crimson text-white shadow-[0_0_0_6px_rgba(194,0,24,0.12)]' : 'bg-white text-teak ring-1 ring-bark/15'}`}>{i + 1}</span>
                <span className="lg:mt-3">
                  <span className="block text-[14px] font-bold text-teak">{s.title}</span>
                  <span className="block text-[12.5px] text-bark/75">{s.text}</span>
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** The page behind the sidebar entry: /admin/plugins/install[/<key>] — the named package, or the first one waiting. */
export function PluginInstallPage() {
  const { pathname } = useLocation();
  const list = usePendingPlugins();
  const key = pathname.startsWith(`${INSTALL_ROUTE}/`) ? decodeURIComponent(pathname.slice(INSTALL_ROUTE.length + 1)) : null;
  const pkg = (key && list.find((p) => p.key === key)) || list[0];

  if (!pkg) {
    return (
      <div className="ondc-root min-h-[50vh] flex items-center justify-center">
        <div className="text-center rounded-2xl bg-white border border-bark/10 px-8 py-10 max-w-sm">
          <span className="mx-auto w-12 h-12 rounded-2xl bg-crimson/10 text-crimson flex items-center justify-center"><PackageCheck size={20} /></span>
          <p className="mt-4 text-[15px] font-semibold text-teak">No plugin is waiting to be installed</p>
          <p className="mt-1 text-[13px] text-bark/65">Drop a plugin folder into backend/src/plugins or frontend/src/plugins, then reload this page.</p>
        </div>
      </div>
    );
  }
  return <PluginWelcome pkg={pkg} />;
}
