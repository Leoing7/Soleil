// Remote machines: add one, deploy the Soleil core to it, switch the window to it, manage it.
import { h, icon, clear, btn, field, input, select, checkbox, modal, confirmBox, toast, errToast, errMsg, bytes, duration, menuButton } from './ui.js';
import { S, notify, remoteDefs, remoteDef, localHost, hostLabel, hostAddr, linkOf, targetName } from './store.js';

const deck = window.deck;

// ---- switching the window between machines ----
let targetSeq = 0;
export async function setTarget(id, { reconnect = false, focusMain = false } = {}) {
  const seq = ++targetSeq;
  const current = () => seq === targetSeq && (!reconnect || S.target === id);
  const finish = () => {
    if (!current()) return false;
    if (focusMain) deck.invoke('app:focusMain', { target: id }).catch((err) => { if (current()) errToast(err); });
    return true;
  };
  if (id === S.target && !reconnect) return finish();
  if (id === 'local') {
    S.target = 'local';
    S.cfg = S.local.cfg;
    S.state = S.local.state;
  } else {
    const def = remoteDef(id);
    if (!def) return false;
    const t = reconnect ? null : toast(`正在连接 ${def.name}…`, 'info');
    let link = null;
    try {
      link = await deck.core('remote.connect', { id });
      if (!current() || !remoteDef(id)) return false;
      const [cfg, st] = await Promise.all([
        deck.core('remote.call', { id, method: 'cfg.get', params: [] }),
        deck.core('remote.call', { id, method: 'state.get', params: {} }),
      ]);
      if (!current() || !remoteDef(id)) return false;
      S.remotes[id] = { ...S.remotes[id], ...(link ? { link } : {}), cfg, state: st };
      S.target = id;
      S.cfg = cfg;
      S.state = st;
    } catch (err) {
      if (!current() || !remoteDef(id)) return false;
      const msg = errMsg(err);
      if (/尚未部署/.test(msg)) deployDialog(def);
      else errToast(err);
      return false;
    } finally { if (t && t.remove) t.remove(); }
    if (link && link.info && link.info.outdated) {
      const i = link.info;
      toast(`${def.name} 上的后台为 ${i.version}，${i.update === 'older' ? '比本机旧' : '与本机构建不同'}（本机 ${i.localVersion}）`, 'info', { label: '更新', onClick: () => quickUpdate(def) });
    }
  }
  S.targetEpoch++;
  notify('target');
  notify('cfg');
  notify('state');
  return finish();
}

// Bring a remote machine's core up to this computer's version, keeping its Node.js.
export async function quickUpdate(def) {
  const l = linkOf(def.id);
  const from = l && l.info ? l.info.version : '';
  const ok = await confirmBox({
    title: `更新 ${def.name} 上的后台`,
    message: h('div',
      h('p', from ? `${from} → ${S.info.version}` : `更新到 ${S.info.version}`),
      h('p.muted', '上传新版后台并重启：隧道短暂中断后自动恢复，该机器上的终端会话将断开。沿用其现有 Node.js。')),
    okText: '更新',
  });
  if (!ok) return false;
  const t = toast(`正在更新 ${def.name}…`, 'info');
  const was = S.target === def.id;
  // the window waits on this computer meanwhile, and goes back afterwards (also when the update
  // failed: the old core may still run) unless the user has switched elsewhere
  const back = async () => { if (was && S.target === 'local') await setTarget(def.id); };
  try {
    if (was) await setTarget('local');
    await deck.core('remote.deploy', { hostId: def.hostId, runtime: { mode: 'keep' } });
    toast(`${def.name} 已更新到 ${S.info.version}`, 'ok');
    if (was) await back();
    else deck.core('remote.connect', { id: def.id }).catch(() => {});
    return true;
  } catch (err) {
    await back();
    if (/缺少 Node\.js/.test(errMsg(err))) deployDialog(def);
    else errToast(err);
    return false;
  } finally { if (t && t.remove) t.remove(); }
}

// ---- add / deploy ----
export function addRemoteDialog() {
  const hosts = S.local.cfg.hosts;
  if (!hosts.length) { toast('请先在「主机」中添加该机器', 'error'); return; }
  const host = select(hosts.map((x) => ({ value: x.id, label: `${hostLabel(x)}（${hostAddr(x)}）` })), hosts[0].id);
  const name = input({ placeholder: '默认为主机名' });
  modal({
    title: '添加远程机器',
    body: h('div.form',
      h('p.muted', '在该机器上部署 Soleil 后台，之后可在侧栏切换过去，管理其隧道、代理、主机、终端和文件。本机关机不影响其运行。'),
      field('主机', host, '沿用本机「主机」中的连接配置，含认证和跳板机'),
      field('名称', name),
      h('div.callout', icon('info'), h('span', '支持 Linux、macOS、Windows（需启用 OpenSSH 服务器）。缺少 Node.js 时可自动安装。文件均位于 ~/.ssh-deck，无需 root 或管理员权限。'))),
    actions: [
      { label: '取消' },
      {
        label: '下一步', kind: 'primary',
        onClick: async () => {
          const def = await deck.invoke('cfg:saveRemote', { hostId: host.value, name: name.value.trim() });
          setTimeout(() => deployDialog(def), 50);
          return true;
        },
      },
    ],
  });
}

const NODE_HELP = [
  ['Ubuntu / Debian', 'sudo apt install nodejs'],
  ['Arch Linux', 'sudo pacman -S nodejs'],
  ['CentOS / Rocky', 'sudo dnf install nodejs'],
  ['FreeBSD', 'sudo pkg install node'],
  ['Alpine', 'sudo apk add nodejs'],
];

const MIRROR_KEY = 'sshdeck.nodeMirror';
const loadMirror = () => { try { return localStorage.getItem(MIRROR_KEY) || 'official'; } catch { return 'official'; } };
const saveMirror = (m) => { try { localStorage.setItem(MIRROR_KEY, m); } catch {} };

function osText(p) {
  if (p.platform === 'windows') return `Windows ${p.osVersion || ''} · ${p.arch}`.replace(/\s+·/, ' ·');
  if (p.os === 'Darwin') return `macOS · ${p.arch}`;
  const libc = p.libc ? (p.libc.kind === 'musl' ? ' · musl' : p.libc.version ? ` · glibc ${p.libc.version}` : '') : '';
  return `${p.os} · ${p.arch}${libc}`;
}

const dirText = (p) => (p.platform === 'windows' ? `${p.home}\\.ssh-deck` : '~/.ssh-deck');

const STEPS = {
  prepare: '本机准备 Node.js',
  probe: '检测远程主机',
  'runtime-upload': '上传 Node.js',
  'runtime-check': '解压并校验 Node.js',
  'runtime-download': '远程下载并校验 Node.js',
  'app-upload': '上传后台程序',
  install: '安装',
};

export function deployDialog(def) {
  const host = localHost(def.hostId);
  const box = h('div.form.deploy', h('div.deploy-step', icon('loader', 'spin'), `正在检测 ${hostLabel(host)}…`));
  const st = { probe: null, mode: null, mirror: loadMirror(), file: null, net: null, rt: null, busy: false };
  let auto = null;
  let deployBtn = null;
  const m = modal({
    title: `部署到 ${def.name}`,
    body: box,
    size: 'wide',
    dismissable: false,
    actions: [
      { label: '取消', onClick: () => !st.busy },
      { label: '部署', kind: 'primary', icon: 'upload', onClick: () => run() },
    ],
  });
  deployBtn = m.el ? m.el.querySelector('.modal-foot .btn.primary') : null;
  const canDeploy = (on) => { if (deployBtn) deployBtn.disabled = !on; };
  canDeploy(false);

  const target = () => (st.probe && st.probe.target) || { error: '未知系统' };

  // ---- the options view ----
  async function refreshNet() {
    const p = st.probe;
    st.rt = await deck.invoke('rt:info', target(), st.mirror).catch(() => null);
    if (target().error || !st.rt) return;
    st.net = { checking: true };
    render();
    const base = st.rt.base;
    const r = await deck.core('remote.netcheck', { hostId: def.hostId, url: `${base}/index.json` }).catch((err) => ({ ok: false, error: errMsg(err) }));
    if (st.rt && st.rt.base === base && st.probe === p) { st.net = r; if (!r.ok && st.mode === 'download') st.mode = 'upload'; render(); }
  }

  function option(value, title, desc, { disabled = false, extra = null } = {}) {
    const r = h('input', { type: 'radio', name: 'rtmode', value, checked: st.mode === value, disabled });
    const row = h(`label.radio${st.mode === value ? '.on' : ''}${disabled ? '.disabled' : ''}`, r, h('div', h('b', title), desc ? h('span', desc) : null, extra));
    r.addEventListener('change', () => { if (r.checked) { st.mode = value; render(); } });
    return row;
  }

  function render() {
    const p = st.probe;
    if (!p || st.busy) return;
    clear(box);
    const sysNode = p.node ? `${p.node.version}（${p.node.path}）` : (p.nodes.filter((n) => !n.bundled).length ? `版本过低：${p.nodes.filter((n) => !n.bundled).map((n) => n.version).join('、')}` : '未找到');
    const rows = [
      ['系统', osText(p)],
      ['用户目录', p.home],
      ['Node.js', sysNode],
      p.runtime ? ['内置 Node.js', `${p.runtime.version}（${dirText(p)}）`] : null,
      ['已部署', p.installed ? `${p.installed.version}${p.installed.build === p.localBuild ? '（与本机一致）' : '（与本机不一致，将更新）'}` : '否'],
      ['后台', p.status ? (p.status.running ? `运行中 · ${p.status.tunnels} 条隧道 · ${bytes(p.status.mem || 0)}` : '未运行') : '—'],
    ].filter(Boolean);
    box.append(h('div.kv', ...rows.map(([k, v]) => h('div', h('span', k), h('b', v)))));
    if (!p.supported) {
      box.append(h('div.callout.warn', icon('alert'), h('span', `不支持 ${p.os || '该系统'}，仅支持 Linux、macOS、Windows。`)));
      canDeploy(false);
      return;
    }
    const t = target();
    const opts = [];
    if (p.node) opts.push(option('system', `使用已有 Node.js ${p.node.version}`, p.node.path));
    if (p.runtime) opts.push(option('bundled', `使用内置 Node.js ${p.runtime.version}`, `位于 ${dirText(p)}，无需重新安装`));
    if (!t.error) {
      const c = st.rt && st.rt.cached;
      opts.push(option('upload', '本机下载后上传', `远程主机无需联网。约 30–45 MB，缓存于本机以便复用。${c ? `已缓存 ${c.version}。` : ''}`));
      const net = st.net;
      const netText = !net ? '' : net.checking ? '正在检测网络…' : net.ok ? `下载源可达（${net.ms} ms）。` : `无法访问下载源（${net.error || '连接失败'}）。`;
      opts.push(option('download', '远程主机自行下载', `在远程主机上下载并校验。${netText}`, { disabled: !net || net.checking || !net.ok }));
      const pick = btn(st.file ? '更换…' : '选择文件…', {
        sm: true, icon: 'folder',
        onClick: async (e) => {
          e.preventDefault();
          try {
            const r = await deck.invoke('rt:import', t);
            if (r) { st.file = r; st.mode = 'file'; render(); }
          } catch (err) { errToast(err); }
        },
      });
      const chosen = st.file ? h('span', `已选：Node.js ${st.file.version}${st.file.verified ? '（已校验 SHA-256）' : '（无 SHASUMS256.txt，未校验）'}`) : null;
      opts.push(option('file', '使用本地安装包', `适用于两端均无法联网。选择 node-v${t.line}.x.y-${t.key}.${t.ext}，同目录下的 SHASUMS256.txt 用于校验。`, { extra: h('div.row', { style: 'margin-top:6px;gap:10px;align-items:center' }, pick, chosen) }));
    }
    if (!st.mode || !opts.some((o) => o.querySelector('input').value === st.mode && !o.querySelector('input').disabled)) {
      // a Node.js that Soleil installed earlier was chosen for a reason: keep using it
      st.mode = p.runtime ? 'bundled' : p.node ? 'system' : t.error ? null : 'upload';
      if (st.mode) { render(); return; }
    }
    box.append(h('div.section-sub', 'Node.js 运行环境'));
    if (!opts.length) {
      box.append(h('div.callout.warn', icon('alert'), h('span', `${def.name} 缺少 Node.js ${p.minNode}+${t.error ? `，且${t.error}` : ''}。安装方式：`)),
        h('div.kv.cmds', ...NODE_HELP.map(([k, c]) => h('div', h('span', k), h('code.mono', c)))));
      canDeploy(false);
      return;
    }
    box.append(h('div.radio-list.tight', ...opts));
    if (st.mode === 'upload' || st.mode === 'download') {
      const mir = select((st.rt ? st.rt.mirrors : [{ id: 'official', label: 'nodejs.org（官方）' }]).map((x) => ({ value: x.id, label: x.label })), st.mirror);
      mir.addEventListener('change', () => { st.mirror = mir.value; saveMirror(st.mirror); st.net = null; refreshNet(); });
      const rtDir = p.platform === 'windows' ? `${p.home}\\.ssh-deck\\runtime` : '~/.ssh-deck/runtime';
      box.append(field('下载源', mir, `${t.base ? '需 musl 版本，固定从 unofficial-builds.nodejs.org 下载。' : ''}安装 Node.js ${t.line}.x 最新版（${t.key}）${t.note ? `，${t.note}` : ''}，校验 SHA-256 后放入 ${rtDir}，不修改系统。`));
    }
    if (st.mode === 'file' && !st.file) canDeploy(false); else canDeploy(true);
    // autostart
    const win = p.platform === 'windows';
    const was = auto ? auto.input.checked : (def.autostart !== undefined ? !!def.autostart : !!p.autostart);
    auto = checkbox(win ? '开机自启' : '开机自启（crontab @reboot）', was,
      win ? '优先创建开机计划任务（需管理员）；否则改为登录时启动' : '未启用时，远程主机重启后需重新切换才会启动后台');
    if (!win && !p.cron) { auto.input.checked = false; auto.input.disabled = true; auto.append(h('span.sub', '无 crontab，无法开机自启')); }
    box.append(h('div.section-sub', '其他'), auto);
    if (deployBtn) deployBtn.lastChild.textContent = p.installed ? '更新' : '部署';
  }

  // ---- deploying ----
  async function run() {
    const p = st.probe;
    if (!p || !st.mode || st.busy) return false;
    st.busy = true;
    canDeploy(false);
    const autoOn = auto ? auto.input.checked : false;
    const steps = h('div.deploy-steps');
    const errBox = h('div');
    clear(box).append(steps, errBox);
    let cur = null;
    let timer = null;
    const step = (key, text) => {
      if (cur) { cur.row.firstChild.replaceWith(icon('check')); cur.row.classList.add('done'); }
      clearInterval(timer);
      const sub = h('span.sub', text || '');
      const row = h('div.deploy-step', icon('loader', 'spin'), h('span', STEPS[key] || key), sub);
      steps.append(row);
      cur = { key, row, sub, t0: Date.now() };
      if (key === 'runtime-download' || key === 'install' || key === 'runtime-check') {
        timer = setInterval(() => { sub.textContent = `${Math.round((Date.now() - cur.t0) / 1000)} 秒`; }, 1000);
      }
    };
    const job = Math.random().toString(36).slice(2);
    const offRt = deck.on('rt:progress', (d) => {
      if (d.job !== job || !cur || cur.key !== 'prepare') return;
      cur.sub.textContent = d.done < 0 ? '正在解压…' : `下载中 ${bytes(d.done)}${d.total ? ` / ${bytes(d.total)}` : ''}`;
    });
    const offCore = deck.on('core:event', (name, d) => {
      if (name !== 'remote.progress' || d.hostId !== def.hostId) return;
      if (d.step === 'done') return;
      if (!cur || cur.key !== d.step) step(d.step);
      if (d.total && (d.step === 'runtime-upload' || d.step === 'app-upload')) cur.sub.textContent = `${bytes(d.done)} / ${bytes(d.total)}${d.note ? ` · ${d.note}` : ''}`;
    });
    try {
      let runtime;
      if (st.mode === 'system') runtime = { mode: 'system', path: p.node.path };
      else if (st.mode === 'bundled') runtime = { mode: 'bundled' };
      else if (st.mode === 'file') runtime = { mode: 'upload', file: st.file.file };
      else if (st.mode === 'upload') {
        step('prepare');
        const r = await deck.invoke('rt:prepare', target(), st.mirror, job);
        cur.sub.textContent = `Node.js ${r.version}${r.cached ? (r.offline ? '（下载源不可用，使用缓存）' : '（使用缓存）') : ''}`;
        runtime = { mode: 'upload', file: r.file };
      } else if (st.mode === 'download') {
        const lat = await deck.invoke('rt:latest', target(), st.mirror);
        runtime = { mode: 'download', base: lat.base, version: lat.version, sha256: lat.sha256 };
      }
      const r = await deck.core('remote.deploy', { hostId: def.hostId, runtime });
      if (cur) { cur.row.firstChild.replaceWith(icon('check')); cur.row.classList.add('done'); }
      clearInterval(timer);
      let a = { on: !!def.autostart, mode: def.autostartMode || null };
      if (autoOn !== !!p.autostart || (autoOn && !p.autostart)) {
        step('autostart');
        cur.row.querySelector('span').textContent = autoOn ? '设置开机自启' : '关闭开机自启';
        a = await deck.core('remote.autostart', { hostId: def.hostId, on: autoOn });
        cur.row.firstChild.replaceWith(icon('check'));
        cur.sub.textContent = a.on ? (a.mode === 'run' ? '登录时启动（无权限创建计划任务）' : a.mode === 'task' ? '开机启动（计划任务）' : '开机启动（crontab）') : '';
      } else if (p.autostart) a = { on: true, mode: p.autostartMode };
      await deck.invoke('cfg:saveRemote', { ...def, platform: r.platform, home: r.home, autostart: a.on, autostartMode: a.mode });
      toast(`已部署到 ${def.name}（Node ${r.nodeVersion}${r.installedRuntime ? '，已安装 Node.js' : ''}）`, 'ok');
      st.busy = false;
      setTimeout(() => { m.close(); setTarget(def.id); }, a.mode === 'run' ? 1800 : 400);
      return false;
    } catch (err) {
      clearInterval(timer);
      if (cur) { cur.row.firstChild.replaceWith(icon('alert')); cur.row.classList.add('failed'); }
      clear(errBox).append(h('div.err', errMsg(err)), h('div.row', { style: 'margin-top:10px' }, btn('修改选项', { sm: true, onClick: () => { st.busy = false; render(); } })));
      st.busy = false;
      canDeploy(true);
      return false;
    } finally { offRt(); offCore(); }
  }

  deck.core('remote.probe', { hostId: def.hostId }).then((p) => {
    st.probe = p;
    render();
    refreshNet().then(render);
  }, (err) => { clear(box).append(h('div.err', errMsg(err))); });
}

// ---- settings section ----

/** Open the settings window above this one, or bring it forward on a section. */
export function openSettings(section = '') {
  return deck.invoke('app:openWindow', 'settings', { section, target: S.target }).catch(errToast);
}

// in the settings window, "switch" means the main window: that is where tunnels and hosts live
async function switchTo(id) {
  return setTarget(id, { focusMain: location.hash === '#settings' });
}
async function showRemoteLogs(def) {
  const box = h('div.logs', '读取中…');
  modal({ title: `${def.name} 后台日志`, size: 'wide', body: box, actions: [{ label: '关闭', kind: 'primary' }] });
  try {
    const logs = await deck.core('remote.call', { id: def.id, method: 'logs.get', params: {} });
    clear(box);
    for (const l of logs) {
      const d = new Date(l.t);
      box.append(h(`div.${l.level}`, h('span.t', `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`), l.msg));
    }
    if (!logs.length) box.textContent = '暂无日志';
    box.scrollTop = box.scrollHeight;
  } catch (err) { box.textContent = errMsg(err); }
}

async function act(label, fn) {
  try { const r = await fn(); if (label) toast(label, 'ok'); return r; } catch (err) { errToast(err); return null; }
}

export function remotesSection() {
  const wrap = h('div.card.set-card');
  const defs = remoteDefs();
  if (!defs.length) {
    wrap.append(h('div.set-row', h('div.label', h('b', '暂无远程机器'),
      h('span', '将后台部署到服务器，在服务器上运行隧道、代理和主机管理，不受本机关机影响。')),
    h('div.ctl', btn('添加…', { sm: true, icon: 'plus', onClick: addRemoteDialog }))));
    return wrap;
  }
  for (const def of defs) {
    const l = linkOf(def.id);
    const host = localHost(def.hostId);
    const status = !l || l.status === 'idle' ? h('span.badge', '未连接')
      : l.status === 'connected' ? h('span.badge.green', '已连接')
        : l.status === 'connecting' ? h('span.badge.amber', '连接中')
          : l.status === 'error' && /尚未部署/.test(l.error || '') ? h('span.badge.amber', '未部署')
            : l.status === 'error' ? h('span.badge.red', '出错') : h('span.badge', '已断开');
    const info = l && l.info ? `版本 ${l.info.version}${l.info.outdated ? `（本机 ${l.info.localVersion || S.info.version}）` : ''} · Node ${l.info.node}` : '';
    wrap.append(h('div.set-row',
      h('div.label', h('b', def.name, ' ', status, def.platform === 'windows' ? h('span.badge', 'Windows') : null, def.autostart ? h('span.badge', def.autostartMode === 'run' ? '登录时启动' : '开机自启') : null, l && l.info && l.info.outdated ? h('span.badge.amber', '需更新') : null),
        h('span', `经 ${hostLabel(host)}（${hostAddr(host)}）${info ? ' · ' + info : ''}${l && l.error && !/尚未部署/.test(l.error) ? ' · ' + l.error : ''}`)),
      h('div.ctl.row',
        l && l.info && l.info.outdated ? btn('更新', { sm: true, kind: 'primary', icon: 'upload', onClick: () => quickUpdate(def) }) : null,
        btn(S.target === def.id ? '当前' : '切换', { sm: true, icon: 'server', onClick: () => switchTo(def.id) }),
        menuButton(() => [
          { label: l && l.info && !l.info.outdated ? '重新部署' : '部署 / 更新…', icon: 'upload', onClick: () => deployDialog(def) },
          { label: def.autostart ? '关闭开机自启' : '开启开机自启', icon: 'power', onClick: () => act(def.autostart ? '已关闭开机自启' : '已开启开机自启', async () => {
            const a = await deck.core('remote.autostart', { hostId: def.hostId, on: !def.autostart });
            await deck.invoke('cfg:saveRemote', { ...def, autostart: a.on, autostartMode: a.mode });
            if (a.mode === 'run') toast('无权限创建计划任务，已改为登录时启动', 'info');
          }) },
          { label: '查看后台日志', icon: 'logs', onClick: () => showRemoteLogs(def) },
          '-',
          { label: '停止后台', icon: 'stop', onClick: async () => {
            if (await confirmBox({ title: `停止 ${def.name} 上的后台`, message: '其上的隧道和终端将断开。下次切换时自动重启，并恢复「自动」及手动开启的隧道。', okText: '停止', danger: true })) {
              if (S.target === def.id) await setTarget('local');
              act('已停止', () => deck.core('remote.stop', { hostId: def.hostId }));
            }
          } },
          { label: '卸载并移除', icon: 'trash', danger: true, onClick: async () => {
            if (await confirmBox({ title: `从 ${def.name} 卸载`, message: `将停止后台、移除开机自启，并删除 ${def.name} 上的 ${def.platform === 'windows' ? '%USERPROFILE%\\.ssh-deck' : '~/.ssh-deck'}（含其中的主机、隧道、密码及内置 Node.js）。此操作不可恢复。`, okText: '卸载', danger: true })) {
              if (S.target === def.id) await setTarget('local');
              const ok = await act('已卸载', () => deck.core('remote.uninstall', { hostId: def.hostId }));
              if (ok !== null) await deck.invoke('cfg:deleteRemote', def.id);
            }
          } },
          { label: '仅从列表移除', icon: 'x', onClick: async () => {
            if (S.target === def.id) await setTarget('local');
            await deck.invoke('cfg:deleteRemote', def.id);
          } },
        ]))));
  }
  wrap.append(h('div.set-row', h('div.label', h('span', '远程后台位于 ~/.ssh-deck（Windows：%USERPROFILE%\\.ssh-deck），使用已有或内置的 Node.js。密码以明文保存在仅本人可读的文件中。')),
    h('div.ctl', btn('添加…', { sm: true, icon: 'plus', onClick: addRemoteDialog }))));
  return wrap;
}

// ---- sidebar switcher ----
export function switcherMenu(anchor, contextMenu) {
  const r = anchor.getBoundingClientRect();
  const items = [{ label: `本机${S.target === 'local' ? ' ✓' : ''}`, icon: 'laptop', onClick: () => setTarget('local') }];
  for (const d of remoteDefs()) {
    const l = linkOf(d.id);
    items.push({ label: `${d.name}${S.target === d.id ? ' ✓' : ''}${l && l.status === 'error' ? '（出错）' : ''}`, icon: 'server', onClick: () => setTarget(d.id) });
  }
  items.push('-', { label: '添加远程机器…', icon: 'plus', onClick: addRemoteDialog });
  if (remoteDefs().length) items.push({ label: '管理远程机器…', icon: 'settings', onClick: () => openSettings('remotes') });
  contextMenu(r.left, r.bottom + 4, items);
}

export { targetName, duration };
