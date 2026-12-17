import { h, icon, btn, iconBtn, field, input, select, seg, modal, confirmBox, toast, errToast, copyText, flashCopied, reconcile, toggleClass, pager } from '../ui.js';
import { S, subscribe, hostLabel, cfgOf, targetName, remoteDefs } from '../store.js';
import { nbItems, nbLoad } from '../notebook-data.js';
import { activeTerminal, sendText } from './terminal.js';
import { askParams, paramsOf } from '../params.js';
import { renderMarkdown } from '../markdown-lite.js';

// Notebook: commands (typed into a terminal with one click), passwords (sealed, masked) and notes,
// grouped by host.
const deck = window.deck;
const KINDS = { cmd: '指令', secret: '密码', note: '笔记' };
const KIND_ICON = { cmd: 'command', secret: 'lock', note: 'note' };
const f = { q: '', kind: 'all', host: '' };
const revealed = new Map(); // id -> plain password while shown
let revealRevision = 0;
let refresh = null;

const groupKey = (x) => (x.machine ? `${x.machine}|${x.hostId}` : '');

function hostName(machine, hostId) {
  const hst = (cfgOf(machine)?.hosts || []).find((x) => x.id === hostId);
  const name = hst ? hostLabel(hst) : '未知主机';
  return machine === 'local' ? name : `${targetName(machine)} ▸ ${name}`;
}

// every host this window knows: this computer's, and those of remote machines already opened
function hostChoices() {
  const out = [{ value: '', label: '通用（不限主机）' }];
  for (const x of S.local.cfg?.hosts || []) out.push({ value: `local|${x.id}`, label: hostLabel(x) });
  for (const d of remoteDefs()) for (const x of cfgOf(d.id)?.hosts || []) out.push({ value: `${d.id}|${x.id}`, label: `${d.name} ▸ ${hostLabel(x)}` });
  return out;
}

export function openCommandDraft({ text = '', target, hostId }) {
  edit(null, 'cmd', target && hostId ? `${target}|${hostId}` : '', text);
}

function edit(existing, kind = 'cmd', preset = '', draft = '') {
  const x = existing || { kind, machine: '', hostId: '', text: draft };
  let k = x.kind;
  const title = input({ value: x.title || '', placeholder: '标题' });
  const text = h('textarea.input.mono', { rows: 5, placeholder: '一行一条，多行依次发送', spellcheck: 'false' }, x.kind === 'cmd' ? x.text || '' : '');
  const note = h('textarea.input', { rows: 8, placeholder: '内容' }, x.kind === 'note' ? x.text || '' : '');
  const user = input({ value: x.user || '', placeholder: '可选', mono: true });
  const pw = input({ type: 'password', placeholder: x.hasSecret ? '已保存（留空不修改）' : '' });
  const remark = h('textarea.input', { rows: 2, placeholder: '可选' }, x.kind === 'secret' ? x.text || '' : '');
  const choices = hostChoices();
  const cur = x.machine ? `${x.machine}|${x.hostId}` : preset;
  if (cur && !choices.some((o) => o.value === cur)) {
    const [machine, hostId] = cur.split('|');
    choices.push({ value: cur, label: hostName(machine, hostId) });
  }
  const host = select(choices, cur);
  const titleHint = h('div.hint', k === 'cmd' ? '留空则显示指令本身' : '');
  titleHint.classList.toggle('hidden', k !== 'cmd');
  const titleField = h('div.field', h('label', '标题'), title, titleHint);
  const boxes = {
    cmd: h('div.form', field('指令', text, '可写 {{名称}}、{{名称=默认值}} 或 {{名称|选项1,选项2=选项2}}')),
    secret: h('div.form', h('div.grid2', field('用户名', user), field('密码', pw, '加密保存于本机，仅显示、复制或输入时解密')), field('备注', remark)),
    note: h('div.form', field('内容', note)),
  };
  const panel = h('div', boxes[k]);
  const kinds = existing ? null : seg(Object.entries(KINDS).map(([value, label]) => ({ value, label, icon: KIND_ICON[value] })), k, (v) => {
    k = v;
    titleHint.textContent = k === 'cmd' ? '留空则显示指令本身' : '';
    titleHint.classList.toggle('hidden', k !== 'cmd');
    panel.replaceChildren(boxes[k]);
  });
  const body = h('div.form', kinds ? field('类型', kinds) : null, titleField, panel, field('所属主机', host));
  modal({
    title: existing ? `编辑${KINDS[x.kind]}` : '新建',
    size: 'wide',
    dismissable: false,
    body,
    actions: [
      { label: '取消' },
      {
        label: '保存', kind: 'primary',
        onClick: async () => {
          const [machine, hostId] = host.value ? host.value.split('|') : ['', ''];
          const item = {
            id: existing && existing.id, kind: k, title: title.value, machine, hostId,
            text: k === 'cmd' ? text.value : k === 'note' ? note.value : remark.value, user: user.value,
          };
          await deck.invoke('nb:save', item, k === 'secret' && pw.value ? pw.value : undefined);
          if (existing) revealed.delete(existing.id);
          return true;
        },
      },
    ],
  });
}

async function send(x) {
  const t = activeTerminal();
  if (!t) { toast('请先打开终端', 'error'); return; }
  try {
    let note = '';
    if (x.kind === 'secret') {
      const r = await deck.invoke('nb:typeSecret', x.id, t.target, t.sid, true);
      if (!r || !r.enter) note = '（不在密码提示处，未回车）';
    } else {
      const text = await askParams(x.text, { id: x.id, title: x.title || '填写参数' });
      if (text === null) return;
      if (!(await sendText(t, text))) return;
    }
    toast(`已发送到 ${t.name}${note}`, 'ok');
  } catch (err) { errToast(err); }
}

function clearRevealed() {
  revealRevision++;
  const showedSecret = revealed.size > 0;
  revealed.clear();
  return showedSecret;
}

async function toggleReveal(x) {
  if (revealed.has(x.id)) revealed.delete(x.id);
  else {
    const revision = revealRevision;
    try {
      const value = await deck.invoke('nb:reveal', x.id);
      if (revision !== revealRevision) return;
      revealed.set(x.id, value);
    } catch (err) { errToast(err); return; }
  }
  refresh?.();
}

async function remove(x) {
  if (await confirmBox({ title: '删除', message: `删除「${x.title || x.text.split('\n')[0]}」？`, okText: '删除', danger: true })) {
    deck.invoke('nb:delete', x.id).catch(errToast);
  }
}

function notePreview(text) {
  const detail = h('div.nb-note');
  let raw = false;
  const show = () => {
    if (raw) detail.textContent = text;
    else detail.replaceChildren(renderMarkdown(text, {
      copy: copyText, open: (url) => deck.invoke('app:openExternal', url).catch(errToast),
    }));
  };
  const toggle = btn('原文', { sm: true, onClick: () => {
    raw = !raw;
    toggle.textContent = raw ? '渲染' : '原文';
    show();
  } });
  show();
  return { detail, toggle };
}

function itemRow(x) {
  const term = activeTerminal();
  const title = x.title || (x.kind === 'cmd' ? x.text.split('\n')[0] : '');
  const actions = [];
  let detail = null;
  if (x.kind === 'cmd') {
    const count = paramsOf(x.text).length;
    detail = h('pre.nb-cmd.mono', x.text, count ? h('span.nb-params', `  · ${count} 个参数`) : null);
  } else if (x.kind === 'note') {
    if (x.text) {
      const preview = notePreview(x.text);
      detail = preview.detail;
      actions.push(preview.toggle);
    }
  } else {
    detail = h('div.nb-secret',
      x.user ? h('span.mono', x.user) : null,
      h('span.mono.nb-pw', x.hasSecret ? (revealed.has(x.id) ? revealed.get(x.id) : '••••••••') : '（未保存密码）'),
      x.text ? h('span.muted', x.text) : null);
  }
  if (x.kind === 'cmd') {
    actions.push(btn('发送', { sm: true, icon: 'send', title: term ? `发送到 ${term.name}` : '请先打开终端', onClick: () => send(x) }));
    const copy = iconBtn('copy', '复制', () => copyText(x.text, copy));
    actions.push(copy);
  } else if (x.kind === 'secret' && x.hasSecret) {
    actions.push(btn('输入', { sm: true, icon: 'send', title: term ? `输入到 ${term.name}（含回车）` : '请先打开终端', onClick: () => send(x) }));
    actions.push(iconBtn(revealed.has(x.id) ? 'eyeOff' : 'eye', revealed.has(x.id) ? '隐藏' : '显示', () => toggleReveal(x)));
    const copy = iconBtn('copy', '复制（45 秒后从剪贴板清除）', () => {
      deck.invoke('nb:copySecret', x.id).then(() => {
        flashCopied(copy);
        toast('已复制，45 秒后清除', 'ok');
      }).catch(errToast);
    });
    actions.push(copy);
  } else if (x.kind === 'note') {
    const copy = iconBtn('copy', '复制', () => copyText(x.text, copy));
    actions.push(copy);
  }
  actions.push(iconBtn('edit', '编辑', () => edit(x)), iconBtn('trash', '删除', () => remove(x)));
  return h(x.kind === 'note' ? 'div.card.item.nb-item.nb-note-item' : 'div.card.item.nb-item',
    h('div.nb-icon', icon(KIND_ICON[x.kind])),
    h('div.item-main', title ? h('div.item-title', h('span.name', title)) : null, detail),
    h('div.item-actions', ...actions));
}

function notebookView(root) {
  const search = input({ value: f.q, placeholder: '搜索', 'aria-label': '搜索笔记本' });
  const hostSel = select([], '', { 'aria-label': '按主机筛选笔记本' });
  const newBtn = btn('新建', { kind: 'primary', icon: 'plus' });
  newBtn.addEventListener('click', () => {
    const t = activeTerminal();
    edit(null, f.kind === 'all' ? 'cmd' : f.kind, f.host && f.host !== '-' ? f.host : (t ? `${t.target}|${t.hostId}` : ''));
  });
  const resultsWrap = h('div');
  const noMatches = h('div.empty.hidden', h('p', '无匹配项'));
  const empty = h('div.empty.hidden', h('div.glyph', icon('book')), h('h3', '笔记本为空'),
    h('p', '常用指令、服务器密码和备忘'),
    btn('新建', { kind: 'primary', icon: 'plus', onClick: () => edit(null) }));
  let all = [];
  let groups = new Map();
  let results = h('div');
  const paging = pager({ onChange: () => { renderItems(results, all, groups, paging); resultsWrap.scrollIntoView?.({ block: 'start' }); } });
  const filter = (fromStart = true) => {
    if (fromStart) paging.reset();
    const hasMatches = renderItems(results, all, groups, paging);
    toggleClass(empty, 'hidden', all.length > 0);
    toggleClass(noMatches, 'hidden', !all.length || hasMatches);
  };
  let composing = false;
  const updateQuery = () => {
    if (f.q === search.value) return;
    f.q = search.value;
    filter();
  };
  search.addEventListener('compositionstart', () => { composing = true; });
  search.addEventListener('compositionend', () => { composing = false; updateQuery(); });
  search.addEventListener('input', (event) => { if (!composing && !event.isComposing) updateQuery(); });
  hostSel.addEventListener('change', () => { f.host = hostSel.value; filter(); });
  root.append(h('div.page-head',
    h('div', h('h1.page-title', '笔记本'), h('div.page-sub', '常用指令、密码和笔记')),
    h('div.page-actions', newBtn)),
  h('div.row.nb-filter',
    h('div.nb-search', icon('search'), search),
    seg([{ value: 'all', label: '全部' }, ...Object.entries(KINDS).map(([value, label]) => ({ value, label }))], f.kind,
      (v) => { f.kind = v; filter(); }),
    hostSel), resultsWrap, paging.bar, noMatches, empty);
  return () => {
    all = nbItems();
    groups = new Map([['', '通用']]);
    for (const x of all) if (x.machine) groups.set(groupKey(x), hostName(x.machine, x.hostId));
    if (f.host && f.host !== '-' && !groups.has(f.host)) {
      const [machine, id] = f.host.split('|');
      groups.set(f.host, hostName(machine, id));
    }
    hostSel.replaceChildren(h('option', { value: '' }, '全部主机'),
      ...[...groups].map(([value, label]) => h('option', { value: value || '-' }, label)));
    hostSel.value = f.host;
    results = h('div');
    resultsWrap.replaceChildren(results);
    filter(false);
  };
}

function renderItems(root, all, groups, paging) {
  const q = f.q.trim().toLowerCase();
  const list = all.filter((x) => (f.kind === 'all' || x.kind === f.kind)
    && (!f.host || (f.host === '-' ? !x.machine : groupKey(x) === f.host))
    && (!q || [x.title, x.kind === 'secret' ? x.user : x.text, x.kind === 'secret' ? x.text : '', x.machine ? hostName(x.machine, x.hostId) : '通用'].filter(Boolean).join('\n').toLowerCase().includes(q)));
  const ordered = [];
  {
    const byKey = new Map();
    for (const x of list) { const g = groupKey(x); if (!byKey.has(g)) byKey.set(g, []); byKey.get(g).push(x); }
    const keys = [...byKey.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : (groups.get(a) || '').localeCompare(groups.get(b) || '')));
    for (const k of keys) ordered.push(...byKey.get(k));
  }
  const byGroup = new Map();
  for (const x of paging.slice(ordered)) { const g = groupKey(x); if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g).push(x); }
  const order = [...byGroup.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : (groups.get(a) || '').localeCompare(groups.get(b) || '')));
  const update = (section, group) => {
    reconcile(section.lastChild, byGroup.get(group), { key: (item) => item.id, create: itemRow, update: () => {} });
  };
  reconcile(root, order, {
    key: (group) => group,
    create: (group) => {
      const section = h('div', h('div.group-title', groups.get(group) || '通用'), h('div.list'));
      update(section, group);
      return section;
    },
    update,
  });
  return list.length > 0;
}

export default {
  id: 'notebook',
  title: '笔记本',
  icon: 'book',
  mount(el) {
    const scroll = h('div.page-scroll');
    const root = h('div.page-inner');
    refresh = notebookView(root);
    scroll.append(root);
    el.append(scroll);
    subscribe((kind) => {
      if (S.page !== 'notebook') return;
      if (kind === 'nb') {
        clearRevealed();
        refresh();
      } else if ((kind === 'cfg' || kind === 'local-cfg') && !document.querySelector('.menu')) refresh();
    });
  },
  show(arg) {
    if (arg && arg.hostId && arg.target) f.host = `${arg.target}|${arg.hostId}`;
    nbLoad().then(() => refresh?.());
  },
  hide() { if (clearRevealed()) refresh?.(); },
};
