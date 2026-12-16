// @ts-check
import { call } from './bridge.js';
import { icon } from './icons.js';
import { iconButton } from './ui.js';

const key = 'mobilePrivacy';
let enabled = false;
function apply(value) {
  enabled = value;
  const root = document.documentElement;
  if (value) root.dataset.privacy = '1';
  else delete root.dataset.privacy;
  try { localStorage.setItem(key, value ? '1' : '0'); } catch { /* Nonpersistent WebView. */ }
}

export async function restorePrivacy() {
  try { apply(localStorage.getItem(key) === '1'); } catch { apply(false); }
  const saved = await call('app.privacy').catch(() => undefined);
  if (typeof saved === 'boolean') apply(saved);
}

export function privacyButton() {
  const button = iconButton(enabled ? 'eyeOff' : 'eye', '隐私防窥', async () => {
    const next = !enabled;
    await call('app.privacy', { enabled: next }).catch(() => {});
    apply(next);
    button.setAttribute('aria-pressed', String(enabled));
    button.firstChild.replaceWith(icon(enabled ? 'eyeOff' : 'eye'));
  }, '', { 'aria-pressed': String(enabled) });
  return button;
}

let hold;
let point;
let revealed;
let suppressClick;
let conceal;
function stopHold() {
  clearTimeout(hold);
  point = undefined;
}
document.addEventListener('pointerdown', (event) => {
  stopHold();
  suppressClick = undefined;
  const field = event.target.closest('.privacy-sensitive');
  if (!enabled || !field) return;
  point = [event.clientX, event.clientY];
  hold = setTimeout(() => {
    clearTimeout(conceal);
    if (revealed) delete revealed.dataset.reveal;
    revealed = field;
    suppressClick = field;
    field.dataset.reveal = 'true';
    conceal = setTimeout(() => { delete field.dataset.reveal; revealed = undefined; }, 1800);
  }, 420);
}, { passive: true });
document.addEventListener('pointermove', (event) => {
  if (point && Math.hypot(event.clientX - point[0], event.clientY - point[1]) > 8) stopHold();
}, { passive: true });
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, stopHold, { passive: true });
document.addEventListener('click', (event) => {
  if (suppressClick?.contains(event.target)) {
    suppressClick = undefined;
    event.preventDefault();
    event.stopPropagation();
  }
}, true);
document.addEventListener('contextmenu', (event) => {
  if (enabled && event.target.closest('.privacy-sensitive')) event.preventDefault();
});
