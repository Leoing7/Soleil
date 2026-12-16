// @ts-check

const LITE_CLASS = 'ui-lite';
const liteUi = () => globalThis.document?.documentElement?.classList.contains(LITE_CLASS) === true;
const liteEvents = globalThis.EventTarget ? new EventTarget() : null;
/** Lite UI (settings › 外观): no glass blur, no animation. Counts as reduced motion everywhere. @param {boolean} on */
export function setLiteUi(on) {
  const root = globalThis.document?.documentElement;
  if (!root || root.classList.contains(LITE_CLASS) === on) return;
  root.classList.toggle(LITE_CLASS, on);
  liteEvents?.dispatchEvent(new Event('change'));
}
/** The system's reduced-motion query, also matching while the lite UI is on. */
export const reducedMotion = () => {
  const media = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)');
  if (!media) return media;
  return {
    get matches() { return media.matches || liteUi(); },
    /** @param {string} type @param {EventListener} fn */
    addEventListener(type, fn) { media.addEventListener?.(type, fn); liteEvents?.addEventListener(type, fn); },
    /** @param {string} type @param {EventListener} fn */
    removeEventListener(type, fn) { media.removeEventListener?.(type, fn); liteEvents?.removeEventListener(type, fn); },
  };
};
export const prefersReducedMotion = () => reducedMotion()?.matches === true;

// Only new elements enter. Leaving lite mode must never fade existing content back in.
export function enterOnce(...elements) {
  const preference = reducedMotion();
  if (!preference || preference.matches) return;
  for (const el of elements) {
    const clear = (event) => {
      if (event.target !== el || event.pseudoElement) return;
      el.classList.remove('motion-enter');
      el.removeEventListener('animationend', clear);
      el.removeEventListener('animationcancel', clear);
    };
    el.addEventListener('animationend', clear);
    el.addEventListener('animationcancel', clear);
    el.classList.add('motion-enter');
  }
}

const pillContainers = '.nav, .seg, .mon-tabs';

/** @param {HTMLElement} container @param {HTMLElement} [item] */
export function pillGeometry(container, item) {
  // Offsets stay in the control's coordinate space, including inside an animating modal.
  if (!item || item.offsetParent !== container || !item.offsetWidth || !item.offsetHeight) return null;
  return { x: item.offsetLeft, y: item.offsetTop, width: item.offsetWidth, height: item.offsetHeight };
}

/** @param {HTMLElement} root @param {Iterable<HTMLElement>} [sections] */
export function bindSlidingPills(root, sections = [root]) {
  const view = root.ownerDocument?.defaultView;
  if (!view?.MutationObserver || !view.requestAnimationFrame) return () => {};
  const preference = reducedMotion();
  /** @type {Map<HTMLElement, { watch: MutationObserver, items: Set<Element> }>} */
  const controls = new Map();
  /** @type {Set<HTMLElement>} */
  const dirty = new Set();
  /** @type {Map<HTMLElement, number>} */
  const moving = new Map();
  let frame = 0;

  function flush() {
    frame = 0;
    const layouts = [...dirty].map((control) => {
      const active = [...control.children].find((child) => child.matches('button.on, .nav-item.active'));
      return { control, box: pillGeometry(control, /** @type {HTMLElement} */ (active)) };
    });
    dirty.clear();
    for (const { control, box } of layouts) {
      if (box) {
        let moved = false;
        for (const [name, value] of Object.entries(box)) {
          const property = '--pill-' + name;
          const px = value + 'px';
          const before = control.style.getPropertyValue(property);
          if (before === px) continue;
          if (before && (name === 'x' || name === 'y')) moved = true;
          control.style.setProperty(property, px);
        }
        // While the pill travels to another item it swells like a lens, then settles.
        if (moved && control.classList.contains('motion-pill-ready')) {
          control.classList.add('motion-pill-moving');
          view.clearTimeout(moving.get(control));
          moving.set(control, view.setTimeout(() => {
            moving.delete(control);
            control.classList.remove('motion-pill-moving');
          }, 180));
        }
      }
      if (control.classList.contains('motion-pill-ready') !== !!box) control.classList.toggle('motion-pill-ready', !!box);
    }
  }

  /** @param {HTMLElement} control */
  function update(control) {
    dirty.add(control);
    if (!frame) frame = view.requestAnimationFrame(flush);
  }

  const resize = view.ResizeObserver ? new view.ResizeObserver((entries) => {
    for (const { target } of entries) {
      const control = /** @type {HTMLElement} */ (target);
      if (controls.has(control)) update(control);
      else if (controls.has(target.parentElement)) update(target.parentElement);
    }
  }) : null;

  /** @param {HTMLElement} control */
  function observeItems(control) {
    const entry = controls.get(control);
    const items = new Set(control.children);
    for (const item of entry.items) if (!items.has(item)) resize?.unobserve(item);
    for (const item of items) if (!entry.items.has(item)) resize?.observe(item);
    entry.items = items;
    update(control);
  }

  /** @param {HTMLElement} control */
  function attach(control) {
    if (controls.has(control) || !root.contains(control)) return;
    const watch = new view.MutationObserver((records) => {
      if (records.some(({ target }) => target.parentElement === control)) update(control);
    });
    watch.observe(control, { subtree: true, attributes: true, attributeFilter: ['class'] });
    controls.set(control, { watch, items: new Set() });
    resize?.observe(control);
    observeItems(control);
  }

  /** @param {HTMLElement} control */
  function detach(control) {
    const entry = controls.get(control);
    if (!entry) return;
    entry.watch.disconnect();
    for (const item of entry.items) resize?.unobserve(item);
    resize?.unobserve(control);
    controls.delete(control);
    dirty.delete(control);
    view.clearTimeout(moving.get(control));
    moving.delete(control);
    control.classList.remove('motion-pill-ready', 'motion-pill-moving');
  }

  /** @param {Node} node @param {(control: HTMLElement) => void} visit */
  function visitControls(node, visit) {
    if (node.nodeType !== 1) return;
    const el = /** @type {HTMLElement} */ (node);
    if (el.matches(pillContainers)) visit(el);
    el.querySelectorAll(pillContainers).forEach((control) => visit(/** @type {HTMLElement} */ (control)));
  }

  const structure = new view.MutationObserver((records) => {
    for (const { target, addedNodes, removedNodes } of records) {
      const el = /** @type {HTMLElement} */ (target);
      if (controls.has(el)) observeItems(el);
      for (const node of removedNodes) visitControls(node, (control) => { if (!root.contains(control)) detach(control); });
      for (const node of addedNodes) visitControls(node, attach);
    }
  });

  const resizeAll = () => controls.forEach((_entry, control) => update(control));
  function stop() {
    structure.disconnect();
    controls.forEach((_entry, control) => detach(control));
    for (const timer of moving.values()) view.clearTimeout(timer);
    moving.clear();
    dirty.clear();
    if (frame) view.cancelAnimationFrame(frame);
    frame = 0;
    view.removeEventListener('resize', resizeAll);
  }
  function syncPreference() {
    if (preference?.matches) { stop(); return; }
    for (const section of sections) {
      structure.observe(section, { childList: true, subtree: true });
      visitControls(section, attach);
    }
    view.addEventListener('resize', resizeAll);
  }

  syncPreference();
  preference?.addEventListener?.('change', syncPreference);
  return () => { preference?.removeEventListener?.('change', syncPreference); stop(); };
}

/** @param {HTMLElement} root @param {string} selector */
export function bindSpotlight(root, selector) {
  const view = root.ownerDocument.defaultView;
  if (!view?.requestAnimationFrame) return () => {};
  const preference = reducedMotion();
  /** @type {{ card: HTMLElement, x: number, y: number } | null} */
  let pending = null;
  /** @type {HTMLElement | null} */
  let lit = null;
  /** @type {Map<HTMLElement, number>} */
  const fading = new Map();
  let frame = 0;

  /** @param {HTMLElement} card */
  function clearPosition(card) {
    card.style.removeProperty('--mx');
    card.style.removeProperty('--my');
  }

  function flush() {
    frame = 0;
    const next = pending;
    const rect = next && root.contains(next.card) ? next.card.getBoundingClientRect() : null;
    const card = rect?.width && rect.height ? next.card : null;
    if (lit && lit !== card) {
      const previous = lit;
      previous.classList.remove('motion-spotlight');
      fading.set(previous, view.setTimeout(() => {
        clearPosition(previous);
        fading.delete(previous);
      }, 160));
    }
    lit = card;
    if (!card) { pending = null; return; }
    if (fading.has(card)) {
      view.clearTimeout(fading.get(card));
      fading.delete(card);
    }
    const x = Math.min(rect.width, Math.max(0, next.x - rect.left));
    const y = Math.min(rect.height, Math.max(0, next.y - rect.top));
    card.style.setProperty('--mx', x + 'px');
    card.style.setProperty('--my', y + 'px');
    card.classList.add('motion-spotlight');
  }

  function schedule() { if (!frame) frame = view.requestAnimationFrame(flush); }
  /** @param {PointerEvent} event */
  function move(event) {
    if (preference?.matches || event.pointerType === 'touch') return;
    const card = /** @type {HTMLElement} */ (/** @type {Element} */ (event.target)?.closest?.(selector));
    pending = card && root.contains(card) ? { card, x: event.clientX, y: event.clientY } : null;
    if (pending || lit) schedule();
  }
  /** @param {PointerEvent} event */
  function leave(event) {
    if (event.target !== root && event.target !== pending?.card) return;
    pending = null;
    if (lit) schedule();
  }
  function reset() {
    if (frame) view.cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
    if (lit) {
      lit.classList.remove('motion-spotlight');
      clearPosition(lit);
      lit = null;
    }
    for (const [card, timer] of fading) {
      view.clearTimeout(timer);
      clearPosition(card);
    }
    fading.clear();
  }

  root.addEventListener('pointermove', move, { passive: true });
  root.addEventListener('pointerleave', leave, { capture: true, passive: true });
  preference?.addEventListener?.('change', reset);
  return () => {
    root.removeEventListener('pointermove', move);
    root.removeEventListener('pointerleave', leave, true);
    preference?.removeEventListener?.('change', reset);
    reset();
  };
}

const staggeredLists = new WeakSet();

/** @param {Iterable<HTMLElement>} cards */
export function staggerCards(cards) {
  if (prefersReducedMotion()) return;
  let index = 0;
  for (const card of cards) {
    if (card.classList.contains('hidden')) continue;
    if (index === 6) break;
    card.style.setProperty('--enter-delay', index++ * 20 + 'ms');
    if (card.classList.contains('motion-stagger')) continue;
    card.classList.add('motion-stagger');
    /** @param {AnimationEvent} event */
    const cleanup = (event) => {
      if (event.target !== card || event.animationName !== 'motion-card-enter') return;
      card.classList.remove('motion-stagger');
      card.style.removeProperty('--enter-delay');
      card.removeEventListener('animationend', cleanup);
      card.removeEventListener('animationcancel', cleanup);
    };
    card.addEventListener('animationend', cleanup);
    card.addEventListener('animationcancel', cleanup);
  }
}

/** @param {HTMLElement} list */
export function staggerList(list) {
  if (staggeredLists.has(list)) return;
  const cards = list.querySelectorAll(':scope > .card:not(.hidden)');
  if (!cards.length) return;
  staggeredLists.add(list);
  staggerCards(/** @type {NodeListOf<HTMLElement>} */ (cards));
}

/** @type {WeakMap<HTMLElement, number>} */
const shakes = new WeakMap();

/** @param {HTMLElement} el */
export function shakeElement(el) {
  const view = el.ownerDocument.defaultView;
  if (!view) return;
  const timer = shakes.get(el);
  if (timer !== undefined) {
    view.clearTimeout(timer);
    if (!prefersReducedMotion()) {
      const animation = el.getAnimations?.().find((a) => 'animationName' in a && a.animationName === 'motion-error-shake');
      if (animation) animation.currentTime = 0;
    }
  }
  el.classList.add('motion-shake');
  shakes.set(el, view.setTimeout(() => {
    el.classList.remove('motion-shake');
    shakes.delete(el);
  }, 460));
}

/** @type {WeakMap<HTMLElement, { original: SVGSVGElement, check: SVGSVGElement, bubble: HTMLElement, timer: number }>} */
const copiedButtons = new WeakMap();

/** @param {HTMLElement} button */
export function flashCopied(button) {
  const doc = button.ownerDocument;
  const view = doc?.defaultView;
  if (!view || !button.isConnected) return false;
  let feedback = copiedButtons.get(button);
  if (!feedback) {
    const original = /** @type {SVGSVGElement | null} */ (button.querySelector('svg.i'));
    if (!original) return false;
    const check = motionCheck(doc, 'motion-copy-check');
    original.replaceWith(check);

    const bubble = doc.createElement('span');
    bubble.className = 'motion-copy-bubble';
    bubble.setAttribute('aria-hidden', 'true');
    bubble.textContent = '已复制';
    button.classList.add('copied');
    button.append(bubble);
    feedback = { original, check, bubble, timer: 0 };
    copiedButtons.set(button, feedback);
  }
  view.clearTimeout(feedback.timer);
  feedback.bubble.classList.remove('leaving');
  const status = doc.getElementById('copy-status');
  if (status) status.textContent = '已复制';
  const restore = () => {
    feedback.check.replaceWith(feedback.original);
    feedback.bubble.remove();
    button.classList.remove('copied');
    copiedButtons.delete(button);
  };
  feedback.timer = view.setTimeout(() => {
    if (prefersReducedMotion()) { restore(); return; }
    feedback.bubble.classList.add('leaving');
    feedback.timer = view.setTimeout(restore, 160);
  }, 1100);
  return true;
}

const svgNamespace = 'http://www.w3.org/2000/svg';

/** @param {Document} doc @param {string} className */
export function motionCheck(doc, className) {
  const svg = doc.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('class', 'i ' + className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', 'm5 12 4.5 4.5L19 7');
  path.setAttribute('pathLength', '1');
  svg.append(path);
  return svg;
}

/** @param {Document} doc */
export function motionDots(doc) {
  const svg = doc.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('class', 'motion-dots');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  for (const y of [2, 6, 10]) {
    for (const x of [2, 6, 10]) {
      const dot = doc.createElementNS(svgNamespace, 'circle');
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', String(y));
      dot.setAttribute('r', '1.35');
      svg.append(dot);
    }
  }
  return svg;
}

/** @param {HTMLElement} el @param {string} name @param {number} ms @param {string} [animationName] */
export function transientMotion(el, name, ms, animationName) {
  const view = el.ownerDocument.defaultView;
  let timer;
  function stop() {
    view.clearTimeout(timer);
    timer = undefined;
    el.classList.remove(name);
  }
  function play() {
    if (prefersReducedMotion()) { stop(); return; }
    if (timer !== undefined) {
      view.clearTimeout(timer);
      if (animationName) {
        const animation = el.getAnimations?.().find((item) => 'animationName' in item && item.animationName === animationName);
        if (animation) animation.currentTime = 0;
      }
    }
    el.classList.add(name);
    timer = view.setTimeout(stop, ms);
  }
  return { play, stop };
}

/** @param {HTMLElement} el */
export function bindHandshake(el) {
  el.classList.add('motion-handshake');
  el.append(motionDots(el.ownerDocument), motionCheck(el.ownerDocument, 'handshake-check'));
  const success = transientMotion(el, 'handshake-success', 500);
  let previous;
  let machine;
  /** @param {'waiting' | 'ready' | 'idle'} phase @param {string} target */
  return (phase, target) => {
    if (phase === previous && target === machine) return;
    el.classList.toggle('is-handshaking', phase === 'waiting');
    success.stop();
    if (phase === 'ready' && previous === 'waiting' && target === machine) success.play();
    previous = phase;
    machine = target;
  };
}
