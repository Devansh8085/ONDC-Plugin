import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check, CheckCircle2, ChevronLeft, ChevronRight, Download, Gavel, History, ListChecks, Loader2, Lock, Mail, Maximize2, MessageSquare, Package, Phone, RefreshCw, Send, ShieldCheck, ShoppingBag, User, X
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
import { IssuePhoto, SlaChip } from './OndcIssueBits';
import { GROUP_TONE, PRIORITY_TONE } from './OndcIssuesTable';
import { Pill, useListFont } from './OndcListKit';
import { STAGES, STAGE_OF, STATUS_LABEL, actionLabel, formatWhen, groupOf, initials, priorityOf, slaOf, turnOf, useNow } from './igm';
import { downloadIssueReport, refundOf } from './issueReport';
import { ErrorNote, cn } from './ondcUi';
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
  useListFont();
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

  const header = <IssueHeader issue={issue} issueId={issueId} seller={ourName} now={now} />;

  if (isLoading) return <div className="ol">{header}<DetailSkeleton /></div>;
  if (isError || !issue) {
    return (
      <div className="ol">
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
    <div className="ol">
      {header}

      {/* Where the ticket stands, before anything else on the page. */}
      <section className="ol-card oi-stage">
        <div className="space-y-4">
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

      <div className="oi-grid">
        <div className="oi-col">
          <IgmCard title="Issue summary">
            <dl className="ol-dl">
              {[['Issue ID', issue.issue_id], ['Category', [issue.category, issue.issue_code ?? issue.sub_category].filter(Boolean).join(' · ') || '—'], ['Raised by', issue.complainant_name ?? 'Buyer'],
                ['Buyer app', issue.bap_id ?? '—'], ['Created', formatWhen(issue.created_at)], ['Updated', formatWhen(issue.updated_at)], ['Assigned to', issue.gro?.name ?? '—'], ['Seller', issue.seller ?? '—']]
                .map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}
            </dl>
          </IgmCard>

          <IgmCard title="Complaint" icon={MessageSquare}>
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

          <IgmCard title="Communication history" icon={History} aside={actions.length ? `${actions.length} step${actions.length === 1 ? '' : 's'}` : undefined}>
            {actions.length === 0 ? <p className="ol-muted">Nothing recorded yet.</p> : (
              <ol className="oi-talk">
                {actions.map((entry, i) => {
                  const buyer = entry.actor === 'BUYER';
                  const who = buyer ? (issue.complainant_name ?? 'Buyer') : ourName;
                  const photos = entry.images || [];
                  return (
                    <li key={i}>
                      <span className={`oi-avatar${buyer ? '' : ' us'}`}>{initials(who)}</span>
                      <div>
                        <div className="oi-talk-h"><b>{who} <span className="oi-chip">{buyer ? 'Buyer' : 'Seller'}</span></b><span className="ol-small">{formatWhen(entry.created_at)}</span></div>
                        <p>{entry.short_desc || actionLabel(entry.action)}</p>
                        <span className="ol-small">{actionLabel(entry.action)}{entry.name && <span className="ol-mono"> · {entry.name}</span>}{entry.ref_id && <span className="ol-mono"> → {entry.ref_id}</span>}</span>
                        {photos.length > 0 && (
                          <div className="flex gap-1.5 mt-2 flex-wrap">
                            {photos.map((src, index) => (
                              <button key={src} type="button" onClick={() => setLightbox({ images: photos, index })} aria-label={`View photo ${index + 1}`} className="cursor-zoom-in">
                                <IssuePhoto src={src} alt="Sent with this action" className="h-16 w-16 object-cover rounded-xl" />
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </IgmCard>
        </div>

        <div className="oi-col">
          <IgmCard title="Actions" icon={Gavel}>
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

          <IgmCard title="Linked order" icon={ShoppingBag}>
            {issue.order_id ? (
              <>
                <div className="oi-talk-h"><Link className="ol-id" to={`${ONDC_BASE}/orders/${encodeURIComponent(issue.order_id)}`}>{issue.order_id}</Link><Pill tone="info">{issue.fulfillment_state ?? issue.order_state ?? 'Unknown'}</Pill></div>
                <dl className="ol-dl oi-narrow">
                  <dt>Buyer</dt><dd>{issue.buyer_name ?? '—'}</dd>
                  <dt>Value</dt><dd>{issue.order_total_paise == null ? '—' : formatPaise(issue.order_total_paise)}</dd>
                  <dt>Buyer app</dt><dd>{issue.bap_id ?? '—'}</dd>
                </dl>
              </>
            ) : <p className="ol-muted">No order is linked to this complaint.</p>}
          </IgmCard>

          <IgmCard title="Resolution timeline" icon={ListChecks}>
            <ol className="oi-tl">
              {actions.map((entry, i) => (
                <li key={i} className={/ESCALAT/.test(entry.action) ? 'bad' : 'done'}><span className="oi-tl-d"><Check size={12} /></span>
                  <div><b>{entry.actor === 'BUYER' ? 'Buyer' : 'Seller'} {actionLabel(entry.action)}</b><span className="ol-small">{formatWhen(entry.created_at)}</span></div></li>
              ))}
              {!closed && <li className="cur"><span className="oi-tl-d" /><div><b>Awaiting resolution</b><span className="ol-small">{turn.title}</span></div></li>}
            </ol>
          </IgmCard>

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

function IgmCard({ title, icon: Icon, aside, children }) {
  return (
    <section className="ol-card">
      <header className="oi-card-h"><h3>{Icon && <Icon size={16} />}{title}</h3>{aside && <span className="oi-chip">{aside}</span>}</header>
      <div className="oi-card-b">{children}</div>
    </section>
  );
}

function IssueHeader({ issue, issueId, seller, now }) {
  return (
    <div className="ol-ph row">
      <div className="min-w-0">
        <nav className="oi-crumbs" aria-label="Breadcrumb"><Link to={`${ONDC_BASE}/issues`}>IGM</Link><ChevronRight size={14} /><b>{issueId}</b></nav>
        <h1>{issue?.short_desc || 'Complaint'}</h1>
        {issue && <IssueBadges issue={issue} now={now} />}
      </div>
      <div className="oi-acts">
        <Link className="ol-btn" to={`${ONDC_BASE}/issues`}><ChevronLeft size={14} /> All issues</Link>
        {issue && <ReportButton issue={issue} seller={seller} />}
      </div>
    </div>
  );
}

function IssueBadges({ issue, now }) {
  const group = groupOf(issue);
  const [priority, why] = priorityOf(issue, now);
  return (
    <div className="oi-badges">
      <Pill tone={GROUP_TONE[group]}>{group}</Pill> <Pill tone={PRIORITY_TONE[priority]} title={why}>{priority}</Pill>
      {STATUS_LABEL[issue.status] !== group && <Pill>{STATUS_LABEL[issue.status] ?? issue.status}</Pill>}
      <SlaChip sla={slaOf(issue, now)} />
      {issue.category && <span className="ol-muted">· {issue.category}</span>}
    </div>
  );
}

function ReportButton({ issue, seller }) {
  return (
    <button type="button" className="ol-btn" onClick={() => {
      try { downloadIssueReport(issue, { seller }); } catch (e) { notify({ type: 'error', title: 'Could not open the report', text: e.message }); }
    }}><Download size={14} /> Download PDF</button>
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
