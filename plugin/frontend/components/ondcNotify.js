/*
 * The plugin's own notice, for a site that has no toast helper: a small card at the top right that goes away
 * by itself (errors stay a little longer). No package needed. notify({ type: 'success' | 'error' | 'info', title, text })
 */
const STACK_ID = 'ondc-notify-stack';
const TONES = {
  success: { bar: '#16A34A', bg: '#F0FDF4', icon: '✓' },
  error: { bar: '#DC2626', bg: '#FEF2F2', icon: '!' },
  info: { bar: '#2563EB', bg: '#EFF6FF', icon: 'i' },
};

const stack = () => {
  let el = document.getElementById(STACK_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = STACK_ID;
    el.setAttribute('aria-live', 'polite');
    Object.assign(el.style, { position: 'fixed', top: '10px', right: '10px', zIndex: '2147483000', display: 'flex', flexDirection: 'column', gap: '8px', width: 'min(360px, calc(100vw - 20px))', pointerEvents: 'none' });
    document.body.appendChild(el);
  }
  return el;
};

export const notify = ({ type = 'success', title = '', text = '' } = {}) => {
  if (typeof document === 'undefined') return;
  const tone = TONES[type] || TONES.info;
  const card = document.createElement('div');
  card.setAttribute('role', type === 'error' ? 'alert' : 'status');
  Object.assign(card.style, {
    pointerEvents: 'auto', display: 'flex', gap: '10px', alignItems: 'flex-start', padding: '12px 14px', borderRadius: '12px',
    background: tone.bg, borderLeft: `4px solid ${tone.bar}`, boxShadow: '0 8px 24px rgba(15, 23, 42, .14)', color: '#18181B',
    font: '500 13px/1.45 system-ui, -apple-system, Segoe UI, Roboto, sans-serif', opacity: '0', transform: 'translateY(-6px)', transition: 'opacity .18s, transform .18s',
  });
  const icon = document.createElement('span');
  icon.textContent = tone.icon;
  Object.assign(icon.style, { flex: '0 0 22px', height: '22px', borderRadius: '50%', background: tone.bar, color: '#fff', display: 'grid', placeItems: 'center', fontWeight: '700', fontSize: '12px' });
  const body = document.createElement('div');
  Object.assign(body.style, { flex: '1', minWidth: '0', wordBreak: 'break-word' });
  if (title) { const b = document.createElement('div'); b.textContent = title; b.style.fontWeight = '700'; body.appendChild(b); }
  if (text) { const p = document.createElement('div'); p.textContent = text; p.style.color = '#3F3F46'; body.appendChild(p); }
  const close = document.createElement('button');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';
  Object.assign(close.style, { border: '0', background: 'transparent', color: '#71717A', fontSize: '18px', lineHeight: '1', cursor: 'pointer', padding: '0 2px' });
  card.append(icon, body, close);
  stack().appendChild(card);
  requestAnimationFrame(() => { card.style.opacity = '1'; card.style.transform = 'none'; });
  const remove = () => { card.style.opacity = '0'; setTimeout(() => card.remove(), 200); };
  close.addEventListener('click', remove);
  setTimeout(remove, type === 'error' ? 7000 : 4000);
};

export default notify;
