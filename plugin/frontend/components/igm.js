/** Plain helpers for the IGM (complaints) screens: deadlines, dates, initials. */
import { useEffect, useState } from 'react';

/** The current time, re-read every `everyMs` so countdowns move while the page sits open. */
export function useNow(everyMs = 30000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(id);
  }, [everyMs]);
  return now;
}

/** Every IGM status, in the order an issue moves through them. */
export const STATUS_LABEL = {
  OPEN: 'Open',
  PROCESSING: 'Processing',
  INFO_REQUESTED: 'Info requested',
  RESOLUTION_PROPOSED: 'Options offered',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed'
};

/** The four stages a ticket moves through, and where each status sits on them. */
export const STAGES = ['Open', 'Processing', 'Resolved', 'Closed'];
export const STAGE_OF = {
  OPEN: 0,
  PROCESSING: 1,
  INFO_REQUESTED: 1,
  RESOLUTION_PROPOSED: 1,
  RESOLVED: 2,
  CLOSED: 3
};

const ACTION_LABELS = {
  OPEN: 'raised the issue',
  PROCESSING: 'started processing',
  INFO_REQUESTED: 'asked for information',
  INFO_PROVIDED: 'provided information',
  RESOLUTION_PROPOSED: 'proposed resolution options',
  RESOLUTION_ACCEPTED: 'accepted a resolution',
  RESOLUTION_REJECTED: 'rejected the resolution',
  ESCALATED: 'escalated the issue',
  CASCADED: 'passed it to the logistics partner',
  RESOLVED: 'resolved the issue',
  ESCALATE: 'escalated the issue',
  CLOSED: 'closed the issue'
};

export function actionLabel(action) {
  return ACTION_LABELS[action] ?? String(action || '').toLowerCase().replace(/_/g, ' ');
}

/** RESOLVED is ours to reach; CLOSED is the buyer's. Neither has a clock running. */
export const isSettled = (status) => status === 'RESOLVED' || status === 'CLOSED';

/** The four groups the queue is read in. Escalated: the buyer took it further and it is still open. */
export const groupOf = (issue) => {
  if (isSettled(issue.status)) return 'Resolved';
  if (issue.level && issue.level !== 'ISSUE') return 'Escalated';
  return issue.status === 'OPEN' ? 'Open' : 'In Progress';
};

/** [priority, why]. ONDC sends none, so it follows from the escalation and the response deadline. */
export const priorityOf = (issue, now = Date.now()) => {
  if (isSettled(issue.status)) return ['Low', 'Resolved'];
  if (issue.level && issue.level !== 'ISSUE') return ['High', 'Escalated by the buyer'];
  const { kind } = slaOf(issue, now);
  if (kind === 'overdue') return ['High', 'Past the response deadline'];
  return kind === 'soon' ? ['Medium', 'Response due within 6 hours'] : ['Low', 'Response not due soon'];
};

const HOUR = 3600000;

function span(ms) {
  const mins = Math.round(Math.abs(ms) / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60 ? `${mins % 60}m` : ''}`.trim();
  return `${Math.floor(hours / 24)}d`;
}

/** Where an issue stands against its response deadline. "soon" is under 6 hours. */
export function slaOf(issue, now = Date.now()) {
  if (isSettled(issue.status) || !issue.expected_response_at) return { kind: 'none', label: '' };
  const due = Date.parse(issue.expected_response_at);
  if (Number.isNaN(due)) return { kind: 'ok', label: `Respond by ${issue.expected_response_at}` };
  const left = due - now;
  if (left < 0) return { kind: 'overdue', label: `Overdue by ${span(left)}` };
  return { kind: left < 6 * HOUR ? 'soon' : 'ok', label: `Due in ${span(left)}` };
}

/** How much of the response window has been used, 0..1, or null when there is no clock. */
export function windowUsed(issue, now = Date.now()) {
  if (isSettled(issue.status) || !issue.expected_response_at) return null;
  const start = Date.parse(issue.created_at);
  const due = Date.parse(issue.expected_response_at);
  if (Number.isNaN(start) || Number.isNaN(due) || due <= start) return null;
  return Math.min(1, Math.max(0, (now - start) / (due - start)));
}

/** Whose move it is — the most useful thing a complaint screen can say. */
export function turnOf(issue) {
  const resolutions = issue.resolutions || [];
  switch (issue.status) {
    case 'OPEN':
      return { ours: true, title: 'Your move', detail: 'Acknowledge the complaint before the response deadline.' };
    case 'PROCESSING':
      return resolutions.length
        ? { ours: false, title: 'Waiting for the buyer', detail: 'Options have been offered; the buyer picks one.' }
        : { ours: true, title: 'Your move', detail: 'Ask for information, or offer the buyer resolution options.' };
    case 'INFO_REQUESTED':
      return { ours: false, title: 'Waiting for the buyer', detail: 'You asked a question. Their answer will appear in the conversation.' };
    case 'RESOLUTION_PROPOSED':
      return issue.accepted_resolution_id
        ? { ours: true, title: 'Your move', detail: 'The buyer accepted an option. Deliver it and mark the issue resolved.' }
        : { ours: false, title: 'Waiting for the buyer', detail: 'Options have been offered; the buyer picks one.' };
    case 'RESOLVED':
      return { ours: false, title: 'Waiting for the buyer to close', detail: 'Resolved on our side. Closing is the buyer’s step.' };
    case 'CLOSED':
      return { ours: false, title: 'Closed', detail: 'Nothing left to do on this complaint.' };
    default:
      return { ours: true, title: 'Review', detail: 'Check the conversation and decide the next step.' };
  }
}

/** "16 Oct 2026, 3:40 pm", or the raw string when it is not a date we can read. */
export function formatWhen(value) {
  if (!value) return '—';
  const t = Date.parse(value);
  if (Number.isNaN(t)) return value;
  return new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "3h ago", "2d ago" — for scanning a list, with the exact time in a tooltip. */
export function timeAgo(value, now = Date.now()) {
  if (!value) return '—';
  const t = Date.parse(value);
  if (Number.isNaN(t)) return value;
  const ms = now - t;
  if (ms < 60000) return 'just now';
  return `${span(ms)} ago`;
}

/** Initials for an avatar circle. */
export function initials(name) {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
