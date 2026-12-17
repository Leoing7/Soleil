// @ts-check
import { h, btn, iconBtn, icon, toggleBtn, reconcile, setAttr, setText, toggleClass, contextMenu, errMsg, errToast, toast, bytes } from '../ui.js';
import { S, coreFor, featuresOf, stateOf, subscribe } from '../store.js';
import { terminalDrawerKey } from '../shortcuts.js';
import { bindDropzone, uploadHint } from './files-dropzone.js';
import { isDir, join, parent, v4 } from './files-path.js';
import { fileIconSpec } from './files-icons.js';
import { canInlineEdit, filePreviewKind, openRemotePreview } from './files-inline-edit.js';

export const DRAWER_FOLLOW_DELAY = 400;
const MIN_WIDTH = 220;
const DEFAULT_WIDTH = 290;
const MAX_WIDTH = 440;

/** @typedef {{ target: string, hostId: string, sid: string | null, status: string, container?: unknown }} Pane */
/** @typedef {{ name: string, type: string, size: number, target?: string }} Entry */
/** @typedef {{ pane: Pane, target: string, hostId: string, sid: string | null, status: string, container?: unknown }} Selection */
/** @typedef {{ path: string, entries: Entry[], notice: string, error: string, loading: boolean }} Listing */
/** @typedef {{ selection: Selection, path: string }} Location */

function blankListing() { return { path: '', entries: [], notice: '', error: '', loading: false }; }

/** @param {Selection | null} selection @param {Pane | null} pane */
function matchesPane(selection, pane) {
  return selection?.pane === pane && selection.target === pane.target && selection.hostId === pane.hostId &&
    selection.sid === pane.sid && selection.status === pane.status && selection.container === pane.container;
}

/**
 * @param {{
 *   call: typeof coreFor,
 *   features: typeof featuresOf,
 *   update: (listing: Listing) => void,
 *   schedule?: (callback: () => void, delay: number) => number,
 *   cancel?: (timer: number) => void,
 * }} options
 */
export function createDrawerFollow({
  call, features, update, schedule = (fn, delay) => setTimeout(fn, delay), cancel = (id) => clearTimeout(id),
}) {
  /** @type {Selection | null} */
  let selection = null;
  /** @type {Listing} */
  let listing = blankListing();
  let expanded = false;
  let following = true;
  let generation = 0;
  let locationVersion = 0;
  let timer;
  let home = '';
  let listedFrom = '';
  /** @type {{ generation: number, again: boolean, force: boolean } | null} */
  let followingRequest = null;

  const ready = () => expanded && selection?.status === 'open' && !!selection.sid && matchesPane(selection, selection.pane);

  function clearTimer() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  }

  function invalidate() {
    clearTimer();
    generation++;
    locationVersion++;
    followingRequest = null;
  }

  /** @param {Partial<Listing>} patch */
  function publish(patch) {
    if (patch.path !== undefined && patch.path !== listing.path) locationVersion++;
    listing = { ...listing, ...patch };
    update(listing);
  }

  /**
   * @param {{
   *   path?: string,
   *   checkCwd?: boolean,
   *   force?: boolean,
   * }} options
   */
  async function load({ path = '', checkCwd = false, force = false }) {
    if (!ready()) return;
    const at = selection;
    const currentGen = ++generation;
    const current = () => generation === currentGen && at === selection && ready();
    let notice = following ? listing.notice : '';
    publish({ notice, loading: true, error: '' });
    try {
      if (checkCwd) {
        const available = features(at.target);
        const oldCore = available && !available.includes('term.v4');
        if (!oldCore && !at.container) {
          const cwd = await call(at.target, 'term.cwd', { sid: at.sid }).catch(() => null);
          path = typeof cwd?.path === 'string' ? cwd.path : '';
        }
        if (!current()) return;
        notice = path ? '' : oldCore ? '请更新远程核心以跟随目录，当前显示主目录。'
          : at.container ? '无法跟随容器目录，当前显示主机的主目录。'
            : '无法获取终端目录，当前显示主目录。';
      }
      if (!path) {
        const resolved = home || await call(at.target, 'sftp.home', { hostId: at.hostId });
        if (!current()) return;
        home = resolved;
        path = resolved;
      }
      if (listing.path && (path === listing.path || path === listedFrom) && !force) {
        publish({ notice, loading: false });
        return;
      }
      const result = await call(at.target, 'sftp.list', { hostId: at.hostId, path });
      if (!current()) return;
      if (path !== listing.path || result.path !== listing.path) listedFrom = path;
      publish({ path: result.path, entries: result.entries, notice, loading: false });
    } catch (error) {
      if (current()) publish({ notice, loading: false, error: errMsg(error) });
    }
  }

  function follow(force = false) {
    if (!ready() || !following) return;
    if (followingRequest?.generation === generation) {
      followingRequest.again = true;
      followingRequest.force ||= force;
      return;
    }
    const request = { generation: generation + 1, again: false, force: false };
    followingRequest = request;
    void load({ checkCwd: true, force }).finally(() => {
      if (followingRequest !== request) return;
      followingRequest = null;
      if (request.again) follow(request.force);
    });
  }

  function openListing() {
    if (!ready()) return;
    if (following) follow();
    else if (!listing.path) void load({});
  }

  return {
    /** @param {Pane | null} pane */
    setPane(pane) {
      if ((!selection && !pane) || matchesPane(selection, pane)) return false;
      invalidate();
      selection = pane ? { pane, target: pane.target, hostId: pane.hostId, sid: pane.sid, status: pane.status, container: pane.container } : null;
      home = '';
      listedFrom = '';
      listing = blankListing();
      update(listing);
      openListing();
      return true;
    },
    /** @param {boolean} value */
    setExpanded(value) {
      if (expanded === value) return;
      invalidate();
      expanded = value;
      publish({ loading: false });
      openListing();
    },
    /** @param {boolean} value */
    setFollowing(value) {
      if (following === value) return;
      invalidate();
      following = value;
      publish({ loading: false, notice: '' });
      openListing();
    },
    /** @param {Pane} pane */
    entered(pane) {
      if (!ready() || !following || !matchesPane(selection, pane)) return;
      clearTimer();
      if (followingRequest && !followingRequest.force) followingRequest.again = false;
      timer = schedule(() => {
        timer = undefined;
        follow();
      }, DRAWER_FOLLOW_DELAY);
    },
    refresh() {
      if (!ready()) return;
      clearTimer();
      if (following) follow(true);
      else void load({ path: listing.path, force: true });
    },
    /** @param {string} path */
    browse(path) {
      if (!ready() || !path) return;
      invalidate();
      following = false;
      void load({ path });
    },
    /** @param {string} path */
    reload(path) {
      if (!ready() || !path || listing.path !== path || listing.loading) return;
      void load({ path, force: true });
    },
    selection: () => ready() ? selection : null,
    snapshot: () => listing,
    locationVersion: () => locationVersion,
    isFollowing: () => following,
  };
}

/** @param {{fit: () => void, cd: (pane: Pane, path: string) => void | Promise<void>, focus: (pane: Pane) => void, pasteImage?: typeof import('./terminal-image-paste.js').pasteClipboardImage}} options */
export function createTerminalDrawer({ fit, cd, focus, pasteImage }) {
  const deck = window.deck;
  const key = terminalDrawerKey(deck.platform);
  const toggleButton = btn('目录', { sm: true, icon: 'folder', title: `目录（${key}）`, onClick: toggle });
  setAttr(toggleButton, 'aria-controls', 'terminal-drawer');
  setAttr(toggleButton, 'aria-expanded', false);
  setAttr(toggleButton, 'aria-keyshortcuts', deck.platform === 'darwin' ? 'Meta+Shift+E' : 'Control+Shift+E');
  toggleButton.classList.add('term-drawer-toggle');

  const pathLabel = h('div.term-drawer-path.mono.ellipsis', '—');
  const status = h('div.term-drawer-status', { role: 'status' });
  const list = h('ul.term-drawer-list', { 'aria-label': '目录内容', tabindex: '-1' });
  const following = toggleBtn('跟随终端', true, (checked) => drawer.setFollowing(checked));
  const up = iconBtn('up', '返回上级（..）', () => {
    const here = location();
    if (here) drawer.browse(parent(here.path));
  }, 'sm');
  const refresh = iconBtn('refresh', '刷新', () => drawer.refresh(), 'sm');
  const pasteButton = pasteImage ? iconBtn('image', '粘贴图片', pasteAtListing, 'sm') : null;
  const open = iconBtn('window', '在文件窗口打开', () => {
    const here = location();
    if (here) openWindow(here, here.path);
  }, 'sm');
  const cdHere = iconBtn('terminal', '终端 cd 到此目录', () => {
    const here = location();
    if (here) sendCd(here, here.path);
  }, 'sm');
  for (const button of [up, refresh, pasteButton, open, cdHere]) if (button) setAttr(button, 'aria-label', button.title);
  const handle = h('div.term-drawer-handle', {
    role: 'separator', tabindex: '0', 'aria-label': '调整目录抽屉宽度', 'aria-controls': 'terminal-drawer',
    'aria-orientation': 'vertical', 'aria-valuemin': MIN_WIDTH, 'aria-valuemax': MAX_WIDTH, 'aria-valuenow': DEFAULT_WIDTH,
  });
  const el = h('aside#terminal-drawer.term-drawer.hidden', { 'aria-label': '终端目录' }, handle,
    h('div.term-drawer-head', pathLabel, h('div.term-drawer-actions', following, up, refresh, pasteButton, cdHere, open)),
    status, list);
  const drawer = createDrawerFollow({ call: coreFor, features: featuresOf, update: render });
  let expanded = false;
  let width = DEFAULT_WIDTH;
  let activePreview = null;
  /** @type {{ isCurrent: () => boolean } | null} */
  let imageRequest = null;
  /** @type {Location | null} */
  let renderedLocation = null;
  /** @type {Entry[]} */
  let renderedEntries = null;
  /** @type {{ id: number, origin: number, width: number } | null} */
  let resize = null;
  /** @type {Map<string, Location>} */
  const uploads = new Map();
  /** @type {WeakMap<HTMLLIElement, {entry: Entry, at: Location, label: HTMLElement, size: HTMLElement, image: HTMLElement, action: HTMLElement}>} */
  const rows = new WeakMap();

  function location() {
    const selection = drawer.selection();
    const { path } = drawer.snapshot();
    return selection && path ? { selection, path } : null;
  }

  /** @param {Location} at */
  function isCurrent(at) {
    return at.selection === drawer.selection() && at.path === drawer.snapshot().path;
  }

  const imageEnabled = () => !!pasteImage && S.local.cfg?.settings?.terminal?.imagePaste !== false;

  function pasteAtListing() {
    const at = location();
    if (!at || !pasteImage || !imageEnabled() || drawer.snapshot().loading || imageRequest?.isCurrent()) return;
    const version = drawer.locationVersion();
    const request = { isCurrent: () => imageRequest === request && !document.hidden && el.isConnected && imageEnabled()
      && version === drawer.locationVersion() && isCurrent(at) };
    imageRequest = request;
    void pasteImage(at.selection.pane, { directory: at.path, isCurrent: request.isCurrent,
      onUploaded: () => { if (request.isCurrent()) drawer.refresh(); } })
      .catch((error) => { if (request.isCurrent()) errToast(error); })
      .finally(() => { if (imageRequest === request) imageRequest = null; });
  }

  /** @param {Location} at @param {string} path */
  function canCd(at, path) {
    if (at.selection.container || !path.startsWith('/') || /^\/[A-Za-z]:(?:\/|$)/.test(path)) return false;
    if (/\p{Cc}/u.test(path)) return false;
    return path !== '/' || !drawer.snapshot().entries.some((entry) => isDir(entry) && /^[A-Za-z]:$/.test(entry.name));
  }

  /** @param {Location} at @param {string} path */
  function openWindow(at, path) {
    if (!isCurrent(at)) return;
    const { target, hostId } = at.selection;
    void deck.invoke('app:openFilesWindow', { target, hostId, path }).catch(errToast);
  }

  /** @param {Location} at @param {string} path */
  function sendCd(at, path) {
    if (!isCurrent(at) || !canCd(at, path)) return;
    const pane = at.selection.pane;
    void Promise.resolve(cd(pane, path)).then(() => {
      if (!isCurrent(at)) return;
      drawer.entered(pane);
      focus(pane);
    }).catch((error) => { if (isCurrent(at)) errToast(error); });
  }

  /** @param {Location} at @param {string} path */
  async function download(at, path) {
    if (!isCurrent(at)) return;
    const { target, hostId } = at.selection;
    const localDir = S.local.cfg?.settings?.downloadDir || S.info.downloads;
    const args = { hostId, paths: [path], localDir, ...(v4({ target }) ? { verify: !!S.local.cfg?.settings?.files?.verify } : {}) };
    try {
      if (target === 'local') await coreFor(target, 'sftp.download', args);
      else await deck.core('remote.relayDownload', { ...args, id: target });
      toast(`开始下载到 ${localDir}`, 'info', { label: '打开文件夹', onClick: () => deck.invoke('app:openPath', localDir) });
    } catch (error) { errToast(error); }
  }

  /** @param {Location} at @param {Entry} entry @param {boolean} [startEditing] */
  function preview(at, entry, startEditing = false) {
    if (!isCurrent(at) || document.querySelector('.modal-back')) return;
    const request = {};
    activePreview = request;
    const { target, hostId } = at.selection;
    void openRemotePreview({
      target, hostId, path: join(at.path, entry.name), entry, startEditing, strict: true,
      isCurrent: () => activePreview === request && isCurrent(at) && !document.querySelector('.modal-back'),
      onSaved: () => { if (isCurrent(at)) drawer.reload(at.path); },
    });
  }

  /** @param {HTMLLIElement} row @param {MouseEvent} event @param {boolean} [fromButton] */
  function rowMenu(row, event, fromButton = false) {
    const { entry, at, action } = rows.get(row);
    if (!isCurrent(at)) return;
    event.preventDefault();
    const path = join(at.path, entry.name);
    const dir = isDir(entry);
    const bounds = action.getBoundingClientRect();
    contextMenu(fromButton ? bounds.left : event.clientX, fromButton ? bounds.bottom + 4 : event.clientY, [
      { label: '下载', icon: 'download', onClick: () => download(at, path) },
      dir ? { label: '终端 cd 到此', icon: 'terminal', disabled: !canCd(at, path), onClick: () => sendCd(at, path) }
        : { label: '预览', icon: 'eye', disabled: !filePreviewKind(entry), onClick: () => preview(at, entry) },
      !dir ? { label: '原地快改', icon: 'edit', disabled: !canInlineEdit({ target: at.selection.target, entry }), onClick: () => preview(at, entry, true) } : null,
      { label: '复制路径', icon: 'copy', onClick: () => {
        if (isCurrent(at)) void deck.invoke('clip:write', path).then(() => toast('已复制', 'ok'), errToast);
      } },
      { label: dir ? '在文件窗口打开' : '在文件窗口打开所在目录', icon: 'window', onClick: () => openWindow(at, dir ? path : at.path) },
    ], fromButton ? action : undefined);
  }

  /** @param {string} name */
  function rowFor(name) {
    const image = h('span.term-drawer-file-icon', { 'aria-hidden': 'true' });
    const label = h('span.ellipsis');
    const size = h('span.term-drawer-size');
    const item = h('button.term-drawer-item', { type: 'button' }, image, label, size);
    const action = iconBtn('more', '文件操作', (event) => rowMenu(row, event, true), 'sm');
    setAttr(action, 'aria-haspopup', 'menu');
    setAttr(action, 'aria-expanded', false);
    setAttr(action, 'aria-label', `${name}的文件操作`);
    const row = /** @type {HTMLLIElement} */ (h('li.term-drawer-row', item, action));
    rows.set(row, { entry: null, at: null, label, size, image, action });
    item.addEventListener('click', (event) => {
      const { entry, at } = rows.get(row);
      if (!isCurrent(at)) return;
      if (isDir(entry) && event.detail < 2) drawer.browse(join(at.path, entry.name));
      else if (event.detail === 0) preview(at, entry);
    });
    item.addEventListener('dblclick', () => {
      const { entry, at } = rows.get(row);
      if (!isDir(entry)) preview(at, entry);
    });
    row.addEventListener('contextmenu', (event) => rowMenu(row, event));
    return row;
  }

  /** @param {Listing} listing */
  function render({ path, entries, notice, error, loading }) {
    const at = location();
    const selection = drawer.selection();
    const label = at ? path : '—';
    setText(pathLabel, label);
    setAttr(pathLabel, 'title', at ? path : null);
    up.disabled = !at || parent(path) === path;
    open.disabled = !at;
    cdHere.disabled = !at || !canCd(at, path);
    refresh.disabled = !selection;
    if (pasteButton) pasteButton.disabled = !at || loading || !imageEnabled();
    setAttr(following, 'aria-pressed', drawer.isFollowing());
    const message = error || notice || (!selection ? '当前没有已连接的终端。' : loading ? '正在读取目录…' : !entries.length ? '目录为空。' : '');
    setText(status, message);
    toggleClass(status, 'hidden', !message);
    toggleClass(status, 'term-drawer-error', !!error);
    setAttr(list, 'aria-busy', loading);
    if (renderedEntries === entries && renderedLocation?.selection === at?.selection && renderedLocation?.path === at?.path) return;
    renderedEntries = entries;
    renderedLocation = at;
    const focused = document.activeElement;
    const hadFocus = list.contains(focused);
    const sorted = at ? entries.slice().sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.name.localeCompare(b.name)) : [];
    reconcile(list, sorted, {
      key: (entry) => `${path}\0${entry.name}`,
      create: (entry) => { const row = rowFor(entry.name); paintRow(row, entry, at); return row; },
      update: (row, entry) => paintRow(row, entry, at),
    });
    if (hadFocus && !focused.isConnected) list.focus({ preventScroll: true });
  }

  /** @param {HTMLLIElement} row @param {Entry} entry @param {Location} at */
  function paintRow(row, entry, at) {
    const model = rows.get(row);
    const { icon: symbol, cls } = fileIconSpec(entry);
    if (model.image.dataset.symbol !== symbol) {
      model.image.dataset.symbol = symbol;
      model.image.className = `term-drawer-file-icon ${cls}`;
      model.image.replaceChildren(icon(symbol));
    }
    model.at = at;
    model.entry = entry;
    setText(model.label, entry.name);
    setAttr(model.label, 'title', entry.name);
    setText(model.size, isDir(entry) ? '' : bytes(entry.size));
  }

  /** @param {Location} at @param {string[]} paths */
  async function upload(at, paths) {
    if (!paths.length || !isCurrent(at)) return;
    const { target, hostId } = at.selection;
    const args = { hostId, paths, remoteDir: at.path, ...(v4({ target }) ? { verify: !!S.local.cfg?.settings?.files?.verify } : {}) };
    try {
      const job = target === 'local' ? await coreFor(target, 'sftp.upload', args)
        : await deck.core('remote.relayUpload', { ...args, id: target });
      if (!isCurrent(at)) return;
      const status = stateOf('local')?.jobs?.find((item) => item.id === job.id)?.status;
      if (status === 'done') drawer.reload(at.path);
      else if (!status || status === 'running') uploads.set(job.id, at);
      toast(`正在上传到 ${at.path}`, 'info');
    } catch (error) { if (isCurrent(at)) errToast(error); }
  }

  const unsubscribe = subscribe((kind, data) => {
    if (kind === 'target') imageRequest = null;
    if ((kind === 'cfg' || kind === 'local-cfg') && pasteButton) pasteButton.disabled = !location() || drawer.snapshot().loading || !imageEnabled();
    if (kind !== 'transfer.done' || data.relay || (data.target && data.target !== 'local')) return;
    const at = uploads.get(data.id);
    uploads.delete(data.id);
    if (at && data.status === 'done' && isCurrent(at)) drawer.reload(at.path);
  });

  el.addEventListener('paste', (event) => {
    if (!imageEnabled() || event.clipboardData?.getData('text/plain')) return;
    event.preventDefault();
    pasteAtListing();
  });
  el.addEventListener('keydown', (event) => {
    const modifier = deck.platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const paste = event.key.toLowerCase() === 'v' || event.code === 'KeyV';
    if (!imageEnabled() || !paste || !modifier || event.altKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) pasteAtListing();
  });

  const dropzone = bindDropzone(el, el, {
    describe(event) {
      const here = location();
      return here && event.dataTransfer?.types.includes('Files') ? uploadHint(here.path) : null;
    },
    drop(event) {
      const here = location();
      if (here) void upload(here, Array.from(event.dataTransfer.files, (file) => deck.pathForFile(file)).filter(Boolean));
    },
  });

  /** @param {number} value */
  function setWidth(value) {
    const next = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, value));
    if (next === width) return false;
    width = next;
    el.style.setProperty('--drawer-width', `${width}px`);
    setAttr(handle, 'aria-valuenow', width);
    return true;
  }

  /** @param {boolean} [refit] */
  function finishResize(refit = true) {
    if (!resize) return;
    const { id } = resize;
    resize = null;
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    toggleClass(el, 'term-drawer-resizing', false);
    if (refit) fit();
  }

  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || resize) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    resize = { id: event.pointerId, origin: event.clientX, width };
    handle.setPointerCapture(event.pointerId);
    toggleClass(el, 'term-drawer-resizing', true);
  });
  handle.addEventListener('pointermove', (event) => {
    if (resize?.id === event.pointerId) setWidth(resize.width + resize.origin - event.clientX);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    handle.addEventListener(type, (event) => { if (resize?.id === event.pointerId) finishResize(); });
  }
  handle.addEventListener('keydown', (event) => {
    const next = { ArrowLeft: width + 10, ArrowRight: width - 10, Home: MIN_WIDTH, End: MAX_WIDTH }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (setWidth(next)) fit();
  });

  function toggle() {
    const restoreFocus = expanded && el.contains(document.activeElement);
    expanded = !expanded;
    toggleClass(el, 'hidden', !expanded);
    setAttr(toggleButton, 'aria-expanded', expanded);
    if (!expanded) {
      finishResize(false);
      dropzone.reset();
      uploads.clear();
      activePreview = null;
      if (restoreFocus) toggleButton.focus({ preventScroll: true });
    }
    drawer.setExpanded(expanded);
    fit();
  }

  render(drawer.snapshot());
  return {
    el, toggleButton, toggle,
    /** @param {Pane | null} pane */
    setPane(pane) {
      if (drawer.setPane(pane)) {
        dropzone.reset();
        uploads.clear();
        activePreview = null;
      }
      if (!pane) finishResize(false);
    },
    entered: drawer.entered,
    dispose() {
      finishResize(false);
      drawer.setExpanded(false);
      drawer.setPane(null);
      unsubscribe();
      uploads.clear();
      dropzone.dispose();
    },
  };
}
