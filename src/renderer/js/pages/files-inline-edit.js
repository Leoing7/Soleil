// @ts-check
import { h, btn, iconBtn, modal, confirmBox, errMsg, errToast, bytes, toast, setText } from '../ui.js';
import { cfgOf, coreFor, featuresOf, hostLabel } from '../store.js';
import { baseName, isDir } from './files-path.js';
import { fileIconSpec } from './files-icons.js';

const deck = window.deck;
const MAX_TEXT = 512 * 1024;
const UPDATE = '请更新远程机器上的 Soleil 以使用原地快改';
const CONFLICT = '远端文件已变更，请重新加载或确认覆盖';
const IMAGES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif' };
const ext = (name) => String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';

export function filePreviewKind(entry) {
  if (isDir(entry)) return null;
  const x = ext(entry.name);
  if (IMAGES[x] && entry.size <= 20 * 1024 * 1024) return 'image';
  if (x === 'pdf' && entry.size <= 60 * 1024 * 1024) return 'pdf';
  if ((x === 'csv' || x === 'tsv') && entry.size <= 8 * 1024 * 1024) return 'csv';
  if (entry.size < MAX_TEXT) return 'text';
  return null;
}

function textCandidate(entry) {
  const kind = filePreviewKind(entry);
  return entry.type === 'f' && Number.isFinite(entry.size) && entry.size >= 0 && entry.size < MAX_TEXT &&
    (kind === 'csv' || kind === 'text' && ext(entry.name) !== 'parquet' && !['ft-bin', 'ft-arc'].includes(fileIconSpec(entry).cls));
}

export function canInlineEdit({ target, entry }) {
  const features = featuresOf(target);
  return textCandidate(entry) && (!features || features.includes('sftp.writeText'));
}

function csvPreview(text, sep) {
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length && rows.length <= 2000; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(f); f = ''; } else if (c === '\n') { row.push(f.replace(/\r$/, '')); rows.push(row); row = []; f = ''; } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const shown = rows.slice(0, 1000);
  const cols = Math.min(60, Math.max(0, ...shown.map((r) => r.length)));
  const table = h('table.csv-t', h('thead', h('tr', ...Array.from({ length: cols + 1 }, (_, i) => h('th', i === 0 ? '#' : shown[0]?.[i - 1] ?? '')))),
    h('tbody', ...shown.slice(1).map((r, i) => h('tr', h('td.dim', String(i + 1)), ...Array.from({ length: cols }, (_, k) => h('td', r[k] ?? ''))))));
  return h('div', h('div.csv-wrap', table), h('div.faint', { style: { fontSize: '12px', marginTop: '6px' } }, `${rows.length > 1000 ? '前 1000 行' : `${rows.length} 行`} · ${cols} 列`));
}

function textPreview(entry, kind, text) {
  return kind === 'csv' ? csvPreview(text, ext(entry.name) === 'tsv' ? '\t' : ',') : h('div.code.big', text || '（空文件）');
}

async function readPreview(call, path, max, strict) {
  if (strict) {
    const encoded = await call('sftp.readBytes', { path, max }).catch(() => null);
    if (encoded !== null) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))); }
      catch { return null; }
    }
  }
  return call('sftp.readText', { path, max });
}

/** @typedef {{ name: string, size: number, type: string, target?: string }} Entry */
/** @typedef {{ target: string, hostId: string, path: string, entry: Entry, sudo?: boolean, startEditing?: boolean, onSaved?: () => void, isCurrent?: () => boolean, wrap?: HTMLElement, strict?: boolean }} PreviewOptions */

/** @param {PreviewOptions} options */
export async function openRemotePreview({ target, hostId, path, entry, sudo = false, startEditing = false, onSaved, isCurrent = () => true, wrap, strict = false }) {
  const kind = filePreviewKind(entry);
  if (!kind && !startEditing) return;
  const features = featuresOf(target);
  const call = (method, args) => coreFor(target, method, { ...args, hostId, ...(sudo ? { sudo: true } : {}) });
  try {
    const edit = textCandidate(entry);
    const enabled = edit && canInlineEdit({ target, entry });
    if (startEditing) {
      if (!enabled) { toast(edit ? UPDATE : '该文件不支持原地快改', 'info'); return; }
      showEditor({ title: entry.name, preview: null, call, path, host: hostLabel(cfgOf(target)?.hosts.find((h) => h.id === hostId)), sudo, enabled, editing: true, onSaved, wrap });
      return;
    }
    if (kind === 'image' || kind === 'pdf') {
      const b64 = await call('sftp.readBytes', { path, max: (kind === 'pdf' ? 60 : 20) * 1024 * 1024 });
      if (!isCurrent()) return;
      if (kind === 'pdf') { await deck.invoke('preview:pdf', entry.name, b64); return; }
      const img = /** @type {HTMLImageElement} */ (h('img.preview-img', { src: `data:${IMAGES[ext(entry.name)]};base64,${b64}`, alt: entry.name }));
      const dims = h('span.muted');
      img.addEventListener('load', () => setText(dims, `${img.naturalWidth} × ${img.naturalHeight} · ${bytes(entry.size)}`));
      showEditor({ title: entry.name, preview: h('div.preview-box', img), footer: dims, wrap });
      return;
    }
    const text = await readPreview(call, path, kind === 'csv' ? 8 * 1024 * 1024 : MAX_TEXT, strict && (!features || features.includes('fs.v4')));
    if (!isCurrent()) return;
    if (text === null || (strict && text.includes('\0'))) { toast('该文件不支持预览', 'info'); return; }
    showEditor({ title: entry.name, preview: textPreview(entry, kind, text), call, path, host: hostLabel(cfgOf(target)?.hosts.find((h) => h.id === hostId)), sudo,
      enabled: edit && !text.includes('\0') && !enabled ? UPDATE : enabled && !text.includes('\0'), onSaved, wrap });
  } catch (err) { if (isCurrent()) errToast(err); }
}

/** @param {string} source @param {string} next */
function restoreEndings(source, next) {
  const endings = source.match(/\r\n|\r|\n/g) || [];
  const preferred = endings[0] || '\n';
  let i = 0;
  return next.replace(/\n/g, () => endings[i++] || preferred);
}

function normalized(text) { return text.replace(/\r\n?/g, '\n'); }

function showEditor({ title, preview, footer = null, call = null, path = '', host = '', sudo = false, enabled = /** @type {boolean | string} */ (false), editing = false, onSaved = null, wrap = null }) {
  const loadMessage = editing ? h('p', { role: 'status' }, '正在读取远端文件…') : null;
  const body = h('div', preview, loadMessage);
  const status = h('span.muted', { role: 'status' });
  const conflictActions = h('div.row');
  const saveBtn = btn('保存', { kind: 'primary', title: deck.platform === 'darwin' ? '⌘S' : 'Ctrl+S', onClick: () => save() });
  const closeBtn = btn('关闭', { kind: 'primary', onClick: requestClose });
  const editBtn = enabled ? btn('编辑', { sm: true, icon: 'edit', onClick: () => {
    if (typeof enabled === 'string') { toast(enabled, 'info'); return; }
    void load();
  } }) : null;
  const rowHeight = 20;
  const viewport = h('div', { style: { display: 'flex', border: '1px solid var(--line)', borderRadius: 'var(--radius)', overflow: 'hidden' } });
  const gutter = h('div.mono.muted', { 'aria-hidden': 'true', style: { position: 'relative', minWidth: '4.5ch', textAlign: 'right', background: 'var(--bg-input)' } });
  const numbers = h('pre.mono', { style: { margin: '0', position: 'absolute', insetInlineEnd: '4px', lineHeight: `${rowHeight}px` } });
  const editor = /** @type {HTMLTextAreaElement} */ (h('textarea.input.mono', { 'aria-label': '远端文件内容', wrap: 'off', spellcheck: 'false', style: {
    flex: '1', minWidth: '0', width: '100%', height: 'min(55vh, 520px)', minHeight: '120px', resize: 'vertical', border: '0', borderRadius: '0',
    lineHeight: `${rowHeight}px`, padding: '8px 12px', tabSize: '4', whiteSpace: 'pre',
  } }));
  gutter.append(numbers);
  viewport.append(gutter, editor);
  let lines = 1;
  let saved = null;
  let initial = '';
  let busy = false;
  let dirty = false;
  let conflict = false;
  let note = '';
  let closed = false;

  const reloadBtn = btn('重新加载', { sm: true, onClick: async () => {
    if (busy) return;
    if (await confirmBox({ title: '重新加载远端文件', message: '丢弃此次修改并读取远端版本？', okText: '重新加载' })) void load();
  } });
  const forceBtn = btn('仍要覆盖', { sm: true, kind: 'solid-danger', onClick: () => save(true) });
  conflictActions.append(reloadBtn, forceBtn);

  const onKey = (event) => {
    const backs = document.querySelectorAll('.modal-back');
    if (event.isComposing || backs.item(backs.length - 1) !== dialog.el.parentElement) return;
    if (event.key === 'Tab' && event.target === editor && !editor.readOnly && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if (event.key === 'Escape' || (editing && (deck.platform === 'darwin' ? event.metaKey : event.ctrlKey) && !event.shiftKey && !event.altKey && event.code === 'KeyS')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) event.key === 'Escape' ? void requestClose() : void save();
    }
  };
  document.addEventListener('keydown', onKey, true);
  const dialog = modal({ title, size: 'wide', body, dismissable: false, onClose: () => {
    closed = true;
    observer?.disconnect();
    document.removeEventListener('keydown', onKey, true);
    editor.value = '';
    initial = '';
    saved = null;
    if (wrap?.getClientRects().length) wrap.focus({ preventScroll: true });
  } });
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(paintNumbers) : null;
  observer?.observe(editor);
  const bar = h('div.row', { style: { marginInlineStart: 'auto' } }, editBtn, iconBtn('x', '关闭', requestClose));
  dialog.el.querySelector('.modal-head').append(bar);
  dialog.el.querySelector('.modal-foot .left').append(footer || status, conflictActions);
  dialog.el.querySelector('.modal-foot').append(saveBtn, closeBtn);
  dialog.el.parentElement.addEventListener('mousedown', (e) => { if (e.target === dialog.el.parentElement) void requestClose(); });
  if (wrap) {
    dialog.el.classList.add('quick-look');
    dialog.el.addEventListener('keydown', (e) => {
      if (editing || e.key !== ' ' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) void requestClose();
    });
  }
  editor.addEventListener('input', () => {
    dirty = editor.value !== initial;
    lines = 1;
    for (let i = editor.value.indexOf('\n'); i >= 0; i = editor.value.indexOf('\n', i + 1)) lines++;
    note = '';
    paint();
  });
  editor.addEventListener('scroll', paintNumbers);
  paint();
  if (editing) void load();

  function paintNumbers() {
    const first = Math.floor(editor.scrollTop / rowHeight) + 1;
    const count = Math.max(0, Math.min(lines - first + 1, Math.ceil(editor.clientHeight / rowHeight) + 1));
    gutter.style.minWidth = `${String(lines).length + 3}ch`;
    numbers.style.top = `${8 - editor.scrollTop % rowHeight}px`;
    setText(numbers, Array.from({ length: count }, (_, i) => first + i).join('\n'));
  }

  function paint() {
    toggle(saveBtn, editing);
    closeBtn.classList.toggle('primary', !editing);
    saveBtn.disabled = busy || !dirty || conflict;
    if (editBtn) { toggle(editBtn, !editing); editBtn.disabled = busy; }
    reloadBtn.disabled = busy;
    forceBtn.disabled = busy || !dirty;
    toggle(conflictActions, conflict);
    editor.readOnly = busy || !saved;
    const size = editing && dirty ? new TextEncoder().encode(editor.value).length : 0;
    if (size > MAX_TEXT) saveBtn.disabled = forceBtn.disabled = true;
    setText(status, note || (conflict ? CONFLICT : size > MAX_TEXT ? '文件超过 512 KiB' : dirty ? '● 未保存' : editing && saved ? '已读取' : ''));
    paintNumbers();
  }

  async function load() {
    if (busy || !call) return;
    busy = true;
    note = '正在读取远端文件…';
    paint();
    try {
      const snapshot = await call('sftp.readTextForEdit', { path });
      if (closed) return;
      saved = snapshot;
      editor.value = initial = normalized(snapshot.text);
      lines = initial.split('\n').length;
      editing = true;
      body.replaceChildren(viewport);
      if (!sudo) body.append(h('p.hint', 'SFTP 无法核对服务器未报告的 ACL 和扩展属性，原地保存可能丢失这些属性。'));
      dirty = conflict = false;
      note = '';
      editor.focus({ preventScroll: true });
    } catch (err) {
      if (closed) return;
      const message = errMsg(err);
      note = /未知方法/.test(message) ? UPDATE : message;
      if (loadMessage?.parentElement === body) setText(loadMessage, `读取远端文件失败：${note}`);
    } finally { busy = false; if (!closed) paint(); }
  }

  async function save(force = false) {
    if (busy || !dirty || !saved || !call || (conflict && !force)) return;
    const text = restoreEndings(saved.text, editor.value);
    if (new TextEncoder().encode(text).length > MAX_TEXT) { note = '文件超过 512 KiB'; paint(); return; }
    busy = true;
    paint();
    try {
      if ((sudo || force) && !await confirmBox({ title: sudo ? '以 root 身份保存远端文件' : '覆盖远端文件',
        message: `${force ? '用此次修改覆盖' : '保存'} ${host} 上的「${path || baseName(title)}」？`, okText: force ? '仍要覆盖' : '保存', danger: true })) return;
      note = '正在保存…';
      paint();
      const meta = await call('sftp.writeText', { path, text, expectedMtime: saved.mtime, expectedSize: saved.size,
        expectedRevision: saved.revision, force, ...(sudo ? { confirmed: true } : {}) });
      if (closed) return;
      saved = { ...meta, text };
      initial = editor.value;
      conflict = dirty = false;
      note = '已保存';
      onSaved?.();
    } catch (err) {
      const message = errMsg(err);
      conflict = /** @type {{code?: string}} */ (err)?.code === 'SFTP_TEXT_CONFLICT' || message === CONFLICT;
      note = /未知方法/.test(message) ? UPDATE : message;
    } finally { busy = false; paint(); }
  }

  async function requestClose() {
    if (busy) return;
    if (!dirty) { dialog.close(); return; }
    busy = true;
    paint();
    try {
      if (await confirmBox({ title: '放弃未保存的修改', message: '此文件有未保存的修改，是否放弃并关闭？', danger: true, okText: '放弃修改' })) dialog.close();
    } finally { busy = false; if (!closed) paint(); }
  }
}

function toggle(el, visible) { el.classList.toggle('hidden', !visible); }
