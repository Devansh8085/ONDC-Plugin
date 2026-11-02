import React, { useRef, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, PackagePlus, RefreshCw, Sparkles } from 'lucide-react';
import { useOndcBridge, ondcErrorMessage } from '../api';
import { OndcPageHeader } from './OndcPageHeader';
import { OndcBridgeMap } from './OndcBridgeMap';
import { OndcAiPanel } from './OndcAiPanel';
import { useOndcSetup } from '../setupState';
import { ErrorNote, Section, Spinner, btn, cn } from './ondcUi';

/*
 * Switch: the MetaConsole Switch inside this website. First its live map (website ↔ switch ↔ ONDC),
 * then the story behind it: what the website already had, what was added for ONDC, what is still
 * missing, and what the switch is doing right now. Everything comes from /health/bridge.
 */

const TONE = {
  ok: 'bg-[#E6F4EA] text-[#15803D]',
  gold: 'bg-[#F7EFD9] text-[#8A6D24]',
  warn: 'bg-[#FEF6E4] text-[#B45309]',
  info: 'bg-[#E8EFFC] text-[#1D4ED8]',
  crimson: 'bg-[#FBEAEC] text-[#C20018]'
};

const Group = ({ title, detail, items, tone = 'gold' }) => (
  <div className="py-3 border-b border-dashed border-[#EAE0CE] last:border-0">
    <div className="flex flex-wrap items-center gap-2">
      <b className="text-[13.5px] text-[#352414]">{title}</b>
      {items && <span className={cn('text-[10.5px] font-bold px-2 py-0.5 rounded-full', TONE[tone])}>{items.length}</span>}
    </div>
    {detail && <p className="text-[12.5px] text-[#6B5440] mt-0.5">{detail}</p>}
    {items && items.length > 0 && (
      <ul className="mt-1.5 flex flex-wrap gap-1.5">
        {items.map((it) => <li key={it} className="text-[11.5px] font-mono px-2 py-0.5 rounded-md bg-white border border-[#EAE0CE] break-all">{it}</li>)}
      </ul>
    )}
  </div>
);

export function OndcHealthPage() {
  const bridge = useOndcBridge();
  const b = bridge.data;
  const s = b?.story;
  // MetaConsole AI lives on this page (admins only): "Fix with MetaConsole AI" opens the right tab
  const setup = useOndcSetup();
  const [aiTab, setAiTab] = useState('catalog');
  const aiRef = useRef(null);
  const openAi = (tab) => {
    setAiTab(tab);
    setTimeout(() => aiRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  const productGaps = s ? s.missing.some((m) => m.label === 'Product data needed for ONDC') : false;

  return (
    <div className="space-y-5">
      <OndcPageHeader
        title="Switch"
        subtitle="How the MetaConsole Switch connects your website to ONDC — what your site had, what was added, what is missing and what the switch is doing — and MetaConsole AI to fix what is missing."
        actions={(
          <button type="button" className={btn.secondary} onClick={bridge.refetch} disabled={bridge.isFetching}>
            <RefreshCw size={14} className={bridge.isFetching ? 'animate-spin' : ''} /> {bridge.isFetching ? 'Reading…' : 'Refresh'}
          </button>
        )}
      />

      <OndcBridgeMap bridge={bridge} />

      {bridge.isError && <ErrorNote>{ondcErrorMessage(bridge.error, 'Could not read the switch.')}</ErrorNote>}
      {bridge.isLoading && <Spinner label="Reading your website…" />}

      {s && (
        <>
          <div className="grid gap-5 lg:grid-cols-2 items-start">
            <Section
              title="What your website already had"
              icon={CheckCircle2}
              subtitle={`${s.had.length} part(s) of your website the switch works with directly${b.connector === 'mapping' ? ', through your data mapping' : ''}.`}
            >
              <ul>
                {s.had.map((h) => (
                  <li key={h.label} className="flex items-start gap-3 py-2.5 border-b border-dashed border-[#EAE0CE] last:border-0">
                    <span className={cn('flex-none w-7 h-7 rounded-full grid place-items-center', TONE.ok)}><CheckCircle2 size={15} /></span>
                    <div className="min-w-0">
                      <b className="text-[13.5px] text-[#352414]">{h.label}</b>
                      <p className="text-[12px] text-[#6B5440] break-words"><code className="text-[11.5px]">{h.tables.join(' + ')}</code> · {h.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </Section>

            <div className="space-y-5">
              <Section title="What was added for ONDC" icon={PackagePlus} subtitle="Added next to your tables. Nothing your website uses was changed.">
                {s.added.map((a) => <Group key={a.label} title={a.label} detail={a.detail} items={a.items} tone="gold" />)}
              </Section>

              <Section
                title="What is still missing"
                icon={AlertTriangle}
                subtitle={s.missing.length ? 'Not broken, but these limit what reaches ONDC.' : 'Nothing: your website gives the switch everything it needs.'}
              >
                {s.missing.length
                  ? s.missing.map((m) => (
                    <div key={m.label}>
                      <Group title={m.label} detail={m.detail} items={m.items} tone={m.tone || 'warn'} />
                      {setup.canSetup && (
                        <button type="button" className={cn(btn.gold, 'mb-3')} onClick={() => openAi(m.label === 'Product data needed for ONDC' ? 'catalog' : 'mapping')}>
                          <Sparkles size={14} /> Fix with MetaConsole AI
                        </button>
                      )}
                    </div>
                  ))
                  : <p className="text-[13px] text-[#15803D] font-semibold">Everything the switch needs is in place.</p>}
              </Section>
            </div>
          </div>

          {setup.canSetup && (
            <div ref={aiRef} className="scroll-mt-4">
              <OndcAiPanel tab={aiTab} onTab={setAiTab} onFixed={bridge.refetch} missing={productGaps} />
            </div>
          )}

          <Section title="What the switch is doing in your website" icon={Activity} subtitle="Right now, with live numbers from your tables.">
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {b.switch.map((op) => (
                <li key={op.id} className="rounded-2xl border border-[#EAE0CE] bg-[#FBF8F2] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <b className="text-[14px] text-[#352414]">{op.label}</b>
                    <span className={cn('text-[10.5px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap', op.dir === 'in' ? TONE.crimson : TONE.gold)}>
                      {{ out: 'website → ONDC', in: 'ONDC → website', both: 'both ways' }[op.dir]}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[13px] text-[#352414]">{op.now}</p>
                  <p className="mt-1 text-[11.5px] text-[#A8957F]">{op.does}</p>
                </li>
              ))}
            </ul>
          </Section>
        </>
      )}
    </div>
  );
}
