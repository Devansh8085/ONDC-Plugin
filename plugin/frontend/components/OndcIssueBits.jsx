import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, CircleDot, Clock, HelpCircle, ImageOff, Loader2, MessageSquareReply, ShieldCheck } from 'lucide-react';
import { cn } from './ondcUi';
import { STATUS_LABEL } from './igm';

/*
 * Shared pieces of the IGM screens: how a status looks, and how close an issue is to its response
 * deadline. ONDC scores the node on answering in time, so both the queue and the detail lead with it.
 */

const STATUS = {
  OPEN: { className: 'bg-amber-50 text-amber-800 ring-amber-200', icon: CircleDot },
  PROCESSING: { className: 'bg-sky-50 text-sky-800 ring-sky-200', icon: Loader2 },
  INFO_REQUESTED: { className: 'bg-violet-50 text-violet-800 ring-violet-200', icon: HelpCircle },
  RESOLUTION_PROPOSED: { className: 'bg-indigo-50 text-indigo-800 ring-indigo-200', icon: MessageSquareReply },
  RESOLVED: { className: 'bg-emerald-50 text-emerald-800 ring-emerald-200', icon: ShieldCheck },
  CLOSED: { className: 'bg-slate-100 text-slate-700 ring-slate-300', icon: CheckCircle2 }
};

export function IssueStatusBadge({ status, className }) {
  const meta = STATUS[status] ?? { className: 'bg-[#5A4430]/5 text-[#6B5440] ring-[#5A4430]/15', icon: CircleDot };
  const Icon = meta.icon;
  return (
    <span className={cn('inline-flex items-center gap-1 px-2 py-0.5 rounded-full ring-1 ring-inset text-[11px] font-semibold whitespace-nowrap', meta.className, className)}>
      <Icon size={11} />
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function SlaChip({ sla, className }) {
  if (!sla || sla.kind === 'none') return null;
  return (
    <span className={cn('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap ring-1 ring-inset',
      sla.kind === 'overdue' && 'bg-rose-50 text-rose-700 ring-rose-200',
      sla.kind === 'soon' && 'bg-amber-50 text-amber-800 ring-amber-200',
      sla.kind === 'ok' && 'bg-[#FBF8F2] text-[#6B5440] ring-[#5A4430]/15',
      className)}>
      {sla.kind === 'overdue' ? <AlertTriangle size={11} /> : <Clock size={11} />}
      {sla.label}
    </span>
  );
}

/** The response clock as a ring: how much of the window is gone, with the time left in the middle. */
export function SlaRing({ used, sla, size = 52 }) {
  if (used == null || !sla || sla.kind === 'none') return null;
  const stroke = size >= 64 ? 6 : 5;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const colour = sla.kind === 'overdue' ? '#C20018' : used >= 0.66 ? '#D97706' : '#059669';
  const centre = sla.kind === 'overdue' ? 'late' : sla.label.replace('Due in ', '').split(' ')[0];
  return (
    <div className="relative flex-shrink-0" style={{ width: size, height: size }} title={sla.label}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} stroke="#F3EFE9" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round"
          stroke={colour} strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0.04, used))}
          className="transition-[stroke-dashoffset] duration-700" />
      </svg>
      <span className={cn('absolute inset-0 flex items-center justify-center font-bold tabular-nums', size >= 64 ? 'text-sm' : 'text-[11px]', sla.kind === 'overdue' ? 'text-[#DC2626]' : 'text-[#352414]')}>
        {centre}
      </span>
    </div>
  );
}

/** A buyer-supplied photo; a broken link shows a small placeholder instead of the alt text. */
export function IssuePhoto({ src, alt, className }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return (
      <span className={cn('flex items-center justify-center bg-[#F4EEE4] text-[#6B5440]/50', className)} title={`Image unavailable: ${src}`}>
        <ImageOff size={16} />
      </span>
    );
  }
  return <img src={src} alt={alt} className={className} onError={() => setBroken(true)} />;
}
