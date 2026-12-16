// @ts-check
import { haptic, on } from './bridge.js';
import { icon } from './icons.js';

export const byId = (id) => document.getElementById(id);

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === false || value === null) continue;
    if (name === 'class') node.className = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

export function notice(value = '') {
  const node = byId('notice');
  node.textContent = value instanceof Error ? value.message : value;
  node.hidden = !node.textContent;
}

export const report = (error) => notice(error?.message || '操作失败');
export const muted = (text, attrs) => el('p', { class: 'muted', ...attrs }, text);
export const actions = (...buttons) => el('div', { class: 'actions' }, buttons);
export const card = (...children) => el('section', { class: 'card stack' }, children);
export const pre = (text) => el('pre', { class: 'log', tabindex: '0' }, text);
export const label = (text, node) => el('label', { class: 'field' }, el('span', null, text), node);
export const checkbox = (text, name, checked = false, disabled = false) =>
  el('label', { class: 'switch-label' }, el('input', { type: 'checkbox', name, checked, disabled }), el('span', null, text));
export const input = (name, value = '', attrs) => el('input', { class: 'input', name, value, autocomplete: 'off', ...attrs });
export const select = (name, choices, value) => {
  const node = el('select', { class: 'input', name }, choices.map(([key, text]) => el('option', { value: key }, text)));
  node.value = value ?? choices[0]?.[0] ?? '';
  return node;
};

export function button(text, run, style = '', attrs) {
  const node = el('button', { type: 'button', class: ('btn ' + style).trim(), ...attrs }, text);
  if (run) node.addEventListener('click', async () => {
    node.disabled = true;
    try { await run(); } catch (error) { report(error); }
    finally { node.disabled = false; }
  });
  return node;
}

export function iconButton(name, text, run, style = '', attrs = {}) {
  return button([icon(name), el('span', { class: 'sr-only' }, text)], run, 'icon-btn ' + style,
    { 'aria-label': text, ...attrs });
}

export function searchField(field) {
  return el('div', { class: 'search-field' }, icon('search'), field);
}

export function emptyState(name, title, text, ...controls) {
  return el('section', { class: 'empty-state' }, el('div', { class: 'empty-mark' }, icon(name)),
    el('h2', null, title), muted(text), controls.length ? actions(...controls) : null);
}

export function modal(title, content, { submit, accept = '保存', close = '取消', id, size, danger = false } = {}) {
  const error = muted('', { role: 'status', class: 'notice', hidden: true });
  const heading = el('h2', { tabindex: '-1' }, title);
  const form = el('form', { autocomplete: 'off' },
    el('header', { class: 'dialog-head' }, el('span', { class: 'grabber', 'aria-hidden': 'true' }), heading),
    el('div', { class: 'dialog-body stack' }, content, error));
  const dialog = el('dialog', { 'aria-label': title, 'data-dialog': id, 'data-size': size }, form);
  const cancel = button(close, () => dialog.close());
  const confirm = submit && el('button', { class: danger ? 'btn danger' : 'btn primary', type: 'submit' }, accept);
  form.append(el('div', { class: 'dialog-actions' }, cancel, confirm || null));
  if (submit) form.addEventListener('submit', async (event) => {
    event.preventDefault();
    confirm.disabled = true;
    error.hidden = true;
    try {
      await submit(new FormData(form), dialog, form);
      if (dialog.open) dialog.close('ok');
    } catch (reason) {
      error.textContent = reason.message || '操作失败';
      error.hidden = false;
    } finally { confirm.disabled = false; }
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  heading.focus({ preventScroll: true });
  return dialog;
}

export function confirmAction(title, message, run) {
  haptic('warning');
  return modal(title, muted(message), { submit: run, accept: '确认', danger: true });
}

export function actionMenu(title, options, id) {
  const controls = options.filter(Boolean).map(([name, text, run, settings]) =>
    button([icon(name), text], () => { menu.close(); return run(); }, 'menu-action ' + (settings?.style || ''),
      { disabled: settings?.disabled }));
  const menu = modal(title, el('div', { class: 'menu-list' }, controls), { id });
  return menu;
}

export function dismissModal() {
  const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  if (!dialog) return false;
  dialog.close();
  return true;
}

export const bytes = (value) => {
  if (!Number.isFinite(value) || value < 0) return '—';
  for (const [size, suffix] of [[1024 ** 3, 'GiB'], [1024 ** 2, 'MiB'], [1024, 'KiB']]) {
    if (value >= size) return (value / size).toFixed(1) + ' ' + suffix;
  }
  return Math.round(value) + ' B';
};

export const fromBase64 = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

export function identifier() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

let model = { hosts: [], tunnels: [], notebook: [], capabilities: {}, status: { terms: [], tunnels: [], conns: [], sessions: 0, forwards: 0 }, preferences: {} };
const observers = new Set();
export const state = () => model;
// Pre-capability Android builds already ship the Soleil features.
export function supports(feature) {
  const caps = state().capabilities;
  return caps[feature] ?? (caps.platform === 'android');
}
export function setState(key, value) {
  model = { ...model, [key]: value };
  for (const listener of observers) listener(key);
}
export const subscribe = (listener) => observers.add(listener);
export const title = (host) => host?.name || host?.host || '主机';
export const connection = (hostId) => model.status.conns?.find((con) => con.hostId === hostId) ||
  (model.status.terms?.some((term) => term.hostId === hostId && term.status === 'open') ? { state: 'ready' } : undefined);
export const connectionNames = { ready: '已连接', connecting: '正在连接', reconnecting: '正在重连', error: '连接失败' };
on('preferences.changed', (value) => setState('preferences', value));
