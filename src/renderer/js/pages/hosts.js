import { bindHandshake, staggerCards, staggerList } from '../motion.js';
import { h, icon, clear, btn, iconBtn, field, input, select, checkbox, modal, menuButton, toast, errToast, errMsg, colorFor, reconcile, setAttr, setText, toggleClass, pager } from '../ui.js';
import { confirmTarget } from '../target-confirm.js';
import { S, subscribe, hostById, hostLabel, hostAddr, connState, api, isRemote, targetName, featuresOf } from '../store.js';
import { editTunnel } from './tunnels.js';
import { diagnoseHost, testHost } from './host-diagnostics.js';
import { openInCode } from './host-ssh-export.js';
import { editHost } from './host-form.js';
import { batchAddHosts, hostConfig } from './host-batch.js';
import { authorizedKeys } from './host-authorized-keys.js';
import { updateEnvironmentBadge } from './terminal-guard.js';
import { configBanner, relink } from './ssh-config-ui.js';
import { openShareMobile } from './share-mobile.js';
import { devicesOfHost, connectDevice } from './desktops.js';
import { avatarInitial } from '../names.js';

const deck = window.deck;
const AUTH = { auto: '自动', key: '私钥', password: '密码', agent: 'SSH Agent' };

function execDialog(host) {
  const cmd = input({ mono: true, placeholder: '如：nvidia-smi', value: '' });
  const out = h('div.code.big.hidden');
  const status = h('div.muted', { style: { fontSize: '12px' } });
  modal({
    title: `在 ${hostLabel(host)} 上执行命令`,
    size: 'wide',
    body: h('div.form', cmd, status, out),
    actions: [
      { label: '关闭' },
      {
        label: '执行', kind: 'primary', icon: 'play',
        onClick: async () => {
          if (!cmd.value.trim()) return false;
          status.textContent = '执行中…';
          out.classList.add('hidden');
          const t0 = Date.now();
          try {
            const r = await api.core('host.exec', { id: host.id, command: cmd.value });
            status.textContent = `退出码 ${r.code ?? '-'} · ${Date.now() - t0} ms${r.truncated ? ' · 输出过长已截断' : ''}`;
            out.textContent = (r.stdout || '') + (r.stderr ? (r.stdout ? '\n' : '') + r.stderr : '') || '（无输出）';
            out.classList.remove('hidden');
          } catch (err) { status.textContent = errMsg(err); }
          return false;
        },
      },
    ],
  });
}

// One-click passwordless login: install the chosen key's public key on the host (logging in the
// way the host does now), check that the key alone logs in, then switch the host to that key.
// The keys are those of the machine whose core connects (this computer, or the remote machine).
const GEN = '\u0000generate';
const canKeySetup = () => { const f = featuresOf(S.target); return !f || f.includes('keys.setup'); };
async function keySetupDialog(host) {
  let data;
  try { data = await api.core('keys.list'); } catch (err) { errToast(err); return; }
  const usable = data.keys.filter((k) => !k.error && (!k.encrypted || host.hasPassphrase));
  const mine = (k) => {
    const p = String(host.keyPath || '');
    return p === k.path || (p.startsWith('~/.ssh/') && p.slice(7) === k.name);
  };
  const pick = usable.find(mine) || ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => usable.find((k) => k.name === n)).find(Boolean);
  const where = isRemote() ? `${targetName()} 的` : '本机';
  const key = select([
    ...usable.map((k) => ({ value: k.path, label: `${k.name}（${k.type}${k.encrypted ? '，有口令' : ''}）` })),
    { value: GEN, label: '生成新的 Ed25519 密钥' },
  ], pick ? pick.path : GEN);
  const user = host.username || '登录用户';
  const clearPw = checkbox('同时删除已保存的登录密码', false, host.suAuto
    ? `sudo 自动输入会用到登录密码，删除前请先在主机设置的「切换用户」中为 ${user} 单独保存`
    : '之后改用密码登录时需重新输入');
  const status = h('div.callout.hidden');
  modal({
    title: `配置免密登录：${hostLabel(host)}`,
    body: h('div.form',
      h('p', `将${where}公钥写入 ${hostAddr(host)} 的 authorized_keys（支持 Linux、macOS 和 Windows OpenSSH），用该密钥单独登录验证成功后，把主机改为私钥认证。本次按主机当前的方式登录。`),
      field('私钥', key, `${where} ~/.ssh 中的私钥${data.keys.some((k) => k.encrypted) && !host.hasPassphrase ? '；有口令的私钥需先在主机设置中保存口令' : ''}；新密钥保存为 ~/.ssh/id_ed25519，已存在则另起名称`),
      host.hasPassword ? clearPw : null,
      status),
    actions: [
      { label: '取消' },
      {
        label: '开始配置', kind: 'primary', icon: 'key',
        onClick: async () => {
          status.className = 'callout';
          clear(status);
          status.append(icon('info'), h('span', '正在写入公钥并验证登录…'));
          let r;
          try {
            r = await api.core('keys.setup', key.value === GEN ? { hostId: host.id, generate: true } : { hostId: host.id, keyPath: key.value });
          } catch (err) {
            status.className = 'callout warn';
            clear(status);
            status.append(icon('alert'), h('span', errMsg(err)));
            return false;
          }
          const cur = hostById(host.id) || host;
          await api.cfg('saveHost', { ...cur, auth: 'key', keyPath: r.keyPath, hasPassword: undefined, hasPassphrase: undefined, suUsers: undefined },
            host.hasPassword && clearPw.input.checked ? { password: null } : {});
          toast(`${hostLabel(host)} 已配置免密登录（${r.generated ? '新密钥 ' : ''}${r.keyPath}${r.added ? '' : '，服务器上已有该公钥'}）`, 'ok');
          return true;
        },
      },
    ],
  });
}

async function importSshConfig() {
  let r;
  try { r = await api.cfg('sshConfigPreview'); } catch (err) { errToast(err); return; }
  if (!r.hosts.length) { toast(`${r.file} 中无可导入的主机`, 'error'); return; }
  const hostChecks = r.hosts.map((x) => {
    const c = checkbox(h('span', h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, x.alias), '  ',
      h('span.mono.muted', `${x.username ? x.username + '@' : ''}${x.host}${x.port !== 22 ? ':' + x.port : ''}`),
      x.jump ? h('span.muted', `  经 ${x.jump}`) : null),
      !x.exists, x.exists ? '已存在' : (x.keyPath ? `私钥 ${x.keyPath}` : null));
    c.alias = x.alias;
    return c;
  });
  const tunChecks = r.tunnels.map((t, i) => { const c = checkbox(h('span.mono', t.name), true); c.idx = i; return c; });
  modal({
    title: isRemote() ? `从 ${targetName()} 的 ~/.ssh/config 导入` : '从 ~/.ssh/config 导入',
    size: 'wide',
    body: h('div.form',
      h('div.muted', r.file),
      h('div.form', { style: { gap: '10px' } }, ...hostChecks),
      r.tunnels.length ? h('div.section-title', { style: { margin: '8px 0 0' } }, '配置中的端口转发') : null,
      r.tunnels.length ? h('div.form', { style: { gap: '10px' } }, ...tunChecks) : null,
      h('div.callout', icon('info'), '仅导入地址、用户、端口、私钥路径和跳板机，不修改 ~/.ssh/config；跳过通配符 Host（如 Host *）。')),
    actions: [
      { label: '取消' },
      {
        label: '导入所选', kind: 'primary',
        onClick: async () => {
          const aliases = hostChecks.filter((c) => c.input.checked).map((c) => c.alias);
          const tunnels = tunChecks.filter((c) => c.input.checked).map((c) => c.idx);
          const res = await api.cfg('sshConfigImport', { aliases, tunnels });
          toast(`已导入 ${res.hosts} 台主机${res.tunnels ? `、${res.tunnels} 条隧道` : ''}`, 'ok');
        },
      },
    ],
  });
}

// Deleting a host also changes what depends on it, so the dialog names each of those.
export function hostDependents(cfg, id) {
  const tunnels = cfg.tunnels.filter((t) => t.hostId === id);
  const relays = cfg.tunnels.filter((t) => t.hostId !== id && Array.isArray(t.viaHostIds) && t.viaHostIds.includes(id));
  const jumpers = cfg.hosts.filter((o) => o.id !== id && o.jumpHostId === id);
  const remotes = (cfg.remotes || []).filter((r) => r.hostId === id);
  return { tunnels, relays, jumpers, remotes };
}

function removeHost(x) {
  const { tunnels, relays, jumpers, remotes } = hostDependents(S.cfg, x.id);
  if (relays.length) {
    toast(`「${hostLabel(x)}」仍是隧道「${relays.map((t) => t.name || '未命名隧道').join('」「')}」的中转主机，请先修改这些隧道`, 'error');
    return;
  }
  const names = (list, label) => list.map(label).join('」「');
  const effects = [
    jumpers.length ? `以它为跳板的主机「${names(jumpers, hostLabel)}」将改为直连。` : null,
    remotes.length ? `经它连接的远程机器「${names(remotes, (r) => r.name || '远程机器')}」将一并删除。` : null,
  ].filter(Boolean);
  const message = h('div',
    h('p', `删除「${hostLabel(x)}」${tunnels.length ? `及其 ${tunnels.length} 条隧道` : ''}？`),
    effects.map((text) => h('p.muted', text)));
  confirmTarget('删除主机', message, '删除', (target) => hostConfig(target, 'deleteHost', x.id));
}

function canMonitor() {
  const features = featuresOf(S.target);
  return !features || features.includes('mon');
}

function openMonitor(x, tab) {
  if (!canMonitor()) { toast(`${targetName()} 上的后台版本较旧，不支持系统监控，请先更新`, 'error'); return; }
  deck.invoke('app:openWindow', 'monitor', { target: S.target, hostId: x.id, tab }).catch(errToast);
}

const cards = new WeakMap();

function createHostCard(x) {
  const statusText = h('span.sr-only');
  const status = h('span.host-status.hidden', statusText);
  const handshake = bindHandshake(status);
  const initial = h('span', { 'aria-hidden': 'true' });
  const avatar = h('div.avatar', initial, status);
  const name = h('span.name');
  const address = h('span.mono'), source = h('span.mono.muted'), unsupported = h('span.badge.warn'), migration = h('span.badge.warn');
  const environment = h('span.badge.env-badge');
  const auth = h('span.badge');
  const jump = h('span.badge');
  const tunnels = h('span.badge');
  const startup = h('span.badge');
  const tmux = h('span.badge');
  const log = h('span.badge');
  const notes = h('div.muted', { style: { fontSize: '12.5px' } });
  const go = (page) => window.__go(page, { hostId: x.id });
  const monitor = iconBtn('activity', '系统监控', () => openMonitor(x, 'overview'), 'host-monitor');
  const desk = btn('桌面', { sm: true, icon: 'monitor', onClick: () => { const d = devicesOfHost(x)[0]; if (d) connectDevice(d); } });
  // Double-clicking one of the card's buttons must not also open a terminal.
  const card = h('div.card.item', { 'data-host-id': x.id, ondblclick: (e) => {
    if (e.target instanceof Element && e.target.closest('.item-actions, button, a, input, select, textarea')) return;
    go('terminal');
  } },
    avatar,
    h('div.item-main',
      h('div.item-title', name, environment),
      h('div.item-line', address, source, unsupported, migration, auth, jump, tunnels, startup, tmux, log),
      notes),
    h('div.item-actions',
      btn('终端', { sm: true, icon: 'terminal', onClick: () => go('terminal') }),
      btn('文件', { sm: true, icon: 'folder', onClick: () => go('files') }),
      desk,
      monitor,
      iconBtn('edit', '编辑', () => editHost(x)),
      menuButton(() => [
        x.sshSource?.kind === 'missing' ? { label:'重新关联',icon:'link',onClick:()=>relink(x) } : null,
        { label: '测试连接', icon: 'zap', onClick: () => testHost(x) },
        { label: '复制主机', icon: 'copy', onClick: () => editHost(x, true) },
        { label: '诊断连接', icon: 'activity', onClick: () => diagnoseHost(x.id) },
        !isRemote() && !S.cfg.sshConfig?.portable ? { label: '用 VS Code 打开', icon: 'terminal', onClick: () => openInCode(x.id) } : null,
        deck.platform === 'win32' ? {
          label: '远程应用 (RDP)', icon: 'laptop', disabled: isRemote(),
          onClick: () => import('./host-remoteapp.js').then(({ openRemoteApp }) => openRemoteApp(x)).catch(errToast),
        } : null,
        { label: '执行命令…', icon: 'command', onClick: () => execDialog(x) },
        { label: '远端公钥', icon: 'key', onClick: () => authorizedKeys(x) },
        canKeySetup() ? { label: '配置免密登录…', icon: 'key', onClick: () => keySetupDialog(x) } : null,
        { label: '新建隧道…', icon: 'tunnel', onClick: () => editTunnel(null, { hostId: x.id }) },
        '-',
        canMonitor() ? { label: '系统监控', icon: 'activity', onClick: () => openMonitor(x, 'overview') } : null,
        { label: '后台任务', icon: 'layers', onClick: () => openMonitor(x, 'jobs') },
        { label: '容器', icon: 'box', onClick: () => openMonitor(x, 'containers') },
        connState(x.id) ? { label: '断开连接', icon: 'unplug', onClick: () => api.core('host.disconnect', { id: x.id }).catch(errToast) } : null,
        '-',
        { label: '删除', icon: 'trash', danger: true, onClick: () => removeHost(x) },
      ])));
  const configure = (host, count) => {
    x = host;
    const label = hostLabel(x);
    const color = colorFor(label);
    if (avatar.dataset.color !== color) {
      avatar.dataset.color = color;
      avatar.style.background = color;
    }
    setText(initial, avatarInitial(label));
    setText(name, label);
    updateEnvironmentBadge(environment, x.env);
    setText(address, hostAddr(x));
    const manual = x.sshSource?.kind === 'manual', missing = x.sshSource?.kind === 'missing';
    toggleClass(source,'hidden',!manual && !missing); setText(source,missing ? '配置中已移除':'ssh/config');
    setAttr(source,'title',manual ? x.sshSource.file+':'+x.sshSource.line : null);
    toggleClass(unsupported,'hidden',!x.sshSource?.unsupported?.length); setText(unsupported,'含不支持项');
    setAttr(unsupported,'title',(x.sshSource?.unsupported || []).join('、')+'。请使用系统终端执行 ssh '+x.alias);
    toggleClass(migration,'hidden',!x.migrationAlias); setText(migration,'迁移时因重名暂定别名');
    setText(auth, AUTH[x.auth || 'auto']);
    const jumper = hostById(x.jumpHostId);
    toggleClass(jump, 'hidden', !jumper);
    setText(jump, jumper ? `经 ${hostLabel(jumper)}` : '');
    toggleClass(tunnels, 'hidden', !count);
    setText(tunnels, count ? `${count} 条隧道` : '');
    const commands = x.startup || [];
    toggleClass(startup, 'hidden', !commands.length);
    setText(startup, commands.length ? `登录后执行 ${commands.length} 条` : '');
    setAttr(startup, 'title', commands.length ? commands.join('\n') : null);
    toggleClass(tmux, 'hidden', !x.tmux);
    setText(tmux, x.tmux ? 'tmux' : '');
    setAttr(tmux, 'title', x.tmux ? `tmux 会话：${x.tmuxName || 'sshdeck'}` : null);
    toggleClass(log, 'hidden', !x.termLog);
    setText(log, x.termLog ? '记录输出' : '');
    toggleClass(notes, 'hidden', !x.notes);
    setText(notes, x.notes);
    const mine = S.target === 'local' ? devicesOfHost(x) : [];
    toggleClass(desk, 'hidden', !mine.length);
    setAttr(desk, 'title', mine.length ? `远程桌面：${mine[0].name}` : null);
  };
  const updateState = (state) => {
    const ready = state === 'ready';
    const connecting = state === 'connecting';
    const label = ready ? '已连接' : connecting ? '连接中' : '';
    toggleClass(status, 'green', ready);
    toggleClass(status, 'amber', connecting);
    toggleClass(status, 'hidden', !label);
    handshake(ready ? 'ready' : connecting ? 'waiting' : 'idle', S.target);
    setAttr(status, 'data-state', label ? state : null);
    setAttr(status, 'title', label || null);
    setText(statusText, label);
    toggleClass(monitor, 'hidden', !canMonitor());
  };
  cards.set(card, { configure, updateState });
  return card;
}

function mountList(root) {
  const subtitle = h('div.page-sub');
  const importLabel = h('span');
  const importButton = btn(importLabel,{icon:'importFile',onClick:importSshConfig});
  const banner = h('div');
  const shareMobile = btn('传到手机', { icon: 'upload', onClick: () => openShareMobile() });
  const addHost = () => btn('添加主机', { kind: 'primary', icon: 'plus', onClick: () => editHost() });
  const head = h('div.page-head',
    h('div', h('h1.page-title', '主机'), subtitle),
    h('div.page-actions', importButton, shareMobile, addHost(), btn('批量添加', { icon: 'plus', onClick: batchAddHosts })));
  const empty = h('div.empty', h('div.glyph', icon('server')), h('h3', '暂无主机'),
    h('p', '添加服务器连接。'), h('div.row', addHost()));
  const search = input({ placeholder: '搜索主机', 'aria-label': '搜索主机' });
  const clearSearch = () => { search.value = ''; applyFilter(); search.focus(); };
  const clearButton = iconBtn('x', '清除搜索', clearSearch, 'sm');
  let sourceFilter = 'all';
  const sourceTabs = h('div.seg', { 'aria-label':'配置来源' }, ...[['all','全部'],['managed','Soleil'],['manual','手写配置']].map(([value,title])=>btn(title,{sm:true,onClick:()=>{
    sourceFilter=value; paging.reset(); applyFilter();
  }})));
  const filter = h('div.row.host-filter', icon('search'), search, clearButton,sourceTabs);
  const noMatches = h('div.empty.hidden', h('h3', '没有匹配的主机'), btn('清除筛选', { onClick: clearSearch }));
  const list = h('div.list.host-list');
  const paging = pager({ onChange: () => { applyFilter(); list.scrollIntoView?.({ block: 'start' }); } });
  root.append(head, banner, filter, empty, list, paging.bar, noMatches);

  const collapsedGroups = new Set();
  const groupViews = new WeakMap();
  let groups = new Map();
  let nodes = new Map();
  const applyFilter = () => {
    [...sourceTabs.children].forEach((b,i)=>toggleClass(b,'on',['all','managed','manual'][i]===sourceFilter));
    const query = search.value.trim().toLocaleLowerCase();
    toggleClass(clearButton, 'hidden', !search.value);
    let hasMatches = false;
    // Matches in display order; the hosts of open groups are split into pages.
    const names = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    const matched = new Map();
    const listed = [];
    for (const name of names) {
      const expanded = !!query || !collapsedGroups.has(JSON.stringify([S.target, name]));
      const hosts = groups.get(name).filter((host) => (sourceFilter === 'all' || sourceFilter === host.sshSource?.kind) && (!query || [hostLabel(host), host.alias, host.host, host.username, name || '未分组', host.notes]
        .some((part) => String(part || '').toLocaleLowerCase().includes(query))));
      matched.set(name, { hosts, expanded });
      // A folded group takes one place on a page, where its heading is.
      if (expanded) listed.push(...hosts.map((host) => host.id));
      else if (hosts.length) listed.push(`group:${name}`);
    }
    const shown = new Set(paging.slice(listed));
    for (const name of names) {
      const { hosts, expanded } = matched.get(name);
      const header = nodes.get(`group:${name}`);
      for (const host of groups.get(name)) toggleClass(nodes.get(`host:${host.id}`), 'hidden', !shown.has(host.id));
      const count = hosts.length;
      setText(groupViews.get(header).count, count);
      setAttr(header, 'aria-expanded', expanded);
      setAttr(header, 'aria-disabled', query ? 'true' : null);
      toggleClass(header, 'hidden', !count || (expanded ? !hosts.some((host) => shown.has(host.id)) : !shown.has(`group:${name}`)));
      if (count) hasMatches = true;
    }
    toggleClass(noMatches, 'hidden', hasMatches || !groups.size);
  };
  search.addEventListener('input', () => { paging.reset(); applyFilter(); });
  const updateState = () => {
    const conns = new Map((S.state?.conns || []).map((conn) => [conn.hostId, conn.state]));
    for (const card of nodes.values()) cards.get(card)?.updateState(conns.get(card.dataset.hostId));
  };
  const configure = () => {
    const hosts = S.cfg.hosts;
    setText(subtitle, hosts.length ? `${hosts.length} 台` : '服务器连接配置');
    toggleClass(importButton,'hidden',!isRemote() || !!S.cfg.sshConfig?.enabled);
    const showSource = hosts.some(x=>x.sshSource?.kind==='manual');
    if (!showSource) sourceFilter='all';
    toggleClass(sourceTabs,'hidden',!showSource);
    clear(banner); banner.append(configBanner(S.target,S.cfg.sshConfig,hosts,editHost));
    toggleClass(shareMobile, 'hidden', S.target !== 'local');
    setText(importLabel, isRemote() ? `从 ${targetName()} 的 ~/.ssh/config 导入` : '从 ~/.ssh/config 导入');
    toggleClass(empty, 'hidden', !!hosts.length);
    toggleClass(filter, 'hidden', !hosts.length);
    toggleClass(list, 'hidden', !hosts.length);

    const counts = new Map();
    for (const tunnel of S.cfg.tunnels) counts.set(tunnel.hostId, (counts.get(tunnel.hostId) || 0) + 1);
    groups = new Map();
    for (const host of hosts) {
      const name = host.group || '';
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(host);
    }
    const names = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    const rows = names.flatMap((name) => [
      { key: `group:${name}`, name },
      ...groups.get(name).map((host) => ({ key: `host:${host.id}`, host })),
    ]);
    nodes = reconcile(list, rows, {
      key: (row) => row.key,
      create: (row) => {
        if (row.host) {
          const card = createHostCard(row.host);
          cards.get(card).configure(row.host, counts.get(row.host.id) || 0);
          return card;
        }
        const count = h('span.group-count');
        const heading = h('button.group-title', { type: 'button', onclick: () => {
          if (search.value.trim()) return;
          const key = JSON.stringify([S.target, row.name]);
          const opening = collapsedGroups.delete(key);
          if (!opening) collapsedGroups.add(key);
          applyFilter();
          if (opening) staggerCards(groups.get(row.name).map((host) => nodes.get('host:' + host.id)));
        } }, icon('chevronDown', 'group-open'), icon('chevronRight', 'group-closed'), row.name || '未分组', count);
        groupViews.set(heading, { count });
        return heading;
      },
      update: (card, row) => { if (row.host) cards.get(card).configure(row.host, counts.get(row.host.id) || 0); },
    });
    applyFilter();
    staggerList(list);
    updateState();
  };
  return { configure, updateState };
}

export default {
  id: 'hosts',
  title: '主机',
  icon: 'server',
  mount(el) {
    const inner = h('div.page-inner');
    el.append(h('div.page-scroll', inner));
    this.list = mountList(inner);
    subscribe((kind) => {
      if (S.page !== 'hosts' || !S.cfg) return;
      if (kind === 'cfg' || kind === 'devices') this.list.configure();
      if (kind === 'state' || kind === 'remote') this.list.updateState();
    });
  },
  show() { if (S.cfg) this.list.configure(); },
};
