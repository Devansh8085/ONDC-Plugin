import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check, CheckCircle2, ChevronLeft, ChevronRight, Download, Gavel, History, ListChecks, Loader2, Lock, Mail,
  Maximize2, MessageSquare, Package, Phone, RefreshCw, Send, ShieldCheck, ShoppingBag, User, X
} from 'lucide-react';
import { notify } from '../host';
import {
  formatPaise,
  ondcErrorMessage,
  useOndcIssue,
  useOndcIssueAction,
  useOndcIssueActionOptions,
  usePushOndcIssueUpdate,
  useResendOndcIssue
} from '../api';
import { IssuePhoto, IssueStatusBadge, SlaChip } from './OndcIssueBits';
import { STAGES, STAGE_OF, actionLabel, formatWhen, initials, slaOf, turnOf, useNow } from './igm';
import { downloadIssueReport, refundOf } from './issueReport';
import { ErrorNote, cn } from './ondcUi';
import { OndcPageHeader } from './OndcPageHeader';
import { ONDC_BASE } from './constants';

/*
 * One complaint, everything about it, and what we decide.
 *
 * The decisions are NOT a free-text status: each button maps to one entry in the backend's IGM
 * state machine, which fixes both the respondent_action on the network and the
 * resolution.action_triggered riding with it. The options are fetched, not hardcoded, so the
 * buttons cannot drift from the machine that actually runs. A closed issue shows no decision
 * buttons — reopening is the complainant's move.
 */
export function OndcIssueDetail({ issueId }) {
  // Buyer replies arrive by callback; poll so the conversation is current.
  const { data: issue, isLoading, isError, error } = useOndcIssue(issueId, 30000);
  const { data: meta } = useOndcIssueActionOptions();
  const act = useOndcIssueAction(issueId);
  const resend = useResendOndcIssue(issueId);
  const pushUpdate = usePushOndcIssueUpdate(issueId);

  const [chosen, setChosen] = useState(null);
  const [note, setNote] = useState('');
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState([{ code: 'REFUND', short_desc: '', refund: '' }]);
  const [lightbox, setLightbox] = useState(null);
  const now = useNow();

  const metaRows = Array.isArray(meta) ? meta : [];
  // The trailing __resolution_codes__ / __quick_replies__ rows are vocabulary, not buttons.
  const actionOptions = metaRows.filter((o) => !String(o.action).startsWith('__'));
  const resolutionCodes = metaRows.find((o) => o.action === '__resolution_codes__')?.codes ?? [];
  const replyMeta = metaRows.find((o) => o.action === '__quick_replies__');
  const quickReplies = replyMeta?.replies ?? [];
  const ourName = replyMeta?.label || 'Seller';

  const updateOption = (index, patch) => setOptions(options.map((o, i) => (i === index ? { ...o, ...patch } : o)));

  const header = (
    <OndcPageHeader
      title={issue?.short_desc || 'Complaint'}
      subtitle={`IGM ticket ${issueId}`}
      backTo={`${ONDC_BASE}/issues`}
      backLabel="All issues"
      actions={issue && (
        <button type="button" onClick={() => {
          try { downloadIssueReport(issue, { seller: ourName }); } catch (e) { notify({ type: 'error', title: 'Could not open the report', text: e.message }); }
        }} className="h-8 px-3 rounded-xl bg-[#C20018] text-white text-[13px] font-semibold hover:bg-[#A80015] inline-flex items-center gap-1.5">
          <Download size={14} /> Download PDF
        </button>
      )}
    />
  );

  if (isLoading) return <div className="space-y-5">{header}<DetailSkeleton /></div>;
  if (isError || !issue) {
    return (
      <div className="space-y-5">
        {header}
        <ErrorNote>Could not load this issue. {error ? ondcErrorMessage(error) : ''}</ErrorNote>
      </div>
    );
  }

  const resolutions = issue.resolutions || [];
  const actions = issue.actions || [];
  const items = issue.items || [];
  const images = issue.issue_images || [];
  const accepted = resolutions.find((r) => r.id === issue.accepted_resolution_id);

  // RESOLVED leaves it resolved rather than closed: in IGM 2.0.0 the buyer closes.
  const closed = issue.status === 'CLOSED' || issue.status === 'RESOLVED';

  const submit = () => {
    if (!chosen) return;
    act.mutate(
      {
        action: chosen.action,
        short_desc: note,
        question_name: question,
        options: chosen.needs === 'options'
          ? options.map((o) => ({
            code: o.code,
            short_desc: o.short_desc,
            // Rupees in the box, paise on the wire.
            refund_paise: o.code === 'REFUND' ? Math.round(Number(o.refund || 0) * 100) : 0
          }))
          : []
      },
      {
        onSuccess: (res) => {
          if (res?.sent === false) notify({ type: 'error', title: 'Saved, but not delivered', text: 'The buyer app did not receive it.' });
          else notify({ title: `${chosen.label} sent`, text: 'Delivered to the buyer app.' });
          setChosen(null); setNote(''); setQuestion('');
        },
        onError: (err) => notify({ type: 'error', title: 'Could not send the decision', text: ondcErrorMessage(err) })
      }
    );
  };

  // A refund option must name a positive amount, and cannot exceed what the order cost.
  const refundOptions = chosen?.needs === 'options' ? options.filter((o) => o.code === 'REFUND') : [];
  const refundMissing = refundOptions.some((o) => !(Number(o.refund) > 0));
  const refundTooHigh = issue.order_total_paise != null
    && refundOptions.some((o) => Math.round(Number(o.refund || 0) * 100) > (issue.order_total_paise ?? 0));

  const resendNow = () => resend.mutate(undefined, {
    onSuccess: () => notify({ title: 'Current state resent to the buyer app' }),
    onError: (err) => notify({ type: 'error', title: 'Could not resend', text: ondcErrorMessage(err) })
  });
  const pushUpdateNow = () => pushUpdate.mutate(undefined, {
    onSuccess: () => notify({ title: 'on_update sent' }),
    onError: (err) => notify({ type: 'error', title: 'Could not send on_update', text: ondcErrorMessage(err) })
  });

  const itemsTotal = items.reduce((sum, item) => sum + (item.price_paise ?? 0) * (item.quantity || 1), 0);
  const turn = turnOf(issue);
  const sla = slaOf(issue, now);
  const step = STAGE_OF[issue.status] ?? 1;
  const anyError = act.isError || resend.isError || pushUpdate.isError;
  const notSent = act.data?.sent === false || resend.data?.sent === false || pushUpdate.data?.sent === false;

  const pushUpdateButton = (
    <button type="button" onClick={pushUpdateNow} disabled={pushUpdate.isPending || !issue.order_id}
      title={issue.order_id ? `Send on_update for order ${issue.order_id}` : 'No order is linked to this complaint'}
      className="w-full inline-flex items-center justify-center gap-1.5 h-9 px-3 text-xs font-semibold rounded-xl border border-[#5A4430]/15 bg-white text-[#6B5440] hover:text-[#C20018] hover:border-[#C20018]/40 disabled:opacity-50">
      <Send size={13} /> Send on_update
    </button>
  );

  return (
    <div className="space-y-5">
      {header}

      {/* Where the ticket stands, before anything else on the page. */}
      <section className="overflow-hidden rounded-2xl border border-[#5A4430]/10 bg-white shadow-[0_1px_2px_rgba(53,36,20,0.04),0_8px_24px_-12px_rgba(53,36,20,0.12)]">
        <div aria-hidden="true" className="h-1 bg-gradient-to-r from-[#C20018] via-[#C2A14A] to-[#352414]" />
        <div className="px-5 py-4 space-y-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <IssueStatusBadge status={issue.status} className="text-xs px-2.5 py-1" />
              {issue.level && (
                <span title={issue.level === 'GRIEVANCE' ? 'The buyer escalated this complaint' : undefined}
                  className={cn('inline-flex items-center px-2 py-0.5 rounded-full ring-1 ring-inset text-[11px] font-semibold',
                    issue.level === 'GRIEVANCE' ? 'bg-rose-50 text-rose-700 ring-rose-200' : 'bg-[#FBF8F2] text-[#6B5440] ring-[#5A4430]/15')}>
                  {issue.level === 'GRIEVANCE' ? 'Grievance (escalated)' : 'Issue'}
                </span>
              )}
              {(issue.issue_code || issue.sub_category || issue.category) && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full ring-1 ring-inset ring-[#5A4430]/15 bg-[#FBF8F2] text-[11px] font-semibold text-[#6B5440]">
                  {[issue.category, issue.issue_code ?? issue.sub_category].filter(Boolean).join(' · ')}
                </span>
              )}
              <SlaChip sla={sla} />
            </div>
            <h2 className="text-xl font-bold text-[#352414] leading-snug">{issue.short_desc ?? 'Complaint'}</h2>
            <p className="text-[11px] text-[#6B5440]/70">
              Ticket <span className="font-mono">{issue.issue_id}</span> · raised {formatWhen(issue.created_at)}
              {issue.updated_at && <> · updated {formatWhen(issue.updated_at)}</>}
              {issue.closed_at && <> · closed {formatWhen(issue.closed_at)}</>}
            </p>
          </div>

          <ol className="grid grid-cols-4 gap-1" aria-label="Ticket progress">
            {STAGES.map((label, i) => {
              const done = i < step || (i === step && step === STAGES.length - 1);
              const current = i === step && !done;
              return (
                <li key={label} className="flex flex-col gap-1.5">
                  <span className={cn('h-1.5 rounded-full', done ? 'bg-emerald-500' : current ? 'bg-[#C20018]' : 'bg-[#5A4430]/15')} />
                  <span className={cn('inline-flex items-center gap-1 text-[11px] font-bold', done ? 'text-emerald-700' : current ? 'text-[#C20018]' : 'text-[#6B5440]/40')}
                    aria-current={current ? 'step' : undefined}>
                    {done && <Check size={11} />}
                    {current && <Loader2 size={11} className="animate-spin" />}
                    {label}
                  </span>
                </li>
              );
            })}
          </ol>

          <p className={cn('rounded-xl px-3 py-2 text-xs border', turn.ours ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-[#FBF8F2] border-[#5A4430]/10 text-[#6B5440]')}>
            <span className="font-bold">{turn.title}.</span> {turn.detail}
          </p>
        </div>
      </section>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-5">
          <IgmCard title="The complaint" icon={MessageSquare}>
            {issue.long_desc
              ? <p className="text-sm text-[#352414] whitespace-pre-wrap leading-relaxed">{issue.long_desc}</p>
              : <p className="text-xs text-[#6B5440]/70">The buyer gave no further detail.</p>}
            {images.length > 0 && (
              <div className="mt-4">
                <p className="text-[11px] font-semibold text-[#6B5440]/70 uppercase tracking-wider mb-2">Photos from the buyer ({images.length})</p>
                <div className="flex gap-2 flex-wrap">
                  {images.map((src, index) => (
                    <button key={src} type="button" onClick={() => setLightbox({ images, index })} aria-label={`View photo ${index + 1}`}
                      className="group relative block rounded-xl overflow-hidden border border-[#5A4430]/10 hover:ring-2 hover:ring-[#C20018]/30 transition cursor-zoom-in">
                      <IssuePhoto src={src} alt="Sent by the buyer" className="h-24 w-24 object-cover group-hover:scale-105 transition-transform" />
                      <span className="absolute inset-0 flex items-center justify-center bg-black/0 group-hover:bg-black/25 transition">
                        <Maximize2 size={16} className="text-white opacity-0 group-hover:opacity-100 transition" />
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </IgmCard>

          <IgmCard title={`Items complained about${items.length ? ` (${items.length})` : ''}`} icon={Package}>
            {items.length === 0 ? (
              <p className="text-xs text-[#6B5440]/70">No items recorded against this issue{issue.order_id ? '. The complaint is about the order as a whole.' : '.'}</p>
            ) : (
              <ul className="divide-y divide-[#5A4430]/10 -mx-5 -my-4">
                {items.map((item) => (
                  <li key={item.id} className="flex items-center gap-3 px-5 py-3">
                    {item.image ? (
                      <img src={item.image} alt={item.name ?? item.id} className="h-14 w-14 rounded-xl object-cover border border-[#5A4430]/10 flex-shrink-0" />
                    ) : (
                      <div className="h-14 w-14 rounded-xl bg-[#F4EEE4] border border-[#5A4430]/10 flex-shrink-0 flex items-center justify-center"><Package size={18} className="text-[#6B5440]/40" /></div>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-[#352414] truncate">{item.name ?? item.id}</p>
                      <p className="text-[11px] text-[#6B5440]/60 font-mono">{item.id}</p>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <p className="text-sm font-bold text-[#352414] tabular-nums">{formatPaise(item.price_paise)}</p>
                      <p className="text-[11px] text-[#6B5440]/60">qty {item.quantity}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {items.length > 1 && (
              <div className="flex justify-between border-t border-[#5A4430]/10 -mx-5 px-5 pt-3 mt-4 text-xs">
                <span className="text-[#6B5440]/70">Value of items complained about</span>
                <span className="font-bold text-[#352414] tabular-nums">{formatPaise(itemsTotal)}</span>
              </div>
            )}
          </IgmCard>

          <IgmCard title="Conversation" icon={History} aside={actions.length ? `${actions.length} step${actions.length === 1 ? '' : 's'}` : undefined}>
            {actions.length === 0 ? (
              <p className="text-xs text-[#6B5440]/70">Nothing recorded yet.</p>
            ) : (
              <ol className="space-y-4">
                {actions.map((entry, i) => {
                  const buyer = entry.actor === 'BUYER';
                  const photos = entry.images || [];
                  return (
                    <li key={i} className={cn('flex items-end gap-2.5', !buyer && 'flex-row-reverse')}>
                      <span title={buyer ? 'Buyer' : ourName}
                        className={cn('flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-[11px] font-bold shadow-sm',
                          buyer ? 'bg-amber-100 text-amber-900' : 'bg-gradient-to-br from-[#C20018] to-[#352414] text-white')}>
                        {buyer ? initials(issue.complainant_name) : initials(ourName)}
                      </span>
                      <div className={cn('max-w-[85%] sm:max-w-[75%] flex flex-col', buyer ? 'items-start' : 'items-end')}>
                        <span className="mb-1 px-1 text-[10px] font-bold uppercase tracking-wider text-[#6B5440]/60">
                          {buyer ? (issue.complainant_name ?? 'Buyer') : ourName} · {actionLabel(entry.action)}
                        </span>
                        <div className={cn('rounded-2xl px-4 py-2.5 shadow-sm', buyer ? 'rounded-bl-md bg-white border border-[#5A4430]/10 text-[#352414]' : 'rounded-br-md bg-[#C20018] text-white')}>
                          {entry.short_desc
                            ? <p className="text-[13px] leading-relaxed whitespace-pre-wrap">{entry.short_desc}</p>
                            : <p className={cn('text-xs italic', buyer ? 'text-[#6B5440]/60' : 'text-white/75')}>{actionLabel(entry.action)}</p>}
                          {photos.length > 0 && (
                            <div className="flex gap-1.5 mt-2 flex-wrap">
                              {photos.map((src, index) => (
                                <button key={src} type="button" onClick={() => setLightbox({ images: photos, index })} aria-label={`View photo ${index + 1}`} className="cursor-zoom-in">
                                  <IssuePhoto src={src} alt="Sent with this action" className="h-16 w-16 object-cover rounded-xl ring-2 ring-white/60 hover:scale-105 transition-transform" />
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                        <span className="mt-1 px-1 text-[10px] text-[#6B5440]/60" title={entry.created_at}>
                          {formatWhen(entry.created_at)}
                          {entry.name && <span className="font-mono"> · {entry.name}</span>}
                          {/* Which question this answers, or which option it acts on. */}
                          {entry.ref_id && <span className="font-mono"> → {entry.ref_id}</span>}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </IgmCard>
        </div>

        <div className="space-y-5">
          <IgmCard title="Buyer" icon={User}>
            <div className="flex items-center gap-3">
              <span className="h-10 w-10 rounded-full bg-amber-100 text-amber-800 flex items-center justify-center text-sm font-bold flex-shrink-0">{initials(issue.complainant_name)}</span>
              <div className="min-w-0">
                <p className="text-sm font-bold text-[#352414] truncate">{issue.complainant_name ?? 'Unnamed buyer'}</p>
                <p className="text-[11px] text-[#6B5440]/60">Complainant</p>
              </div>
            </div>
            <div className="space-y-1.5 mt-3 text-xs">
              <ContactRow icon={Phone} value={issue.complainant_phone} href={issue.complainant_phone ? `tel:${issue.complainant_phone}` : undefined} />
              <ContactRow icon={Mail} value={issue.complainant_email} href={issue.complainant_email ? `mailto:${issue.complainant_email}` : undefined} />
            </div>
            {issue.order_id && (
              <Link to={`${ONDC_BASE}/orders/${encodeURIComponent(issue.order_id)}`}
                className="group mt-4 flex items-center gap-3 rounded-xl border border-[#5A4430]/10 px-3 py-2.5 hover:border-[#C20018]/40 hover:bg-[#FBF8F2] transition">
                <span className="h-8 w-8 rounded-lg bg-[#F4EEE4] text-[#6B5440] flex items-center justify-center flex-shrink-0"><ShoppingBag size={15} /></span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-[#352414] font-mono truncate">{issue.order_id}</p>
                  <p className="text-[11px] text-[#6B5440]/60 mt-0.5">{issue.order_state ?? '—'}{issue.order_total_paise != null && ` · ${formatPaise(issue.order_total_paise)}`}</p>
                </div>
                <ChevronRight size={15} className="text-[#6B5440]/30 group-hover:text-[#C20018]" />
              </Link>
            )}
          </IgmCard>

          {issue.gro && (
            <IgmCard title="Grievance officer" icon={ShieldCheck}>
              <div className="flex items-center gap-3">
                <span className="h-10 w-10 rounded-full bg-gradient-to-br from-[#C20018] to-[#352414] text-white flex items-center justify-center text-sm font-bold flex-shrink-0">{initials(issue.gro.name)}</span>
                <div className="min-w-0">
                  <p className="text-sm font-bold text-[#352414] truncate">{issue.gro.name ?? 'Not configured'}</p>
                  <p className="text-[11px] text-[#6B5440]/60">Named on every on_issue we send</p>
                </div>
              </div>
              <div className="space-y-1.5 mt-3 text-xs">
                <ContactRow icon={Phone} value={issue.gro.phone} href={issue.gro.phone ? `tel:${issue.gro.phone}` : undefined} />
                <ContactRow icon={Mail} value={issue.gro.email} href={issue.gro.email ? `mailto:${issue.gro.email}` : undefined} />
              </div>
            </IgmCard>
          )}

          <IgmCard title="Your decision" icon={Gavel} accent>
            {closed ? (
              <div className="text-xs text-[#6B5440] space-y-2">
                <p className="flex items-center gap-1.5 font-bold text-[#352414]">
                  <CheckCircle2 size={15} className="text-emerald-600" />
                  {issue.status === 'CLOSED' ? 'Closed by the buyer' : 'Resolved'}{issue.resolution_action ? ` — ${issue.resolution_action}` : ''}
                </p>
                {issue.resolution && <p>{issue.resolution}</p>}
                {issue.refund_amount_paise ? <p>Refund: {formatPaise(issue.refund_amount_paise)}</p> : null}
                <p className="text-[#6B5440]/60">Closing and reopening are the buyer&rsquo;s to do, not ours.</p>
                {/* The settlement step fires on its own when the buyer closes; this replays it. */}
                {pushUpdateButton}
              </div>
            ) : !issue.can_reply ? (
              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                No reply channel was recorded for this issue, so a decision could not be delivered. It was raised before the node stored one.
              </p>
            ) : (
              <div className="space-y-2">
                {actionOptions.length === 0 && <p className="text-xs text-[#6B5440]/60">Loading the available decisions…</p>}
                {actionOptions.map((option) => {
                  const blocked = blockedReason(option, issue);
                  const selected = chosen?.action === option.action;
                  return (
                    <button key={option.action} type="button" disabled={!!blocked} title={blocked ?? undefined}
                      onClick={() => {
                        setChosen(option);
                        setNote(option.default_desc || '');
                        setQuestion('');
                        setOptions([{ code: 'REFUND', short_desc: '', refund: '' }]);
                      }}
                      className={cn('w-full flex items-start gap-2.5 text-left px-3 py-2.5 rounded-xl border text-xs font-bold transition-colors',
                        blocked ? 'bg-[#FBF8F2] text-[#6B5440]/40 border-[#5A4430]/10 cursor-not-allowed'
                          : selected ? 'bg-[#C20018] text-white border-[#C20018] shadow-sm'
                            : 'bg-white text-[#352414] border-[#5A4430]/15 hover:border-[#C20018]/40 hover:bg-[#FBF8F2]')}>
                      <span aria-hidden="true" className={cn('mt-0.5 h-3.5 w-3.5 rounded-full border-2 flex-shrink-0',
                        !blocked && selected ? 'border-white bg-white ring-2 ring-inset ring-[#C20018]' : 'border-[#5A4430]/25')} />
                      <span className="min-w-0">
                        {option.label}
                        <span className={cn('block font-normal mt-0.5', selected && !blocked ? 'text-white/80' : 'text-[#6B5440]/60')}>
                          {blocked
                            ? <span className="inline-flex items-center gap-1"><Lock size={11} />{blocked}</span>
                            : `sends ${option.action} · issue becomes ${option.status}`}
                        </span>
                      </span>
                    </button>
                  );
                })}

                {chosen && (
                  <div className="pt-2 space-y-2">
                    <div>
                      <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={4} placeholder="What the buyer will be told" aria-label="Message to the buyer"
                        className="w-full text-xs rounded-xl border border-[#5A4430]/15 px-3 py-2 text-[#352414] focus:outline-none focus:border-[#C20018] focus:ring-4 focus:ring-[#C20018]/10" />
                      <div className="flex items-center justify-between mt-1">
                        <span className="text-[10px] font-bold text-[#6B5440]/50 uppercase tracking-wider">Quick replies</span>
                        <span className={cn('text-[10px] tabular-nums', note.trim() ? 'text-[#6B5440]/50' : 'text-amber-700')}>{note.trim() ? `${note.length} characters` : 'Write a message'}</span>
                      </div>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {quickReplies.map((reply) => (
                          <button key={reply.label} type="button" onClick={() => setNote(reply.text)} title={reply.text}
                            className="px-2 py-1 rounded-md border border-[#5A4430]/15 bg-[#FBF8F2] text-[10px] font-semibold text-[#6B5440] hover:border-[#C20018]/40 hover:text-[#C20018]">
                            {reply.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {chosen.needs === 'question' && (
                      <input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Question tag (blank → INFO001, INFO002…)"
                        className="w-full text-xs rounded-xl border border-[#5A4430]/15 px-3 py-2 text-[#352414] focus:outline-none focus:border-[#C20018]" />
                    )}

                    {chosen.needs === 'options' && (
                      <div className="space-y-2">
                        <p className="text-[11px] text-[#6B5440]/70">The buyer picks one of these. A refund must name its amount.</p>
                        {options.map((option, i) => {
                          const badRefund = option.refund && (!(Number(option.refund) > 0)
                            || (issue.order_total_paise != null && Math.round(Number(option.refund) * 100) > issue.order_total_paise));
                          return (
                            <div key={i} className="flex gap-1.5">
                              <select value={option.code} onChange={(e) => updateOption(i, { code: e.target.value })}
                                className="text-xs rounded-lg border border-[#5A4430]/15 px-2 py-2 text-[#352414] bg-white">
                                {resolutionCodes.map((code) => <option key={code} value={code}>{code}</option>)}
                              </select>
                              {option.code === 'REFUND' && (
                                <input value={option.refund} onChange={(e) => updateOption(i, { refund: e.target.value })} inputMode="decimal" placeholder="₹"
                                  aria-label="Refund amount in rupees"
                                  className={cn('w-20 text-xs rounded-lg border px-2 py-2', badRefund ? 'border-rose-300 bg-rose-50' : 'border-[#5A4430]/15')} />
                              )}
                              <input value={option.short_desc} onChange={(e) => updateOption(i, { short_desc: e.target.value })} placeholder="How it reads to the buyer"
                                className="flex-1 min-w-0 text-xs rounded-lg border border-[#5A4430]/15 px-2 py-2" />
                              {options.length > 1 && (
                                <button type="button" onClick={() => setOptions(options.filter((_, j) => j !== i))} aria-label="Remove option"
                                  className="px-2 text-[#6B5440]/60 hover:text-[#C20018]"><X size={13} /></button>
                              )}
                            </div>
                          );
                        })}
                        <button type="button" onClick={() => setOptions([...options, { code: 'REPLACEMENT', short_desc: '', refund: '' }])}
                          className="text-[11px] font-bold text-[#C20018]">+ another option</button>
                        {issue.order_total_paise != null && refundOptions.length > 0 && (
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className={refundTooHigh ? 'text-[#DC2626] font-bold' : 'text-[#6B5440]/70'}>
                              {refundTooHigh ? 'Refund is more than the order total' : `Order total ${formatPaise(issue.order_total_paise)}`}
                            </span>
                            {refundOptions.length === 1 && (
                              <button type="button" className="font-bold text-[#C20018] hover:underline"
                                onClick={() => updateOption(options.findIndex((o) => o.code === 'REFUND'), { refund: String((issue.order_total_paise ?? 0) / 100) })}>
                                Full refund
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {chosen.needs === 'accepted' && accepted && (
                      <p className="text-[11px] text-[#6B5440] bg-[#FBF8F2] border border-[#5A4430]/10 rounded-lg px-3 py-2">
                        Delivering <strong>{accepted.descriptor?.code}</strong> — the option the buyer accepted. It is not ours to change.
                      </p>
                    )}

                    <div className="rounded-xl bg-[#FBF8F2] border border-[#5A4430]/10 px-3 py-2 text-[11px] text-[#6B5440] space-y-0.5">
                      <p>Sends <span className="font-mono font-bold text-[#352414]">{chosen.action}</span>{issue.bap_id && <> to <span className="font-mono">{issue.bap_id}</span></>}</p>
                      <p>Issue becomes <span className="font-bold text-[#352414]">{chosen.status}</span></p>
                    </div>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setChosen(null)}
                        className="h-9 px-3 text-xs font-semibold rounded-xl border border-[#5A4430]/15 bg-white text-[#6B5440] hover:text-[#352414]">Cancel</button>
                      <button type="button" onClick={submit} disabled={act.isPending || refundMissing || refundTooHigh}
                        title={refundMissing ? 'Every refund option needs an amount' : refundTooHigh ? 'Refund is more than the order total' : undefined}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 h-9 px-3 text-xs font-semibold rounded-xl bg-[#C20018] text-white hover:bg-[#A80015] disabled:opacity-50 disabled:cursor-not-allowed">
                        {act.isPending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                        {act.isPending ? 'Sending…' : `Send ${chosen.action}`}
                      </button>
                    </div>
                  </div>
                )}

                <button type="button" onClick={resendNow} disabled={resend.isPending}
                  className="w-full inline-flex items-center justify-center gap-1.5 h-9 px-3 text-xs font-semibold rounded-xl border border-[#5A4430]/15 bg-white text-[#6B5440] hover:text-[#C20018] hover:border-[#C20018]/40 disabled:opacity-50">
                  <RefreshCw size={13} className={resend.isPending ? 'animate-spin' : ''} /> Resend current state
                </button>
                {/* The step after a closure; fires on its own when the buyer closes a resolved complaint. */}
                {pushUpdateButton}
              </div>
            )}

            {(act.data || resend.data || pushUpdate.data || anyError) && (
              <p className={cn('mt-3 text-[11px]', anyError || notSent ? 'text-amber-800' : 'text-[#6B5440]')}>
                {anyError ? 'The request failed. The protocol log has the detail.' : (act.data?.detail ?? resend.data?.detail ?? pushUpdate.data?.detail)}
              </p>
            )}
          </IgmCard>

          {resolutions.length > 0 && (
            <IgmCard title="Options offered" icon={ListChecks}>
              <ul className="space-y-2">
                {resolutions.filter((r) => r.descriptor?.code !== 'PARENT').map((option) => (
                  <li key={option.id} className={cn('rounded-xl border px-3 py-2.5 text-xs', option.id === issue.accepted_resolution_id ? 'border-emerald-300 bg-emerald-50' : 'border-[#5A4430]/10')}>
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-bold text-[#352414]">{option.descriptor?.code}</p>
                      {option.id === issue.accepted_resolution_id && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700"><CheckCircle2 size={13} /> Buyer accepted</span>
                      )}
                    </div>
                    {option.descriptor?.short_desc && <p className="text-[#6B5440] mt-0.5">{option.descriptor.short_desc}</p>}
                    {refundOf(option) && <p className="mt-1 font-bold text-[#352414] tabular-nums">Refund ₹{refundOf(option)}</p>}
                  </li>
                ))}
              </ul>
            </IgmCard>
          )}
        </div>
      </div>

      {lightbox && (
        <Lightbox images={lightbox.images} index={lightbox.index} title={issue.short_desc ?? 'Complaint photos'}
          onClose={() => setLightbox(null)} onIndex={(index) => setLightbox({ ...lightbox, index })} />
      )}
    </div>
  );
}

/**
 * Why a decision cannot be taken yet, or null. Mirrors the backend's refusals rather than hiding
 * them. Offering again is allowed: after a rejection or an escalation the next step IS a new offer.
 */
function blockedReason(option, issue) {
  if (option.needs === 'accepted') {
    if (!(issue.resolutions || []).length) return 'offer options first';
    if (!issue.accepted_resolution_id) return 'waiting for the buyer to choose';
  }
  return null;
}

function IgmCard({ title, icon: Icon, aside, accent, children }) {
  return (
    <section className={cn('overflow-hidden rounded-2xl border border-[#5A4430]/10 bg-white shadow-[0_1px_2px_rgba(53,36,20,0.04),0_8px_24px_-12px_rgba(53,36,20,0.12)]', accent && 'ring-1 ring-[#D99A1B]/30')}>
      {accent && <div aria-hidden="true" className="h-1 bg-gradient-to-r from-[#C20018] via-[#C2A14A] to-[#352414]" />}
      <header className="flex items-center gap-2.5 px-5 py-3 border-b border-[#5A4430]/10 bg-[#FBF8F2]/50">
        {Icon && <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#C20018]/10 text-[#C20018]"><Icon size={14} /></span>}
        <h3 className="text-[15px] font-bold text-[#352414] flex-1 leading-none">{title}</h3>
        {aside && <span className="rounded-full bg-[#F4EEE4] px-2 py-0.5 text-[10px] font-bold text-[#6B5440]">{aside}</span>}
      </header>
      <div className="px-5 py-4">{children}</div>
    </section>
  );
}

function ContactRow({ icon: Icon, value, href }) {
  if (!value) return null;
  const body = <><Icon size={13} className="text-[#6B5440]/50" /><span className="truncate">{value}</span></>;
  return href
    ? <a href={href} className="flex items-center gap-2 text-[#352414] hover:text-[#C20018]">{body}</a>
    : <div className="flex items-center gap-2 text-[#352414]">{body}</div>;
}

/** Minimal full-screen photo viewer with ←/→ and Esc. */
function Lightbox({ images, index, title, onClose, onIndex }) {
  const count = images.length;
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight' && count > 1) onIndex((index + 1) % count);
      if (e.key === 'ArrowLeft' && count > 1) onIndex((index - 1 + count) % count);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, count, onClose, onIndex]);
  return (
    <div className="fixed inset-0 z-[70] bg-black/85 flex flex-col" onClick={onClose} role="dialog" aria-label={title}>
      <div className="flex items-center justify-between px-4 py-3 text-white/90 text-sm">
        <span className="truncate">{title} · {index + 1} / {count}</span>
        <button type="button" onClick={onClose} aria-label="Close" className="w-9 h-9 rounded-full hover:bg-white/10 flex items-center justify-center"><X size={20} /></button>
      </div>
      <div className="flex-1 flex items-center justify-center px-4 pb-6 relative" onClick={(e) => e.stopPropagation()}>
        {count > 1 && (
          <button type="button" onClick={() => onIndex((index - 1 + count) % count)} aria-label="Previous photo"
            className="absolute left-3 w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center"><ChevronLeft size={22} /></button>
        )}
        <IssuePhoto src={images[index]} alt="Photo sent by the buyer" className="max-h-[80vh] max-w-full object-contain rounded-lg" />
        {count > 1 && (
          <button type="button" onClick={() => onIndex((index + 1) % count)} aria-label="Next photo"
            className="absolute right-3 w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center"><ChevronRight size={22} /></button>
        )}
      </div>
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="space-y-5" aria-busy="true" aria-label="Loading issue">
      <div className="bg-white border border-[#5A4430]/10 rounded-2xl p-5 space-y-3">
        <div className="h-5 w-40 rounded-full bg-[#F4EEE4] animate-pulse" />
        <div className="h-6 w-2/3 rounded bg-[#F4EEE4] animate-pulse" />
        <div className="h-12 w-full rounded-xl bg-[#F4EEE4] animate-pulse" />
      </div>
      <div className="grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-5">
          <div className="h-40 rounded-2xl bg-[#F4EEE4]/70 animate-pulse" />
          <div className="h-56 rounded-2xl bg-[#F4EEE4]/70 animate-pulse" />
        </div>
        <div className="space-y-5">
          <div className="h-36 rounded-2xl bg-[#F4EEE4]/70 animate-pulse" />
          <div className="h-64 rounded-2xl bg-[#F4EEE4]/70 animate-pulse" />
        </div>
      </div>
    </div>
  );
}
