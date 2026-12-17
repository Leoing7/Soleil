// @ts-check
import { h, iconBtn, toggleBtn, cssColor } from '../ui.js';
import { rules as hlRules, matches as hlMatches } from '../highlight.js';

// ---------- buffer text ----------
// One buffer line (and the lines it wraps into) as text, with the cell column of each character.
export function lineText(term, row) {
  const buf = term.buffer.active;
  let text = '';
  const cells = [];
  let r = row;
  while (r < buf.length) {
    const line = buf.getLine(r);
    if (!line) break;
    if (r > row && !line.isWrapped) break;
    for (let x = 0; x < term.cols; x++) {
      const c = line.getCell(x);
      if (!c) break;
      const w = c.getWidth();
      if (w === 0) continue;
      const ch = c.getChars() || ' ';
      for (let i = 0; i < ch.length; i++) cells.push((r - row) * term.cols + x);
      text += ch;
    }
    r++;
    const next = buf.getLine(r);
    if (!next || !next.isWrapped) break;
  }
  return { text: text.replace(/\s+$/, ''), cells, rows: r - row };
}

export const cellPos = (term, row, abs) => ({ row: row + Math.floor(abs / term.cols), col: abs % term.cols });

function cellWidth(term, row, abs) {
  const p = cellPos(term, row, abs);
  return term.buffer.active.getLine(p.row)?.getCell(p.col)?.getWidth() || 1;
}

export function bufferText(term) {
  const buf = term.buffer.active;
  const out = [];
  for (let r = 0; r < buf.length;) {
    const t = lineText(term, r);
    out.push(t.text);
    r += Math.max(1, t.rows);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n') + '\n';
}

// ---------- keyword colours ----------
export function scheduleHighlight(v) {
  if (v.hlQueued) return;
  v.hlQueued = true;
  requestAnimationFrame(() => { v.hlQueued = false; highlightNew(v); });
}

function highlightNew(v) {
  const term = v.term;
  const buf = term.buffer.active;
  if (buf.type !== 'normal' || !v.hl.length) return;
  const cur = buf.baseY + buf.cursorY;
  const from = Math.max(v.hlRow, cur - 300, 0);
  for (let r = from; r <= cur; r++) {
    const line = buf.getLine(r);
    if (!line || line.isWrapped) continue;
    const old = v.hlDecos.get(r);
    if (old) { for (const d of old) d.dispose(); v.hlDecos.delete(r); }
    const t = lineText(term, r);
    const hits = hlMatches(t.text, v.hl);
    if (!hits.length) continue;
    const list = [];
    for (const x of hits.slice(0, 20)) {
      const a = t.cells[x.start]; const last = t.cells[x.end - 1];
      if (a === undefined || last === undefined) continue;
      const b = last + cellWidth(term, r, last) - 1;
      // one decoration per screen row the match covers
      for (let abs = a; abs <= b;) {
        const p = cellPos(term, r, abs);
        const rowEnd = Math.min(b, (Math.floor(abs / term.cols) + 1) * term.cols - 1);
        const marker = term.registerMarker(p.row - (buf.baseY + buf.cursorY));
        if (marker) {
          const d = term.registerDecoration({ marker, x: p.col, width: rowEnd - abs + 1, foregroundColor: x.color, layer: 'top' });
          if (d) list.push(d); else marker.dispose();
          marker.onDispose(() => v.hlDecos.delete(r));
        }
        abs = rowEnd + 1;
      }
    }
    if (list.length) v.hlDecos.set(r, list);
  }
  v.hlRow = cur;
}

export function resetHighlight(v) {
  for (const list of v.hlDecos.values()) for (const d of list) d.dispose();
  v.hlDecos.clear();
  v.hl = hlRules();
  v.hlRow = 0;
  scheduleHighlight(v);
}

// ---------- search ----------
export function searchBar(v) {
  if (v.search) { v.search.input.focus(); v.search.input.select(); return; }
  const inp = h('input.term-search-in', { placeholder: '搜索', spellcheck: 'false' });
  const count = h('span.term-search-n', '');
  const opt = { cs: false, re: false };
  const option = (label, k, title) => toggleBtn(label, opt[k], (on) => {
    opt[k] = on;
    run(0);
    inp.focus();
  }, { title });
  const el = h('div.term-search', inp, count,
    option('Aa', 'cs', '区分大小写'), option('.*', 're', '正则表达式'),
    iconBtn('arrowUp', '上一个（Shift+Enter）', () => run(-1)), iconBtn('arrowDown', '下一个（Enter）', () => run(1)),
    iconBtn('x', '关闭（Esc）', () => close()));
  let timer = null;
  const s = { el, input: inp, hits: [], i: -1, decos: [], repaint: () => mark(), close };
  const clearDecos = () => {
    for (const d of s.decos) { d.dispose(); d.marker.dispose(); }
    s.decos = [];
  };
  const cancelTimer = () => { clearTimeout(timer); timer = null; };
  const find = () => {
    const q = inp.value;
    s.hits = [];
    if (!q) return true;
    let re;
    try { re = new RegExp(opt.re ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), opt.cs ? 'g' : 'gi'); } catch { return false; }
    const term = v.term; const buf = term.buffer.active;
    for (let r = 0; r < buf.length && s.hits.length < 5000;) {
      const t = lineText(term, r);
      re.lastIndex = 0;
      let m; let g = 0;
      while ((m = re.exec(t.text)) && g++ < 500) {
        if (!m[0]) { re.lastIndex++; continue; }
        const a = t.cells[m.index]; const last = t.cells[m.index + m[0].length - 1];
        if (a !== undefined && last !== undefined) s.hits.push({ row: r, a, len: last - a + cellWidth(term, r, last) });
      }
      r += Math.max(1, t.rows);
    }
    return true;
  };
  const mark = () => {
    clearDecos();
    const term = v.term; const buf = term.buffer.active;
    const base = buf.baseY + buf.cursorY;
    const color = cssColor('term-match');
    let remaining = 300;
    for (const { row, a, len } of s.hits) {
      for (let abs = a; remaining && abs < a + len; remaining--) {
        const p = cellPos(term, row, abs);
        const width = Math.min(a + len - abs, term.cols - p.col);
        const marker = term.registerMarker(p.row - base);
        if (marker) {
          const d = term.registerDecoration({ marker, x: p.col, width, backgroundColor: color, layer: 'bottom' });
          if (d) s.decos.push(d); else marker.dispose();
        }
        abs += width;
      }
      if (!remaining) break;
    }
  };
  const show = (scroll = true) => {
    count.textContent = inp.value ? (s.hits.length ? `${s.i + 1}/${s.hits.length}${s.hits.length >= 5000 ? '+' : ''}` : '无结果') : '';
    const x = s.hits[s.i];
    if (!x) { v.term.clearSelection(); return; }
    const p = cellPos(v.term, x.row, x.a);
    v.term.select(p.col, p.row, x.len);
    if (scroll) v.term.scrollToLine(Math.max(0, p.row - Math.floor(v.term.rows / 2)));
  };
  function refresh(index = -1, scroll = true) {
    cancelTimer();
    const valid = find();
    mark();
    const last = s.hits.length - 1;
    s.i = index < 0 ? last : Math.min(index, last);
    show(scroll);
    if (!valid) count.textContent = '正则有误';
  }
  // dir: 0 = new query (nearest match at or above the bottom), 1 / -1 = next / previous
  function run(dir) {
    if (dir === 0 || timer !== null) { refresh(); return; }
    if (s.hits.length) s.i = (s.i + dir + s.hits.length) % s.hits.length;
    show();
  }
  const resized = v.term.onResize(() => {
    if (inp.value || s.hits.length) refresh(timer === null ? s.i : -1, false);
  });
  function close(focus = true) {
    cancelTimer();
    resized.dispose();
    clearDecos();
    v.term.clearSelection();
    el.remove();
    v.search = null;
    if (focus) v.term.focus();
  }
  inp.addEventListener('input', () => { cancelTimer(); timer = setTimeout(() => refresh(), 120); });
  inp.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); run(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  v.search = s;
  v.el.append(el);
  const sel = v.term.getSelection();
  if (sel && !sel.includes('\n') && sel.length < 200) { inp.value = sel; run(0); }
  inp.focus();
}
