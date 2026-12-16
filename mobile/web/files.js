// @ts-check
import { call, isIOS, on } from './bridge.js';
import { supports, actions, button, bytes, card, confirmAction, el, iconButton, input, label, modal, muted, notice, pre } from './ui.js';
import { icon } from './icons.js';
import { openDisks } from './disks.js';
import { TransferMetrics } from './transfer-metrics.js';

const transfers = new Map();
on('transfer.progress', ({ id, done, total }) => {
  const transfer = transfers.get(id);
  if (transfer) {
    transfer.metrics.update(done, total, performance.now());
    transfer.render();
  }
});

async function moveFile(root, method, params, name) {
  const id = crypto.randomUUID();
  const bar = el('progress', { max: 1, 'aria-label': name });
  const status = muted('正在准备');
  const row = el('div', { class: 'card stack tight transfer-progress', 'data-transfer': id },
    el('h3', null, name), bar, status);
  root.append(row);
  const metrics = new TransferMetrics();
  function render() {
    const view = metrics.view(performance.now());
    if (!view) return;
    const { done, total, rate, eta } = view;
    bar.max = Math.max(1, total, done);
    bar.value = done;
    const time = eta === null ? '—' : eta < 60 ? Math.ceil(eta) + ' 秒' : Math.ceil(eta / 60) + ' 分钟';
    status.textContent = bytes(done) + ' / ' + bytes(total) + ' · ' + bytes(rate) + '/s · 剩余 ' + time;
  }
  transfers.set(id, { metrics, render });
  const timer = setInterval(render, 1000);
  try { return await call(method, { ...params, progressId: id }); }
  finally { clearInterval(timer); transfers.delete(id); row.remove(); }
}

const parent = (path) => path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
const join = (dir, name) => dir.replace(/\/+$/, '') + '/' + name;
const isDir = (entry) => entry.type === 'd' || entry.target === 'd';
const images = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export function fileBrowser(hostId, root) {
  let path;
  let request = 0;
  let active = true;
  const listing = el('div', { class: 'stack', id: 'file-list' }, muted('正在读取目录'));
  const progress = el('div', { id: 'file-transfers', class: 'stack' });
  const location = input('path', '', { class: 'input mono', placeholder: '目录路径', 'aria-label': '目录路径' });
  let disks;
  const address = supports('disks')
    ? el('div', { class: 'file-address' }, location, button('磁盘', () => {
      disks = openDisks(hostId, load);
    }, '', { id: 'file-disks', 'aria-haspopup': 'dialog' })) : location;
  const move = el('form', { class: 'stack' }, address, actions(button('上一级', () => load(parent(path || '/'))),
    el('button', { class: 'btn', type: 'submit' }, '前往'), !isIOS() && button('上传文件', async () => {
      if (!path) return;
      const directory = path;
      const result = await moveFile(progress, 'document.upload', { hostId, dir: directory }, '上传文件');
      if (result) { notice('文件已上传'); await load(path); }
    }, 'primary')));
  move.addEventListener('submit', (event) => { event.preventDefault(); void load(location.value || undefined); });
  root.replaceChildren(card(move), progress, listing);
  void load();

  async function load(dir) {
    const id = ++request;
    listing.replaceChildren(muted('正在读取目录'));
    try {
      const result = await call('files.list', { hostId, path: dir });
      if (!active || id !== request) return;
      path = result.path;
      location.value = path;
      const items = result.entries.slice().sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.name.localeCompare(b.name));
      listing.replaceChildren(...(items.length ? items.map(row) : [muted('目录为空')]));
    } catch (error) {
      if (active && id === request) listing.replaceChildren(muted(error.message), button('重试', () => load(dir)));
    }
  }

  function row(entry) {
    const remote = join(path, entry.name);
    return el('div', { class: 'section-head', 'data-file': entry.name },
      button([el('span', { class: 'section-head' }, icon(isDir(entry) ? 'folder' : 'book'),
        el('span', null, el('strong', null, entry.name), muted(isDir(entry) ? '文件夹' : bytes(entry.size))))],
        () => isDir(entry) ? load(remote) : preview(remote, entry.name), 'row'),
      !isIOS() && iconButton('more', '操作 ' + entry.name, () => menu(remote, entry), 'ghost'));
  }

  async function preview(remote, name) {
    const extension = name.slice(name.lastIndexOf('.')).toLowerCase();
    const type = Object.hasOwn(images, extension) ? images[extension] : null;
    const body = el('div', { id: 'file-preview' }, muted('正在读取预览'));
    const controls = actions();
    const dialog = modal(name, [body, controls], { close: '关闭', id: 'file-preview' });
    try {
      const params = { hostId, path: remote };
      const method = type ? (isIOS() ? 'files.imageInfo' : 'files.image') : (isIOS() ? 'files.textInfo' : 'files.text');
      const value = await call(method, params);
      if (!dialog.open) return;
      const text = isIOS() ? value.text : value;
      body.replaceChildren(type ? el('img', { class: 'preview', src: 'data:' + type + ';base64,' + (isIOS() ? value.base64 : value), alt: name })
        : pre(text || '文件为空'), value.truncated ? muted('预览已截断') : '');
      if (isIOS() && !type && !value.truncated) controls.append(button('编辑文本', () => {
        dialog.close();
        editText(params, name, text);
      }, 'primary'));
      if (!isIOS()) controls.append(button('下载', () => { dialog.close(); return download(remote, name); }, 'primary'));
    } catch (error) { body.replaceChildren(muted(error.message)); }
  }

  function editText(params, name, text) {
    const editor = el('textarea', { class: 'input mono', name: 'text', rows: 9, maxlength: 256 * 1024, spellcheck: 'false' }, text);
    modal('保存 ' + name, label('文件内容', editor), { accept: '覆盖远端文件', submit: async (data) => {
      await call('files.writeText', { ...params, text: data.get('text'), confirmed: true });
      notice('文件已保存');
      await load(path);
    } });
  }

  async function download(remote, name) {
    if (await moveFile(progress, 'document.download', { hostId, path: remote, name }, '下载 ' + name)) notice('文件已保存');
  }

  function menu(remote, entry) {
    const items = [];
    if (!isDir(entry)) items.push(button('下载', async () => { menuDialog.close(); await download(remote, entry.name); }));
    items.push(button('重命名', () => {
      menuDialog.close();
      modal('确认重命名', label('新名称', input('name', entry.name, { maxlength: 240, required: true })), {
        accept: '重命名', submit: async (data) => {
          const name = data.get('name').trim();
          if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new Error('文件名无效');
          if (name === entry.name) return;
          await call('files.rename', { hostId, from: remote, to: join(parent(remote), name), confirmed: true });
          await load(path);
        },
      });
    }), button('删除', () => {
      menuDialog.close();
      confirmAction('删除文件', '删除「' + entry.name + '」？' + (isDir(entry) ? '该文件夹及其中的内容将被删除。' : ''), async () => {
        await call('files.remove', { hostId, path: remote, confirmed: true });
        await load(path);
      });
    }, 'danger'));
    const menuDialog = modal(entry.name, actions(...items), { close: '关闭' });
  }

  return () => { active = false; request++; disks?.close(); };
}
