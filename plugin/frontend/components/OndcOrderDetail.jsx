import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Calendar, CheckCircle2, ChevronDown, Clock, ExternalLink, Globe, Package, PackageCheck, ReceiptText,
  RefreshCw, RotateCw, Send, Truck, X, XCircle
} from 'lucide-react';
import { api } from '../host';
import { notify } from '../host';
import { InvoicePreviewModal } from '../host';
import {
  formatPaise,
  ondcErrorMessage,
  useApproveOndcReturn,
  useCancelOndcOrderAsSeller,
  useCancelPartialOndcOrder,
  useDeliverOndcReturn,
  useOndcOrder,
  usePickOndcReturn,
  usePushOndcOrderStatus,
  usePushOndcOrderUpdate,
  useUpdateOndcOrderStatus
} from '../api';
import { OndcReturnsPanel } from './OndcReturnsPanel';
import { OndcPageHeader } from './OndcPageHeader';
import { ErrorNote, Section, Spinner, cn, btn } from './ondcUi';
import { ONDC_BASE } from './constants';

const show = (value) => (value === null || value === undefined || value === '' ? '—' : String(value));
const money = (paise) => (paise === null || paise === undefined ? '—' : formatPaise(paise));

function formatOrderDateParts(value) {
  if (!value) return { dateStr: '—' };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { dateStr: String(value).slice(0, 10) };
  return {
    dateStr: date.toLocaleDateString('en-GB'),
    timeStr: date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase()
  };
}

/** COD / PAID / raw status — from the payment block, the price mode or the courier's payment mode. */
function getDisplayPayment(o) {
  if (!o) return '—';
  const pay = o.payment || {};
  const rawStatus = String(o.payment_status || pay.status || '').toUpperCase();
  const rawType = String(pay.type || o.view?.price?.mode || o.view?.logistics?.payment_mode || '').toUpperCase();
  if (rawStatus.includes('NOT-PAID') || rawStatus.includes('NOT_PAID') || rawStatus.includes('UNPAID') || rawStatus.includes('COD')
    || rawType.includes('FULFILLMENT') || rawType.includes('COD') || rawType.includes('CASH')) return 'COD';
  if (rawStatus.includes('PAID') || rawStatus.includes('PREPAID') || rawStatus.includes('PRE-PAID')) return 'PAID';
  return o.payment_status || '—';
}

function formatWhen(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 19).replace('T', ' ');
  return date.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatTimelineWhen(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const t = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true }).toLowerCase();
  return `${date.toLocaleDateString('en-GB')}, ${t}`;
}

function statusBadgeTone(label) {
  const l = String(label || '').toLowerCase();
  if (l.includes('confirm') || l.includes('accept') || l.includes('created') || l.includes('placed')) return 'bg-sky-50 text-sky-700 ring-sky-200';
  if (l.includes('agent') || l.includes('packed') || l.includes('picked') || l.includes('progress') || l.includes('delivery')) return 'bg-violet-50 text-violet-700 ring-violet-200';
  if (l.includes('deliver') || l.includes('complete') || l.includes('paid')) return 'bg-emerald-50 text-emerald-700 ring-emerald-200';
  if (l.includes('cancel') || l.includes('fail') || l.includes('reject')) return 'bg-rose-50 text-rose-700 ring-rose-200';
  return 'bg-[#FBF8F2] text-[#6B5440] ring-[#5A4430]/15';
}

/** Turn a stored status event into a readable line: badge, sub-label, who did it, what it means. */
function parseHistoryEvent(event) {
  const rawLabel = String(event.label || 'UPDATE').trim();
  const rawDetail = String(event.detail || '').trim();
  const lower = rawLabel.toLowerCase();
  let badge = rawLabel.toUpperCase().replace(/-/g, ' ');
  let subLabel = '';
  let message = rawDetail;
  if (lower === 'created' || lower === 'order placed') badge = 'CONFIRMED';
  const actor = rawDetail.toLowerCase().includes('buyer') || rawDetail.toLowerCase().includes('received') || lower === 'confirm' ? 'by buyer' : 'by seller';
  if (rawDetail === 'confirm received') message = 'BAP ACKed on_confirm';
  else if (rawDetail === 'on_confirm sent' || lower === 'created' || lower === 'pending') { subLabel = '(Pending)'; message = 'Order accepted by seller — first on_status (Pending) sent'; }
  else if (lower.includes('agent')) { subLabel = '(Agent-assigned)'; message = 'Delivery agent assigned'; }
  else if (lower.includes('packed')) { subLabel = '(Packed)'; message = 'Order packed by seller'; }
  else if (lower.includes('picked')) { subLabel = '(Order-picked-up)'; message = 'Order picked up by courier'; }
  else if (lower.includes('out')) { subLabel = '(Out-for-delivery)'; message = 'Order is out for delivery'; }
  return { badge, subLabel, actor, message };
}

function statusTone(value) {
  const v = String(value || '').toLowerCase();
  if (['paid', 'pre-paid', 'prepaid', 'delivered', 'order-delivered', 'completed'].includes(v)) return 'bg-emerald-50 text-emerald-700 ring-emerald-200';
  if (v.includes('cancel') || v === 'not-paid' || v === 'failed') return 'bg-rose-50 text-rose-700 ring-rose-200';
  return 'bg-amber-50 text-amber-700 ring-amber-200';
}

const FULFILMENT_STATUS_FLOW = [
  // Delivery states
  { value: 'Pending', label: 'Pending' },
  { value: 'Packed', label: 'Packed' },
  { value: 'Agent-assigned', label: 'Agent-assigned' },
  { value: 'Order-picked-up', label: 'Order-picked-up' },
  { value: 'Out-for-delivery', label: 'Out-for-delivery' },
  { value: 'Order-delivered', label: 'Delivered' },
  // Return states
  { value: 'Return_Initiated', label: 'Return Initiated' },
  { value: 'Return_Approved', label: 'Return Approved' },
  { value: 'Return_Picked', label: 'Return Picked' },
  { value: 'Return_Delivered', label: 'Return Delivered' },
  { value: 'Return_Rejected', label: 'Return Rejected' },
  // RTO (Return to Origin) — ONDC's hyphenated spelling
  { value: 'RTO-Initiated', label: 'RTO (Return to Origin)' },
  { value: 'RTO-Delivered', label: 'RTO Delivered' },
  { value: 'RTO-Disposed', label: 'RTO Disposed' },
  // End state
  { value: 'Cancelled', label: 'Cancelled' }
];

const FIELD = 'w-full h-9 text-[13px] border border-[#5A4430]/15 rounded-xl px-3 bg-white text-[#352414] focus:outline-none focus:border-[#C20018] focus:ring-4 focus:ring-[#C20018]/10 disabled:bg-[#FBF8F2] disabled:text-[#6B5440]/40';
const BUTTON = 'w-full inline-flex items-center justify-center gap-2 h-9 px-4 text-[13px] font-semibold text-white rounded-xl disabled:opacity-50 disabled:cursor-not-allowed shadow-sm transition-colors';

const resultOf = (m, okText) => {
  if (m.isError) return { tone: 'error', text: ondcErrorMessage(m.error, 'Request failed. Please try again.') };
  if (m.isSuccess) {
    const d = m.data;
    if (d && typeof d === 'object' && 'sent' in d) return { tone: d.sent ? 'ok' : 'warn', text: d.detail || okText };
    return { tone: 'ok', text: okText };
  }
  return null;
};

/*
 * One ONDC order, and the controls to move it along. The seller volunteers progress in ONDC —
 * nobody asks — so moving the order here is what sends on_status; an order changed only in our
 * database is an order the buyer never hears about.
 */
export function OndcOrderDetail({ orderId }) {
  const order = useOndcOrder(orderId);
  const advance = useUpdateOndcOrderStatus(orderId);
  const cancelPartial = useCancelPartialOndcOrder(orderId);
  const cancelWhole = useCancelOndcOrderAsSeller(orderId);
  const pushStatus = usePushOndcOrderStatus(orderId);
  const pushUpdate = usePushOndcOrderUpdate(orderId);

  const [selectedStatus, setSelectedStatus] = useState('Pending');
  const [sellerReasonId, setSellerReasonId] = useState('011');
  const [cancelItemId, setCancelItemId] = useState('');
  const [cancelQuantity, setCancelQuantity] = useState(1);
  const [lightbox, setLightbox] = useState(null);
  const [invoiceOrder, setInvoiceOrder] = useState(null);
  const [invoiceBusy, setInvoiceBusy] = useState(false);

  const o = order.data;
  const view = o?.view;
  const price = view?.price;
  const logistics = view?.logistics;
  const cancelled = o?.state === 'Cancelled' || o?.fulfillment_state === 'Cancelled';
  // a parcel on its way back is cancelled, but its return still has to be closed
  const rto = o?.fulfillment_state === 'RTO-Initiated';

  // Keep the status picker on the order's current state as it changes.
  useEffect(() => {
    setSelectedStatus(o?.fulfillment_state || 'Pending');
  }, [o?.fulfillment_state]);

  const header = (
    <OndcPageHeader
      title={o ? `#${o.order_id}` : 'ONDC order'}
      subtitle="ONDC order · status changes are sent to the buyer app"
      backTo={`${ONDC_BASE}/orders`}
      backLabel="Back to ONDC orders"
      actions={(
        <>
          {o?.local_order_id && (
            <button type="button" onClick={() => openInvoice()} disabled={invoiceBusy} className="h-8 px-3 rounded-xl bg-white border border-[#5A4430]/15 text-[#352414] text-[13px] font-semibold hover:border-[#C20018]/40 hover:text-[#C20018] inline-flex items-center gap-1.5 disabled:opacity-50">
              <ReceiptText size={14} /> {invoiceBusy ? 'Loading…' : 'Invoice'}
            </button>
          )}
          <button type="button" onClick={() => order.refetch()} className="h-8 px-3 rounded-xl bg-white border border-[#5A4430]/15 text-[#352414] text-[13px] font-semibold hover:border-[#C20018]/40 hover:text-[#C20018] inline-flex items-center gap-1.5">
            <RefreshCw size={14} className={order.isFetching ? 'animate-spin' : ''} /> Refresh
          </button>
        </>
      )}
    />
  );

  // The tax invoice lives on the store order this ONDC order created.
  async function openInvoice() {
    if (!o?.local_order_id) return;
    setInvoiceBusy(true);
    try {
      const { data } = await api.get(`/orders/${encodeURIComponent(o.local_order_id)}`);
      const local = data?.data || null;
      if (!local) throw new Error('The store order was not found.');
      setInvoiceOrder(local);
    } catch (err) {
      notify({ type: 'error', title: 'Could not open the invoice', text: ondcErrorMessage(err) });
    } finally {
      setInvoiceBusy(false);
    }
  }

  if (order.isLoading) return <div className="space-y-5">{header}<Spinner label="Loading the order…" /></div>;
  if (order.isError || !o) {
    return (
      <div className="space-y-5">
        {header}
        <ErrorNote>Could not load that order. {order.error ? ondcErrorMessage(order.error) : ''}</ErrorNote>
      </div>
    );
  }

  const busy = advance.isPending;
  const cancelBusy = cancelPartial.isPending;
  const statusLabel = o.fulfillment_state || o.state;
  const paymentDisplay = getDisplayPayment(o);
  const orderDate = formatOrderDateParts(o.created_at);
  const cancellableItems = o.cancellable_items || [];
  const lines = view?.lines || [];
  const history = view?.status_history || [];
  const amendReturns = o.amendments?.returns || [];

  // Only the current state and the ones after it (no going backwards).
  const currentFlowIndex = Math.max(0, FULFILMENT_STATUS_FLOW.findIndex((s) => s.value === (o.fulfillment_state ?? 'Pending')));
  const availableOptions = FULFILMENT_STATUS_FLOW.filter((opt, idx) => idx >= currentFlowIndex && (!rto || opt.value.startsWith('RTO-')));

  const metaRow = (label, value, extra) => (
    <div>
      <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B5440]/60">{label}</p>
      <div className="text-[14px] font-bold text-[#352414] mt-1 break-words">{value}</div>
      {extra && <p className="text-xs text-[#6B5440]/60 mt-0.5">{extra}</p>}
    </div>
  );

  return (
    <div className="space-y-5">
      {header}

      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-[#F4EEE4] px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-[#6B5440] ring-1 ring-inset ring-[#5A4430]/10">ONDC order</span>
        <span className={cn('rounded-full px-3 py-1 text-[11px] font-semibold uppercase tracking-wider ring-1 ring-inset', statusTone(statusLabel))}>{statusLabel}</span>
        {paymentDisplay && <span className="rounded-full bg-sky-50 text-sky-700 ring-1 ring-inset ring-sky-200 px-3 py-1 text-[11px] font-bold uppercase tracking-wider">{paymentDisplay}</span>}
        {o.local_order_id && (
          <Link to={`${ONDC_BASE}/orders/view/${encodeURIComponent(o.local_order_id)}`} className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-[#C20018] hover:underline">
            Store order #{o.local_order_id} <ExternalLink size={12} />
          </Link>
        )}
      </div>

      {/* Order details + actions */}
      <Section title="Order details">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          <div className="space-y-4">
            {metaRow('ONDC order ID', show(o.order_id))}
            {metaRow('Transaction ID', <span className="font-mono text-[12px]">{show(o.transaction_id)}</span>)}
            {metaRow('Order status', <span className="inline-block bg-[#F4EEE4] text-[#352414] text-xs px-3 py-1 rounded-lg uppercase tracking-wider">{show(o.fulfillment_state ?? o.state)}</span>)}
            {metaRow('Date', orderDate.dateStr, orderDate.timeStr)}
            {metaRow('Payment status', <span className="inline-block bg-[#F4EEE4] text-[#352414] text-xs px-3 py-1 rounded-lg uppercase tracking-wider">{paymentDisplay}</span>)}
          </div>
          <div className="space-y-4">
            {metaRow('Customer', show(view?.buyer_name ?? o.buyer_name))}
            {metaRow('Phone', show(view?.buyer_phone ?? o.buyer_phone))}
            {metaRow('Email', show(view?.buyer_email ?? o.buyer_email))}
            {metaRow('Shipping address', <span className="leading-relaxed font-semibold">{show(view?.shipping_address)}</span>)}
          </div>
          <div>
            <div className="bg-[#FBF8F2]/70 border border-[#5A4430]/10 rounded-2xl p-5">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B5440]/60 mb-4">Price breakdown</p>
              <div className="space-y-2.5 text-[13px]">
                {[
                  ['Mode of payment', paymentDisplay],
                  ['Base price', money(price?.base_paise)],
                  ['GST', money(price?.gst_paise)],
                  ['Total (base price + GST)', money(price?.goods_paise)],
                  ['Shipping charges', money(price?.shipping_paise)]
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between items-center text-[#6B5440]"><span>{k}</span><span className="font-bold text-[#352414]">{v}</span></div>
                ))}
                <div className="border-t border-[#5A4430]/10 pt-3 mt-3 flex justify-between items-center font-bold text-[#352414]">
                  <span>Grand total</span>
                  <span className="text-lg">{formatPaise(price?.grand_paise ?? o.total_paise)}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Order actions — one card per action, each with its own result line. */}
        <div className="mt-8 border-t border-[#5A4430]/10 pt-6">
          <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#6B5440]/60 mb-3">Order actions</h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-5 gap-4">
            <ActionCard icon={Truck} title="Update order status" hint="Moves the delivery forward and tells the buyer app (on_status)."
              result={resultOf(advance, 'Status updated and sent.')}>
              <select value={selectedStatus} onChange={(e) => setSelectedStatus(e.target.value)} disabled={busy || (cancelled && !rto)} aria-label="New order status" className={FIELD}>
                {availableOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
              <button type="button" onClick={() => advance.mutate(selectedStatus)} disabled={busy || (cancelled && !rto)} className={cn(BUTTON, 'bg-[#352414] hover:bg-[#A80015]/90')}>
                {advance.isPending ? 'Updating…' : 'Update status'}
              </button>
            </ActionCard>

            {/* Re-sends the CURRENT state as an unsolicited on_status (force=true resends one already announced). */}
            <ActionCard icon={RotateCw} title="Send on_status" badge={o.fulfillment_state || undefined} hint="Re-sends the current state to the buyer app."
              result={resultOf(pushStatus, 'on_status sent.')}>
              <button type="button" onClick={() => pushStatus.mutate(true)} disabled={pushStatus.isPending} className={cn(BUTTON, 'bg-[#352414] hover:bg-[#A80015]/90')}>
                {pushStatus.isPending ? 'Sending…' : 'Send on_status'}
              </button>
            </ActionCard>

            {/* Restates the order (amendments push on their own; this replays the step). */}
            <ActionCard icon={Send} title="Send on_update" hint="Restates the order to the buyer app — for a replay or a notice it did not accept."
              result={resultOf(pushUpdate, 'on_update sent.')}>
              <button type="button" onClick={() => pushUpdate.mutate()} disabled={pushUpdate.isPending || !o.bap_uri}
                title={o.bap_uri ? undefined : 'No buyer app recorded for this order'} className={cn(BUTTON, 'bg-[#352414] hover:bg-[#A80015]/90')}>
                {pushUpdate.isPending ? 'Sending…' : 'Send on_update'}
              </button>
            </ActionCard>

            {o.can_cancel && cancellableItems.length > 0 && (
              <ActionCard icon={Package} title="Cancel item (partial)" hint="Cancels one item and sends on_update." tone="danger"
                result={resultOf(cancelPartial, 'Item cancelled. on_update sent to buyer.')}>
                <div className="flex gap-2">
                  <select value={cancelItemId} onChange={(e) => { setCancelItemId(e.target.value); setCancelQuantity(1); }} disabled={cancelBusy} aria-label="Item to cancel" className={cn(FIELD, 'min-w-0 flex-1')}>
                    <option value="">Select item…</option>
                    {cancellableItems.map((item) => <option key={item.id} value={item.id}>{item.id} (Qty: {item.quantity})</option>)}
                  </select>
                  <input type="number" min="1" max={cancellableItems.find((i) => i.id === cancelItemId)?.quantity ?? 1} value={cancelQuantity}
                    onChange={(e) => setCancelQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))} disabled={cancelBusy || !cancelItemId}
                    aria-label="Quantity to cancel" placeholder="Qty" className={cn(FIELD, 'w-20 flex-shrink-0 text-center')} />
                </div>
                <button type="button" disabled={cancelBusy || !cancelItemId} className={cn(BUTTON, 'bg-[#DC2626] hover:bg-[#B91C1C]')}
                  onClick={() => {
                    if (!cancelItemId) return;
                    if (!window.confirm(`Cancel ${cancelQuantity} × ${cancelItemId} on this order? The buyer app is told via on_update.`)) return;
                    cancelPartial.mutate({ item_id: cancelItemId, quantity: cancelQuantity, reason_id: '011' });
                  }}>
                  {cancelBusy ? 'Cancelling…' : 'Cancel item'}
                </button>
              </ActionCard>
            )}

            {!cancelled && (
              <ActionCard icon={XCircle} title="Cancel whole order" hint="Sends an unsolicited on_cancel to the buyer app. After pickup the parcel is marked as coming back (RTO)." tone="danger"
                result={resultOf(cancelWhole, 'Order cancelled.')}>
                <input type="text" value={sellerReasonId} onChange={(e) => setSellerReasonId(e.target.value.trim())} disabled={cancelWhole.isPending}
                  placeholder="Reason code, e.g. 011" aria-label="Cancellation reason code" title="ONDC cancellation reason code. 011 = seller cannot fulfil." className={FIELD} />
                <button type="button" disabled={cancelWhole.isPending || !sellerReasonId} className={cn(BUTTON, 'bg-[#DC2626] hover:bg-[#B91C1C]')}
                  onClick={() => {
                    if (window.confirm(`Cancel the whole order ${o.order_id ?? orderId}? The buyer app will be told via on_cancel. This cannot be undone.`)) {
                      cancelWhole.mutate(sellerReasonId || '011');
                    }
                  }}>
                  {cancelWhole.isPending ? 'Sending on_cancel…' : 'Send on_cancel'}
                </button>
              </ActionCard>
            )}
          </div>
        </div>
      </Section>

      {/* Seller & store */}
      <Section title="Seller & store details">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-12 gap-y-2 text-[13.5px]">
          <div className="space-y-2">
            <p><strong className="text-[#352414]">Seller:</strong> <span className="text-[#6B5440]">{show(view?.seller_name)}</span></p>
            <p><strong className="text-[#352414]">Buyer app:</strong> <span className="text-[#6B5440] break-all">{show(o.bap_id)}</span></p>
            <p><strong className="text-[#352414]">Transaction ID:</strong> <span className="font-mono text-[12px] text-[#6B5440] break-all">{show(o.transaction_id)}</span></p>
          </div>
          <div className="space-y-2">
            <p><strong className="text-[#352414]">Store:</strong> <span className="text-[#6B5440]">{show(view?.store_name)}</span></p>
            <p><strong className="text-[#352414]">Category:</strong> <span className="text-[#6B5440]">{show(view?.category)}</span></p>
            <p><strong className="text-[#352414]">Sub category:</strong> <span className="text-[#6B5440]">{show(view?.subcategory)}</span></p>
          </div>
        </div>

        <hr className="my-5 border-[#5A4430]/10" />
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#352414] mb-5">
          <Globe size={13} className="text-[#6B5440]" /> Ordered products ({lines.length})
        </div>

        {lines.length ? (
          <div className="space-y-6">
            {lines.map((line, index) => (
              <div key={`${line.item_id}-${index}`} className="grid grid-cols-1 md:grid-cols-12 gap-6 items-center">
                <div className="md:col-span-5 flex items-start gap-4">
                  {line.image_url ? (
                    <button type="button" onClick={() => setLightbox({ src: line.image_url, alt: line.name })} className="flex-shrink-0">
                      <img src={line.image_url} alt={line.name} className="h-20 w-20 rounded-2xl border border-[#5A4430]/10 bg-[#FBF8F2] object-cover hover:opacity-80 transition-opacity" />
                    </button>
                  ) : (
                    <span className="flex h-20 w-20 flex-shrink-0 items-center justify-center rounded-2xl border border-[#5A4430]/10 bg-[#FBF8F2] text-[#6B5440]/40"><Package size={22} /></span>
                  )}
                  <div className="space-y-0.5 min-w-0">
                    {line.product_slug ? (
                      <a href={`/product/${line.product_slug}`} target="_blank" rel="noreferrer" className="text-sm font-semibold text-[#C20018] hover:underline leading-snug break-words">{line.name}</a>
                    ) : (
                      <p className="text-sm font-semibold text-[#352414] leading-snug break-words">{line.name}</p>
                    )}
                    <p className="text-[11px] text-[#6B5440]/50">SKU: <span className="text-[#6B5440]">{show(line.sku)}</span></p>
                    <div className="pt-2 space-y-0.5 text-xs text-[#6B5440]/60">
                      <p>Qty: <span className="font-bold text-[#352414] ml-0.5">{line.quantity}</span></p>
                      <p>Shipping charges: <span className="font-bold text-[#352414] ml-0.5">{money(line.shipping_paise)}</span></p>
                    </div>
                  </div>
                </div>
                <div className="md:col-span-3 space-y-1.5 text-xs text-[#6B5440]/60">
                  <p>Unit price: <span className="font-bold text-[#352414] ml-0.5">{money(line.list_price_paise)}</span></p>
                  <p>Total: <span className="font-bold text-[#352414] ml-0.5">{money(line.product_total_paise ?? ((line.line_paise ?? 0) + (line.shipping_paise ?? 0)))}</span></p>
                </div>
                <div className="md:col-span-4 text-xs text-[#6B5440]/60">
                  <p>Product total: <span className="font-bold text-[#352414] ml-0.5">{money(line.line_paise ?? line.list_price_paise)}</span></p>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[#6B5440]/70">No products were stored on this order.</p>
        )}
      </Section>

      {/* Logistics */}
      <Section title="Logistics" icon={Truck}
        actions={<span className={cn('rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase ring-1 ring-inset', logistics?.awb ? 'bg-emerald-50 text-emerald-700 ring-emerald-200' : 'bg-amber-50 text-amber-800 ring-amber-200')}>{logistics?.awb ? 'Booked' : 'Not booked'}</span>}>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            ['Type', show(logistics?.type || 'Delivery')],
            ['Courier', show(logistics?.courier)],
            ['Provider', show(logistics?.provider || 'Not assigned')],
            ['AWB', <span className="font-mono">{show(logistics?.awb)}</span>],
            ['Pickup ID', <span className="font-mono">{show(logistics?.pickup_id)}</span>],
            ['Pickup', [logistics?.pickup_date, logistics?.pickup_time].filter(Boolean).join(' · ') || '—'],
            ['Pickup status', show(logistics?.pickup_status)],
            ['Payment mode', paymentDisplay === 'COD' ? 'COD' : show(logistics?.payment_mode || price?.mode || 'Pre-paid')]
          ].map(([k, v]) => (
            <div key={k} className="rounded-xl border border-[#5A4430]/10 bg-[#FBF8F2]/50 p-3">
              <p className="text-[10.5px] font-semibold uppercase tracking-wider text-[#6B5440]/60">{k}</p>
              <p className="text-[13px] font-bold text-[#352414] mt-1 break-all">{v}</p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 mt-4">
          {logistics?.tracking_url && (
            <a href={logistics.tracking_url} target="_blank" rel="noreferrer" className={btn.secondary}><Truck size={13} /> Track shipment</a>
          )}
          {o.local_order_id ? (
            <Link to={`${ONDC_BASE}/orders/view/${encodeURIComponent(o.local_order_id)}`} className={btn.secondary}>
              <Calendar size={13} /> Book shipment / pickup on the store order
            </Link>
          ) : (
            <p className="text-[11px] text-[#6B5440]/60">Shipments are booked from the store order this ONDC order created; none is linked yet.</p>
          )}
        </div>

        <details className="mt-4 rounded-xl border border-[#5A4430]/10 overflow-hidden group">
          <summary className="flex items-center justify-between cursor-pointer px-4 py-3 text-[13px] font-semibold text-[#352414] hover:bg-[#FBF8F2]/60 list-none">
            <span>Tracking timeline</span>
            <ChevronDown size={15} className="text-[#6B5440]/50 transition-transform group-open:rotate-180" />
          </summary>
          <div className="border-t border-[#5A4430]/10 px-4 py-4">
            {logistics?.timeline?.length ? (
              <ol className="space-y-4">
                {logistics.timeline.map((event, index) => (
                  <li key={`${event.at}-${index}`} className="flex items-start justify-between gap-4 text-sm">
                    <div>
                      <p className="text-[13px] font-semibold text-[#352414]">{event.status}</p>
                      {event.location && <p className="text-xs text-[#6B5440]/70 mt-0.5">{event.location}</p>}
                      {event.instructions && <p className="text-xs text-[#6B5440]/70 mt-0.5">{event.instructions}</p>}
                    </div>
                    <span className="flex-shrink-0 text-xs text-[#6B5440]/50">{formatWhen(event.at)}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-xs text-[#6B5440]/70">No courier scans recorded for this order.</p>
            )}
          </div>
        </details>
      </Section>

      {/* Status history */}
      <Section title="Status history" icon={Clock}>
        {history.length ? (
          <div className="relative pl-6 ml-2 border-l border-[#5A4430]/15 space-y-6 py-1">
            {history.map((event, index) => {
              const { badge, subLabel, actor, message } = parseHistoryEvent(event);
              return (
                <div key={`${event.at}-${event.label}-${index}`} className="relative">
                  <span className="absolute -left-[30px] top-1 h-2.5 w-2.5 rounded-full border-2 border-[#5A4430]/40 bg-white" />
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={cn('rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide ring-1 ring-inset', statusBadgeTone(badge))}>{badge}</span>
                    {subLabel && <span className="text-xs text-[#6B5440]/50">{subLabel}</span>}
                    {actor && <span className="text-xs text-[#6B5440]/50">{actor}</span>}
                  </div>
                  {message && <p className="text-xs text-[#6B5440] mt-1">{message}</p>}
                  <p className="text-[11px] text-[#6B5440]/50 mt-0.5">{formatTimelineWhen(event.at)}</p>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-[#6B5440]/70">No status history recorded.</p>
        )}
      </Section>

      {/* The return leg. Renders nothing until a buyer asks for one. */}
      <OndcReturnsPanel orderId={o.order_id} canReply={!!o.bap_uri} />
      {amendReturns.length > 0 && <ReturnsWorkbench orderId={o.order_id} returns={amendReturns} canReply={!!o.bap_uri} />}

      {lightbox && (
        <div className="fixed inset-0 z-[70] bg-black/85 flex items-center justify-center p-4" onClick={() => setLightbox(null)} role="dialog" aria-label={lightbox.alt}>
          <button type="button" onClick={() => setLightbox(null)} aria-label="Close" className="absolute top-3 right-3 w-9 h-9 rounded-full hover:bg-white/10 text-white flex items-center justify-center"><X size={20} /></button>
          <img src={lightbox.src} alt={lightbox.alt} className="max-h-[85vh] max-w-full object-contain rounded-lg" onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      <InvoicePreviewModal order={invoiceOrder} onClose={() => setInvoiceOrder(null)} />
    </div>
  );
}

/*
 * Returns workbench: the direct step buttons for each return recorded on the order — approve,
 * mark picked up, mark delivered back. Each sends the unsolicited on_update for its step; used to
 * replay a step for a certification run or when the panel above has no machine state for it.
 */
function ReturnsWorkbench({ orderId, returns, canReply }) {
  const approve = useApproveOndcReturn(orderId);
  const pick = usePickOndcReturn(orderId);
  const deliver = useDeliverOndcReturn(orderId);
  const pending = approve.isPending || pick.isPending || deliver.isPending;
  const last = [approve, pick, deliver].find((m) => m.isError || m.isSuccess);

  const run = (m, label, r) => {
    const itemIds = r.item_ids || (r.item_id ? [r.item_id] : undefined);
    m.mutate({ return_id: r.id, item_ids: itemIds }, {
      onSuccess: (res) => notify(res?.sent === false
        ? { type: 'error', title: `${label} recorded, not delivered`, text: res?.detail || 'The buyer app did not receive it.' }
        : { title: `${label} sent`, text: res?.detail || '' }),
      onError: (err) => notify({ type: 'error', title: `${label} failed`, text: ondcErrorMessage(err) })
    });
  };

  return (
    <Section title="Returns workbench" subtitle="Step a return along directly. Every step sends on_update to the buyer app." icon={PackageCheck} flush>
      <ul className="divide-y divide-[#5A4430]/10">
        {returns.map((r) => (
          <li key={r.id} className="px-5 py-3 flex items-center justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <p className="text-[13px] font-bold text-[#352414]">
                {String(r.state || 'Return').replace(/_/g, ' ')} <span className="ml-1 text-[11px] font-normal font-mono text-[#6B5440]/60">{r.id}</span>
              </p>
              <p className="text-[11px] text-[#6B5440]/70">{(r.item_ids || [r.item_id]).filter(Boolean).join(', ') || 'item unknown'}</p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button type="button" disabled={pending || !canReply} onClick={() => run(approve, 'Return approval', r)} className={btn.primary}>
                <CheckCircle2 size={13} /> Approve
              </button>
              <button type="button" disabled={pending || !canReply} onClick={() => run(pick, 'Return pickup', r)} className={btn.secondary}>
                <Truck size={13} /> Picked up
              </button>
              <button type="button" disabled={pending || !canReply} onClick={() => run(deliver, 'Return delivery', r)} className={btn.secondary}>
                <PackageCheck size={13} /> Delivered back
              </button>
            </div>
          </li>
        ))}
      </ul>
      {last && (
        <p className={cn('px-5 py-2.5 border-t border-[#5A4430]/10 text-[11px]', last.isError || last.data?.sent === false ? 'text-amber-800' : 'text-[#6B5440]')}>
          {last.isError ? ondcErrorMessage(last.error, 'The step was refused. The protocol log has the detail.') : last.data?.detail}
        </p>
      )}
    </Section>
  );
}

/** One order action: title, control(s), and its own result line underneath. */
function ActionCard({ icon: Icon, title, badge, hint, tone = 'default', result, children }) {
  return (
    <div className={cn('flex flex-col rounded-xl border bg-white p-4 min-w-0', tone === 'danger' ? 'border-rose-100' : 'border-[#5A4430]/10')}>
      <div className="flex items-start gap-2.5">
        <span className={cn('flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg', tone === 'danger' ? 'bg-rose-50 text-[#DC2626]' : 'bg-[#352414]/10 text-[#352414]')}>
          <Icon size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-[13.5px] font-bold text-[#352414]">{title}</p>
            {badge && <span className="rounded-full bg-[#F4EEE4] px-2 py-0.5 text-[10px] font-bold text-[#6B5440] break-all">{badge}</span>}
          </div>
          <p className="mt-0.5 text-xs text-[#6B5440]/70">{hint}</p>
        </div>
      </div>
      {/* mt-auto keeps every card's button on the same line when cards differ in height */}
      <div className="mt-auto flex flex-col gap-2 pt-4">{children}</div>
      {result && result.text && (
        <p role="status" className={cn('mt-2 text-xs font-semibold break-words',
          result.tone === 'ok' && 'text-emerald-700', result.tone === 'warn' && 'text-amber-700', result.tone === 'error' && 'text-[#DC2626]')}>
          {result.text}
        </p>
      )}
    </div>
  );
}
