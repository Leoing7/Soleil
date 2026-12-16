// @ts-check
import { h, bytes, setAttr, setText } from '../ui.js';

// The traffic strip on a tunnel card: download and upload rates worked out from the counters the
// page already polls about once a second, and a one-minute sparkline of both.

const SVG = 'http://www.w3.org/2000/svg';
const POINTS = 60;
const W = 120;
const H = 26;

/** @typedef {{ up: number, down: number }} Counters */

/** Bytes per second between two counter readings, or null when they cannot be compared. */
export function rateBetween(previous, current, elapsedMs) {
  if (!previous || !current || !(elapsedMs > 0)) return null;
  const up = current.up - previous.up;
  const down = current.down - previous.down;
  if (up < 0 || down < 0) return null; // counters were cleared
  return { up: up * 1000 / elapsedMs, down: down * 1000 / elapsedMs };
}

/** SVG polyline points for a series scaled to the box, newest at the right. */
export function sparkPoints(values, max, width = W, height = H) {
  const step = width / (POINTS - 1);
  const offset = POINTS - values.length;
  return values.map((v, i) => `${((offset + i) * step).toFixed(1)},${(height - 1 - (max > 0 ? v / max : 0) * (height - 3)).toFixed(1)}`).join(' ');
}

export function tunnelMeter() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'tm-spark');
  svg.setAttribute('aria-hidden', 'true');
  const line = (cls) => { const p = document.createElementNS(SVG, 'polyline'); p.setAttribute('class', cls); svg.append(p); return p; };
  const downLine = line('down');
  const upLine = line('up');
  const downRate = h('b.down');
  const upRate = h('b.up');
  const el = h('span.tm-meter', svg, h('span.tm-rates', h('span', '↓ ', downRate), h('span', '↑ ', upRate)));
  /** @type {{ up: number, down: number }[]} */
  let history = [];
  /** @type {Counters | null} */
  let previous = null;
  let previousAt = 0;
  let lastReading;
  let scope;
  let current = { up: 0, down: 0 };

  function draw() {
    const max = Math.max(1024, ...history.map((p) => Math.max(p.up, p.down)));
    downLine.setAttribute('points', sparkPoints(history.map((p) => p.down), max));
    upLine.setAttribute('points', sparkPoints(history.map((p) => p.up), max));
    setText(downRate, `${bytes(Math.round(current.down))}/s`);
    setText(upRate, `${bytes(Math.round(current.up))}/s`);
    setAttr(el, 'title', `下行 ${bytes(Math.round(current.down))}/s · 上行 ${bytes(Math.round(current.up))}/s（最近一分钟曲线）`);
  }

  return {
    el,
    /** @param {boolean} running @param {Counters | undefined} counters @param {string} generation */
    sample(running, counters, generation, now = performance.now()) {
      // Poll results are immutable snapshots. Repainting one must not advance the clock.
      if (scope === generation && lastReading === counters && running) return;
      lastReading = running ? counters : undefined;
      if (!running || !counters || !previous || scope !== generation) {
        scope = generation;
        history = [];
        previous = running && counters ? { up: counters.up, down: counters.down } : null;
        previousAt = now;
        current = { up: 0, down: 0 };
        draw();
        return;
      }
      if (now <= previousAt) return;
      const r = rateBetween(previous, counters, now - previousAt);
      previous = { up: counters.up, down: counters.down };
      previousAt = now;
      current = r || { up: 0, down: 0 };
      history.push(current);
      if (history.length > POINTS) history.shift();
      draw();
    },
    rate: () => current,
  };
}
