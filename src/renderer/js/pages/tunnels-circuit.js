// @ts-check
import { h, setAttr } from '../ui.js';

/** @typedef {{up: number, down: number}} Counters */
/** @typedef {'off' | 'idle' | 'low' | 'medium' | 'high'} Flow */
const flowDuration = { low: '2.4s', medium: '1.3s', high: '0.65s' };

/** @param {Counters} previous @param {Counters} current @param {number} elapsed @returns {Flow} */
export function classifyFlow(previous, current, elapsed) {
  if (!previous || elapsed <= 0 || !Number.isFinite(elapsed)) return 'idle';
  const up = current.up - previous.up;
  const down = current.down - previous.down;
  if (up < 0 || down < 0 || !Number.isFinite(up + down)) return 'idle';
  const speed = (up + down) * 1000 / elapsed;
  if (speed >= 1024 * 1024) return 'high';
  if (speed >= 64 * 1024) return 'medium';
  return speed > 0 ? 'low' : 'idle';
}

export function circuitView() {
  const el = h('span.tunnel-circuit', { 'aria-hidden': 'true', 'data-flow': 'off' },
    h('span.circuit-track', h('span.circuit-traveler')),
    h('span.circuit-pin'), h('span.circuit-pin'), h('span.circuit-pin'));
  /** @param {Flow} band */
  function update(band) {
    if (el.getAttribute('data-flow') === band) return;
    const duration = flowDuration[band];
    if (duration) el.style.setProperty('--flow-duration', duration);
    else el.style.removeProperty('--flow-duration');
    setAttr(el, 'data-flow', band);
  }
  return { el, update };
}

export function tunnelFlow() {
  const circuit = circuitView();
  /** @type {Set<(band: Flow) => void>} */
  const listeners = new Set();
  /** @type {Flow} */
  let band = 'off';
  /** @type {Counters | null} */
  let previous = null;
  let scope;
  let observed = 0;

  /** @param {Flow} next */
  function publish(next) {
    if (next === band) return;
    band = next;
    circuit.update(band);
    for (const listener of listeners) listener(band);
  }

  return {
    el: circuit.el,
    /** @param {boolean} running @param {Counters} counters @param {string} generation @param {number} [now] */
    sample(running, counters, generation, now = performance.now()) {
      if (!running || !counters) {
        previous = null;
        scope = undefined;
        publish(running ? 'idle' : 'off');
        return;
      }
      if (scope !== generation) {
        previous = null;
        scope = generation;
      }
      if (counters === previous) {
        if (now - observed >= 2500) publish('idle');
        return;
      }
      const next = classifyFlow(previous, counters, now - observed);
      previous = counters;
      observed = now;
      publish(next);
    },
    /** @param {(band: Flow) => void} listener */
    watch(listener) {
      listeners.add(listener);
      listener(band);
      return () => listeners.delete(listener);
    },
  };
}
