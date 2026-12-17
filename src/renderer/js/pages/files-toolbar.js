// @ts-check
import { h, icon, clear, btn, iconBtn, contextMenu, menuButton, confirmBox, toast, errToast, setAttr, setText, toggleClass } from '../ui.js';
import { hostById, hostLabel, isRemote, featuresOf } from '../store.js';
import { bookmarks, recent, isBookmarked, setBookmark } from '../places.js';
import { parent, v4, LINK_CHMOD_UNSUPPORTED } from './files-path.js';

import { openInCode } from './host-ssh-export.js';
import { openDisks } from './files-disks.js';

const deck = window.deck;

function pathBar({ activeTab, load }) {
  const segments = h('div.file-path-segments');
  const edit = h('input.hidden', { spellcheck: 'false', 'aria-label': '路径' });
  const track = h('div.file-path', segments, edit);
  let parts = [];
  let collapsed = false;
  let fullWidth = 0;

  function segment(label, path) {
    return h('button.file-path-segment', { type: 'button', title: path, onclick: () => load(path) }, label);
  }

  function paint() {
    clear(segments);
    if (!activeTab().hostId) { segments.append(h('span.faint', '请选择主机')); return; }
    segments.append(segment('/', '/'));
    if (collapsed) {
      const extra = parts.slice(0, -2);
      const ellipsis = h('button.file-path-more', {
        title: '展开路径', type: 'button', 'aria-haspopup': 'menu', onclick: () => {
          const rect = ellipsis.getBoundingClientRect();
          contextMenu(rect.left, rect.bottom + 4, extra.map(({ label, path }) => ({
            label, icon: 'folder', onClick: () => load(path),
          })), ellipsis);
        },
      }, '…');
      segments.append(ellipsis);
    }
    const shown = collapsed ? parts.slice(-2) : parts;
    for (const [i, { label, path }] of shown.entries()) {
      if (i || collapsed) segments.append(h('span.slash', '/'));
      segments.append(segment(label, path));
    }
  }

  function fit() {
    if (!segments.clientWidth || !activeTab() || parts.length < 3) return;
    if (!fullWidth) fullWidth = Array.from(segments.children).reduce((width, node) => width + Math.max(node.scrollWidth, node.getBoundingClientRect().width), 0);
    const next = fullWidth > segments.clientWidth + 1;
    if (next !== collapsed) { collapsed = next; paint(); }
  }

  function startEdit() {
    if (!activeTab().hostId) return;
    edit.value = activeTab().path;
    toggleClass(segments, 'hidden', true);
    toggleClass(edit, 'hidden', false);
    edit.focus();
    edit.select();
  }

  function stopEdit() {
    toggleClass(segments, 'hidden', false);
    toggleClass(edit, 'hidden', true);
    fit();
  }

  edit.addEventListener('blur', stopEdit);
  edit.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && edit.value.trim()) { load(edit.value.trim()); editBtn.focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); editBtn.focus(); }
  });
  const editBtn = iconBtn('edit', '输入路径', startEdit, 'path-edit');
  const resize = new ResizeObserver(fit);
  resize.observe(segments);
  track.addEventListener('click', (e) => { if (e.target === track || e.target === segments) startEdit(); });

  function render() {
    const tab = activeTab();
    let path = '';
    parts = tab.path.split('/').filter(Boolean).map((label) => ({ label, path: (path += `/${label}`) }));
    editBtn.disabled = !tab.hostId;
    collapsed = false;
    fullWidth = 0;
    paint();
    stopEdit();
  }

  return { track, editBtn, render };
}

export function fileToolbar({ host, hidden, calc, activeTab, actions, load, selected, newWindow, onRoot, onFilter, closeFilter }) {
  const path = pathBar({ activeTab, load });
  const hosted = (fn) => () => { if (activeTab().hostId) fn(); };
  const up = iconBtn('up', '上一级', hosted(() => load(parent(activeTab().path))));
  const refresh = iconBtn('refresh', '刷新', hosted(() => load(undefined, activeTab(), { fresh: true })));
  const star = iconBtn('star', '收藏此文件夹', toggleStar, 'star-btn');
  const root = btn('root', { icon: 'shield', title: '正以 root 身份管理（点击退出）', onClick: toggleRoot });
  root.classList.add('root-btn', 'hidden');
  const upload = btn('上传', { icon: 'upload', title: '上传' });
  const download = btn('下载', {
    icon: 'download', title: '下载',
    onClick: hosted(() => (activeTab().sel.size ? actions.download(selected(), false) : toast('请先选择文件', 'error'))),
  });
  const more = menuButton(moreItems);
  const bar = h('div.files-bar',
    host, up, refresh, h('div.crumbs', path.track, path.editBtn, star), root, upload, download, more);

  const filterInput = h('input', {
    type: 'text', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
    'aria-label': '过滤当前目录', placeholder: '过滤当前目录，支持 * 通配，Esc 关闭',
  });
  const filterCount = h('span.file-filter-count', { role: 'status', 'aria-label': '匹配项 / 当前目录项数' });
  const filter = h('div.files-filter.hidden', icon('search'), filterInput, filterCount, iconBtn('x', '关闭过滤', closeFilter));
  filterInput.addEventListener('input', () => onFilter(filterInput.value));

  function renderFilter() {
    const tab = activeTab();
    if (filterInput.value !== tab.filter) filterInput.value = tab.filter;
    toggleClass(filter, 'hidden', !tab.filterOpen);
  }

  function updateFilterCount(matches, total) {
    setText(filterCount, `${matches} / ${total}`);
  }

  const selectionCount = h('span.files-sel-count', { role: 'status' });
  const permissions = btn('改权限', { sm: true, icon: 'lock', onClick: () => actions.chmod(selected()) });
  const permissionControl = h('span', permissions);
  const selection = h('div.files-sel-bar.hidden', { role: 'group', 'aria-label': '选中文件操作' },
    selectionCount,
    btn('下载', { sm: true, icon: 'download', onClick: () => actions.download(selected(), false) }),
    btn('复制路径', { sm: true, icon: 'copy', onClick: () => actions.copyPaths(selected()) }),
    permissionControl,
    btn('删除', { sm: true, icon: 'trash', kind: 'danger', onClick: () => actions.remove(selected()) }));

  function updateSelection(count, hasChmodTarget) {
    toggleClass(selection, 'hidden', !count);
    if (count) setText(selectionCount, `已选 ${count} 项`);
    const supported = v4(activeTab());
    permissions.disabled = !supported || !hasChmodTarget;
    setAttr(permissionControl, 'title', count && !hasChmodTarget ? LINK_CHMOD_UNSUPPORTED
      : !supported ? '该机器上的后台版本较旧，不支持修改权限' : null);
  }

  upload.addEventListener('click', () => {
    if (!activeTab().hostId) return;
    const rect = upload.getBoundingClientRect();
    const at = actions.here();
    contextMenu(rect.left, rect.bottom + 4, [
      { label: '上传文件…', icon: 'file', onClick: async () => actions.upload(await deck.invoke('dlg:openFiles', { title: '上传文件' }), at) },
      { label: '上传文件夹…', icon: 'folder', onClick: async () => actions.upload(await deck.invoke('dlg:openFiles', { title: '上传文件夹', dirs: true }), at) },
      v4(at.tab) ? { label: '打包上传文件夹…', icon: 'layers', onClick: async () => actions.upload(await deck.invoke('dlg:openFiles', { title: '打包上传文件夹', dirs: true }), at, { pack: true }) } : null,
    ], upload);
  });

  /** @returns {import('../ui.js').MenuItems} */
  function moreItems() {
    const at = actions.here();
    const has = !!at.hostId;
    return [
      has && at.target === 'local' && at.dir ? { label: '用 VS Code 打开此目录', icon: 'terminal', onClick: () => openInCode(at.hostId, at.dir) } : null,
      { label: '收藏与最近访问', icon: 'history', disabled: !has, onClick: () => placesMenu(at) },
      { label: '磁盘…', icon: 'hardDrive', disabled: !has || !(at.target === 'local' || featuresOf(at.target)?.includes('disks')),
        onClick: () => openDisks({ at, load: (p) => load(p, at.tab) }) },
      { label: '新建文件夹', icon: 'folderPlus', disabled: !has, onClick: () => actions.mkdir(at) },
      has ? { label: actions.canSymlink(at) ? '创建软链接…' : '创建软链接…（需更新后台）',
        icon: 'symlink', disabled: !actions.canSymlink(at) || !at.dir, onClick: () => actions.symlink(at) } : null,
      { label: '新窗口', icon: 'window', onClick: () => newWindow() },
      isRemote() ? null : { label: '文件夹同步…', icon: 'sync', disabled: !has, onClick: () => actions.syncDialog(at) },
      '-',
      { label: '以 root 身份管理', icon: 'shield', disabled: !has, checked: at.sudo, onClick: toggleRoot },
      { label: '显示隐藏文件', disabled: !has, checked: at.tab.showHidden, onClick: () => hidden.click() },
      { label: '计算文件夹大小', disabled: !has, checked: at.tab.calc, onClick: () => calc.click() },
    ];
  }

  function placesMenu(at) {
    const rect = more.getBoundingClientRect();
    const marks = bookmarks(at.target, at.hostId);
    const rec = recent(at.target, at.hostId).filter((p) => !marks.includes(p) && p !== at.dir).slice(0, 10);
    const items = marks.map((p) => ({ label: p, icon: 'starFill', onClick: () => load(p, at.tab) }));
    if (marks.length && rec.length) items.push('-');
    for (const p of rec) items.push({ label: p, icon: 'history', onClick: () => load(p, at.tab) });
    if (!items.length) items.push({ label: '暂无收藏或最近访问的文件夹', disabled: true, onClick: () => {} });
    contextMenu(rect.left, rect.bottom + 4, items, more);
  }

  let showingStar = false;
  function update() {
    const tab = activeTab();
    const enabled = !!tab.hostId;
    setAttr(host, 'title', enabled ? hostLabel(hostById(tab.hostId)) : null);
    const saved = enabled && !!tab.path && isBookmarked(tab.target, tab.hostId, tab.path);
    if (saved !== showingStar) star.replaceChildren(icon(saved ? 'starFill' : 'star'));
    showingStar = saved;
    star.disabled = !enabled || !tab.path;
    const label = saved ? '取消收藏此文件夹' : '收藏此文件夹';
    setAttr(star, 'title', label);
    setAttr(star, 'aria-label', label);
    setAttr(star, 'aria-pressed', saved);
    toggleClass(star, 'on', saved);
    toggleClass(root, 'hidden', !tab.sudo);
    up.disabled = refresh.disabled = upload.disabled = download.disabled = !enabled;
    renderFilter();
  }

  async function toggleStar() {
    const { target, hostId, path: dir } = activeTab();
    if (!hostId || !dir) return;
    const on = !isBookmarked(target, hostId, dir);
    try { await setBookmark(target, hostId, dir, on); toast(on ? '已收藏' : '已取消收藏', 'ok'); } catch (err) { errToast(err); }
  }

  async function toggleRoot() {
    const tab = activeTab();
    const hostId = tab.hostId;
    if (!hostId) return;
    if (!v4(tab)) { toast('该机器上的后台版本较旧，不支持此功能，请先更新', 'error'); return; }
    if (!tab.sudo) {
      const ok = await confirmBox({
        title: '以 root 身份管理文件',
        message: h('div', h('p', `通过 sudo 以 root 身份浏览和修改 ${hostLabel(hostById(hostId))} 上的文件。`), h('p.muted', '需要 sudo 密码时使用已保存的密码，否则会询问。之后每次写入、删除、修改权限前都会再确认。仅支持 Linux / macOS 主机。')),
        okText: '进入 root 模式', danger: true,
      });
      if (!ok || tab.hostId !== hostId) return;
    }
    tab.sudo = !tab.sudo;
    onRoot(tab);
  }

  return { bar, filter, filterInput, selection, renderPath: path.render, renderFilter, updateFilterCount, updateSelection, update };
}
