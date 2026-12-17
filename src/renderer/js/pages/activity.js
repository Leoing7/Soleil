import { h, icon, clear, btn, iconBtn, input, select, seg, confirmBox, toast, errMsg, errToast, bytes, contextMenu, copyText, reconcile, setAttr, setText, toggleClass, pager } from '../ui.js';
import { S, subscribe, coreFor, cfgOf, hostLabel, isRemote, targetName } from '../store.js';
import { activeTerminal, sendText } from './terminal.js';
import { detectDangerousCommand } from './terminal-guard.js';

// Operation log of the machine on screen: commands typed or run, transfers, file changes.
const KINDS = { cmd: '指令', transfer: '传输', file: '文件操作' };
const SOURCE = { mcp: '智能体', exec: '执行命令', startup: '登录指令', snippet: '笔记本', autofill: '自动输入密码', docker: '容器' };
const OPS = { mkdir: '新建文件夹', rename: '重命名', delete: '删除', remove: '删除', edit: '原地快改', archive: '压缩打包', symlink: '创建软链接' };
const f = { kind: '', hostId: '', q: '' };
let root = null;
let listEl = null;
let messageEl = null;
let exportBtn = null;
let exporting = false;
let entries = null;
let entriesTarget = null;
let error = null;
let timer = null;
let loadSeq = 0;

const p2 = (x) => String(x).padStart(2, '0');
function when(t) {
  const d = new Date(t);
  const now = new Date();
  const time = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  return d.toDateString() === now.toDateString() ? time : `${d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}-`}${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${time}`;
}

// Only the latest request counts: an older answer (another filter, the machine shown before) may
// arrive after it.
async function load() {
  clearTimeout(timer);
  timer = null;
  const my = ++loadSeq;
  const target = S.target;
  try {
    const list = await coreFor(target, 'activity.list', { limit: 1000, kind: f.kind || undefined, hostId: f.hostId || undefined, q: f.q.trim() || undefined });
    if (my !== loadSeq || S.target !== target) return;
    if (!Array.isArray(list)) throw new Error('后台返回的操作记录格式有误');
    entries = list;
    entriesTarget = target;
    error = null;
  } catch (err) {
    if (my !== loadSeq || S.target !== target) return;
    entries = null;
    error = /未知方法/.test(errMsg(err)) ? targetName(target) + ' 上的后台版本较旧，不支持操作记录，请先更新' : errMsg(err);
  }
  renderList();
}

function resetResults() {
  clearTimeout(timer);
  timer = null;
  ++loadSeq;
  entries = null;
  entriesTarget = null;
  error = null;
}

const paging = pager({ onChange: () => { renderList(); listEl?.scrollIntoView?.({ block: 'start' }); } });

function changeFilter(delay = 0) {
  paging.reset();
  resetResults();
  renderList();
  if (delay) timer = setTimeout(load, delay);
  else load();
}

const canExport = () => !exporting && entries !== null && entriesTarget === S.target && S.page === 'activity';
function syncExportButton() {
  if (exportBtn) exportBtn.disabled = !canExport();
}

async function exportEntries(format) {
  if (!canExport()) return;
  const rows = entries;
  exporting = true;
  syncExportButton();
  try {
    const result = await window.deck.invoke('activity:export', { format, entries: rows });
    if (result) toast('已导出 ' + result.count + ' 条记录', 'ok', {
      label: '在文件夹中显示', onClick: () => window.deck.invoke('app:showItem', result.path).catch(errToast),
    });
  } catch (err) { errToast(err); }
  finally { exporting = false; syncExportButton(); }
}

async function sendCommand(text) {
  const terminal = activeTerminal();
  if (!terminal) { toast('请先打开终端', 'error'); return; }
  const host = cfgOf(terminal.target)?.hosts?.find((item) => item.id === terminal.hostId);
  const productionGuard = host?.env === 'prod' && S.local.cfg?.settings?.terminal?.prodGuard !== false;
  if (!productionGuard) {
    const risk = detectDangerousCommand(text);
    if (risk) {
      const destination = (terminal.target === 'local' ? '' : targetName(terminal.target) + ' ▸ ') + terminal.name;
      const accepted = await confirmBox({
        title: '发送高危指令',
        message: h('div.form', h('p', '目标终端：' + destination), h('p', '风险：' + risk.risk), h('pre.code.term-danger-match', risk.match.slice(0, 200))),
        okText: '继续发送', danger: true,
      });
      if (!accepted) return;
      const active = activeTerminal();
      if (active?.target !== terminal.target || active.sid !== terminal.sid || active.hostId !== terminal.hostId) {
        toast('活跃终端已切换，请重新发送', 'error');
        return;
      }
    }
  }
  if (await sendText(terminal, text)) toast('已发送到 ' + terminal.name, 'ok');
}

function commandActions(e, target) {
  const action = (symbol, label, run) => {
    const button = iconBtn(symbol, label, () => run(button), 'sm');
    setAttr(button, 'aria-label', label);
    return button;
  };
  return h('div.log-actions', { role: 'group', 'aria-label': '指令操作' },
    action('copy', '复制指令', (button) => copyText(e.text, button)),
    action('send', '发送到活跃终端', () => sendCommand(e.text).catch(errToast)),
    action('book', '存为笔记本指令', () => import('./notebook.js')
      .then(({ openCommandDraft }) => openCommandDraft({ text: e.text, target, hostId: e.hostId })).catch(errToast)));
}

function row(e, target) {
  let ic; let main; const tags = [];
  if (e.kind === 'cmd') {
    ic = 'terminal';
    main = h('span.mono.log-cmd', e.text);
    if (e.approx) tags.push(h('span.badge', { title: '用了 Tab 补全或历史记录，按屏幕内容还原，可能不准确' }, '≈'));
  } else if (e.kind === 'transfer') {
    ic = e.direction === 'upload' ? 'upload' : 'download';
    const names = e.names || [];
    main = h('span', `${e.direction === 'upload' ? '上传' : '下载'} `, h('b', names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 项` : '')));
    if (e.files > 1 || (e.files && names.length > 1)) tags.push(h('span.badge', `${e.files} 个文件`));
    if (e.bytes) tags.push(h('span.badge', bytes(e.bytes)));
    if (e.via) tags.push(h('span.badge', `经 ${e.via}`));
    if (e.status && e.status !== 'done') tags.push(h(`span.badge${e.status === 'error' ? '.red' : ''}`, { title: e.error || '' }, e.status === 'cancelled' ? '已取消' : '失败'));
  } else {
    ic = e.op === 'delete' || e.op === 'remove' ? 'trash' : e.op === 'rename' ? 'edit' : 'folderPlus';
    const paths = e.paths || [];
    main = h('span', `${OPS[e.op] || e.op} `, h('span.mono', e.op === 'rename' ? `${paths[0]} → ${paths[1]}` : paths.slice(0, 3).join('  ') + (paths.length > 3 ? ` 等 ${paths.length} 项` : '')));
  }
  if (e.source && SOURCE[e.source]) tags.push(h(`span.badge${e.source === 'mcp' ? '.accent' : ''}`, { title: e.client || '' }, e.source === 'mcp' && e.client ? `智能体 · ${e.client}` : SOURCE[e.source]));
  return h('div.log-row',
    h('span.log-time', when(e.t)),
    h('span.log-icon', icon(ic)),
    h('span.log-host.ellipsis', { title: e.host || '' }, e.host || '—'),
    h('div.log-main', main, ...tags),
    e.kind === 'cmd' && e.text ? commandActions(e, target) : null);
}

function renderList() {
  if (!listEl) return;
  syncExportButton();
  const rows = entriesTarget === S.target ? entries : null;
  const off = S.cfg?.settings?.activity?.enabled === false;
  const empty = off ? '记录已关闭（设置 → 操作记录）' : (f.kind || f.hostId || f.q ? '无匹配记录' : '暂无记录');
  setText(messageEl, error || (rows === null ? '正在读取操作记录…' : empty));
  toggleClass(messageEl, 'hidden', !!rows?.length);
  const seen = new Map();
  const items = (rows || []).map((entry) => {
    const signature = JSON.stringify(entry);
    const occurrence = (seen.get(signature) || 0) + 1;
    seen.set(signature, occurrence);
    return { key: entriesTarget + '|' + occurrence + '|' + signature, entry };
  });
  reconcile(listEl, paging.slice(items), { key: (item) => item.key, create: ({ entry }) => row(entry, entriesTarget), update: () => {} });
}

function render() {
  if (!root) return;
  clear(root);
  const q = input({ value: f.q, placeholder: '搜索指令、文件名' });
  q.addEventListener('input', () => { f.q = q.value; changeFilter(250); });
  const hostSel = select([{ value: '', label: '全部主机' }, ...(S.cfg?.hosts || []).map((x) => ({ value: x.id, label: hostLabel(x) }))], f.hostId);
  hostSel.addEventListener('change', () => { f.hostId = hostSel.value; changeFilter(); });
  listEl = h('div.log-records');
  messageEl = h('div.files-msg');
  const menu = btn('导出…', { icon: 'exportFile', onClick: () => {
    if (!canExport()) return;
    const rect = menu.getBoundingClientRect();
    contextMenu(rect.left, rect.bottom + 4, [
      { label: '导出为 CSV', onClick: () => exportEntries('csv') },
      { label: '导出为 JSON', onClick: () => exportEntries('json') },
    ], menu);
  } });
  setAttr(menu, 'aria-haspopup', 'menu');
  setAttr(menu, 'aria-expanded', false);
  exportBtn = menu;
  root.append(h('div.page-head',
    h('div', h('h1.page-title', '操作记录'), h('div.page-sub', isRemote()
      ? targetName()
      : '终端指令、文件传输与文件操作')),
    h('div.page-actions', menu,
      btn('清空', { icon: 'trash', onClick: async () => {
        const target = S.target;
        const where = target === 'local' ? '' : ' ' + targetName(target) + ' 上的';
        if (!(await confirmBox({ title: '清空操作记录', message: '删除' + where + '全部操作记录？此操作不可撤销。', okText: '清空', danger: true }))) return;
        try {
          await coreFor(target, 'activity.clear');
          if (S.page === 'activity' && S.target === target) changeFilter();
        } catch (err) { errToast(err); }
      } }))));
  root.append(h('div.row.nb-filter',
    h('div.nb-search', icon('search'), q),
    seg([{ value: '', label: '全部' }, ...Object.entries(KINDS).map(([value, label]) => ({ value, label }))], f.kind, (v) => { f.kind = v; changeFilter(); }),
    hostSel));
  root.append(h('div.log-list.card', messageEl, listEl), paging.bar);
  renderList();
}

export default {
  id: 'activity',
  title: '记录',
  icon: 'history',
  mount(el) {
    const scroll = h('div.page-scroll');
    root = h('div.page-inner');
    scroll.append(root);
    el.append(scroll);
    subscribe((kind, data) => {
      if (kind === 'target') {
        f.hostId = '';
        resetResults();
        if (S.page === 'activity') { render(); load(); }
      }
      if (kind === 'activity' && S.page === 'activity' && (data?.target || 'local') === S.target && timer === null) timer = setTimeout(load, 300);
    });
  },
  show() { render(); load(); },
  hide() { resetResults(); },
};
