import { copyText, h, icon, clear, put, btn, toggleBtn, setAttr, errMsg, input, confirmBox } from '../ui.js';
import { S, subscribe, coreFor, cfgOf, targetName, featuresOf, ensureRemote } from '../store.js';
import { rules, matches } from '../highlight.js';

// Log viewer (a window of its own): follows one file on a server as it grows, like `tail -F`, or
// a container's log (`docker logs -f`), with a filter, keyword colours, pause and line wrap.
// Nothing is written to the server.
const deck = window.deck;
const MAX_LINES = 20000;
const BATCH = 400; // lines drawn per frame when re-filtering

let v = null; // { target, hostId, path, container, sudo, ts, id, lines, carry, decoder, paused, queue, ended }
let listEl; let statusEl; let filterIn; let caseBtn; let reBtn; let pauseBtn; let wrapBtn; let followBtn; let countEl; let tsBtn;
let filter = null; // RegExp or null
let follow = true;
let wrap = true;
let hl = [];

const hostOf = () => (cfgOf(v.target)?.hosts || []).find((x) => x.id === v.hostId);
const baseName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

function setStatus(text, kind = '') {
  statusEl.className = `lv-status${kind ? ` ${kind}` : ''}`;
  statusEl.textContent = text;
}

function compileFilter() {
  const t = filterIn.value;
  filterIn.classList.remove('bad');
  if (!t) { filter = null; return; }
  const flags = caseBtn.getAttribute('aria-pressed') === 'true' ? '' : 'i';
  try {
    filter = reBtn.getAttribute('aria-pressed') === 'true' ? new RegExp(t, flags) : new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  } catch { filter = null; filterIn.classList.add('bad'); }
}

function lineEl(text) {
  const el = h('div.lv-line');
  const hits = matches(text, hl);
  if (!hits.length) { el.textContent = text || ' '; return el; }
  let at = 0;
  for (const m of hits) {
    if (m.start > at) el.append(text.slice(at, m.start));
    el.append(h('span', { style: { color: m.color, fontWeight: '600' } }, text.slice(m.start, m.end)));
    at = m.end;
  }
  if (at < text.length) el.append(text.slice(at));
  return el;
}

const shown = (line) => !filter || filter.test(line);

function scrollEnd() { if (follow) listEl.scrollTop = listEl.scrollHeight; }

function countText() {
  const n = v ? v.lines.length : 0;
  countEl.textContent = filter ? `${listEl.childElementCount} / ${n} 行` : `${n} 行${n >= MAX_LINES ? '（仅保留最近的）' : ''}`;
}

let redrawToken = 0;
function redraw() {
  const token = ++redrawToken;
  clear(listEl);
  const lines = v ? v.lines.filter(shown) : [];
  const start = Math.max(0, lines.length - MAX_LINES);
  let i = start;
  const step = () => {
    if (token !== redrawToken) return;
    const frag = document.createDocumentFragment();
    for (let k = 0; k < BATCH * 5 && i < lines.length; k++, i++) frag.append(lineEl(lines[i]));
    listEl.append(frag);
    scrollEnd();
    countText();
    if (i < lines.length) requestAnimationFrame(step);
  };
  step();
}

function addLines(newLines) {
  if (!newLines.length) return;
  for (const l of newLines) v.lines.push(l);
  const drop = v.lines.length - MAX_LINES;
  if (drop > 0) v.lines.splice(0, drop);
  if (v.paused) { countText(); return; }
  const frag = document.createDocumentFragment();
  for (const l of newLines) if (shown(l)) frag.append(lineEl(l));
  listEl.append(frag);
  while (listEl.childElementCount > MAX_LINES) listEl.firstChild.remove();
  scrollEnd();
  countText();
}

function onData(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  const text = v.carry + v.decoder.decode(buf, { stream: true });
  const parts = text.split(/\r?\n/);
  v.carry = parts.pop();
  if (v.carry.length > 64 * 1024) { parts.push(v.carry); v.carry = ''; }
  // escape sequences some programs write into logs (colours) would show as noise
  // eslint-disable-next-line no-control-regex -- Terminal escape sequences are part of the log stream.
  addLines(parts.map((x) => x.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '')));
}

async function open(asRoot = false) {
  const current = v;
  if (!current || current.loading) return;
  current.loading = true;
  const seq = current.seq;
  const active = () => v === current && current.seq === seq;
  try {
    const elevate = current.unit && (asRoot || current.sudo);
    if (elevate && !await confirmBox({
      title: '以 root 身份查看日志', message: '使用 sudo 读取「' + current.unit + '」的系统日志？', okText: '使用 sudo',
    })) return;
    if (!active()) return;
    if (elevate) current.sudo = true;
    current.ended = false;
    current.retrySudo = false;
    setStatus('正在连接…');
    renderHead();
    await ensureRemote(current.target);
    if (!active()) return;
    const f = featuresOf(current.target);
    const need = current.unit ? 'journal.open' : current.container ? 'docker' : 'tail';
    const name = current.unit ? '服务日志' : current.container ? '容器日志' : '日志查看';
    if (f && !f.includes(need)) throw new Error(targetName(current.target) + ' 上的后台版本较旧，不支持' + name + '，请先更新');
    const base = { hostId: current.hostId, lines: 500, sudo: current.sudo };
    const result = current.unit
      ? await coreFor(current.target, 'journal.open', { ...base, unit: current.unit, scope: current.scope, confirmed: !!elevate })
      : await coreFor(current.target, 'tail.open', current.container
        ? { ...base, container: current.container, timestamps: current.ts } : { ...base, path: current.path });
    if (!active()) { coreFor(current.target, 'tail.close', { id: result.id }).catch(() => {}); return; }
    current.id = result.id;
    current.carry = '';
    current.decoder = new TextDecoder('utf-8');
    setStatus(current.paused ? '已暂停（仍在接收）' : '实时跟踪中', 'live');
  } catch (err) {
    if (!active()) return;
    current.ended = true;
    const message = errMsg(err);
    current.retrySudo = !!current.unit && current.scope === 'system' && !current.sudo && /权限.*sudo/.test(message);
    setStatus(current.unit && /未知方法/.test(message) ? '请更新远程机器上的 Soleil' : message, 'bad');
  } finally {
    if (active()) { current.loading = false; renderHead(); }
  }
}

function close() {
  if (!v) return;
  v.seq++;
  v.loading = false;
  if (v.id) coreFor(v.target, 'tail.close', { id: v.id }).catch(() => {});
  v.id = null;
}

let headEl;
function renderHead() {
  const x = hostOf();
  const host = x ? x.name || x.host : '（已删除的主机）';
  const file = baseName(v.path);
  const dir = v.path.replace(/[\\/]+$/, '').slice(0, -file.length);
  document.title = v.unit ? '服务日志 — ' + v.unit : v.container ? `容器日志 — ${v.container}` : `${file} — ${host}`;
  if (tsBtn) tsBtn.classList.toggle('hidden', !v.container);
  put(clear(headEl),
    icon(v.container ? 'box' : 'logs'),
    h('div.lv-title',
      v.unit ? h('b.ellipsis', { title: v.unit }, '服务 ', h('span.mono', v.unit),
        v.scope === 'user' ? '（用户）' : '（系统）') : v.container ? h('b.ellipsis', { title: v.container }, '容器 ', h('span.mono', v.container)) : h('span.lv-path.mono', { title: v.path },
        dir ? h('span.lv-dir', h('bdi', dir)) : null, h('b.lv-filename', file)),
      h('span.muted', `${host}${v.target !== 'local' ? ` · 经 ${targetName(v.target)}` : ''}`),
      v.sudo ? h('span.tag.root-tag', 'root') : null),
    h('span.grow'),
    statusEl,
    v.retrySudo ? btn('以 sudo 查看', { sm: true, icon: 'shield', onClick: () => open(true) }) :
      v.ended ? btn('重新连接', { sm: true, icon: 'refresh', onClick: () => open() }) : null);
}

export default {
  id: 'logview',
  title: '日志',
  icon: 'logs',
  mount(el) {
    headEl = h('div.lv-head');
    statusEl = h('span.lv-status');
    listEl = h('div.lv-list.wrap');
    countEl = h('span.muted.lv-count');
    filterIn = input({ placeholder: '过滤：只显示包含此内容的行', class: 'lv-filter' });
    const updateFilter = () => { compileFilter(); redraw(); };
    caseBtn = toggleBtn('Aa', false, updateFilter, { title: '区分大小写' });
    reBtn = toggleBtn('.*', false, updateFilter, { title: '正则表达式' });
    let ft = null;
    filterIn.addEventListener('input', () => { clearTimeout(ft); ft = setTimeout(updateFilter, 150); });
    pauseBtn = toggleBtn('暂停', false, (on) => {
      if (!v) return;
      v.paused = on;
      pauseBtn.lastChild.textContent = on ? '继续' : '暂停';
      if (!v.ended) setStatus(on ? '已暂停（仍在接收）' : '实时跟踪中', 'live');
      if (!on) redraw();
    }, { icon: 'stop' });
    wrapBtn = toggleBtn('自动换行', wrap, (on) => { wrap = on; listEl.classList.toggle('wrap', on); });
    followBtn = toggleBtn('跟随末尾', follow, (on) => { follow = on; scrollEnd(); }, { icon: 'arrowDown' });
    // container logs: docker's own timestamps, from the start again
    tsBtn = btn('时间戳', { sm: true, onClick: () => {
      v.ts = !v.ts;
      tsBtn.classList.toggle('on', v.ts);
      close(); v.lines = []; redraw(); open();
    } });
    tsBtn.classList.add('hidden');
    listEl.addEventListener('scroll', () => {
      const atEnd = listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 8;
      if (atEnd !== follow) { follow = atEnd; setAttr(followBtn, 'aria-pressed', follow); }
    });
    const copy = btn('复制可见内容', { sm: true, kind: 'ghost', icon: 'copy',
      onClick: () => copyText(v.lines.filter(shown).join('\n'), copy) });
    const tools = h('div.lv-tools',
      h('div.lv-find', icon('search'), filterIn, caseBtn, reBtn),
      h('div.lv-toggles', pauseBtn, wrapBtn, followBtn, tsBtn),
      btn('清空', { sm: true, kind: 'ghost', onClick: () => { v.lines = []; redraw(); } }),
      copy,
      h('span.grow'),
      countEl);
    el.append(h('div.logview', headEl, tools, listEl));
    hl = rules();
    subscribe((kind, data) => {
      if (kind === 'tail' && v && data.target === v.target && data.id === v.id) {
        if (data.ev === 'tail.data') onData(data.data);
        else {
          v.id = null; v.ended = true;
          if (v.carry) { addLines([v.carry]); v.carry = ''; }
          setStatus(data.error || data.info || '已结束', data.error ? 'bad' : '');
          renderHead();
        }
      }
      if (kind === 'theme' && v) {
        hl = rules();
        for (const line of listEl.children) {
          if (!line.childElementCount) continue;
          const palette = matches(line.textContent, hl);
          Array.from(line.children).forEach((part, i) => {
            if (palette[i]) part.style.color = palette[i].color;
          });
        }
      }
      if (kind === 'cfg' && v) { hl = rules(); renderHead(); }
      if (kind === 'core' && v && !S.coreUp) { v.id = null; v.ended = true; setStatus('后台核心已断开', 'bad'); renderHead(); }
    });
    window.addEventListener('pagehide', close);
    document.addEventListener('keydown', (e) => {
      const mod = deck.platform === 'darwin' ? e.metaKey : e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); filterIn.focus(); filterIn.select(); }
    });
  },
  show(arg) {
    if (!arg || !arg.hostId || !(arg.path || arg.container || arg.unit)) { clear(headEl); setStatus('未指定文件', 'bad'); headEl.append(statusEl); return; }
    close();
    v = { target: arg.target || 'local', hostId: arg.hostId, path: arg.path || '', container: arg.container || '', unit: arg.unit || '',
      scope: arg.scope === 'user' ? 'user' : 'system', sudo: !arg.unit && !!arg.sudo, ts: false, seq: 0, loading: false, id: null, lines: [], carry: '', decoder: new TextDecoder('utf-8'), paused: false, ended: false };
    pauseBtn.lastChild.textContent = '暂停';
    setAttr(pauseBtn, 'aria-pressed', false);
    renderHead();
    open();
  },
};
