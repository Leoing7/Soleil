// Keyword colours for terminals and the log viewer: built-in rules (errors, tracebacks, NaN ...)
// plus the user's own (settings.terminal.rules: [{ text, regex, color }]).
import { S } from './store.js';
import { cssColor } from './ui.js';

const BUILTIN = [
  { re: /\b(error|errors|fatal|failed|failure|exception|panic)\b/gi, token: 'red' },
  { re: /\bTraceback \(most recent call last\)/g, token: 'red' },
  { re: /\b(out of memory|OOM|CUDA error|Segmentation fault|core dumped|Killed|killed process)\b/gi, token: 'red' },
  { re: /\b(warning|warn|deprecated)\b/gi, token: 'amber' },
  { re: /\b(nan|inf)\b/gi, token: 'purple' },
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (rgb) => rgb.reduce((sum, value, i) => {
  const s = value / 255;
  return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
}, 0);

function readableColor(color, background, ink) {
  const raw = channels(color);
  const paper = luminance(channels(background));
  const contrast = (rgb) => {
    const value = luminance(rgb);
    return (Math.max(value, paper) + 0.05) / (Math.min(value, paper) + 0.05);
  };
  if (contrast(raw) >= 4.5) return color;
  const target = channels(ink);
  for (let step = 1; step < 16; step++) {
    const mixed = raw.map((v, i) => Math.round(v + (target[i] - v) * step / 16));
    if (contrast(mixed) >= 4.5) return '#' + mixed.map((v) => v.toString(16).padStart(2, '0')).join('');
  }
  return ink;
}

// [{ re (global), color }] in the order they apply; later ones win where they overlap.
export function rules() {
  const t = S.local.cfg?.settings?.terminal || {};
  const styles = getComputedStyle(document.documentElement);
  const out = t.highlight === false ? [] : BUILTIN.map(({ re, token }) => ({ re, color: cssColor(token, styles) }));
  const background = cssColor('bg-term', styles);
  const ink = cssColor('text', styles);
  for (const r of t.rules || []) {
    try { out.push({ re: new RegExp(r.regex ? r.text : esc(r.text), 'gi'), color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? readableColor(r.color, background, ink) : cssColor('red', styles) }); } catch {}
  }
  return out;
}

// Matches in one line of text: [{ start, end, color }], not overlapping.
export function matches(line, list = rules()) {
  const hits = [];
  if (!line) return hits;
  for (const r of list) {
    r.re.lastIndex = 0;
    let m;
    let guard = 0;
    while ((m = r.re.exec(line)) && guard++ < 200) {
      if (!m[0]) { r.re.lastIndex++; continue; }
      hits.push({ start: m.index, end: m.index + m[0].length, color: r.color });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let last = -1;
  for (const x of hits) if (x.start >= last) { out.push(x); last = x.end; }
  return out;
}
