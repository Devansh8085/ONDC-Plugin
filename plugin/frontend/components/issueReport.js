import { STAGES, STAGE_OF, STATUS_LABEL, actionLabel, formatWhen } from './igm';

/*
 * One complaint as a printable A4 record — the document an officer files or forwards.
 *
 * Same approach as the store's tax invoice (utils/invoice.js): a standalone HTML document opened
 * in a new window with the print dialog, where "Save as PDF" produces the file. Built from the
 * same detail the screen shows, so the download cannot say something the page does not.
 */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (paise) => (paise == null ? '—' : `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const dash = (v) => (v != null && String(v).trim() ? String(v) : '—');

const STATUS_TONE = {
  OPEN: ['#FEF3C7', '#92400E'],
  PROCESSING: ['#E0F2FE', '#075985'],
  INFO_REQUESTED: ['#EDE9FE', '#5B21B6'],
  RESOLUTION_PROPOSED: ['#E0E7FF', '#3730A3'],
  RESOLVED: ['#D1FAE5', '#065F46'],
  CLOSED: ['#E4E4E7', '#3F3F46']
};

/** ONDC's actor types, as an officer reads them. */
const PARTY_ROLE = {
  CONSUMER: 'Buyer',
  INTERFACING_NP: 'Buyer app',
  COUNTERPARTY_NP: 'Seller app (us)',
  COUNTERPARTY_NP_GRO: 'Grievance officer (us)',
  CASCADED_COUNTERPARTY_NP: 'Logistics partner'
};

export function refundOf(option) {
  for (const tag of option?.tags ?? []) {
    for (const row of tag.list ?? []) {
      if (row.descriptor?.code === 'REFUND_AMOUNT') return row.value;
    }
  }
  return null;
}

const panel = (title, rows, accent = false) => `
  <div class="panel${accent ? ' accent' : ''}">
    <div class="panel-h">${esc(title)}</div>
    <table class="kv">${rows.map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td class="v${v === '—' ? ' muted' : ''}">${esc(v)}</td></tr>`).join('')}</table>
  </div>`;

const table = (head, rows) => `
  <table class="grid"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

export function buildIssueReportHtml(issue, { seller = 'Chaapakhana' } = {}) {
  const actions = issue.actions || [];
  const parties = issue.parties || [];
  const items = issue.items || [];
  const resolutions = issue.resolutions || [];
  const images = issue.issue_images || [];
  const statusLabel = STATUS_LABEL[issue.status] ?? issue.status;
  const consumer = parties.find((p) => p.type === 'CONSUMER');
  const buyerName = issue.complainant_name ?? issue.buyer_name ?? consumer?.name ?? null;
  const sellerName = issue.gro?.name ? `${issue.gro.name} (GRO)` : 'Seller';
  const [fill, ink] = STATUS_TONE[issue.status] || STATUS_TONE.CLOSED;

  const step = STAGE_OF[issue.status] ?? 1;
  const firstAt = (code) => actions.find((a) => a.action === code)?.created_at ?? null;
  const lastAt = (code) => [...actions].reverse().find((a) => a.action === code)?.created_at ?? null;
  const stageAt = [issue.created_at, firstAt('PROCESSING'), lastAt('RESOLVED'), issue.closed_at ?? lastAt('CLOSED')];
  const progress = STAGES.map((label, i) => {
    const done = i < step || (i === step && step === STAGES.length - 1);
    const current = i === step && !done;
    const at = i <= step ? stageAt[i] : null;
    return `<div class="stage ${done ? 'done' : current ? 'current' : ''}"><span class="dot">${done ? '✓' : ''}</span><b>${esc(label)}</b><small>${at ? esc(formatWhen(at)) : current ? 'in progress' : ''}</small></div>`;
  }).join('');

  const accepted = resolutions.find((r) => r.id === issue.accepted_resolution_id);
  const offered = resolutions.filter((r) => r.descriptor?.code !== 'PARENT');

  const conversation = actions.length
    ? actions.map((a) => {
      const buyer = a.actor === 'BUYER';
      const ref = [a.name, a.ref_id ? `re ${a.ref_id}` : null].filter(Boolean).join(' · ');
      return `<div class="msg ${buyer ? 'buyer' : 'seller'}">
        <div class="msg-h"><b>${esc(buyer ? (buyerName ?? 'Buyer') : sellerName)}</b> ${esc(actionLabel(a.action))}${ref ? ` <span class="muted">(${esc(ref)})</span>` : ''}<span class="when">${esc(formatWhen(a.created_at))}</span></div>
        <div>${esc(a.short_desc?.trim() || actionLabel(a.action))}</div>
      </div>`;
    }).join('')
    : '<p class="muted">Nothing recorded yet.</p>';

  return `<!doctype html><html><head><meta charset="utf-8"><title>IGM ticket ${esc(issue.issue_id)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Helvetica Neue', Arial, sans-serif; color: #352414; font-size: 11px; margin: 0; }
  .band { background: #352414; color: #fff; padding: 16px 20px; display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid #C20018; }
  .band h1 { margin: 0; font-size: 18px; } .band small { color: #e8dccb; display: block; font-size: 9px; letter-spacing: 1.2px; text-transform: uppercase; }
  .band .right { text-align: right; } .band .right b { font-size: 14px; }
  .hero { padding: 18px 0 8px; display: flex; justify-content: space-between; gap: 12px; }
  .hero .cat { font-size: 9px; letter-spacing: 1px; text-transform: uppercase; color: #8b6a4e; font-weight: bold; }
  .hero h2 { font-size: 18px; margin: 4px 0; } .muted { color: #8b6a4e; }
  .pill { display: inline-block; border-radius: 99px; padding: 3px 10px; font-weight: bold; font-size: 9px; text-transform: uppercase; margin-left: 4px; }
  .progress { display: flex; background: #FBF7F0; border: 1px solid #E8DECE; border-radius: 8px; padding: 12px; margin: 10px 0 16px; }
  .stage { flex: 1; text-align: center; color: #8b6a4e; } .stage b { display: block; margin-top: 4px; } .stage small { display: block; font-size: 8px; min-height: 10px; }
  .dot { display: inline-block; width: 16px; height: 16px; line-height: 16px; border-radius: 50%; border: 2px solid #d4d4d8; color: #fff; font-size: 10px; }
  .stage.done { color: #16803D; } .stage.done .dot { background: #16803D; border-color: #16803D; }
  .stage.current { color: #C20018; } .stage.current .dot { border-color: #C20018; background: radial-gradient(#C20018 35%, #fff 40%); }
  .pair { display: flex; gap: 12px; margin-bottom: 12px; page-break-inside: avoid; } .pair > .panel { flex: 1; }
  .panel { border: 1px solid #E8DECE; border-radius: 8px; overflow: hidden; } .panel.accent { border-color: #D99A1B; }
  .panel-h { background: #FBF7F0; padding: 6px 10px; font-size: 8px; font-weight: bold; letter-spacing: .8px; text-transform: uppercase; color: #8b6a4e; border-bottom: 1px solid #E8DECE; }
  .panel.accent .panel-h { background: #FCF4E4; color: #C20018; }
  .kv { width: 100%; border-collapse: collapse; } .kv td { padding: 4px 10px; vertical-align: top; } .kv .k { color: #8b6a4e; width: 95px; } .kv .v { font-weight: bold; word-break: break-word; } .kv .v.muted { font-weight: normal; color: #bbb; }
  h3 { font-size: 12px; margin: 16px 0 8px; border-left: 3px solid #C20018; padding-left: 8px; display: flex; justify-content: space-between; }
  h3 span { font-weight: normal; color: #8b6a4e; font-size: 9px; }
  .quote { background: #FBF7F0; border-left: 3px solid #D99A1B; padding: 10px 12px; border-radius: 6px; white-space: pre-wrap; }
  table.grid { width: 100%; border-collapse: collapse; } .grid th { background: #352414; color: #fff; text-align: left; padding: 6px; font-size: 9px; }
  .grid td { border: 1px solid #E8DECE; padding: 6px; } .grid tr:nth-child(even) td { background: #FBF7F0; }
  .msg { border: 1px solid #E8DECE; border-radius: 6px; padding: 8px 10px; margin-bottom: 6px; page-break-inside: avoid; }
  .msg.buyer { background: #FBF7F0; border-left: 3px solid #D97706; } .msg.seller { background: #FBF3F0; border-left: 3px solid #C20018; }
  .msg-h { margin-bottom: 3px; } .msg-h .when { float: right; color: #8b6a4e; font-size: 9px; }
  footer { margin-top: 18px; border-top: 1px solid #E8DECE; padding-top: 6px; color: #8c847d; font-size: 8.5px; }
</style></head><body>
  <div class="band">
    <div><small>ONDC grievance record</small><h1>${esc(seller)}</h1></div>
    <div class="right"><small>Grievance ticket</small><b>${esc(issue.issue_id)}</b><small>Generated ${esc(new Date().toLocaleString('en-IN'))}</small></div>
  </div>
  <div class="hero">
    <div>
      <div class="cat">${esc([issue.category, issue.issue_code ?? issue.sub_category].filter(Boolean).join('  ·  ') || 'Complaint')}</div>
      <h2>${esc(issue.short_desc ?? 'Complaint')}</h2>
      <div class="muted">Raised ${esc(formatWhen(issue.created_at))}${buyerName ? `  ·  by ${esc(buyerName)}` : ''}${issue.order_id ? `  ·  order ${esc(issue.order_id)}` : ''}</div>
    </div>
    <div style="white-space:nowrap">
      <span class="pill" style="background:${fill};color:${ink}">${esc(statusLabel)}</span>
      ${issue.level === 'GRIEVANCE' ? '<span class="pill" style="background:#FEE2E2;color:#B91C1C">Grievance · escalated</span>' : ''}
    </div>
  </div>
  <div class="progress">${progress}</div>
  <div class="pair">
    ${panel('Ticket details', [
      ['Ticket ID', issue.issue_id],
      ['Status', statusLabel],
      ['Level', issue.level === 'GRIEVANCE' ? 'Grievance (escalated)' : dash(issue.level === 'ISSUE' ? 'Issue' : issue.level)],
      ['Category', dash(issue.category)],
      ['Issue code', dash(issue.issue_code ?? issue.sub_category)],
      ['Last updated', formatWhen(issue.updated_at)],
      ['Closed', formatWhen(issue.closed_at)]
    ])}
    ${panel('Order & buyer', [
      ['Order ID', dash(issue.order_id)],
      ['Order state', [issue.order_state, issue.fulfillment_state].filter(Boolean).join(' · ') || '—'],
      ['Order total', money(issue.order_total_paise)],
      ['Buyer', dash(buyerName)],
      ['Phone', dash(issue.complainant_phone ?? consumer?.phone)],
      ['Email', dash(issue.complainant_email ?? consumer?.email)],
      ['Buyer app', dash(issue.bap_id)]
    ])}
  </div>
  <div class="pair">
    ${panel('Grievance Redressal Officer', [
      ['Name', dash(issue.gro?.name)],
      ['Email', dash(issue.gro?.email)],
      ['Phone', dash(issue.gro?.phone)],
      ['Organisation', dash(issue.gro?.org)]
    ], true)}
    ${panel('Outcome & deadlines', [
      ['Resolution', dash(issue.resolution_action)],
      ['Accepted option', accepted ? `${accepted.descriptor.code}${refundOf(accepted) ? ` · ₹${refundOf(accepted)}` : ''}` : '—'],
      ['Refund', issue.refund_amount_paise ? money(issue.refund_amount_paise) : '—'],
      ['Respond by', formatWhen(issue.expected_response_at)],
      ['Resolve by', formatWhen(issue.expected_resolution_at)]
    ])}
  </div>
  <h3>Complaint ${images.length ? `<span>${images.length} photo(s) attached</span>` : ''}</h3>
  <div class="quote">${esc(issue.long_desc ?? issue.short_desc ?? 'The buyer gave no further detail.')}</div>
  ${items.length ? `<h3>Items complained about <span>${items.length} item(s)</span></h3>${table(['Item', 'ID', 'Qty', 'Price'], items.map((i) => [esc(dash(i.name)), `<code>${esc(i.id)}</code>`, esc(i.quantity), esc(money(i.price_paise))]))}` : ''}
  ${offered.length ? `<h3>Resolution options offered</h3>${table(['Option', 'Description', 'Refund', 'Buyer chose'], offered.map((r) => [
    `<b>${esc(r.descriptor.code)}</b>`, esc(dash(r.descriptor.short_desc)), refundOf(r) ? `₹${esc(refundOf(r))}` : '—',
    r.id === issue.accepted_resolution_id ? '<b style="color:#16803D">Accepted</b>' : ''
  ]))}` : ''}
  ${parties.length ? `<h3>Parties on this complaint</h3>${table(['Role', 'Name', 'Organisation', 'Phone', 'Email'], parties.map((p) => [
    `<b>${esc(PARTY_ROLE[p.type ?? ''] ?? dash(p.type))}</b>`, esc(dash(p.name)), esc(dash(p.org)), esc(dash(p.phone)), esc(dash(p.email))
  ]))}` : ''}
  <h3>Conversation <span>${actions.length} step(s)</span></h3>
  ${conversation}
  <footer>Computer-generated record · ${esc(seller)} · ONDC Issue &amp; Grievance Management</footer>
</body></html>`;
}

/** Open the report in a new window and bring up the print dialog ("Save as PDF" makes the file). */
export function downloadIssueReport(issue, opts) {
  const w = window.open('', '_blank');
  if (!w) throw new Error('Pop-up blocked — allow pop-ups for this site to download the report.');
  w.document.open();
  w.document.write(buildIssueReportHtml(issue, opts));
  w.document.close();
  w.focus();
  setTimeout(() => { try { w.print(); } catch { /* the document is open; the user can print it */ } }, 300);
}
