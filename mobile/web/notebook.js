// @ts-check
import { call, haptic, isIOS } from './bridge.js';
import { icon } from './icons.js';
import { actionMenu, actions, button, confirmAction, el, emptyState, iconButton, identifier, input, label, modal, muted,
  notice, pre, report, searchField, select, state, title } from './ui.js';
import { renderMarkdown } from './markdown-lite.js';
import { fill, paramsOf } from './notebook-parameters.js';
import { activeTerminal, atPasswordPrompt, chooseHost, sendNotebookCommand } from './terminal.js';
import { refreshConfig } from './hosts.js';

const kinds = { cmd: '指令', note: '笔记', secret: '加密密码' };
const marks = { cmd: 'terminal', note: 'book', secret: 'lock' };
const binding = (entry) => entry.machine || entry.hostId ? (entry.machine || 'local') + '|' + (entry.hostId || '') : '';
const heading = (entry) => entry.title || (entry.text || '').trim().split(/\r?\n/, 1)[0].slice(0, 100) || kinds[entry.kind];
const local = (entry, hostId) => (!entry.machine || entry.machine === 'local') && (!entry.hostId || hostId === entry.hostId);
const secretAvailable = (entry) => entry.hasSecret ?? isIOS();
const items = () => isIOS() ? Promise.resolve(state().notebook) : call('notebook.list');
let hostFilter = '';
let query = '';

export function commandParameters(entry) {
  const params = paramsOf(entry.text || '');
  if (!params.length) return Promise.resolve(entry.text);
  const controls = params.map(({ def, options }, index) => options
    ? select('param' + index, options.map((value) => [value, value]), def)
    : input('param' + index, def, { maxlength: 4096, spellcheck: 'false', class: 'input mono' }));
  const preview = pre('');
  preview.id = 'command-preview';
  const assemble = () => fill(entry.text, Object.fromEntries(params.map(({ name }, i) => [name, controls[i].value])));
  const update = () => { preview.textContent = assemble(); };
  controls.forEach((control) => control.addEventListener('input', update));
  update();
  return new Promise((resolve) => {
    let result;
    const dialog = modal('填写指令参数', [...params.map(({ name }, index) => label(name, controls[index])),
      label('发送预览', preview)], { id: 'notebook-parameters', accept: '发送', submit: () => {
      result = assemble();
      if (result.length > 64 * 1024) throw new Error('填写后的指令过长');
    } });
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok' ? result : null), { once: true });
  });
}

export function showNote(entry) {
  const body = el('div', { class: 'notebook-note' });
  const render = () => body.replaceChildren(renderMarkdown(entry.text || '', {
    copy: async (text) => {
      try { await call('clipboard.copy', { text }); haptic('success'); notice('已复制代码'); } catch (error) { report(error); }
    },
    open: isIOS() ? () => notice('可复制 Markdown 原文中的链接') : (url) => confirmAction('打开外链', url, () => call('app.openLink', { url })),
  }));
  const raw = button('原文', () => {
    const revealed = raw.getAttribute('aria-pressed') !== 'true';
    raw.setAttribute('aria-pressed', String(revealed));
    raw.textContent = revealed ? '渲染' : '原文';
    if (revealed) body.replaceChildren(pre(entry.text || ''));
    else render();
  }, 'sm', { 'aria-pressed': 'false' });
  render();
  return modal(heading(entry), [actions(raw), body], { id: 'notebook-note', close: '关闭' });
}

function edit(entry, refresh) {
  const hosts = state().hosts;
  const bindings = [['', '不绑定'], ['local|', '本机全部主机'], ...hosts.map((host) => ['local|' + host.id, title(host)])];
  if (binding(entry) && !bindings.some(([value]) => value === binding(entry))) bindings.push([binding(entry), '保留桌面主机关联']);
  const cmd = entry.kind === 'cmd';
  const password = entry.kind === 'secret';
  const form = [
    label('标题', input('title', entry.title, { maxlength: 200, required: !cmd })),
    label('主机', select('binding', bindings, binding(entry) || hostFilter)),
    password ? label('账号', input('user', entry.user, { maxlength: 200 })) :
      label(cmd ? '指令' : 'Markdown 笔记', el('textarea', { class: 'input mono', name: 'text', maxlength: 20000,
        rows: 5, required: cmd, spellcheck: 'false',
        placeholder: cmd ? '{{名称}} / {{名称=默认值}} / {{名称|选项1,选项2=默认}}' : undefined }, entry.text || '')),
    password && isIOS() ? label('密码', input('secret', '', { type: 'password', maxlength: 4096, required: !entry.id,
      placeholder: entry.id ? '留空保留已保存密码' : undefined })) : null,
  ];
  return modal((entry.id ? '编辑' : '新建') + kinds[entry.kind], form, {
    id: 'notebook-edit', accept: password && !isIOS() ? '继续' : '保存',
    submit: async (data, dialog, form) => {
      const [machine, hostId = ''] = data.get('binding').split('|');
      const metadata = { id: entry.id, kind: entry.kind, title: data.get('title'), machine, hostId,
        user: data.get('user') || '', text: data.get('text') || (password ? entry.text || '' : '') };
      if (isIOS()) {
        const secret = password ? data.get('secret') || undefined : undefined;
        await call('notebook.save', { item: { ...metadata, id: entry.id || identifier(), createdAt: entry.createdAt }, secret });
        form.reset();
      } else if (password) {
        const saved = await call('notebook.secretEdit', { entry: metadata, hasSecret: entry.hasSecret === true });
        if (!saved) return;
      } else await call('notebook.save', { entry: metadata });
      if (dialog.open) dialog.close('ok');
      await refresh();
    },
  });
}

export function notebookCreate(refresh) {
  return actionMenu('新建笔记本条目', Object.entries(kinds).map(([kind, label]) =>
    [marks[kind], '新建' + label, () => edit({ kind }, refresh)]), 'notebook-create');
}

function targetFor(entry) {
  const target = activeTerminal();
  if (!target) throw new Error('请先连接终端');
  if (!local(entry, target.hostId)) throw new Error('请切换到条目绑定的终端');
  return target;
}

function sendSecret(entry, openTerminal) {
  const target = targetFor(entry);
  if (isIOS() && !atPasswordPrompt()) throw new Error('请在终端显示密码提示时发送');
  return confirmAction('输入笔记本密码', '发送至「' + target.title + '」的当前密码提示？', async () => {
    if (activeTerminal()?.sid !== target.sid) throw new Error('当前终端已切换或断开');
    if (isIOS() && !atPasswordPrompt()) throw new Error('终端已离开密码提示');
    await call(isIOS() ? 'notebook.secretSend' : 'notebook.sendSecret', { id: entry.id, sid: target.sid, confirmed: true });
    openTerminal();
  });
}

async function sendCommand(entry, { openTerminal, connect }) {
  if (entry.machine && entry.machine !== 'local') throw new Error('指令绑定了其他电脑的主机');
  const target = activeTerminal();
  if (target && local(entry, target.hostId)) {
    const text = await commandParameters(entry);
    if (text && await sendNotebookCommand(target, text)) openTerminal();
    return;
  }
  if (!isIOS() || !connect) { targetFor(entry); return; }
  const text = await commandParameters(entry);
  if (!text) return;
  const deliver = async (id) => {
    await connect(id);
    await sendNotebookCommand(targetFor(entry), text);
  };
  if (entry.hostId) await deliver(entry.hostId);
  else chooseHost(deliver);
}

function mark(entry) {
  return el('span', { class: 'kind-icon', 'data-kind': entry.kind }, icon(marks[entry.kind]));
}

export async function quickNotebook(target, hooks) {
  const book = (await items()).filter((entry) => entry.kind !== 'note' && local(entry, target.hostId));
  if (activeTerminal()?.sid !== target.sid) return;
  const rows = book.slice(0, 60).map((entry) => button([mark(entry), el('span', { class: 'quick-label' },
    el('strong', null, heading(entry)), el('span', { class: 'muted' }, entry.kind === 'cmd' ? entry.text : '加密密码')),
  icon('chevronRight')], async () => {
    drawer.close();
    if (activeTerminal()?.sid !== target.sid) throw new Error('当前终端已切换或断开');
    if (entry.kind === 'cmd') await sendCommand(entry, hooks);
    else sendSecret(entry, hooks.openTerminal);
  }, 'row quick-row', { disabled: entry.kind === 'secret' && !secretAvailable(entry), 'data-quick-entry': entry.id }));
  // Keep the host-specific list accessible on a phone without laying out large notebooks.
  if (book.length > 60) rows.push(muted('显示前 60 条。可在笔记本中搜索其他条目。'));
  const drawer = modal('快捷指令', [muted(target.title, { class: target.host?.name ? 'muted' : 'muted privacy-sensitive' }),
    rows.length ? rows : muted('没有适用于此主机的指令或密码')], { id: 'quick-notebook', size: 'half', close: '关闭' });
  return drawer;
}

export function notebookPage(root, hooks) {
  let entries = [];
  let alive = true;
  let limit = 40;
  const search = input('query', query, { type: 'search', placeholder: '搜索笔记本', 'aria-label': '搜索笔记本' });
  const filter = select('host', [['', '全部主机'], ...state().hosts.map((host) => ['local|' + host.id, title(host)])], hostFilter);
  filter.setAttribute('aria-label', '按主机筛选');
  const list = el('div', { class: 'stack', id: 'notebook-list' }, muted('正在读取笔记本'));
  root.replaceChildren(el('div', { class: 'notebook-tools' }, searchField(search), filter), list);
  search.addEventListener('input', () => { query = search.value; limit = 40; render(); });
  filter.addEventListener('change', () => { hostFilter = filter.value; limit = 40; render(); });
  void reload().catch(report);

  function render() {
    if (!alive) return;
    const term = query.trim().toLowerCase();
    const view = entries.filter((entry) => (!filter.value || local(entry, filter.value.slice(6))) &&
      [entry.title, entry.user, entry.text].some((value) => value?.toLowerCase().includes(term)));
    list.replaceChildren(...(view.length ? view.slice(0, limit).map(row) :
      [emptyState('book', '没有符合条件的条目', '可从顶栏添加指令、笔记或加密密码。')]));
    if (view.length > limit) list.append(button('显示更多', () => { limit += 40; render(); }));
  }

  async function reload(afterEdit = false) {
    if (afterEdit && isIOS()) await refreshConfig();
    entries = await items();
    render();
  }

  function row(entry) {
    const associated = entry.hostId && state().hosts.find(({ id }) => id === entry.hostId);
    const extra = [kinds[entry.kind], associated ? title(associated) : entry.hostId ? '桌面主机关联' : null];
    const isSecret = entry.kind === 'secret';
    const available = secretAvailable(entry);
    const more = () => actionMenu(heading(entry), [
      !isSecret ? ['copy', '复制', async () => { await call('clipboard.copy', { text: entry.text || '' }); haptic('success'); }] : null,
      isSecret && !isIOS() ? ['eye', '显示', () => call('notebook.secretShow', { id: entry.id }), { disabled: !available }] : null,
      isSecret && !isIOS() ? ['copy', '复制密码', async () => {
        if (await call('notebook.secretCopy', { id: entry.id })) notice('已复制密码，45 秒后清理剪贴板');
      }, { disabled: !available }] : null,
      ['edit', '编辑', () => edit(entry, () => reload(true))],
      ['trash', '删除', () => confirmAction('删除笔记本条目', '删除「' + heading(entry) + '」？', async () => {
        await call(isIOS() ? 'notebook.remove' : 'notebook.delete', { id: entry.id });
        await reload(true);
      }), { style: 'danger' }],
    ], 'notebook-actions');
    const primary = entry.kind === 'cmd' ? button('发送', () => sendCommand(entry, hooks), 'sm primary', { 'aria-label': '发送指令' }) :
      entry.kind === 'note' ? button('查看笔记', () => showNote(entry), 'sm') :
        button('输入终端', () => sendSecret(entry, hooks.openTerminal), 'sm', { disabled: !available });
    return el('article', { class: 'card notebook-card', 'data-entry': entry.id }, mark(entry),
      el('div', { class: 'stack tight' }, el('h2', null, heading(entry)),
        muted(extra.filter(Boolean).join(' · ')), entry.user ? muted(entry.user, { class: 'muted privacy-sensitive' }) : null),
      actions(primary, iconButton('more', '更多', more, 'ghost', { 'aria-haspopup': 'dialog' })),
      entry.kind === 'cmd' ? el('p', { class: 'notebook-command mono' }, entry.text) : null);
  }

  return () => { alive = false; };
}
