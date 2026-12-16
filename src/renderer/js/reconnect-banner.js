// @ts-check
import { btn, h, setAttr, setText, toggleClass } from './ui.js';
import { motionCheck, prefersReducedMotion, reducedMotion } from './motion.js';

/** @param {Document} doc @param {() => void} [retry] */
export function reconnectBanner(doc, retry) {
  const view = doc.defaultView;
  const text = h('span.reconnect-message', { role: 'status' });
  const check = motionCheck(doc, 'reconnect-check');
  const action = retry ? btn('重新连接', { sm: true, onClick: () => { if (phase === 'offline') retry(); } }) : null;
  const fill = h('span.reconnect-fill');
  const meter = h('span.reconnect-meter.hidden', { 'aria-hidden': 'true' }, fill);
  const el = h('div.reconnect-banner.hidden', check, text, action, meter);
  let phase = '';
  let timer;
  /** @type {Animation | undefined} */
  let countdown;

  const preference = reducedMotion();
  const cancelMotion = () => { if (preference?.matches) stopTiming(); };
  function stopTiming() {
    preference?.removeEventListener('change', cancelMotion);
    view.clearTimeout(timer);
    timer = undefined;
    countdown?.cancel();
    countdown = undefined;
    toggleClass(meter, 'hidden', true);
  }

  function hide() {
    stopTiming();
    phase = '';
    setAttr(el, 'data-reconnect', null);
    setText(text, '');
    toggleClass(el, 'hidden', true);
  }

  /** @param {string} next @param {string} message */
  function show(next, message) {
    stopTiming();
    phase = next;
    setAttr(el, 'data-reconnect', phase);
    setText(text, message);
    toggleClass(el, 'hidden', false);
    if (action) {
      toggleClass(action, 'hidden', phase !== 'offline' && phase !== 'trying');
      setAttr(action, 'aria-disabled', phase === 'trying' ? 'true' : null);
    }
  }

  return {
    el, hide,
    active: () => !!phase,
    /** @param {string} message */
    offline(message) { show('offline', message); },
    /** @param {string} message @param {number} ms */
    wait(message, ms) {
      show('waiting', message);
      if (!Number.isFinite(ms) || ms <= 0) return;
      toggleClass(meter, 'hidden', false);
      if (prefersReducedMotion()) return;
      preference?.addEventListener('change', cancelMotion);
      countdown = fill.animate?.([
        { transform: 'scaleX(1)' }, { transform: 'scaleX(0)' },
      ], { duration: ms, fill: 'forwards', easing: 'linear' });
    },
    /** @param {string} message */
    trying(message) { if (phase && phase !== 'restored') show('trying', message); },
    /** @param {string} message */
    restore(message) {
      if (!phase || phase === 'restored') return;
      if (prefersReducedMotion()) { hide(); return; }
      show('restored', message);
      timer = view.setTimeout(hide, 640);
    },
  };
}
