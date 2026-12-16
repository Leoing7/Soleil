// @ts-check
import { h, clear, put, btn, field, input, select, checkbox, seg, modal, confirmBox, copyText, errMsg, errToast, toast } from '../ui.js';
import { hostLabel, isRemote } from '../store.js';
import { avatarInitial } from '../names.js';

const deck = window.deck;
const WINDOWS_APP = 'https://apps.apple.com/app/windows-app/id1295203466';
const TABS = [
  { value: 'all', label: '全部应用' },
  { value: 'running', label: '运行中' },
  { value: 'favs', label: '常用收藏' },
];

const appKey = (app) => JSON.stringify([app.path.toLowerCase(), app.args || '']);
const policyLabel = (mode) => mode === 'disabled' ? '允许全部应用' : '按需白名单';
const propsFor = (id, label) => ({ id, 'aria-label': label });

async function makeAlias(app) {
  const stem = app.path.split('\\').at(-1).slice(0, -4).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 36);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(appKey(app)));
  const suffix = Array.from(new Uint8Array(hash, 0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `app-${stem || 'exe'}-${suffix}`;
}

function mergeApps(scan, custom) {
  const known = new Map(scan.registered.map((app) => [appKey(app), app]));
  const found = new Map();
  for (const app of [...scan.installed, ...custom]) {
    const matched = known.get(appKey(app));
    const item = app.alias ? app : matched ? { ...app, alias: matched.alias } : app;
    const key = item.alias || appKey(app);
    if (!found.has(key)) found.set(key, item);
  }
  for (const app of scan.registered) if (!found.has(app.alias)) found.set(app.alias, app);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function production(host) {
  return host.env === 'prod' ? h('p.callout.warn', '这是生产主机。配置会影响该主机的远程桌面和应用访问。') : null;
}

function changesFor(enableRdp, mode) {
  const lines = [];
  if (enableRdp !== undefined) {
    lines.push(`Terminal Server\\fDenyTSConnections → ${enableRdp ? 0 : 1}`);
    if (enableRdp) lines.push('TermService 启动方式 → 自动', '启动 TermService');
    else lines.push('拒绝新的 RDP 连接，保留 TermService 当前状态');
  }
  if (mode) lines.push(`TSAppAllowList\\fDisabledAllowList → ${mode === 'disabled' ? 1 : 0}（${policyLabel(mode)}）`);
  return lines;
}

function configureDialog(host, status, wizard, apply) {
  const windows = select([
    { value: '', label: '保持当前状态' },
    { value: 'enable', label: '开启远程桌面并启动服务' },
    { value: 'disable', label: '关闭远程桌面入口' },
  ], wizard && !status.policyManaged && !status.readyForDesktop ? 'enable' : '', {
    ...propsFor('rdp-windows-setting', '远程桌面服务'), disabled: status.policyManaged,
  });
  const policy = select([
    { value: '', label: '保持当前策略' },
    { value: 'allowlist', label: '按需白名单注册（推荐）' },
    { value: 'disabled', label: '允许全部应用' },
  ], wizard ? 'allowlist' : '', propsFor('rdp-policy-setting', '应用放行策略'));
  const preview = h('div.rdp-preview');
  const values = () => ({ enableRdp: windows.value ? windows.value === 'enable' : undefined,
    allowListMode: policy.value || undefined });
  const update = () => {
    const { enableRdp, allowListMode } = values();
    const lines = changesFor(enableRdp, allowListMode);
    put(clear(preview), h('p.rdp-subheading', '变更预览'),
      lines.length ? h('ul.rdp-change-list', lines.map((line) => h('li', line))) : h('p.muted', '当前未选择变更。'),
      allowListMode === 'disabled' ? h('p.callout.warn', '已获准登录 RDP 的账号可请求启动任意应用。') : null,
      h('p.rdp-note', '此操作保留现有防火墙规则。'));
  };
  windows.addEventListener('change', update);
  policy.addEventListener('change', update);
  update();
  modal({
    title: `配置远程应用 · ${hostLabel(host)}`,
    body: h('div.rdp-form', production(host),
      status.policyManaged ? h('p.callout', '远程桌面开关由 Windows 组策略管理。') : null,
      !status.isAdmin ? h('p.callout', '请在目标机以管理员身份打开 PowerShell，再运行复制的脚本。') : null,
      field('远程桌面服务', windows), field('应用放行策略', policy), preview),
    actions: [
      { label: '取消' },
      { label: status.isAdmin ? '应用变更' : '复制脚本', kind: 'primary', onClick: () => {
        const options = values();
        if (options.enableRdp === undefined && !options.allowListMode) { toast('请选择要变更的 RDP 设置'); return false; }
        return apply(options, !status.isAdmin);
      } },
    ],
  });
}

function appEditor(save, current) {
  const name = input({ ...propsFor('rdp-app-name', '应用名称'), maxlength: 256, value: current?.name ?? '' });
  const exe = input({ ...propsFor('rdp-app-path', 'Windows 绝对路径'), mono: true, maxlength: 512,
    placeholder: 'C:\\Program Files\\Example\\Example.exe', value: current?.path ?? '' });
  const args = input({ ...propsFor('rdp-app-args', '启动参数'), mono: true, maxlength: 1024, value: current?.args ?? '' });
  modal({
    title: current ? '编辑自定义应用' : '添加自定义应用',
    body: h('div.rdp-form', field('应用名称', name), field('Windows 绝对路径', exe),
      field('启动参数（可选）', args), h('p.rdp-note', '保存到本机的此主机列表。需要放行时会另行确认。')),
    actions: [{ label: '取消' }, { label: '保存应用', kind: 'primary', onClick: () =>
      save({ name: name.value.trim(), path: exe.value.trim(), args: args.value }) }],
  });
}

export async function openRemoteApp(host) {
  if (isRemote() || !['darwin', 'win32'].includes(deck.platform)) return;
  const hostId = host.id;
  const rpc = (method, params = {}) => {
    if (closed || isRemote()) throw new Error('请从本机视角重新打开远程应用');
    return deck.core(`rdp.${method}`, { hostId, ...params });
  };
  const header = h('div.rdp-header.card');
  const bridgeRow = h('div.rdp-bridge', { 'aria-live': 'polite' });
  const guide = h('section.rdp-guide');
  const apps = h('section.rdp-apps');
  const advanced = h('div.rdp-advanced');
  const hint = h('div.rdp-note', { role: 'status' });
  const panel = h('div.rdp-panel', header, guide, apps, advanced, hint);
  let closed = false;
  let working = false;
  let probeError = '';
  let status, prefs, localClients, bridge;
  let scan = { installed: [], running: [], registered: [] };
  let tab = 'all';
  let bridgeRequest = 0;
  let offEvents = () => {};
  let offStatus = () => {};
  const win = modal({
    title: `远程应用 (RDP) · ${hostLabel(host)}`, size: 'wide', body: panel,
    actions: [{ label: '关闭' }], onClose: () => { closed = true; offEvents(); offStatus(); },
  });
  win.el.classList.add('rdp-dialog');

  async function work(action, pending) {
    if (closed || working) return false;
    working = true;
    hint.textContent = pending;
    try { await action(); return true; }
    catch (err) { if (!closed) errToast(err); return false; }
    finally { working = false; hint.textContent = ''; }
  }

  async function getBridge() {
    const seq = ++bridgeRequest;
    try {
      const list = await rpc('bridgeList');
      if (closed || seq !== bridgeRequest) return;
      bridge = list.find((item) => item.hostId === hostId);
    } catch {
      if (closed || seq !== bridgeRequest) return;
      bridge = null;
    }
    renderBridge();
  }

  function renderBridge() {
    bridgeRow.hidden = !bridge && !status?.readyForDesktop;
    put(clear(bridgeRow),
      h('span.rdp-bridge-title', 'SSH 通道'),
      bridge ? h('span.rdp-endpoint', `${bridge.localHost}:${bridge.localPort}`) : h('span', '打开连接时建立'),
      bridge ? h('span', `${bridge.activeConnections} 个活动连接`) : null,
      bridge ? btn('断开通道', { sm: true, icon: 'unplug', onClick: () => work(async () => {
        await rpc('bridgeClose');
        await getBridge();
      }, '正在断开通道…') }) : null);
  }

  async function scanApps() {
    scan = await rpc('apps');
    if (!closed) renderApps();
  }

  async function refresh() {
    probeError = '';
    try { status = await rpc('probe'); }
    catch (err) { status = null; probeError = errMsg(err); }
    if (closed) return;
    renderHeader();
    renderGuide();
    renderApps();
    renderAdvanced();
    await Promise.all([getBridge(), status?.readyForRemoteApp && prefs ? scanApps() : null]);
  }

  function renderHeader() {
    const stateLabel = !status ? (probeError ? '检测失败' : '正在检测') :
      !status.desktopSupported ? '不支持' : status.readyForDesktop ? '已就绪' : '未开启';
    const tone = status?.readyForDesktop ? ' ready' : status?.desktopSupported ? ' pending' : '';
    renderBridge();
    header.replaceChildren(h('div.rdp-header-top',
      h('div.rdp-host',
        h('span.rdp-host-icon', { 'aria-hidden': 'true' }, 'R'),
        h('div', h('h3', status?.caption || hostLabel(host)),
          h('div.rdp-labels',
            h('span', { class: 'rdp-status' + tone }, stateLabel),
            status?.remoteAppSupported ? h('span.rdp-status', policyLabel(status.allowListMode)) : null,
            status?.desktopSupported ? h('span.rdp-port', `RDP ${status.rdpPort}`) : null))),
      h('div.rdp-actions',
        btn('重新检测', { icon: 'rotate', onClick: () => work(refresh, '正在检测远端 RDP…') }),
        status?.remoteAppSupported ? btn('配置策略', { icon: 'settings', onClick: () => configure(false) }) : null,
        btn('打开完整桌面', { icon: 'laptop', kind: 'primary', disabled: !status?.readyForDesktop || !prefs,
          onClick: () => work(() => connect('desktop'), '正在准备远程桌面…') }))), bridgeRow);
  }

  function configure(wizard) {
    if (working || !status?.remoteAppSupported) return;
    configureDialog(host, status, wizard, async (options, previewOnly) => {
      const result = await rpc('configure', { ...options, previewOnly });
      if (result.manualScript) { await copyText(result.manualScript); return true; }
      toast('已更新远程桌面配置', 'ok');
      return work(refresh, '正在复核远端 RDP…');
    });
  }

  function renderGuide() {
    const issues = status?.issues ?? (probeError ? [probeError] : []);
    guide.hidden = !issues.length;
    put(clear(guide), h('div.rdp-guide-text',
      h('h3', status?.isHome ? 'Windows Home 无法作为 RDP 服务端' :
        status?.desktopSupported ? '连接前需要处理' : '无法使用远程应用'),
      status?.isHome ? null : h('ul', issues.map((issue) => h('li', issue)))),
    status?.remoteAppSupported ? btn(status.isAdmin ? '一键开启并配置' : '复制管理员配置脚本', {
      icon: status.isAdmin ? 'settings' : 'copy', kind: 'primary', onClick: () => configure(true),
    }) : null);
  }

  async function savePrefs(next) {
    if (closed || isRemote()) throw new Error('请从本机视角重新打开远程应用');
    prefs = await deck.invoke('rdp:prefsSave', hostId, next);
  }

  async function connect(mode, app = undefined, doExport = false) {
    if (closed || isRemote()) throw new Error('请从本机视角重新打开远程应用');
    const result = await deck.invoke(doExport ? 'rdp:export' : 'rdp:launch',
      { hostId, mode, app, settings: prefs.settings });
    if (result.canceled) return;
    await getBridge();
    if (!closed) toast(doExport ? (result.bridge ? '已导出 .rdp，连接依赖当前 SSH 通道' : '已导出 .rdp') : '已交给本机 RDP 客户端', 'ok');
  }

  async function openApp(app) {
    if (!app.alias && status.allowListMode === 'allowlist') {
      const alias = await makeAlias(app);
      if (closed || !await confirmBox({
        title: '注册白名单并打开', okText: '注册并打开',
        message: h('div.rdp-form', production(host), h('p', `在 ${hostLabel(host)} 的 RemoteApp 白名单新增 ${alias}。`),
          h('p.rdp-change-path', app.path), h('p', app.args ? '固定参数 · ' + app.args : '此条目禁止传入启动参数。'),
          h('p.rdp-note', '应用会使用此别名启动。')),
      })) return;
      const result = await rpc('registerApp', { ...app, alias });
      if (!result.ok) throw new Error('需要在目标机以管理员权限注册应用');
      app = { ...app, alias };
      await scanApps().catch(errToast);
    }
    await connect('app', app);
  }

  async function revoke(app) {
    if (!await confirmBox({
      title: '撤销应用放行', okText: '撤销放行', danger: true,
      message: h('div.rdp-form', production(host),
        h('p', `从 ${hostLabel(host)} 的 RemoteApp 白名单删除 ${app.alias}。`),
        h('p.rdp-change-path', app.path)),
    })) return;
    const result = await rpc('unregisterApp', { alias: app.alias });
    if (!result.ok) throw new Error('需要目标机管理员权限');
    await scanApps();
    await getBridge();
  }

  const search = input({ type: 'search', placeholder: '搜索名称、路径或窗口标题', 'aria-label': '搜索应用' });
  const list = h('div.rdp-list');
  search.addEventListener('input', renderList);
  const tabs = seg(TABS, tab, (value) => { tab = value; renderList(); });

  function editCustom(current) {
    if (working) return;
    appEditor(async (app) => {
      const next = prefs.customApps.filter((item) => (!current || appKey(item) !== appKey(current)) && appKey(item) !== appKey(app));
      await savePrefs({ ...prefs, customApps: [...next, app] });
      renderList();
    }, current);
  }

  function renderApps() {
    apps.hidden = !status?.readyForRemoteApp || !prefs;
    if (apps.hidden) return;
    apps.replaceChildren(h('div.rdp-toolbar', search, tabs, btn('添加自定义应用', { sm: true, icon: 'plus', onClick: () => editCustom(undefined) })), list,
      h('details.rdp-details', h('summary', '关于远程会话'),
        h('p.rdp-note', 'RDP 凭据由系统客户端处理。连接 Windows 桌面版可能锁定目标机的本地屏幕。'),
        status.editionId.startsWith('Server') ? null :
          h('p.rdp-note', '微软正式支持在 Windows Server 上发布 RemoteApp。Windows 桌面版的窗口模式取决于系统版本，完整桌面仍可单独打开。')));
    renderList();
  }

  function renderList() {
    if (apps.hidden || !prefs) return;
    const favs = new Set(prefs.favorites);
    const query = search.value.trim().toLowerCase();
    const runningPaths = new Set(scan.running.map((app) => app.path.toLowerCase()));
    const catalog = mergeApps(scan, prefs.customApps);
    const collection = tab === 'running' ? scan.running : tab === 'favs' ? catalog.filter((app) => favs.has(appKey(app))) : catalog;
    const visible = collection.filter((app) => [app.name, app.path, app.title].some((text) => text?.toLowerCase().includes(query)));
    list.replaceChildren(...visible.map((app) => {
      const key = appKey(app);
      const starred = favs.has(key);
      const allowed = status.allowListMode === 'disabled' || !!app.alias;
      const canOpen = allowed || status.isAdmin;
      const custom = prefs.customApps.find((item) => appKey(item) === key);
      return h('div.rdp-app',
        h('span.rdp-initial', { 'aria-hidden': 'true' }, avatarInitial(app.name.trim()) || 'A'),
        h('div.rdp-app-info', h('div.rdp-app-title', h('strong', app.name), app.alias ? h('span.rdp-status.ready', '已放行') : null,
          runningPaths.has(app.path.toLowerCase()) ? h('span.rdp-status', '运行中') : null),
        h('div.rdp-app-path', { title: app.path }, app.path),
        app.title ? h('div.rdp-note', { title: app.title }, app.title) : null),
        h('div.rdp-app-actions',
          h('button.btn.sm.ghost.rdp-favorite', { type: 'button', title: starred ? '取消收藏' : '加入收藏',
            'aria-label': '收藏 ' + app.name, 'aria-pressed': String(starred), onclick: () => work(async () => {
              await savePrefs({ ...prefs, favorites: starred ? prefs.favorites.filter((id) => id !== key) : [...prefs.favorites, key] });
              renderList();
            }, '正在保存收藏…') }, starred ? '★' : '☆'),
          custom ? btn('编辑', { sm: true, kind: 'ghost', onClick: () => editCustom(custom) }) : null,
          app.alias && status.isAdmin ? btn('撤销放行', { sm: true, kind: 'ghost',
            onClick: () => work(() => revoke(app), '正在更新应用放行…') }) : null,
          allowed ? btn('导出', { sm: true, kind: 'ghost', title: '导出 .rdp 文件',
            onClick: () => work(() => connect('app', app, true), '正在导出应用连接…') }) : null,
          btn(allowed ? '打开窗口' : canOpen ? '注册并打开' : '需要放行', { sm: true, disabled: !canOpen,
            onClick: () => work(() => openApp(app), '正在准备远程应用…') })));
    }));
    if (!visible.length) list.append(h('p.rdp-empty', query ? '没有匹配的应用。' : tab === 'favs' ? '收藏的应用会出现在这里。' :
      tab === 'running' ? '当前没有可读取的窗口。' : '没有扫描到应用。可添加自定义 .exe。'));
  }

  const connectionDetails = h('details.rdp-details');
  function renderAdvanced() {
    advanced.hidden = !status?.desktopSupported || !prefs || !localClients;
    if (advanced.hidden) return;
    const { settings } = prefs;
    const usable = localClients.clients.filter((client) => client.available);
    const systemDefault = usable.find((client) => client.isDefault);
    const clientChoices = [{ value: 'auto', label: systemDefault ? `系统默认（${systemDefault.name}）` : '系统默认' },
      ...usable.map((client) => ({ value: client.id, label: client.name }))];
    const change = (patch) => work(async () => {
      try { await savePrefs({ ...prefs, settings: { ...prefs.settings, ...patch } }); }
      finally { renderAdvanced(); }
    }, '正在保存连接设置…');
    const client = select(clientChoices, settings.clientId, {
      ...propsFor('rdp-client', '本机 RDP 客户端'), onchange: (e) => change({ clientId: e.target.value }),
    });
    if (!clientChoices.some((item) => item.value === settings.clientId)) {
      client.prepend(h('option', { disabled: true, value: '' }, '之前选择的客户端不可用'));
      client.value = '';
    }
    const scale = select([100, 125, 150, 175, 200].map((n) => ({ value: n, label: n + '%' })), settings.scale,
      { ...propsFor('rdp-scale', '显示缩放'), onchange: (e) => change({ scale: Number(e.target.value) }) });
    put(clear(connectionDetails), h('summary', '高级连接设置'),
      h('div.rdp-advanced-grid', field('本机客户端', client), field('显示缩放', scale),
        checkbox('经 SSH 隧道转发（推荐）', settings.transport === 'ssh', '', (on) => change({ transport: on ? 'ssh' : 'direct' })),
        checkbox('共享剪贴板', settings.clipboard, '', (on) => change({ clipboard: on })),
        checkbox('使用多显示器', settings.multimon, '', (on) => change({ multimon: on }))),
      settings.transport === 'direct' ? h('p.callout.warn', '直连要求本机可达目标地址与 RDP 端口，并由管理员处理防火墙访问。') :
        h('p.rdp-note', '经 SSH 导出的 .rdp 文件依赖当前本机通道。'),
      h('div.rdp-actions', btn('导出桌面 .rdp', { icon: 'exportFile', sm: true, disabled: !status.readyForDesktop,
        onClick: () => work(() => connect('desktop', undefined, true), '正在导出桌面连接…') })));
    put(clear(advanced), connectionDetails,
      deck.platform === 'win32' && !systemDefault ?
        h('p.rdp-client-note', '未找到可用的默认关联，自动模式将使用 Windows 远程桌面连接 (mstsc)。') :
        !localClients.hasHandler ?
        h('p.rdp-client-note', '未检测到可打开 .rdp 文件的程序，可安装 RDP 客户端或导出连接文件。',
          deck.platform === 'darwin' ? btn('前往 App Store', { kind: 'ghost', sm: true,
            onClick: () => deck.invoke('app:openExternal', WINDOWS_APP).catch(errToast) }) : null) : null);
  }

  offEvents = deck.on('core:event', (name, data) => {
    if (name === 'rdp.bridge' && data.hostId === hostId) getBridge();
  });
  offStatus = deck.on('core:status', (data) => {
    if (data.up) getBridge();
    else { bridgeRequest++; bridge = null; renderBridge(); }
  });
  renderHeader();
  renderGuide();
  apps.hidden = advanced.hidden = true;
  await work(async () => {
    try { [prefs, localClients] = await Promise.all([deck.invoke('rdp:prefsGet', hostId), deck.invoke('rdp:clients')]); }
    catch (err) { if (!closed) errToast(err); }
    if (!closed) await refresh();
  }, '正在检测远端 RDP…');
}
