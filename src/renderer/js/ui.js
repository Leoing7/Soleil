// @ts-check
// Small DOM toolkit: element builder, icons, modal, toast, menus, formatters.
import { bindSlidingPills, enterOnce, flashCopied } from './motion.js';
import { EXTRA_ICONS } from './icons-extra.js';

const ICONS = {
  ...EXTRA_ICONS,
  arch: '<path d="M6 20v-8.5a6 6 0 0 1 12 0V20"/><path d="m10 12.5 2.5 2-2.5 2"/>',
  tunnel: '<path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/>',
  laptop: '<path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"/>',
  updown: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  server: '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  folderPlus: '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  settings: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  stop: '<rect width="14" height="14" x="5" y="5" rx="2"/>',
  edit: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  star: '<path d="m12 2.7 2.85 5.78 6.38.93-4.62 4.5 1.09 6.35L12 17.27l-5.7 2.99 1.09-6.35-4.62-4.5 6.38-.93z"/>',
  starFill: '<path fill="currentColor" d="m12 2.7 2.85 5.78 6.38.93-4.62 4.5 1.09 6.35L12 17.27l-5.7 2.99 1.09-6.35-4.62-4.5 6.38-.93z"/>',
  sync: '<path d="M3 10V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2M3 14v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4M6 11h11l-2-2m3 4H7l2 2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
  moon: '<path d="M20.8 14.1A8.9 8.9 0 0 1 9.9 3.2a9.1 9.1 0 1 0 10.9 10.9Z"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-4 0h8"/>',
  grip: '<path d="M9 5h.01m5.99 0h.01M9 12h.01m5.99 0h.01M9 19h.01m5.99 0h.01" stroke-width="2.75"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  right: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  feather: '<path d="M12.67 19a2 2 0 0 0 1.416-.588l6.154-6.172a6 6 0 0 0-8.49-8.49L5.586 9.914A2 2 0 0 0 5 11.328V18a1 1 0 0 0 1 1z"/><path d="M16 8 2 22"/><path d="M17.5 15H9"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  logs: '<path d="M15 12h-5"/><path d="M15 8h-5"/><path d="M19 17V5a2 2 0 0 0-2-2H4"/><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  panelLeft: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-10 2 2-2 2"/>',
  panelLeftClose: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m8-10-2 2 2 2"/>',
  fileCode: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6v6h6m-10 4-3 3 3 3m4-6 3 3-3 3"/>',
  fileImage: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6v6h6M5 19l4-4 3 3 3-4 4 5"/><circle cx="8.5" cy="11" r="1"/>',
  fileArchive: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6v6h6m-8-5h-2m4 3h-2m0 3h-2m4 3h-2"/><rect x="10" y="15" width="4" height="4" rx="1"/>',
  fileText: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6v6h6M8 12h8m-8 4h8m-8 3h4"/>',
  fileTable: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6v6h6"/><rect x="7.5" y="11" width="9" height="8" rx="1"/><path d="M12 11v8m-4.5-4h9"/>',
  fileBin: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6v6h6m-6 5 2-1v7m-2 0h4"/><rect x="7.5" y="12" width="3.5" height="7" rx="1.75"/>',
  maximize: '<path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6"/>',
  minimize: '<path d="M3 9h6V3m12 6h-6V3M3 15h6v6m12-6h-6v6"/>',
  activity: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  chevronLeft: '<path d="m15 6-6 6 6 6"/>',
  keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01m4 0h.01m4 0h.01m4 0h.01M6 12h.01m4 0h.01m4 0h.01m4 0h.01M8 15h8"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  importFile: '<path d="M12 3v12"/><path d="m8 11 4 4 4-4"/><path d="M8 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4"/>',
  command: '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
  unplug: '<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  window: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 4v4"/><path d="M2 8h20"/><path d="M6 4v4"/>',
  book: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  note: '<path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z"/><path d="M15 3v4a2 2 0 0 0 2 2h4"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
  arrowUp: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  arrowDown: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
};

export function icon(name, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', `i ${cls}`.trim());
  s.innerHTML = ICONS[name] || '';
  return s;
}

// h('div.a.b', { onclick, title, ... }, child, 'text', [more])
export function h(tag, props, ...children) {
  const [selector, ...classes] = tag.split('.');
  const [name, id] = selector.split('#');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (id) el.id = id;
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) { children.unshift(props); props = null; }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
      else if (k === 'html') el.innerHTML = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
// el.append(...) that skips null / false like h() does (the native one writes "null")
export function put(el, ...children) { append(el, children); return el; }

/** @param {Node} el @param {string | number | null | undefined} text */
export function setText(el, text) {
  const value = String(text ?? '');
  if (el.textContent !== value) el.textContent = value;
}

/** @param {Element} el @param {string} name @param {string | number | boolean | null | undefined} value */
export function setAttr(el, name, value) {
  const next = value == null ? null : String(value);
  if (el.getAttribute(name) === next) return;
  if (next === null) el.removeAttribute(name);
  else el.setAttribute(name, next);
}

/** @param {Element} el @param {string} cls @param {boolean} on */
export function toggleClass(el, cls, on) {
  if (el.classList.contains(cls) !== on) el.classList.toggle(cls, on);
}

/** @type {WeakMap<Node, Map<unknown, Node>>} */
const childrenByKey = new WeakMap();

// The longest increasing subsequence keeps the largest possible set of existing nodes in place.
/** @param {number[]} positions */
function stableIndices(positions) {
  const tails = [];
  const previous = [];
  for (let i = 0; i < positions.length; i++) {
    if (positions[i] < 0) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (positions[tails[mid]] < positions[i]) lo = mid + 1;
      else hi = mid;
    }
    previous[i] = lo ? tails[lo - 1] : -1;
    tails[lo] = i;
  }
  const stable = new Set();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]) stable.add(i);
  return stable;
}

/**
 * Owns the keyed children of a parent. Keys must be unique. create initializes a new node.
 * @template Item, Key
 * @template {ChildNode} Child
 * @param {Node} parent
 * @param {Iterable<Item>} items
 * @param {{key: (item: Item) => Key, create: (item: Item) => Child, update: (node: Child, item: Item) => void}} options
 * @returns {Map<Key, Child>}
 */
export function reconcile(parent, items, { key, create, update }) {
  const old = /** @type {Map<Key, Child>} */ (childrenByKey.get(parent) || new Map());
  const next = new Map();
  const nodes = [];
  const positions = new Map(Array.from(parent.childNodes, (node, i) => [node, i]));
  const order = [];
  for (const item of items) {
    const id = key(item);
    let node = old.get(id);
    if (node) update(node, item);
    else node = create(item);
    next.set(id, node);
    nodes.push(node);
    order.push(positions.get(node) ?? -1);
  }
  for (const [id, node] of old) {
    if (!next.has(id) && node.parentNode === parent) parent.removeChild(node);
  }
  const stable = stableIndices(order);
  let anchor = null;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!stable.has(i) && (node.parentNode !== parent || node.nextSibling !== anchor)) {
      parent.insertBefore(node, anchor);
    }
    anchor = node;
  }
  childrenByKey.set(parent, next);
  return next;
}

export function btn(label, opts = {}) {
  const b = h(`button.btn${opts.kind ? '.' + opts.kind : ''}${opts.sm ? '.sm' : ''}`, { onclick: opts.onClick, title: opts.title, disabled: opts.disabled, type: 'button' },
    opts.icon ? icon(opts.icon) : null, label);
  return b;
}

export function iconBtn(name, title, onClick, cls = '') {
  return h(`button.icon-btn${cls ? '.' + cls : ''}`, { title, onclick: onClick, type: 'button' }, icon(name));
}

export const PAGE_SIZE = 50;

/**
 * One page of a long list. `slice(items)` returns the items on the current page and updates the
 * bar (‹ 2 / 5 ›), which stays hidden while everything fits on one page. Changing pages calls
 * `onChange`, which re-renders the list.
 * @param {{ size?: number, onChange?: () => void }} [options]
 */
export function pager({ size = PAGE_SIZE, onChange } = {}) {
  let page = 0;
  let pages = 1;
  const label = h('span.pager-label', { 'aria-live': 'polite' });
  const go = (p) => {
    const q = Math.min(Math.max(0, p), pages - 1);
    if (q === page) return;
    page = q;
    onChange?.();
  };
  const prev = iconBtn('chevronLeft', '上一页', () => go(page - 1));
  const next = iconBtn('chevronRight', '下一页', () => go(page + 1));
  const bar = h('div.pager.hidden', { role: 'navigation', 'aria-label': '分页' }, prev, label, next);
  return {
    bar,
    /** Back to the first page, e.g. when the search changes. */
    reset() { page = 0; },
    /** The page holding item `index` of the full list. */
    show(index) { page = Math.max(0, Math.floor(index / size)); },
    /** @template T @param {T[]} items @returns {T[]} */
    slice(items) {
      pages = Math.max(1, Math.ceil(items.length / size));
      page = Math.min(page, pages - 1);
      toggleClass(bar, 'hidden', pages <= 1);
      label.textContent = `${page + 1} / ${pages}`;
      prev.disabled = page === 0;
      next.disabled = page >= pages - 1;
      return items.slice(page * size, (page + 1) * size);
    },
  };
}

/**
 * @param {string} label
 * @param {boolean} on
 * @param {(on: boolean) => void} onChange
 * @param {{icon?: string, title?: string}} [options]
 */
export function toggleBtn(label, on, onChange, { icon: symbol = 'check', title } = {}) {
  const b = h('button.btn.sm.toggle-btn', { type: 'button', title, 'aria-pressed': String(on) },
    icon(symbol, 'toggle-mark'), label);
  b.addEventListener('click', () => {
    const next = b.getAttribute('aria-pressed') !== 'true';
    setAttr(b, 'aria-pressed', next);
    onChange(next);
  });
  return b;
}

export function field(label, input, hint) {
  return h('div.field', label !== undefined && label !== null ? h('label', label) : null, input, hint ? h('div.hint', hint) : null);
}

export function input(props = {}) { return h(`input.input${props.mono ? '.mono' : ''}`, { type: 'text', spellcheck: 'false', autocomplete: 'off', ...props, mono: undefined }); }

export function select(options, value, props = {}) {
  const s = h('select.input', props);
  for (const o of options) s.append(h('option', { value: o.value, selected: String(o.value) === String(value ?? '') }, o.label));
  return s;
}

export function checkbox(label, checked, sub, onChange) {
  const cb = h('input', { type: 'checkbox', checked, onchange: onChange ? (e) => onChange(e.target.checked) : undefined });
  const el = h('label.check', cb, h('span', label, sub ? h('span.sub', sub) : null));
  el.input = cb;
  return el;
}

export function toggle(checked, onChange, busy) {
  const cb = h('input', { type: 'checkbox', checked });
  cb.addEventListener('change', () => onChange(cb.checked));
  return h(`label.switch${busy ? '.busy' : ''}`, { onclick: (e) => e.stopPropagation() }, cb, h('span'));
}

export function seg(options, value, onChange) {
  const el = h('div.seg');
  const buttons = options.map((o) => h('button', { type: 'button', onclick: () => { el.setValue(o.value); onChange(o.value); } },
    o.icon ? icon(o.icon) : null, o.label, o.small ? h('small', o.small) : null));
  el.setValue = (v) => buttons.forEach((button, i) => {
    const on = String(options[i].value) === String(v);
    toggleClass(button, 'on', on);
    setAttr(button, 'aria-pressed', on);
  });
  el.append(...buttons);
  el.setValue(value);
  return el;
}

export { flashCopied };

// resolve: optional async function giving the text to copy (e.g. with a password filled in)
export function copyChip(text, label, resolve) {
  const button = h('button', { type: 'button', title: '复制' }, icon('copy'));
  button.addEventListener('click', async (event) => {
    event.stopPropagation();
    try { copyText(resolve ? await resolve() : text, button); } catch (err) { errToast(err); }
  });
  return h('span.chip-copy', { title: text }, h('span', label || text), button);
}

/** @param {string} text @param {HTMLElement} [button] */
export function copyText(text, button) {
  return window.deck.invoke('clip:write', text).then(() => {
    if (!button || !flashCopied(button)) toast('已复制', 'ok');
  }).catch(errToast);
}

// ---------- toast ----------
export function toast(message, kind = 'info', action) {
  const root = document.getElementById('toasts');
  let remaining = kind === 'error' ? 8000 : 3200, timer, started;
  const close = () => {
    if (el.classList.contains('leaving')) return;
    clearTimeout(timer);
    el.classList.add('leaving');
    const animations = el.getAnimations();
    if (!animations.length) el.remove();
    else Promise.allSettled(animations.map((animation) => animation.finished)).then(() => el.remove());
  };
  const resume = () => { started = performance.now(); timer = window.setTimeout(close, remaining); };
  const el = h('div.toast.' + kind, icon(kind === 'error' ? 'alert' : kind === 'ok' ? 'check' : 'info'),
    h('div', message, action ? h('button.t-act', { onclick: () => { action.onClick(); close(); } }, action.label) : null),
    iconBtn('x', '关闭', close, 'toast-close'));
  el.addEventListener('mouseenter', () => {
    clearTimeout(timer);
    remaining = Math.max(1200, remaining - (performance.now() - started));
  });
  el.addEventListener('mouseleave', () => { if (!el.classList.contains('leaving')) resume(); });
  const owner = kind === 'error' ? modalStack.at(-1) : null;
  if (owner) (modalErrorToasts.get(owner) || modalErrorToasts.set(owner, []).get(owner)).push(close);
  root.append(el);
  enterOnce(el);
  resume();
  return el;
}

export function errToast(err) { toast(String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error'); }
export const errMsg = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ---------- modal ----------
/** @type {HTMLElement[]} */
const modalStack = [];
const modalErrorToasts = new WeakMap();
let modalBackground = null;

function modalTab(box, event) {
  const stops = [...box.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex], [contenteditable="true"]')]
    .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled, [inert] *') && el.getClientRects().length && getComputedStyle(el).visibility === 'visible')
    .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
  const active = document.activeElement;
  if (stops.includes(active) && active !== (event.shiftKey ? stops[0] : stops.at(-1))) return;
  event.preventDefault();
  (event.shiftKey ? stops.at(-1) || box : stops[0] || box).focus({ preventScroll: true });
}

/** @typedef {{label: string, kind?: string, icon?: string, left?: boolean, value?: any, disabled?: () => boolean, onClick?: () => any}} ModalAction */
/** @param {{title: string, body: Node | string, actions?: ModalAction[], size?: string, onClose?: (value?: any) => void, dismissable?: boolean}} options */
export function modal({ title, body, actions = [], size = '', onClose, dismissable = true }) {
  closeMenus();
  const returnFocus = document.activeElement;
  const back = h('div.modal-back');
  const foot = h('div.modal-foot');
  const left = h('div.left');
  const box = h(`div.modal${size ? '.' + size : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' },
    h('div.modal-head', h('h2.modal-title', title), dismissable ? iconBtn('x', '关闭', () => close()) : null),
    h('div.modal-body', body),
    foot);
  let closed = false;
  let running = false;
  let primaryAction, primaryBtn;
  const close = (v) => {
    if (closed) return;
    closed = true;
    const wasTop = modalStack.at(-1) === back;
    modalStack.splice(modalStack.indexOf(back), 1);
  for (const dismiss of modalErrorToasts.get(back) || []) dismiss();
  modalErrorToasts.delete(back);
  stopPills();
    back.remove();
    document.removeEventListener('keydown', onKey, true);
    const top = modalStack.at(-1);
    if (wasTop && top) top.inert = false;
    if (!top && modalBackground) { modalBackground.inert = false; modalBackground = null; }
    onClose && onClose(v);
    if (modalStack.at(-1) !== top || openMenu) return;
    if (top && !top.contains(document.activeElement)) {
      const target = top.contains(returnFocus) ? returnFocus : top.firstElementChild;
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    } else if (wasTop && !top && document.activeElement === document.body && returnFocus instanceof HTMLElement && returnFocus.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
  };
  const onKey = (e) => {
    if (modalStack.at(-1) !== back || e.isComposing) return;
    if (e.key === 'Tab') { closeMenus(); modalTab(box, e); return; }
    if (openMenu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (dismissable && !e.repeat) close();
      return;
    }
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
    if (e.key === 'Enter' && e.target !== box && box.contains(e.target) && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
      if (primaryBtn) { e.preventDefault(); run(primaryAction, primaryBtn); }
    }
  };
  const run = async (a, b) => {
    if (closed || modalStack.at(-1) !== back || b.disabled || b.hidden) return;
    if (!a.onClick) { close(a.value); return; }
    if (running) return;
    running = b.disabled = true;
    try {
      const r = await a.onClick();
      if (r !== false) close(r === undefined ? a.value : r);
    } catch (err) { if (!closed) errToast(err); } finally {
      running = false;
      if (!closed) b.disabled = a.disabled?.() ?? false;
    }
  };
  for (const a of actions) {
    const b = btn(a.label, { kind: a.kind, icon: a.icon, disabled: a.disabled?.() });
    if (!primaryBtn && (a.kind === 'primary' || a.kind === 'solid-danger')) {
      primaryAction = a;
      primaryBtn = b;
    }
    b.addEventListener('click', () => run(a, b));
    (a.left ? left : foot).append(b);
  }
  foot.prepend(left);
  back.addEventListener('mousedown', (e) => { if (e.target === back && dismissable && modalStack.at(-1) === back) close(); });
  back.append(box);
  document.body.append(back);
  enterOnce(back, box);
  const stopPills = bindSlidingPills(back);
  const previous = modalStack.at(-1);
  modalStack.push(back);
  if (previous) previous.inert = true;
  else {
    const app = document.getElementById('app');
    if (app && !app.inert) { app.inert = true; modalBackground = app; }
  }
  document.addEventListener('keydown', onKey, true);
  const field = box.querySelector('input:not([type=checkbox]):not([type=hidden]):not(:disabled), textarea:not(:disabled), select:not(:disabled)');
  (field instanceof HTMLElement && field.getClientRects().length ? field : box).focus({ preventScroll: true });
  return { close, el: box, primaryBtn };
}

// Both boxes answer only once their dialog is gone, so an error the caller shows next is not
// tied to (and dismissed with) the closing dialog.
export function confirmBox({ title, message, okText = '确定', danger = false, cancelText = '取消' }) {
  return new Promise((resolve) => {
    let answer = false;
    modal({
      title, size: 'narrow',
      body: typeof message === 'string' ? h('p', message) : message,
      actions: [
        { label: cancelText, onClick: () => { answer = false; } },
        { label: okText, kind: danger ? 'solid-danger' : 'primary', onClick: () => { answer = true; } },
      ],
      onClose: () => resolve(answer),
    });
  });
}

export function promptBox({ title, label, value = '', okText = '确定', mono = true }) {
  return new Promise((resolve) => {
    const inp = input({ value, mono });
    /** @type {string | null} */
    let answer = null;
    modal({
      title, size: 'narrow',
      body: field(label, inp),
      actions: [{ label: '取消' }, { label: okText, kind: 'primary', onClick: () => { answer = inp.value; } }],
      onClose: () => resolve(answer),
    });
    inp.select();
  });
}

// ---------- context menu ----------
/** @typedef {{label: string, icon?: string, danger?: boolean, disabled?: boolean, checked?: boolean, onClick: () => unknown}} MenuItem */
/** @typedef {Array<MenuItem | '-' | null | undefined | false>} MenuItems */
/** @type {{el: HTMLElement, close: () => void} | null} */
let openMenu = null;

/** @param {number} x @param {number} y @param {MenuItems} items @param {HTMLElement} [anchor] */
export function contextMenu(x, y, items, anchor) {
  if (openMenu) openMenu.close();
  const focused = document.activeElement;
  const hit = document.elementFromPoint(x, y)?.closest('button, a[href], [tabindex]');
  const opener = anchor || (hit instanceof HTMLElement ? hit : null)
    || (focused instanceof HTMLElement && focused !== document.body ? focused : null);
  const m = h('div.menu', { role: 'menu', tabindex: '-1' });
  const choices = [];
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(h('hr', { role: 'separator' })); continue; }
    const checkable = typeof it.checked === 'boolean';
    const option = h(`button${it.danger ? '.danger' : ''}`, {
      type: 'button', disabled: it.disabled, tabindex: '-1',
      role: checkable ? 'menuitemcheckbox' : 'menuitem',
      'aria-checked': checkable ? String(it.checked) : undefined,
      onclick: () => { close(); it.onClick(); },
    },
    it.icon ? icon(it.icon) : h('span.menu-icon-space'),
    it.label,
    checkable ? h('span.menu-check', { 'aria-hidden': 'true' }, it.checked ? icon('check') : null) : null);
    if (!it.disabled) choices.push(option);
    m.append(option);
  }
  document.body.append(m);
  const w = m.offsetWidth, hgt = m.offsetHeight;
  const left = x + w > window.innerWidth - 8, up = y + hgt > window.innerHeight - 8;
  m.style.left = Math.max(8, Math.min(left ? x - w : x, window.innerWidth - w - 8)) + 'px';
  const topInset = document.body.classList.contains('platform-win32') ? 52 : 8;
  m.style.top = Math.max(topInset, Math.min(up ? y - hgt : y, window.innerHeight - hgt - 8)) + 'px';
  m.style.transformOrigin = (left ? 'right' : 'left') + (up ? ' bottom' : ' top');
  const close = () => {
    if (openMenu?.el !== m) return;
    openMenu = null;
    m.remove();
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onDismiss);
    window.removeEventListener('resize', onDismiss);
    document.removeEventListener('scroll', onScroll, true);
    if (anchor?.hasAttribute('aria-expanded')) setAttr(anchor, 'aria-expanded', false);
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  };
  const onDismiss = () => close();
  const onDown = (e) => { if (!m.contains(e.target)) close(); };
  const onScroll = (e) => { if (!m.contains(e.target)) close(); };
  const onKey = (e) => {
    if (e.key === 'Tab') { close(); return; }
    if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(e.key)) return;
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Escape') { close(); return; }
    const index = choices.indexOf(document.activeElement);
    if (e.key === 'Enter') { choices[index]?.click(); return; }
    if (!choices.length) return;
    let next = 0;
    if (e.key === 'End') next = choices.length - 1;
    if (e.key === 'ArrowDown') next = (index + 1) % choices.length;
    if (e.key === 'ArrowUp') next = index > 0 ? index - 1 : choices.length - 1;
    choices[next].focus({ preventScroll: true });
    choices[next].scrollIntoView({ block: 'nearest' });
  };
  openMenu = { el: m, close };
  if (anchor?.hasAttribute('aria-expanded')) setAttr(anchor, 'aria-expanded', true);
  document.addEventListener('mousedown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', onDismiss);
  window.addEventListener('resize', onDismiss);
  document.addEventListener('scroll', onScroll, true);
  (choices[0] || m).focus({ preventScroll: true });
  return close;
}

export function closeMenus() { if (openMenu) openMenu.close(); }

/** @param {MenuItems | (() => MenuItems)} items @param {string} [title] */
export function menuButton(items, title = '更多') {
  const b = iconBtn('more', title, (e) => {
    const r = b.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 4, typeof items === 'function' ? items() : items, b);
    e.stopPropagation();
  });
  setAttr(b, 'aria-haspopup', 'menu');
  setAttr(b, 'aria-expanded', false);
  return b;
}

// ---------- formatting ----------
export function bytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

export function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr} 小时 ${m % 60} 分`;
  return `${Math.floor(hr / 24)} 天 ${hr % 24} 小时`;
}

export function dateTime(sec) {
  const d = new Date(sec * 1000);
  const p = (x) => String(x).padStart(2, '0');
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function permString(mode, type) {
  const c = type === 'd' ? 'd' : type === 'l' ? 'l' : '-';
  const r = (v, s) => (mode & v ? s : '-');
  return c + r(0o400, 'r') + r(0o200, 'w') + r(0o100, 'x') + r(0o40, 'r') + r(0o20, 'w') + r(0o10, 'x') + r(0o4, 'r') + r(0o2, 'w') + r(0o1, 'x');
}

/** @param {string} name @param {CSSStyleDeclaration} [styles] */
export function cssColor(name, styles = getComputedStyle(document.documentElement)) {
  return styles.getPropertyValue('--' + name).trim();
}
export function colorFor(s) {
  let x = 0;
  for (const ch of String(s)) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return 'var(--avatar-' + (x % 8) + ')';
}
