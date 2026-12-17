import { shakeElement } from '../motion.js';
import { h, icon, clear, btn, iconBtn, field, input, seg, modal, menuButton, toast, errToast, copyText, copyChip, pager } from '../ui.js';
import { S, subscribe, coreFor, featuresOf, isRemote, targetName } from '../store.js';
import { matchingKeyHosts, showKeyHosts, installKeys, rotateKey } from './keys-dialogs.js';

const deck = window.deck;
let data = null;
let loading = false;
let loadId = 0;
const batchOf = (target) => target === 'local' || !!featuresOf(target)?.includes('keys.batch');

async function load(root) {
  const target = S.target;
  const id = ++loadId;
  loading = true;
  const [localKeys, agent] = await Promise.allSettled([
    coreFor(target, 'keys.list', {}),
    batchOf(target) ? coreFor(target, 'keys.agentList', {}) : Promise.resolve(null),
  ]);
  if (id !== loadId || target !== S.target) return;
  if (localKeys.status === 'rejected') errToast(localKeys.reason);
  data = {
    ...(localKeys.status === 'fulfilled' ? localKeys.value : { dir: '', keys: [] }),
    agent: agent.status === 'fulfilled' ? agent.value : { available: false, keys: [] },
  };
  loading = false;
  render(root);
}

function generate(root) {
  const target = S.target;
  let type = 'ed25519';
  const existing = new Set((data?.keys || []).map((k) => k.name));
  const suggest = (t) => { let n = `id_${t}`; let i = 2; while (existing.has(n)) n = `id_${t}_${i++}`; return n; };
  const name = input({ value: suggest(type), mono: true });
  const comment = input({ value: '', placeholder: '默认为 用户名@主机名', mono: true });
  const pass = input({ type: 'password', placeholder: '可选' });
  const pass2 = input({ type: 'password', placeholder: '再次输入' });
  modal({
    title: '生成新密钥',
    body: h('div.form',
      field('类型', seg([
        { value: 'ed25519', label: 'Ed25519（推荐）' }, { value: 'rsa', label: 'RSA 4096' }, { value: 'ecdsa', label: 'ECDSA P-256' },
      ], type, (v) => { const auto = name.value === suggest(type); type = v; if (auto) name.value = suggest(v); })),
      field('文件名', name, `保存于 ${data?.dir || '~/.ssh'}，公钥为同名 .pub 文件`),
      field('注释', comment),
      h('div.grid2', field('口令', pass), field('确认口令', pass2))),
    actions: [
      { label: '取消' },
      {
        label: '生成', kind: 'primary',
        onClick: async () => {
          if (!name.value.trim()) {
            name.focus();
            shakeElement(name);
            toast('请填写文件名', 'error');
            return false;
          }
          if (pass.value !== pass2.value) {
            pass2.focus();
            shakeElement(pass2);
            toast('两次口令不一致', 'error');
            return false;
          }
          const r = await coreFor(target, 'keys.generate', { type, name: name.value.trim(), comment: comment.value.trim(), passphrase: pass.value || undefined });
          toast(`已生成 ${r.path}`, 'ok');
          if (S.target === target) load(root);
          return true;
        },
      },
    ],
  });
}

function agentCard(agent) {
  const count = agent.keys.length;
  const summary = agent.available ? `SSH Agent · ${count} 把密钥` : 'SSH Agent · 未连接';
  const entries = agent.keys.map((key) => h('div.key-host-row',
    h('div.grow', h('span.mono', key.fingerprint), key.comment ? h('div.muted', key.comment) : null),
    key.type ? h('span.badge', key.type) : null));
  return h('details.card.key-agent', h('summary', summary),
    entries.length ? h('div.key-host-list', entries) : h('p.muted', agent.available ? '当前未加载密钥' : '当前后台无法连接 SSH Agent'));
}

let keysRoot = null;
const keysPaging = pager({ onChange: () => { if (keysRoot) render(keysRoot); } });

function render(root) {
  keysRoot = root;
  const target = S.target;
  const batch = batchOf(target);
  clear(root);
  root.append(h('div.page-head',
    h('div', h('h1.page-title', '密钥'), h('div.page-sub', data?.dir ? `${isRemote() ? targetName() + ' · ' : ''}${data.dir}` : '管理 SSH 密钥')),
    h('div.page-actions', iconBtn('refresh', '刷新', () => load(root)), btn('生成新密钥', { kind: 'primary', icon: 'plus', onClick: () => generate(root) }))));
  if (!data) { root.append(h('div.empty', loading ? '正在读取…' : '')); return; }
  if (data.agent) root.append(agentCard(data.agent));
  else if (!batch) root.append(h('p.callout', '更新后台后可查看 Agent、批量安装和轮换密钥'));
  if (!data.keys.length) {
    root.append(h('div.empty', h('div.glyph', icon('key')), h('h3', '暂无密钥'),
      h('p', '生成 Ed25519 密钥并安装到服务器，即可免密登录。'),
      btn('生成新密钥', { kind: 'primary', icon: 'plus', onClick: () => generate(root) })));
    return;
  }
  const list = h('div.list');
  const hosts = S.cfg?.hosts || [];
  const inAgent = new Set((data.agent?.keys || []).map((key) => key.fingerprint));
  for (const k of keysPaging.slice(data.keys)) {
    const matches = matchingKeyHosts(hosts, k, data.dir);
    const copyPublic = k.publicKey ? btn('复制公钥', { sm: true, icon: 'copy', onClick: () => copyText(k.publicKey, copyPublic) }) : null;
    list.append(h('div.card.item',
      h('div.avatar', { style: { background: 'var(--bg-input)', color: 'var(--accent)' } }, icon('key')),
      h('div.item-main',
        h('div.item-title', h('span.name', k.name),
          h('span.badge', k.type.replace(/^ssh-/, '')),
          k.encrypted ? h('span.badge.amber', '有口令') : null,
          inAgent.has(k.fingerprint) ? h('span.badge.green', 'Agent') : null,
          k.error ? h('span.badge.red', '无法解析') : null),
        h('div.item-line', k.fingerprint ? copyChip(k.fingerprint) : h('span.mono.muted', '（缺少 .pub 且私钥有口令，无法计算指纹）')),
        h('div.key-card-details',
          h('button.badge.key-used', { type: 'button', onclick: () => showKeyHosts(k, matches) }, `已用于 ${matches.length} 台主机`),
          k.permWarning ? h('div.key-perm',
            h('span', `权限过宽 · ${k.mode}`),
            batch ? btn('一键修复为 600', { sm: true, kind: 'ghost', onClick: async () => {
              try {
                await coreFor(target, 'keys.fixPerm', { path: k.path });
                toast('已将私钥权限设为 0600', 'ok');
                if (S.target === target) load(root);
              } catch (err) { errToast(err); }
            } }) : null) : null),
        k.comment ? h('div.muted', { style: { fontSize: '12.5px' } }, k.comment) : null),
      h('div.item-actions',
        copyPublic,
        k.publicKey ? btn('安装到服务器', { sm: true, icon: 'upload', onClick: () => installKeys(target, k, batch) }) : null,
        menuButton(() => [
          !k.error && batch ? { label: '轮换密钥…', icon: 'rotate', onClick: () => rotateKey(target, k, matches, data.keys, () => {
            if (S.target === target) load(root);
          }) } : null,
          target === 'local' ? { label: '在文件夹中显示', icon: 'folder', onClick: () => deck.invoke('app:showItem', k.path) } : null,
          { label: '复制路径', icon: 'copy', onClick: () => copyText(k.path) },
        ]))));
  }
  root.append(list, keysPaging.bar);
}

export default {
  id: 'keys',
  title: '密钥',
  icon: 'key',
  mount(el) {
    const scroll = h('div.page-scroll');
    this.inner = h('div.page-inner');
    scroll.append(this.inner);
    el.append(scroll);
    subscribe((kind) => {
      if (kind === 'target') {
        data = null;
        if (S.page === 'keys') { load(this.inner); render(this.inner); }
      } else if (kind === 'cfg' && S.page === 'keys') render(this.inner);
    });
  },
  show() { render(this.inner); load(this.inner); },
};
