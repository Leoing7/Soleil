// @ts-check
import { h, icon, btn, bytes, dateTime, permString, reconcile, setAttr, setText, toggleClass, pager } from '../ui.js';
import { isDir, canChmod, join, parent, mod } from './files-path.js';
import { fileIconSpec } from './files-icons.js';
import { nameMatcher } from './files-filter.js';
import { bindDropzone, uploadHint } from './files-dropzone.js';

export const FILES_TYPE = 'application/x-sshdeck-files';
/** @typedef {{name: string, type: string, target?: string, size: number, mode: number, mtime: number}} FileEntry */
/** @typedef {{key: string | symbol, height?: number, entry?: FileEntry}} VisibleRow */
const ROW_HEIGHT = 30.5;
const OVERSCAN = 10;
const above = Symbol('above');
const below = Symbol('below');
const up = Symbol('parent');
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function sizeText(entry, tab) {
  if (!isDir(entry)) return { text: bytes(entry.size) };
  const r = tab.sizes.get(join(tab.path, entry.name));
  if (!r) return { text: '' };
  if (r.busy) return { text: '计算中…', dim: true };
  if (r.error) return { text: '—', title: r.error, dim: true };
  return {
    text: `${bytes(r.bytes)}${r.partial ? '+' : ''}`,
    title: `${r.files.toLocaleString('en-US')} 个文件，${r.dirs.toLocaleString('en-US')} 个文件夹${r.partial ? '（文件过多，仅统计了一部分）' : ''}`,
  };
}

function knownBytes(entry, tab) {
  if (!isDir(entry)) return entry.size || 0;
  const r = tab.sizes.get(join(tab.path, entry.name));
  return r && !r.busy && !r.error ? r.bytes : null;
}

function sortEntries(tab) {
  const entries = tab.entries.filter((entry) => tab.showHidden || !entry.name.startsWith('.'));
  const dir = tab.asc ? 1 : -1;
  const compare = {
    size: (a, b) => (knownBytes(a, tab) || 0) - (knownBytes(b, tab) || 0),
    items: (a, b) => (tab.counts[a.name] ?? -1) - (tab.counts[b.name] ?? -1),
    mtime: (a, b) => a.mtime - b.mtime,
    name: (a, b) => names.compare(a.name, b.name),
  }[tab.sort];
  return entries.sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || dir * compare(a, b));
}

function spacer() {
  return h('tr.file-spacer', { 'aria-hidden': 'true' }, h('td', { colspan: 5 }));
}

function transferData(transfer) {
  try {
    const value = JSON.parse(transfer.getData(FILES_TYPE));
    if (!value || typeof value.target !== 'string' || typeof value.hostId !== 'string' ||
        typeof value.path !== 'string' || !value.path.startsWith('/') || typeof value.sudo !== 'boolean' ||
        !Array.isArray(value.names) || !value.names.length ||
        !value.names.every((name) => typeof name === 'string' && name && name !== '.' && name !== '..' && !/[/\0]/.test(name))) return null;
    return { ...value, names: [...new Set(value.names)] };
  } catch { return null; }
}

export function fileList(wrap, status, ops, frameEl) {
  let tab = null;
  let path = '';
  let entries = [];
  let indices = new Map();
  /** Every entry that passes the filter; `entries` is the current page of it. */
  let matched = [];
  /** @type {Map<string, number>} position of each name in `matched` */
  let matchedIndices = new Map();
  let rows = new Map();
  let frame = 0;
  let prefix = '';
  let lastKey = 0;
  let dropName = null;
  let order = [];
  let orderedEntries = [];
  let orderedIndices = new Map();
  let filter = '';
  let wasAvailable = false;
  let sum = 0;
  let unknown = 0;
  let hasChmodTarget = false;
  const rowViews = new WeakMap();
  const tbody = h('tbody');
  const heads = new Map();
  const headRow = h('tr');
  for (const [key, label] of [['name', '名称'], ['size', '大小'], ['items', '项数'], ['mtime', '修改时间']]) {
    const th = h('th', { scope: 'col', onclick: () => {
      if (tab.sort === key) tab.asc = !tab.asc;
      else { tab.sort = key; tab.asc = key === 'name'; }
      show(tab, { resort: true });
    } }, h('button.file-sort', { type: 'button' }, label));
    heads.set(key, { th, label });
    headRow.append(th);
  }
  headRow.append(h('th', { scope: 'col' }, '权限'));
  const thead = h('thead', headRow);
  const table = h('table.files-t', h('colgroup', ...['name', 'size', 'items', 'mtime', 'perm'].map((c) => h(`col.file-col-${c}`))), thead, tbody);
  const message = h('div.files-msg.hidden');
  wrap.style.setProperty('--file-row-height', `${ROW_HEIGHT}px`);
  wrap.append(table, message);
  const turnPage = () => {
    applyPage();
    wrap.scrollTop = 0;
    paint(0);
    recalculateStatus();
  };
  const paging = pager({ onChange: turnPage });
  frameEl?.append(paging.bar);
  const applyPage = () => {
    entries = paging.slice(matched);
    indices = new Map(entries.map((entry, i) => [entry.name, i]));
  };
  wrap.tabIndex = 0;
  setAttr(wrap, 'aria-label', '文件列表');

  const hasParent = () => tab && path && path !== '/';
  const displayable = () => tab?.hostId && !tab.error && (!tab.loading || tab.entries.length);
  const entryOn = (name) => entries[indices.get(name)];
  const picked = () => tab.entries.filter((entry) => tab.sel.has(entry.name));

  function writeStatus() {
    ops.updateSelection(displayable() ? tab.sel.size : 0, hasChmodTarget);
    if (!tab.hostId || tab.error) { setText(status, ''); setAttr(status, 'title', null); return; }
    const total = (tab.sel.size || entries.length) ? ` · ${unknown ? '至少 ' : ''}${bytes(sum)}` : '';
    setText(status, `${tab.sudo ? 'root · ' : ''}${matched.length} 项${tab.sel.size ? ` · 已选 ${tab.sel.size}` : ''}${total}${tab.via === 'exec' ? ' · 经 SSH 命令通道（无 SFTP）' : ''}`);
    setAttr(status, 'title', unknown ? '未计算的文件夹不计入；可打开「计算文件夹大小」' : null);
  }

  function recalculateStatus() {
    sum = 0;
    unknown = 0;
    hasChmodTarget = false;
    if (tab.hostId && !tab.error) {
      const selecting = tab.sel.size > 0;
      for (const entry of selecting ? orderedEntries : matched) {
        if (selecting) {
          if (!tab.sel.has(entry.name)) continue;
          if (!hasChmodTarget) hasChmodTarget = canChmod(entry);
        }
        const size = knownBytes(entry, tab);
        if (size === null) unknown++;
        else sum += size;
      }
    }
    writeStatus();
  }

  function updateSelection(row, name) {
    toggleClass(row, 'sel', tab.sel.has(name));
    toggleClass(row, 'file-current', tab.current === name);
    const selected = tab.sel.has(name);
    if (row.draggable !== selected) row.draggable = selected;
  }

  function updateSize(view, entry) {
    const size = sizeText(entry, tab);
    setText(view.size, size.text);
    setAttr(view.size, 'title', size.title);
    toggleClass(view.size, 'faint', !!size.dim);
    const count = Object.hasOwn(tab.counts, entry.name) ? tab.counts[entry.name] : undefined;
    setText(view.items, isDir(entry) && count !== undefined ? `${count} 项` : '');
  }

  function refreshSizes(name, previousBytes) {
    if (!tab) return;
    if (name !== undefined) {
      const entry = orderedEntries[orderedIndices.get(name)];
      if (!entry) return;
      const row = rows.get(name);
      if (row) updateSize(rowViews.get(row), entry);
      if (tab.sel.size ? tab.sel.has(name) : matchedIndices.has(name)) {
        const size = knownBytes(entry, tab);
        sum += (size || 0) - (previousBytes || 0);
        unknown += Number(size === null) - Number(previousBytes === null);
        writeStatus();
      }
      return;
    }
    for (const [key, row] of rows) if (typeof key === 'string') updateSize(rowViews.get(row), entryOn(key));
    recalculateStatus();
  }

  function updateRow(row, item) {
    if (typeof item.key === 'symbol') {
      if (item.key !== up) row.firstElementChild.style.height = `${item.height}px`;
      return;
    }
    const { entry } = item;
    const view = rowViews.get(row);
    updateSelection(row, entry.name);
    toggleClass(row, 'file-drop-target', dropName === entry.name);
    updateSize(view, entry);
    if (view.entry === entry) return;
    view.entry = entry;
    const spec = fileIconSpec(entry);
    const glyph = `${spec.icon}|${spec.cls}`;
    if (view.glyph !== glyph) {
      view.name.prepend(icon(spec.icon, spec.cls));
      if (view.glyph) view.name.children[1].remove();
      view.glyph = glyph;
    }
    setText(view.label, entry.name);
    setText(view.mtime, entry.mtime ? dateTime(entry.mtime) : '');
    setText(view.perm, permString(entry.mode, entry.type));
  }

  function selectRange(name, additive) {
    // Positions in the whole list, so a range can span pages.
    const current = matchedIndices.get(name);
    const anchor = matchedIndices.get(tab.anchor) ?? current;
    if (!additive) tab.sel.clear();
    for (let i = Math.min(current, anchor); i <= Math.max(current, anchor); i++) tab.sel.add(matched[i].name);
  }

  function selectRow(name, extend = false, additive = false) {
    if (extend && matchedIndices.has(tab.anchor)) selectRange(name, additive);
    else {
      if (!additive) tab.sel.clear();
      if (additive && tab.sel.has(name)) tab.sel.delete(name);
      else tab.sel.add(name);
      tab.anchor = name;
    }
    tab.current = name;
    for (const [key, row] of rows) if (typeof key === 'string') updateSelection(row, key);
    recalculateStatus();
  }

  function createRow(item) {
    const key = item.key;
    if (key === up) return h('tr.file-parent', { ondblclick: () => ops.load(parent(path)) },
      h('td.name', h('div.fname', icon('up'), h('span.muted', '..'))), h('td'), h('td'), h('td'), h('td'));
    if (typeof key === 'symbol') {
      const row = spacer();
      updateRow(row, item);
      return row;
    }
    const label = h('span');
    const view = {
      name: h('div.fname', label), label, size: h('td.num'), items: h('td.num.dim'),
      mtime: h('td.dim'), perm: h('td.perm'), entry: null, glyph: null,
    };
    const row = h('tr.file-row', {
      'data-file-name': key,
      onclick: (e) => { wrap.focus({ preventScroll: true }); selectRow(key, e.shiftKey, mod(e)); },
      ondblclick: () => ops.open(entryOn(key)),
      oncontextmenu: (e) => {
        e.preventDefault();
        wrap.focus({ preventScroll: true });
        if (!tab.sel.has(key)) selectRow(key);
        ops.rowMenu(e, entryOn(key), wrap);
      },
      ondragstart: (e) => {
        if (!tab.sel.has(key) || !e.dataTransfer) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'copyMove';
        e.dataTransfer.setData(FILES_TYPE, JSON.stringify({
          target: tab.target, hostId: tab.hostId, path, names: [...tab.sel], sudo: !!tab.sudo,
        }));
      },
    }, h('td.name', view.name), view.size, view.items, view.mtime, view.perm);
    rowViews.set(row, view);
    updateRow(row, item);
    return row;
  }

  function paint(scroll = wrap.scrollTop) {
    const offset = Number(!!hasParent());
    const total = entries.length + offset;
    const top = Math.floor(Math.max(0, scroll) / ROW_HEIGHT);
    const start = Math.min(total, Math.max(0, top - OVERSCAN));
    const end = Math.min(total, top + Math.ceil(wrap.clientHeight / ROW_HEIGHT) + OVERSCAN + 1);
    /** @type {VisibleRow[]} */
    const items = [{ key: above, height: start * ROW_HEIGHT }];
    if (offset && start === 0 && end > 0) items.push({ key: up });
    for (let i = Math.max(start, offset); i < end; i++) {
      const entry = entries[i - offset];
      items.push({ key: entry.name, entry });
    }
    items.push({ key: below, height: (total - end) * ROW_HEIGHT });
    rows = reconcile(tbody, items, { key: (item) => item.key, create: createRow, update: updateRow });
  }

  function show(next, { resort = false } = {}) {
    let linkTarget = null;
    if (next.pendingReveal && !next.loading && next.pendingReveal.gen <= next.gen) {
      const { gen, name } = next.pendingReveal;
      delete next.pendingReveal;
      if (gen === next.gen && !next.error && next.entries.some((entry) => entry.name === name)) {
        linkTarget = name;
        next.filter = '';
        next.filterOpen = false;
        if (name.startsWith('.')) next.showHidden = true;
        next.sel.clear();
        next.sel.add(name);
        next.anchor = next.current = name;
      }
    }
    const changedTab = next !== tab;
    const changedPath = !changedTab && next.path !== path;
    const changedDirectory = changedTab || changedPath;
    const previousScroll = wrap.scrollTop;
    const filterChanged = next.filter !== filter;
    const currentWasVisible = resort && rows.has(next.current);
    let nextScroll = changedDirectory ? next.scroll : previousScroll;
    if (!changedDirectory && filterChanged) {
      if (!filter) next.unfilteredScroll = previousScroll;
      nextScroll = next.filter ? 0 : next.unfilteredScroll;
    }
    const nextOrder = [next.entries, next.showHidden, next.sort, next.asc];
    const available = !!next.hostId && !next.error && (!next.loading || !!next.entries.length);
    if (changedDirectory || filterChanged) { prefix = ''; lastKey = 0; }
    if (changedDirectory || filterChanged || !available) dropzone.reset();
    tab = next;
    path = tab.path;
    filter = tab.filter;
    const reordered = available !== wasAvailable || resort || order.some((value, i) => value !== nextOrder[i]);
    if (reordered) {
      orderedEntries = available ? sortEntries(tab) : [];
      orderedIndices = new Map(orderedEntries.map((entry, i) => [entry.name, i]));
    }
    if (reordered || filterChanged) {
      if (filter) {
        const matches = nameMatcher(filter);
        matched = orderedEntries.filter((entry) => matches(entry.name));
      } else {
        matched = orderedEntries;
      }
      matchedIndices = new Map(matched.map((entry, i) => [entry.name, i]));
      if (available) {
        for (const name of tab.sel) if (!matchedIndices.has(name)) tab.sel.delete(name);
        if (!matchedIndices.has(tab.anchor)) tab.anchor = null;
        if (!matchedIndices.has(tab.current)) tab.current = null;
      }
      if (changedDirectory || filterChanged) paging.reset();
      const target = linkTarget ?? (currentWasVisible ? tab.current : null);
      if (target && matchedIndices.has(target)) paging.show(matchedIndices.get(target));
      applyPage();
    }
    if (!available) toggleClass(paging.bar, 'hidden', true);
    ops.updateFilterCount(matched.length, orderedEntries.length);
    order = nextOrder;
    wasAvailable = available;
    for (const [key, { th, label }] of heads) {
      const active = tab.sort === key;
      setText(th.firstElementChild, active ? `${label}${tab.asc ? ' ↑' : ' ↓'}` : label);
      setAttr(th, 'aria-sort', active ? (tab.asc ? 'ascending' : 'descending') : null);
    }
    toggleClass(table, 'hidden', !available);
    toggleClass(message, 'hidden', available && !!entries.length);
    if (!tab.hostId) setText(message, ops.hasHosts() ? '选择主机以浏览文件' : '暂无主机');
    else if (tab.error) message.replaceChildren(h('div.files-error', tab.error), btn('重试', { icon: 'refresh', onClick: () => ops.load() }));
    else if (!available) setText(message, '正在加载…');
    else if (!entries.length) setText(message, filter ? '没有匹配的文件' : '空文件夹 · 拖入文件以上传');
    if (available) {
      if ((currentWasVisible || linkTarget) && indices.has(tab.current)) nextScroll = scrollFor(indices.get(tab.current));
      // Paint the destination slice before setting scrollTop so the new total height is in place.
      const maxScroll = Math.max(0, (entries.length + Number(!!hasParent())) * ROW_HEIGHT + thead.offsetHeight - wrap.clientHeight);
      nextScroll = Math.min(nextScroll, maxScroll);
      paint(nextScroll);
      if (Math.abs(wrap.scrollTop - nextScroll) >= 1) wrap.scrollTop = nextScroll;
    } else {
      rows = reconcile(tbody, [], { key: (item) => item.key, create: createRow, update: updateRow });
    }
    recalculateStatus();
  }

  function scrollFor(index) {
    const top = (index + Number(!!hasParent())) * ROW_HEIGHT;
    const minimum = top + ROW_HEIGHT + thead.offsetHeight - wrap.clientHeight;
    return Math.min(top, Math.max(minimum, wrap.scrollTop));
  }

  function reveal(index) {
    wrap.scrollTop = scrollFor(index);
    paint();
  }

  function keyboard(e) {
    if (!displayable() || e.defaultPrevented || e.altKey || e.isComposing || e.target.closest('input, textarea, select, [contenteditable], button')) return;
    const command = mod(e);
    const lower = e.key.toLowerCase();
    const index = indices.get(tab.current);
    const page = Math.max(1, Math.floor((wrap.clientHeight - thead.offsetHeight) / ROW_HEIGHT));
    let next;
    if (command && (e.key === 'ArrowUp' || e.key === 'Backspace')) {
      if (e.key === 'ArrowUp') ops.load(parent(path));
      else if (tab.sel.size) ops.remove(picked());
    } else if (e.key === 'Backspace') ops.load(parent(path));
    else if (e.key === 'Delete') { if (tab.sel.size) ops.remove(picked()); }
    else if (e.key === 'Enter') { if (tab.sel.size === 1) ops.open(picked()[0]); }
    else if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.shiftKey && tab.sel.size === 1) {
      const entry = entryOn(tab.sel.values().next().value);
      if (!entry || isDir(entry)) return;
      e.preventDefault();
      if (!e.repeat) ops.quickLook(entry, wrap);
      return;
    }
    else if (command && lower === 'a') { for (const entry of matched) tab.sel.add(entry.name); }
    else if (command && lower === 'i') { if (tab.sel.size) ops.info(picked()); }
    else if (e.key === 'Escape') { tab.sel.clear(); tab.anchor = null; }
    else if (!command && e.key === 'ArrowUp') next = (index ?? entries.length) - 1;
    else if (!command && e.key === 'ArrowDown') next = (index ?? -1) + 1;
    else if (!command && e.key === 'Home') next = 0;
    else if (!command && e.key === 'End') next = entries.length - 1;
    else if (!command && e.key === 'PageUp') next = (index ?? entries.length) - page;
    else if (!command && e.key === 'PageDown') next = (index ?? 0) + page;
    else if (!command && !e.ctrlKey && !e.metaKey && /^[\p{L}\p{N}]$/u.test(e.key)) {
      const now = performance.now();
      prefix = now - lastKey < 1000 ? prefix + lower : lower;
      lastKey = now;
      const found = matched.find((entry) => entry.name.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase()));
      if (!found) return;
      if (!indices.has(found.name)) { paging.show(matchedIndices.get(found.name)); turnPage(); }
      next = indices.get(found.name);
    } else return;
    e.preventDefault();
    if (next !== undefined && entries.length) {
      const position = Math.max(0, Math.min(next, entries.length - 1));
      if (e.shiftKey && !matchedIndices.has(tab.anchor) && index !== undefined) tab.anchor = entries[index].name;
      selectRow(entries[position].name, e.shiftKey);
      reveal(position);
      return;
    }
    for (const [key, row] of rows) if (typeof key === 'string') updateSelection(row, key);
    recalculateStatus();
  }

  function highlight(name, dropping) {
    if (dropName !== name) {
      rows.get(dropName)?.classList.remove('file-drop-target');
      dropName = name;
      rows.get(dropName)?.classList.add('file-drop-target');
    }
    toggleClass(wrap, 'dropping', dropping && name === null);
  }

  function folderOn(target) {
    const name = target instanceof Element ? target.closest('tr.file-row')?.getAttribute('data-file-name') : null;
    const entry = entryOn(name);
    return entry && isDir(entry) ? entry.name : null;
  }

  wrap.addEventListener('keydown', keyboard);
  wrap.addEventListener('contextmenu', (e) => {
    if (!e.defaultPrevented && displayable() && e.target instanceof Element && !e.target.closest('.file-row, .file-parent, button')) ops.directoryMenu?.(e, wrap);
  });
  wrap.addEventListener('scroll', () => {
    if (!displayable() || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (displayable()) paint();
    });
  });
  const resize = new ResizeObserver(() => { if (displayable()) paint(); });
  resize.observe(wrap);
  const directoryOn = (target) => {
    const folder = folderOn(target);
    return folder === null ? path : join(path, folder);
  };
  const dropzone = bindDropzone(wrap, frameEl, {
    describe: (e) => {
      if (!displayable() || !path) return null;
      const internal = e.dataTransfer.types.includes(FILES_TYPE);
      if (!internal && !e.dataTransfer.types.includes('Files')) return null;
      highlight(folderOn(e.target), true);
      return internal ? '' : uploadHint(directoryOn(e.target));
    },
    drop: (e) => {
      const dir = directoryOn(e.target);
      if (e.dataTransfer.types.includes(FILES_TYPE)) {
        const source = transferData(e.dataTransfer);
        if (source) ops.internalDrop(source, dir);
      } else ops.externalDrop([...e.dataTransfer.files], dir);
    },
    clear: () => highlight(null, false),
  });

  return { show, refreshSizes, resetDrop: dropzone.reset };
}
