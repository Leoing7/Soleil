// @ts-check
import { h, bytes, cssColor, setAttr, setText, toggleClass } from '../ui.js';

export const HISTORY_LENGTH = 150;

/** @typedef {{x: number, y: number, value: number, index: number}} Point */
/** @typedef {{colors?: string[], network?: boolean, traffic?: boolean}} ChartOptions */

/**
 * @param {CanvasRenderingContext2D} g
 * @param {Point[][]} segments
 * @param {number} height
 * @param {string} color
 * @param {boolean} fill
 */
function curve(g, segments, height, color, fill) {
  const gradient = g.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, 'transparent');
  g.strokeStyle = color;
  g.lineWidth = 1.75;
  g.lineJoin = 'round';
  g.lineCap = 'round';
  for (const segment of segments) {
    const first = segment[0];
    const path = new Path2D();
    path.moveTo(first.x, first.y);
    for (const p of segment.slice(1)) path.lineTo(p.x, p.y);
    if (fill && segment.length > 1) {
      const shade = new Path2D(path);
      shade.lineTo(segment.at(-1).x, height);
      shade.lineTo(first.x, height);
      shade.closePath();
      g.fillStyle = gradient;
      g.globalAlpha = 0.28;
      g.fill(shade);
      g.globalAlpha = 1;
    }
    g.stroke(path);
  }
}

/** @param {CanvasRenderingContext2D} g @param {Point} point @param {string} color */
function mark(g, point, color) {
  g.fillStyle = color;
  for (const radius of [5, 2.5]) {
    g.globalAlpha = radius === 5 ? 0.22 : 1;
    g.beginPath();
    g.arc(point.x, point.y, radius, 0, 2 * Math.PI);
    g.fill();
  }
}

/**
 * @param {number | null} value
 * @returns {value is number}
 */
function validSample(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * @param {(Point | null)[][]} series
 * @param {number} x
 * @param {number} y
 * @returns {Point | null}
 */
export function nearestSample(series, x, y) {
  let best = null;
  let dx = Infinity;
  let dy = Infinity;
  for (const points of series) {
    for (const point of points) {
      if (!point) continue;
      const horizontal = Math.abs(point.x - x);
      const vertical = Math.abs(point.y - y);
      if (horizontal < dx || horizontal === dx && vertical < dy) {
        best = point;
        dx = horizontal;
        dy = vertical;
      }
    }
  }
  return best;
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {(number | null)[][]} series
 * @param {number[]} times
 * @param {ChartOptions} options
 * @param {{x: number, y: number} | null} pointer
 */
function spark(canvas, series, times, { colors = ['accent'], network = false, traffic = false }, pointer) {
  const w = canvas.clientWidth; const height = canvas.clientHeight;
  if (w < 40 || !height) return;
  const g = canvas.getContext('2d');
  if (!g) return;
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(w * dpr); const pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, height);

  const styles = getComputedStyle(document.documentElement);
  const color = (token) => cssColor(token, styles);
  g.font = `10px ${color('font-mono')}`;
  g.textBaseline = 'middle';

  const dynamic = network || traffic;
  const limit = dynamic ? Math.ceil(Math.max(1, ...series.flat().filter(validSample)) * 1.15) : 100;
  const ticks = dynamic ? [limit] : [limit, limit / 2];
  const labels = ticks.map((value) => traffic ? bytes(value) : network ? `${bytes(value)}/s` : `${value}%`);
  const left = 5;
  const right = Math.max(left + 1, w - Math.max(...labels.map((label) => g.measureText(label).width)) - 10);
  const top = 6; const bottom = height - 6;
  const step = (right - left) / (traffic ? Math.max(1, times.length - 1) : HISTORY_LENGTH - 1);
  const yOf = (value) => bottom - (Math.max(0, Math.min(value, limit)) / limit) * (bottom - top);
  const xOf = (index) => right - (times.length - 1 - index) * step;

  g.fillStyle = color('text-4');
  g.strokeStyle = color('chart-grid');
  g.lineWidth = 1;
  for (const [i, value] of ticks.entries()) {
    const y = Math.round(yOf(value)) + 0.5;
    g.beginPath();
    g.moveTo(left, y);
    g.lineTo(right, y);
    g.stroke();
    g.fillText(labels[i], right + 7, y, w - right - 7);
  }

  const points = series.map((data) => data.map((value, i) => {
    const index = times.length - data.length + i;
    return validSample(value) ? { x: xOf(index), y: yOf(value), value, index } : null;
  }));
  const tones = colors.map(color);
  for (const [i, values] of points.entries()) {
    /** @type {Point[][]} */
    const segments = [];
    for (const [j, point] of values.entries()) {
      if (!point) continue;
      if (!values[j - 1]) segments.push([]);
      segments.at(-1).push(point);
    }
    if (!segments.length) continue;
    curve(g, segments, height, tones[i], i === 0);
    const last = segments.at(-1);
    for (const segment of segments) {
      if (segment.length === 1 || segment === last) mark(g, segment.at(-1), tones[i]);
    }
  }

  const hover = pointer ? nearestSample(points, pointer.x, pointer.y) : null;
  if (!hover) return;

  g.strokeStyle = color('text-4');
  g.lineWidth = 1;
  g.setLineDash([3, 3]);
  g.beginPath();
  g.moveTo(hover.x, top);
  g.lineTo(hover.x, bottom);
  g.moveTo(left, hover.y);
  g.lineTo(right, hover.y);
  g.stroke();
  g.setLineDash([]);

  const elapsed = Math.max(0, Math.round(times.at(-1) - times[hover.index]));
  const lines = [traffic ? new Date(times[hover.index] * 1000).toLocaleString() : elapsed ? `-${elapsed} 秒` : '最新样本'];
  for (const [i, values] of points.entries()) {
    const p = values[values.length - times.length + hover.index];
    if (p) mark(g, p, tones[i]);
    const value = p ? (traffic ? bytes(p.value) : network ? `${bytes(p.value)}/s` : `${p.value.toFixed(1)}%`) : '—';
    lines.push(dynamic ? `${i === 0 ? '↓' : '↑'} ${value}` : value);
  }
  return { text: lines.join(' · '), x: hover.x, y: hover.y };
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {() => (number | null)[][]} readSeries
 * @param {() => number[]} readTimes
 * @param {ChartOptions} [options]
 * @param {HTMLElement} [readout]
 * @param {HTMLElement} [halo]
 */
export function chartRedraw(canvas, readSeries, readTimes, options = {}, readout, halo) {
  const area = canvas.parentElement || canvas;
  let frame = 0;
  /** @type {{x: number, y: number} | null} */
  let pointer = null;
  let haloX;
  let haloY;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!canvas.isConnected) return;
      const detail = spark(canvas, readSeries(), readTimes(), options, pointer);
      setAttr(canvas, 'data-hover', detail?.text || null);
      if (readout) setText(readout, detail?.text || '');
      if (halo) {
        toggleClass(halo, 'hidden', !detail);
        if (detail && (detail.x !== haloX || detail.y !== haloY)) {
          haloX = detail.x;
          haloY = detail.y;
          halo.style.setProperty('--chart-x', haloX + 'px');
          halo.style.setProperty('--chart-y', haloY + 'px');
        }
      }
    });
  };
  area.addEventListener('pointermove', (event) => {
    if (event.target !== canvas || event.pointerType === 'touch') return;
    if (pointer?.x === event.offsetX && pointer.y === event.offsetY) return;
    pointer = { x: event.offsetX, y: event.offsetY };
    schedule();
  }, { passive: true });
  area.addEventListener('pointerleave', (event) => {
    if (!pointer || event.target !== canvas && event.target !== area) return;
    pointer = null;
    schedule();
  }, true);
  return schedule;
}

/**
 * @param {string} label
 * @param {() => (number | null)[][]} readSeries
 * @param {() => number[]} readTimes
 * @param {ChartOptions} [options]
 * @param {boolean} [small]
 */
export function monitorChart(label, readSeries, readTimes, options = {}, small = false) {
  const canvas = /** @type {HTMLCanvasElement} */ (h(small ? 'canvas.mon-chart.sm' : 'canvas.mon-chart', { role: 'img', 'aria-label': label }));
  const halo = h('span.mon-chart-halo.hidden', { 'aria-hidden': 'true' });
  const frame = h('div.mon-chart-frame', canvas, halo);
  const readout = h('div.mon-chart-readout.ellipsis');
  return { el: h('div', frame, readout), redraw: chartRedraw(canvas, readSeries, readTimes, options, readout, halo) };
}
