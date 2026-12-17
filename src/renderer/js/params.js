// Before sending a command, prompt for its text or enumerated parameters and remember the values.
import { h, modal, field, input, select } from './ui.js';

const RE = /\{\{([^{}]*)\}\}/g;
const LEGACY = /^\s*([^{}=\n]{1,40}?)\s*(?:=([^{}\n]*))?$/;
const memKey = (id) => `sshdeck.params.${id}`;

function parseParameter(body) {
  const equals = body.indexOf('=');
  const field = equals < 0 ? body : body.slice(0, equals);
  const def = equals < 0 ? undefined : body.slice(equals + 1);
  if (def?.includes('\n')) return null;
  const pipe = field.indexOf('|');
  if (pipe >= 0) {
    const name = field.slice(0, pipe).trim();
    const list = field.slice(pipe + 1);
    if (name && name.length <= 40 && !name.includes('\n') && list.includes(',') && !list.includes('\n')) {
      const options = [...new Set(list.split(',').map((option) => option.trim()).filter(Boolean))];
      if (options.length > 1) {
        const preferred = def?.trim();
        return { name, def: options.includes(preferred) ? preferred : options[0], options };
      }
    }
  }
  const trimmed = field.trim();
  if (trimmed.length > 40 || trimmed.includes('\n')) return null;
  const match = LEGACY.exec(body);
  return match?.[0] === body ? { name: match[1], def: match[2] ?? '' } : null;
}

const ownedValue = (values, name) => values != null && Object.hasOwn(values, name) ? values[name] : undefined;

export function paramsOf(text) {
  const found = new Map();
  for (const [, body] of String(text || '').matchAll(RE)) {
    const p = parseParameter(body);
    if (p && !found.has(p.name)) found.set(p.name, p);
  }
  return [...found.values()];
}

export function fill(text, values) {
  return String(text).replace(RE, (original, body) => {
    const p = parseParameter(body);
    return p ? (ownedValue(values, p.name) ?? p.def) : original;
  });
}

// Resolves with the command to type, or null when cancelled. id: remembers the values (optional).
export function askParams(text, { id, title } = {}) {
  const ps = paramsOf(text);
  if (!ps.length) return Promise.resolve(text);
  let mem = {};
  try { mem = id ? JSON.parse(localStorage.getItem(memKey(id)) || '{}') : {}; } catch {}
  const inputs = ps.map(({ name, def, options }) => {
    const remembered = ownedValue(mem, name);
    if (!options) return input({ value: remembered ?? def, mono: true, placeholder: def });
    return select(options.map((value) => ({ value, label: value })), options.includes(remembered) ? remembered : def, { class: 'mono' });
  });
  const preview = h('div.code.param-preview');
  const values = () => Object.fromEntries(ps.map((p, i) => [p.name, inputs[i].value]));
  const update = () => { preview.textContent = fill(text, values()); };
  for (const control of inputs) {
    control.addEventListener('input', update);
    if (control.tagName === 'SELECT') control.addEventListener('change', update);
  }
  update();
  return new Promise((resolve) => {
    modal({
      title: title || '填写参数',
      size: 'narrow',
      body: h('div', ...ps.map((p, i) => field(p.name, inputs[i])), field('将执行', preview)),
      actions: [
        { label: '取消' },
        { label: '执行', kind: 'primary', onClick: () => {
          const v = values();
          if (id) { try { localStorage.setItem(memKey(id), JSON.stringify(v)); } catch {} }
          resolve(fill(text, v));
        } },
      ],
      onClose: () => resolve(null),
    });
  });
}
