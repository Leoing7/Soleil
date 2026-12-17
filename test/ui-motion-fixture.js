// @ts-check
'use strict';
const assert = require('node:assert/strict');

class Events {
  listeners = new Map();

  addEventListener(name, fn, options) {
    const capture = options === true || options?.capture === true;
    if (!this.listeners.has(name)) this.listeners.set(name, new Map());
    this.listeners.get(name).set(fn, capture);
  }

  removeEventListener(name, fn, options) {
    const capture = options === true || options?.capture === true;
    const listeners = this.listeners.get(name);
    if (listeners?.get(fn) === capture) listeners.delete(fn);
  }

  emit(name, fields = {}) {
    const event = { type: name, target: this, preventDefault() { this.defaultPrevented = true; }, ...fields };
    for (const fn of this.listeners.get(name)?.keys() || []) fn(event);
    return event;
  }
}

class ElementStub extends Events {
  nodeType = 1;
  children = [];
  parentElement = null;
  attrs = new Map();
  classes = new Set();
  styles = new Map();
  classList = {
    add: (...names) => names.forEach((name) => this.classes.add(name)),
    remove: (...names) => names.forEach((name) => this.classes.delete(name)),
    contains: (name) => this.classes.has(name),
    toggle: (name, on) => (on ? this.classes.add(name) : this.classes.delete(name)),
  };
  style = {
    setProperty: (key, value) => this.styles.set(key, value),
    getPropertyValue: (key) => this.styles.get(key) || '',
    removeProperty: (key) => this.styles.delete(key),
  };
  offsetParent = null;
  offsetWidth = 0;
  offsetHeight = 0;
  offsetTop = 0;
  offsetLeft = 0;
  rect = { left: 10, top: 20, width: 110, height: 80 };
  rectReads = 0;
  animations = [];

  constructor(doc, tag = 'div', classes = []) {
    super();
    this.ownerDocument = doc;
    this.tag = tag;
    this.classes = new Set(classes);
  }

  get firstChild() { return this.children[0] || null; }
  get firstElementChild() { return this.children.find((c) => c.nodeType === 1) || null; }
  prepend(...nodes) { const first = this.firstChild; for (const n of nodes) this.insertBefore(n, first); }
  get childNodes() { return this.children; }
  get parentNode() { return this.parentElement; }
  get nextSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] || null; }
  get textContent() { return this.text ?? this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  get isConnected() { return this.ownerDocument.body.contains(this); }
  get className() { return [...this.classes].join(' '); }
  set className(value) { this.classes = new Set(value.trim().split(/\s+/)); }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  matches(selector) {
    return selector.split(', ').some((choice) => {
      const [tag, ...classes] = choice.split('.');
      return (!tag || tag === this.tag) && classes.every((name) => this.classes.has(name));
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  querySelectorAll(selector) {
    if (selector === ':scope > .card:not(.hidden)') return this.children.filter((child) => child.matches('.card') && !child.matches('.hidden'));
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  setAttribute(key, value) {
    if (key === 'class') this.className = value;
    this.attrs.set(key, value);
  }
  getAttribute(key) { return this.attrs.get(key) ?? null; }
  hasAttribute(key) { return this.attrs.has(key); }
  removeAttribute(key) { this.attrs.delete(key); }
  append(...children) { for (const node of children) this.insertBefore(node, null); }
  insertBefore(node, anchor) {
    node.remove();
    node.parentElement = this;
    this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, node);
  }
  removeChild(node) { node.remove(); }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.text = undefined;
    this.append(...children);
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceWith(node) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    const index = parent.children.indexOf(this);
    node.parentElement = parent;
    parent.children[index] = node;
    this.parentElement = null;
  }
  focus() { this.ownerDocument.activeElement = this; }
  getBoundingClientRect() { this.rectReads++; return this.rect; }
  getAnimations() { return this.animations; }
  animate(keyframes, options) {
    const motion = { keyframes, options, cancelled: false, cancel() { this.cancelled = true; } };
    this.animations.push(motion);
    return motion;
  }
}

function environment(t, matches = false) {
  const media = Object.assign(new Events(), { matches });
  const view = new Events();
  const frames = new Map();
  const timers = new Map();
  let ticket = 0;
  let now = 0;
  view.matchMedia = (query) => { assert.equal(query, '(prefers-reduced-motion: reduce)'); return media; };
  view.performance = { now: () => now };
  view.requestAnimationFrame = (fn) => { frames.set(++ticket, fn); return ticket; };
  view.cancelAnimationFrame = (id) => frames.delete(id);
  view.setTimeout = (fn, delay) => { timers.set(++ticket, { fn, at: now + delay }); return ticket; };
  view.clearTimeout = (id) => timers.delete(id);

  const mutations = [];
  view.MutationObserver = class {
    constructor(callback) { this.callback = callback; mutations.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.target = null; }
  };
  const observers = [];
  view.ResizeObserver = class {
    targets = new Set();
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(node) { this.targets.add(node); }
    unobserve(node) { this.targets.delete(node); }
    disconnect() { this.targets.clear(); }
  };
  const ids = new Map();
  const doc = Object.assign(new Events(), { visibilityState: 'visible', defaultView: view, getElementById: (id) => ids.get(id) });
  const element = (tag, ...classes) => new ElementStub(doc, tag, classes);
  doc.body = element('body');
  doc.querySelector = (selector) => doc.body.querySelector(selector);
  doc.documentElement = element('html');
  doc.createElement = element;
  doc.createTextNode = (text) => Object.assign(element('#text'), { nodeType: 3, text });
  doc.createElementNS = (_ns, tag) => element(tag);
  const globals = { window: view, document: doc, Node: ElementStub, HTMLElement: ElementStub, Element: ElementStub, requestAnimationFrame: view.requestAnimationFrame };
  const previous = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return {
    doc, view, media, frames, timers, observers, element,
    identify: (id, node) => ids.set(id, node),
    mutate(type, target, fields = {}) {
      for (const observer of mutations) {
        if (observer.options?.[type] && (observer.target === target || observer.target?.contains(target))) {
          observer.callback([{ type, target, addedNodes: [], removedNodes: [], ...fields }]);
        }
      }
    },
    resize(...nodes) {
      for (const observer of observers) {
        const entries = nodes.filter((target) => observer.targets.has(target)).map((target) => ({ target }));
        if (entries.length) observer.callback(entries);
      }
    },
    paint() {
      const scheduled = [...frames.values()];
      frames.clear();
      for (const fn of scheduled) fn(now);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

module.exports = { environment };
