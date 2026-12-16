// @ts-check
import { h, field, input, checkbox, modal, select, setText, setAttr, toast } from '../ui.js';
import { cfgOf, coreFor, hostAddr, hostLabel } from '../store.js';

const DEFAULT_KEYS = new Set(['id_ed25519', 'id_ecdsa', 'id_rsa']);

export function matchingKeyHosts(hosts, key, dir) {
  const root = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const home = root.replace(/\/\.ssh$/, '');
  const windows = /^(?:\/?[a-z]:\/|\/\/)/i.test(root);
  const keyPath = (file) => {
    let name = file.replace(/\\/g, '/');
    if (name.startsWith('~/')) name = home + name.slice(1);
    const parts = [];
    for (const part of name.split('/')) {
      if (part === '.') continue;
      if (part === '..' && parts.length && parts[parts.length - 1]) parts.pop();
      else parts.push(part);
    }
    const normalized = parts.join('/');
    return windows ? normalized.toLowerCase() : normalized;
  };
  const current = keyPath(key.path);
  return hosts.flatMap((host) => {
    const auth = host.auth || 'auto';
    if (auth !== 'auto' && auth !== 'key') return [];
    if (host.keyPath) return keyPath(host.keyPath) === current ? [{ host, automatic: false }] : [];
    return auth === 'auto' && DEFAULT_KEYS.has(key.name) ? [{ host, automatic: true }] : [];
  });
}

export function showKeyHosts(key, matches) {
  modal({
    title: `关联主机 · ${key.name}`,
    body: matches.length ? h('div.key-host-list', matches.map(({ host, automatic }) =>
      h('div.key-host-row', h('div.grow', hostLabel(host), h('div.muted.mono', hostAddr(host))),
        automatic ? h('span.badge', '自动候选') : null))) : h('p.muted', '暂无关联主机'),
    actions: [{ label: '关闭', kind: 'primary' }],
  });
}

function hostPicker(hosts, initial = []) {
  const chosen = new Set(initial);
  const groups = new Map();
  for (const host of hosts) {
    const group = host.group || '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(host);
  }
  const list = h('div.key-host-list');
  for (const [group, entries] of groups) {
    const groupInput = checkbox(`全选${group || '未分组'}（${entries.length} 台）`, false);
    const groupRows = entries.map((host) => [host, checkbox(hostLabel(host), chosen.has(host.id), hostAddr(host))]);
    const syncGroup = () => {
      const count = entries.filter((host) => chosen.has(host.id)).length;
      groupInput.input.checked = count === entries.length;
      groupInput.input.indeterminate = count > 0 && count < entries.length;
    };
    groupInput.input.addEventListener('change', () => {
      for (const [host, checkbox] of groupRows) {
        checkbox.input.checked = groupInput.input.checked;
        if (checkbox.input.checked) chosen.add(host.id);
        else chosen.delete(host.id);
      }
      syncGroup();
    });
    for (const [host, box] of groupRows) {
      box.input.addEventListener('change', () => {
        if (box.input.checked) chosen.add(host.id);
        else chosen.delete(host.id);
        syncGroup();
      });
    }
    list.append(h('div.key-host-group', groupInput, groupRows.map(([, box]) => box)));
    syncGroup();
  }
  return { list, selected: () => hosts.filter((host) => chosen.has(host.id)) };
}

const RESULT = {
  added: '已安装', exists: '已存在', error: '失败', pending: '等待处理',
  installing: '正在安装', verifying: '正在独立验证', verified: '新密钥登录通过',
  install_error: '安装失败', verify_error: '新密钥登录失败', config_error: '配置保存失败',
  saving: '正在保存配置', migrated: '已迁移', revoking: '正在吊销旧公钥',
  retained: '已保留', revoked: '已吊销', absent: '已无旧公钥', revoke_error: '吊销待核对',
};

function resultsTable(hosts, results, rotate) {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  return h('div.key-host-list', h('table.key-results',
    h('thead', h('tr', h('th', '主机'), h('th', rotate ? '迁移结果' : '安装结果'),
      rotate ? h('th', '旧公钥') : null)),
    h('tbody', results.map((row) => h('tr',
      h('td', hostLabel(byId.get(row.hostId)), row.error ? h('div.muted', row.error) : null),
      h('td', RESULT[row.status] || '—'),
      rotate ? h('td', row.revoke === 'error' ? RESULT.revoke_error : RESULT[row.revoke] || '—') : null)))));
}

export function installKeys(target, key, batch) {
  const hosts = cfgOf(target)?.hosts || [];
  if (!hosts.length) { toast('暂无主机', 'error'); return; }
  if (!batch) {
    const host = select(hosts.map((h) => ({ value: h.id, label: `${hostLabel(h)}（${hostAddr(h)}）` })), hosts[0].id);
    modal({
      title: '安装公钥到服务器',
      body: h('div.form', h('div.code', key.publicKey), field('服务器', host), h('p.hint', '更新后台后可选择多台主机')),
      actions: [{ label: '取消' }, { label: '安装', kind: 'primary', onClick: async () => {
        const result = await coreFor(target, 'keys.copyId', { hostId: host.value, publicKey: key.publicKey });
        toast(result.added ? '已安装公钥' : '服务器上已有该公钥', 'ok');
      } }],
    });
    return;
  }
  const picker = hostPicker(hosts);
  const message = h('p.muted', { role: 'status' }, '选择安装公钥的主机');
  const choose = modal({
    title: '批量安装公钥',
    body: h('div.form', message, key.fingerprint ? h('div.mono.muted', key.fingerprint) : null, picker.list),
    actions: [{ label: '取消' }, { label: '安装', kind: 'primary', onClick: async () => {
      const selected = picker.selected();
      if (!selected.length) { toast('请至少选择一台主机', 'error'); return false; }
      setText(message, `正在安装到 ${selected.length} 台主机…`);
      picker.list.inert = true;
      try {
        const { results } = await coreFor(target, 'keys.batchCopyId', { hostIds: selected.map((h) => h.id), publicKey: key.publicKey });
        choose.close();
        modal({
          title: '公钥安装结果',
          body: resultsTable(selected, results, false),
          actions: [{ label: '完成', kind: 'primary' }],
        });
        return true;
      } finally {
        picker.list.inert = false;
        setText(message, '选择安装公钥的主机');
      }
    } }],
  });
}

const STEPS = [
  ['choose', '选择主机和新密钥'], ['generate', '生成 Ed25519 密钥'],
  ['install', '安装并验证新密钥'], ['migrate', '保存配置并处理旧公钥'],
];

export function rotateKey(target, key, matches, keys, refresh) {
  const hosts = cfgOf(target)?.hosts || [];
  if (!hosts.length) { toast('暂无主机', 'error'); return; }
  const picker = hostPicker(hosts, matches.map(({ host }) => host.id));
  const used = new Set(keys.map((entry) => entry.name));
  const suggestion = 'id_ed25519_sshdeck';
  let file = suggestion;
  for (let i = 2; used.has(file); i++) file = suggestion + '_' + i;
  const name = input({ mono: true, value: file });
  const pass = input({ type: 'password', placeholder: '可选' });
  const again = input({ type: 'password', placeholder: '再次输入' });
  const revoke = checkbox('全部验证和迁移后吊销旧公钥', true, '发现其他主机仍可能依赖旧密钥时会保留旧公钥');
  const stepNodes = new Map(STEPS.map(([step, title]) => [step, h('li', title)]));
  const steps = h('ol.key-steps', [...stepNodes.values()]);
  const setStep = (step, status) => setAttr(stepNodes.get(step), 'data-step', status);
  const form = h('div.form', picker.list, field('新密钥文件名', name),
    h('div.grid2', field('新密钥口令', pass), field('确认口令', again)), revoke);
  const progress = h('div.form.hidden', { role: 'status' });
  setStep('choose', 'running');

  const dialog = modal({
    title: `轮换密钥 · ${key.name}`, size: 'wide', dismissable: false,
    body: h('div.form', steps, form, progress),
    actions: [{ label: '关闭', onClick: () => true }, { label: '开始轮换', kind: 'primary', onClick: async () => {
      const selected = picker.selected();
      if (!selected.length) { toast('请至少选择一台主机', 'error'); return false; }
      if (!name.value.trim()) { name.focus(); toast('请填写新密钥文件名', 'error'); return false; }
      if (pass.value !== again.value) { again.focus(); toast('两次口令不一致', 'error'); return false; }

      const requestId = crypto.randomUUID();
      const rows = new Map();
      const list = h('div.key-host-list', selected.map((host) => {
        const status = h('span.muted', RESULT.pending);
        rows.set(host.id, status);
        return h('div.key-host-row', h('span.grow', hostLabel(host)), status);
      }));
      progress.replaceChildren(list);
      form.classList.add('hidden');
      progress.classList.remove('hidden');
      setStep('choose', 'done');
      setStep('generate', 'running');
      const off = window.deck.on('core:event', (method, data) => {
        if (target !== 'local') {
          if (method !== 'remote.event' || data?.id !== target) return;
          method = data.name;
          data = data.data;
        }
        if (method !== 'keys.rotateProgress' || data?.requestId !== requestId || !stepNodes.has(data.step)) return;
        if (data.hostId && rows.has(data.hostId)) setText(rows.get(data.hostId), RESULT[data.status] || '');
        else if (data.status === 'running' || data.status === 'done') setStep(data.step, data.status);
      });
      try {
        const call = coreFor(target, 'keys.rotate', {
          requestId, oldPath: key.path, hostIds: selected.map((h) => h.id),
          name: name.value.trim(), passphrase: pass.value || undefined, revoke: revoke.input.checked,
        });
        pass.value = again.value = '';
        const result = await call;
        dialog.close();
        modal({
          title: '密钥轮换结果', size: 'wide',
          body: h('div.form', h('p.mono', result.path),
            result.revokeReason ? h('p.callout', result.revokeReason) : null, resultsTable(selected, result.results, true)),
          actions: [{ label: '完成', kind: 'primary' }],
        });
        return true;
      } catch (err) {
        dialog.primaryBtn.hidden = true;
        progress.append(h('p.muted', '轮换中止，请核对已完成的步骤'));
        throw err;
      } finally {
        off();
        refresh();
      }
    } }],
  });
}
