// Settings → 智能体接入（MCP）: switch, port, API key, permissions, how to connect each client,
// and the activity log.
import { h, clear, put, btn, input, select, toggle, seg, modal, toast, errToast, errMsg, confirmBox, copyText, iconBtn, checkbox, toggleClass } from './ui.js';
import { S, subscribe, hostLabel, hostAddr, remoteDefs, cfgOf } from './store.js';
import { createTrustPanel } from './mcp-trusts.js';

const deck = window.deck;
const isWin = deck.platform === 'win32';
let info = null;
let key = '';
let client = 'claude';
let showReads = false;
let disposeSection = null;

const TOOL_LABEL = {
  get_status: '查看状态', list_hosts: '列出主机', list_tunnels: '列出隧道', get_logs: '读取日志', check_port: '检查端口',
  start_tunnel: '启动隧道', stop_tunnel: '停止隧道', test_host: '测试连接',
  create_host: '添加主机', update_host: '修改主机', delete_host: '删除主机',
  create_tunnel: '新建隧道', update_tunnel: '修改隧道', delete_tunnel: '删除隧道', run_command: '执行命令',
  list_terminals: '列出终端', open_terminal: '打开终端', terminal_send: '终端输入', terminal_read: '读取终端', close_terminal: '关闭终端',
  list_files: '列出文件', upload_file: '上传', download_file: '下载', transfer_status: '查看传输', sync_folder: '同步文件夹',
  host_stats: '读取主机监控', revoke_trust: '撤销免确认授权',
  list_containers: '列出容器', container_logs: '读取容器日志', container_action: '操作容器',
};
const READS = new Set(['get_status', 'list_hosts', 'list_tunnels', 'get_logs', 'check_port', 'list_terminals', 'terminal_read', 'list_files', 'transfer_status', 'list_containers', 'container_logs', 'host_stats']);

const set = (patch) => deck.invoke('cfg:setSettings', { mcp: patch }).catch(errToast);
const masked = (k) => (k ? `${k.slice(0, 4)}${'•'.repeat(12)}${k.slice(-4)}` : '（未生成）');
const hhmmss = (t) => { const d = new Date(t); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':'); };

function snippets(m, k) {
  const url = `http://127.0.0.1:${m.port}/mcp`;
  const auth = m.requireKey ? `Bearer ${k}` : null;
  const curl = isWin
    ? `curl.exe -s ${url} -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream"${auth ? ` -H "Authorization: ${auth}"` : ''} -d "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/list\\"}"`
    : `curl -s ${url} \\\n  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream"${auth ? ` \\\n  -H "Authorization: ${auth}"` : ''} \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
  return {
    claude: {
      note: '在终端运行一次。--scope user 对所有项目生效，去掉则仅当前项目。',
      code: `claude mcp add --transport http --scope user soleil ${url}${auth ? ` --header "Authorization: ${auth}"` : ''}`,
    },
    codex: {
      note: '添加到 ~/.codex/config.toml 后重启 Codex。',
      code: `[mcp_servers.soleil]\nurl = "${url}"${auth ? `\nhttp_headers = { Authorization = "${auth}" }` : ''}`,
    },
    cursor: {
      note: '合并到 ~/.cursor/mcp.json；仅用于单个项目时放在项目的 .cursor/mcp.json。',
      code: JSON.stringify({ mcpServers: { 'soleil': { url, ...(auth ? { headers: { Authorization: auth } } : {}) } } }, null, 2),
    },
    desktop: {
      note: `Claude Desktop 仅支持本地程序，需经 Soleil 内置桥接程序接入。合并到 ${info ? info.claudeDesktopConfig : 'claude_desktop_config.json'} 后重启 Claude Desktop。Soleil 移动位置后需重新复制。`,
      code: JSON.stringify({ mcpServers: { 'ssh-deck': { command: info ? info.exe : '', args: [info ? info.shim : ''], env: { ELECTRON_RUN_AS_NODE: '1', SSHDECK_MCP_URL: url, ...(m.requireKey ? { SSHDECK_MCP_KEY: k } : {}) } } } }, null, 2),
    },
    other: {
      note: 'Streamable HTTP（MCP 2025-06-18，兼容 2025-03-26），仅返回 JSON，不使用 SSE。API Key 通过 Authorization: Bearer 请求头传递（也支持 X-API-Key）。curl 示例：',
      code: curl,
    },
  };
}

function codeBlock(shown, real) {
  const copy = iconBtn('copy', '复制（含真实 Key）', () => copyText(real, copy));
  return h('div.snippet', h('pre.mono.sel', shown), copy);
}

function statusLine(m, st) {
  if (!m.enabled) return h('span.mcp-status', h('span.dot'), '已关闭');
  if (!st) return h('span.mcp-status', h('span.dot.starting'), '等待后台核心…');
  if (st.error) return h('span.mcp-status.err', h('span.dot.error'), st.error);
  if (!st.listening) return h('span.mcp-status', h('span.dot.starting'), '正在启动…');
  const recent = (st.sessions || []).filter((x) => Date.now() - x.lastSeen < 10 * 60 * 1000);
  return h('span.mcp-status', h('span.dot.running'), `正在监听 ${m.lan ? '0.0.0.0' : '127.0.0.1'}:${m.port}`,
    recent.length ? h('span.muted', ` · 近 10 分钟连接：${recent.map((x) => x.client).join('、')}`) : h('span.muted', ' · 暂无连接记录'));
}

function activityRow(a) {
  const x = a.args || {};
  const what = x.command || x.input || x.keys || x.tunnel || x.target
    || (x.localPath ? `${x.localPath} → ${x.host}:${x.remoteDir}` : '') || (x.remotePath ? `${x.host}:${x.remotePath} → ${x.localDir}` : '')
    || (a.tool === 'revoke_trust' ? x.all ? `全部（${x.count} 条）` : x.grantId : '')
    || (x.path ? `${x.host}:${x.path}` : '') || x.name || x.host || x.terminal || x.transfer || (x.port ? `端口 ${x.port}` : '');
  const badge = !a.ok
    ? (a.confirm === 'denied' ? h('span.badge.amber', '已拒绝') : h('span.badge.red', { title: a.error || '' }, '失败'))
    : a.confirm === 'user' ? h('span.badge.green', '已确认')
      : a.confirm === 'trusted' ? h('span.badge.green', '免确认')
        : h('span.badge', a.confirm === 'off' ? '未询问' : '成功');
  return h('div.act-row',
    h('span.t', hhmmss(a.t)),
    h('span.act-client.ellipsis', a.client),
    h('span.act-what.ellipsis', { title: a.error ? `${what}\n${a.error}` : what }, h('b', TOOL_LABEL[a.tool] || a.tool), what ? ` ${what}` : '', a.machine && a.machine !== '本机' ? h('span.muted', ` @${a.machine}`) : null),
    !a.ok && a.confirm === 'off' ? h('span.row', badge, h('span.badge', '未询问')) : badge);
}

async function showAllActivity() {
  const box = h('div.act-list.tall', '读取中…');
  modal({
    title: '智能体活动记录', size: 'wide', body: box,
    actions: [
      { label: '打开审计日志文件夹', left: true, icon: 'folder', onClick: () => { deck.invoke('app:openPath', S.info.logDir); return false; } },
      { label: '关闭', kind: 'primary' },
    ],
  });
  try {
    const list = await deck.core('mcp.activity', { limit: 300 });
    clear(box);
    if (!list.length) box.textContent = '暂无记录';
    for (const a of list) box.append(activityRow(a));
  } catch (err) { box.textContent = err.message; }
}

// Two prompts before agents may drive terminals.
async function enableTerminals() {
  const first = await confirmBox({
    title: '允许智能体操作终端',
    message: h('div',
      h('p', '开启后，智能体可在选定主机上打开终端、输入任意命令并读取输出，也能操作这些主机上已打开的终端。'),
      h('p', '权限等同于登录用户：可修改、删除文件，安装软件，或借 sudo 提权。'),
      h('p.muted', '打开终端和输入命令按终端确认设置执行。')),
    okText: '继续', danger: true,
  });
  if (!first) return false;
  return confirmBox({
    title: '再次确认',
    message: '仅对信任的智能体开启。开启后请在下方勾选允许接管终端的主机，未勾选的主机不受影响。',
    okText: '我已了解，开启', danger: true,
  });
}

function confirmationRow(row, { label, detail, setting, checked, allowed, message }) {
  let saving = false;
  const control = toggle(checked, async (on) => {
    if (!allowed || saving) return;
    saving = true;
    input.disabled = true;
    try {
      if (!on) {
        input.checked = true;
        if (!(await confirmBox({ title: '关闭' + label + '确认', message, okText: '关闭确认', danger: true }))) return;
      }
      if (!allowed) return;
      const saved = await set({ [setting]: on });
      input.checked = saved?.mcp[setting] ?? !on;
    } finally {
      saving = false;
      input.disabled = !allowed;
    }
  });
  const input = control.querySelector('input');
  input.setAttribute('aria-label', label + '需确认');
  const element = row(label + '需确认', detail, control);
  const setAllowed = (on) => {
    allowed = on;
    input.disabled = !on || saving;
    toggleClass(element, 'disabled', !on);
  };
  setAllowed(allowed);
  return { element, setAllowed };
}

function capabilityToggle(allowed, setting, confirmEnable, setChildAllowed) {
  const control = toggle(allowed, async (on) => {
    input.disabled = true;
    if (on) input.checked = allowed;
    else setChildAllowed(false);
    try {
      if (on && !(await confirmEnable())) return;
      const saved = await set({ [setting]: on });
      allowed = saved?.mcp[setting] ?? allowed;
    } finally {
      input.checked = allowed;
      input.disabled = false;
      setChildAllowed(allowed);
    }
  });
  const input = control.querySelector('input');
  return control;
}

// Hosts agents may use (terminals and file transfer), per machine.
function terminalHostsCard(m) {
  const card = h('div.card.set-card');
  const allowed = m.terminalHosts || {};
  // The settings page is not redrawn while a checkbox has focus, so `allowed` goes stale after the
  // first click: build each change on the last value sent (or the stored one), never on `allowed`.
  let latest = null;
  const save = (machine, id, on) => {
    const base = latest || (S.local.cfg.settings.mcp || {}).terminalHosts || {};
    const cur = new Set(base[machine] || []);
    if (on) cur.add(id); else cur.delete(id);
    latest = { ...base, [machine]: [...cur] };
    set({ terminalHosts: latest });
  };
  const group = (machine, title, hosts) => {
    const list = h('div.host-checks');
    for (const x of hosts) {
      list.append(checkbox(h('span', hostLabel(x), h('span.mono.muted', `  ${hostAddr(x)}`)), (allowed[machine] || []).includes(x.id), null, (on) => save(machine, x.id, on)));
    }
    if (!hosts.length) list.append(h('span.muted', '无主机'));
    return h('div.set-row.col', h('div.label', h('b', title)), list);
  };
  card.append(group('local', '本机', S.local.cfg.hosts));
  for (const d of remoteDefs()) {
    const cached = cfgOf(d.id);
    if (cached) { card.append(group(d.id, d.name, cached.hosts || [])); continue; }
    const slot = h('div.set-row', h('div.label', h('b', d.name), h('span', '远程机器的主机需连接后加载')),
      h('div.ctl', btn('加载', { sm: true, onClick: async () => {
        try {
          await deck.core('remote.connect', { id: d.id });
          const cfg = await deck.core('remote.call', { id: d.id, method: 'cfg.get', params: [] });
          S.remotes[d.id] = { ...(S.remotes[d.id] || {}), cfg };
          slot.replaceWith(group(d.id, d.name, cfg.hosts || []));
        } catch (err) { toast(`${d.name}：${errMsg(err)}`, 'error'); }
      } })));
    card.append(slot);
  }
  const n = Object.values(allowed).reduce((a, l) => a + l.length, 0);
  const what = ['资源监控', m.allowTerminal ? '终端' : '', m.allowFiles ? '文件传输' : '', m.allowContainers ? '容器管理' : ''].filter(Boolean).join('、');
  card.prepend(h('div.set-row', h('div.label', h('b', '智能体可操作的主机'),
    h('span', n ? `已选 ${n} 台，仅这些主机可由智能体使用${what}。${m.allowTerminal ? '智能体打开的终端会出现在「终端」页，标签带智能体标记。' : ''}` : `尚未选择主机，智能体无法使用${what}。`))));
  return card;
}

export function mcpSection(row) {
  disposeSection?.();
  const m = S.local.cfg.settings.mcp;
  const wrap = h('div');
  const statusEl = h('div.row', { style: { flexWrap: 'wrap' } });
  const renderStatus = () => clear(statusEl).append(statusLine(m, S.local.state && S.local.state.mcp));
  renderStatus();

  const port = input({ value: m.port, mono: true, inputmode: 'numeric', style: { width: '90px' } });
  port.addEventListener('change', () => {
    const p = Math.round(+port.value);
    if (!(p >= 1024 && p <= 65535)) { toast('端口范围为 1024–65535', 'error'); port.value = m.port; return; }
    set({ port: p });
  });

  const keyText = h('span.mono.muted', masked(key));
  const copyKey = iconBtn('copy', '复制 API Key', () => deck.invoke('cfg:mcpKey').then((key) => copyText(key, copyKey)).catch(errToast));
  const keyCtl = h('div.row',
    keyText,
    copyKey,
    btn('重新生成', {
      sm: true, onClick: async () => {
        if (!(await confirmBox({ title: '重新生成 API Key', message: '旧 Key 将立即失效，已接入的智能体需更换新 Key。', okText: '重新生成' }))) return;
        key = await deck.invoke('cfg:mcpKey', true);
        toast('已生成新的 API Key', 'ok');
        renderSnippet();
        keyText.textContent = masked(key);
      },
    }));

  const level = seg([
    { value: 'read', label: '只读' },
    { value: 'control', label: '控制隧道' },
    { value: 'full', label: '完全管理' },
  ], m.level, (v) => set({ level: v }));
  const levelHint = {
    read: '仅查看主机、隧道、连接状态和日志。',
    control: '查看，并可启停已有隧道、测试连接。',
    full: '全部权限，含新建、修改、删除主机和隧道。',
  };

  // connection instructions
  const snippetBox = h('div');
  const renderSnippet = () => {
    const shown = snippets(m, masked(key));
    const real = snippets(m, key);
    clear(snippetBox).append(h('p.muted.snip-note', shown[client].note), codeBlock(shown[client].code, real[client].code));
  };
  const clients = seg([
    { value: 'claude', label: 'Claude Code' },
    { value: 'codex', label: 'Codex' },
    { value: 'cursor', label: 'Cursor' },
    { value: 'desktop', label: 'Claude Desktop' },
    { value: 'other', label: '其他' },
  ], client, (v) => { client = v; renderSnippet(); });
  renderSnippet();

  // activity
  const actBox = h('div.act-list');
  let acts = [];
  const renderActs = () => {
    clear(actBox);
    const list = acts.filter((a) => showReads || !READS.has(a.tool)).slice(0, 8);
    if (!list.length) actBox.append(h('div.muted.act-empty', acts.length ? '近期仅有查询操作' : '暂无操作记录'));
    for (const a of list) actBox.append(activityRow(a));
  };
  deck.core('mcp.activity', { limit: 100 }).then((l) => { acts = l; renderActs(); }).catch(() => {});
  renderActs();

  const terminalConfirmation = confirmationRow(row, {
    label: '终端操作',
    detail: '关闭后，选定主机上的常规终端操作免确认。自动输入切换用户的密码及关闭其他会话的终端仍遵循总开关。',
    setting: 'confirmTerminal', checked: m.confirmTerminal, allowed: m.allowTerminal,
    message: '关闭后，智能体在选定主机上打开终端、输入命令均无需弹窗。',
  });
  const fileConfirmation = confirmationRow(row, {
    label: '文件传输',
    detail: '关闭后，选定主机上的常规上传和下载免确认。敏感路径传输仍遵循总开关。',
    setting: 'confirmFiles', checked: m.confirmFiles, allowed: m.allowFiles,
    message: '关闭后，智能体在选定主机上上传或下载普通文件无需弹窗。',
  });
  const termToggle = capabilityToggle(m.allowTerminal, 'allowTerminal', enableTerminals, terminalConfirmation.setAllowed);
  const filesToggle = capabilityToggle(m.allowFiles, 'allowFiles', () => confirmBox({
    title: '允许智能体传输文件',
    message: h('div',
      h('p', '开启后，智能体可在选定主机与本机之间上传、下载文件和文件夹，同名文件会被覆盖。'),
      h('p', '本机一侧不限目录：智能体可上传本机任意文件，也可写入本机任意文件夹。')),
    okText: '开启', danger: true,
  }), fileConfirmation.setAllowed);
  const trustDuration = select([
    { value: 10, label: '10 分钟' },
    { value: 30, label: '30 分钟' },
    { value: 120, label: '2 小时' },
    { value: 480, label: '8 小时' },
    { value: 'exit', label: '直到 Soleil 退出' },
  ], m.trustMinutes, { 'aria-label': '免确认时长' });
  trustDuration.addEventListener('change', async () => {
    trustDuration.disabled = true;
    try {
      const value = trustDuration.value;
      const saved = await set({ trustMinutes: value === 'exit' ? value : Number(value) });
      trustDuration.value = String(saved?.mcp.trustMinutes ?? m.trustMinutes);
    } finally { trustDuration.disabled = false; }
  });

  const card = h('div.card.set-card',
    row('启用 MCP 服务', '供 Claude Code、Codex、Cursor 等智能体通过 MCP 查看和配置本机及远程机器的主机、隧道和代理。服务运行于后台核心，轻量模式下可用。',
      toggle(m.enabled, (v) => set({ enabled: v }))));
  if (m.enabled) {
    put(card,
      h('div.set-row', h('div.label', h('b', '状态'), statusEl),
        h('div.ctl', btn('测试连接', {
          sm: true, icon: 'zap', onClick: async () => {
            const r = await deck.invoke('cfg:mcpTest');
            if (r.ok) toast(`连接正常：${r.tools.length} 个工具 · 协议 ${r.protocol} · ${r.ms} ms`, 'ok');
            else toast(`连接失败：${r.error}`, 'error');
          },
        }))),
      row('端口', `地址：http://127.0.0.1:${m.port}/mcp`, port),
      row('启用 API Key', m.lan ? '允许局域网访问时必须启用' : '关闭后本机任何程序均可操作 Soleil，不建议关闭', toggle(m.requireKey, (v) => set({ requireKey: v }))),
      m.requireKey ? row('API Key', '仅保存于本机，不随配置导出', keyCtl) : null,
      h('div.set-row.col', h('div.label', h('b', '权限'), h('span', levelHint[m.level])), level),
      row('允许代理', '允许智能体新建和启动 SOCKS/HTTP 代理及反向代理。代理会改变流量出口，默认关闭。',
        toggle(m.allowProxy, (v) => set({ allowProxy: v }))),
      row('允许在服务器上执行命令', '提供 run_command 工具，在已保存的主机上执行命令并返回输出。总开关开启时，每条命令均需确认。',
        toggle(m.allowExec, (v) => set({ allowExec: v }))),
      row('允许操作终端', '提供打开终端、输入命令和读取输出的工具，仅限选定主机。高危，开启前需两次确认。',
        termToggle),
      terminalConfirmation.element,
      row('允许传输文件', '提供目录浏览、上传、下载和同步，仅限选定主机，本机一侧可读写任意路径。同步执行、服务器间直传和断点续传逐次确认。',
        filesToggle),
      fileConfirmation.element,
      row('允许管理容器', '提供列出容器、读取容器日志，以及启动、停止、重启、删除容器的工具，仅限选定主机。容器日志可能含敏感信息；启停和删除每次确认。',
        toggle(m.allowContainers, (v) => set({ allowContainers: v }))),
      row('重要操作需确认', '总开关。关闭后，仅同步执行、服务器间直传和断点续传仍强制确认。轻量模式下，需要确认的操作会被拒绝。',
        toggle(m.confirm, (v) => set({ confirm: v }))),
      row('免确认时长', '适用于可免确认的终端、文件传输以及主机和隧道改动。更改时长后需重新确认。', trustDuration),
      row('允许局域网访问', '监听 0.0.0.0，供局域网内其他电脑接入。须启用 API Key；HTTP 未加密，仅限可信网络。',
        toggle(m.lan, (v) => set({ lan: v }))));
  }
  const trustPanel = createTrustPanel();
  trustPanel.refresh(S.local.state?.mcp);
  wrap.append(card, trustPanel.element);
  if (m.enabled) wrap.append(h('div.section-title', '主机范围'), terminalHostsCard(m));

  if (m.enabled) {
    wrap.append(
      h('div.section-title', '接入方式'),
      h('div.card.set-card.snip-card', h('div', { style: { padding: '14px 0 4px' } }, clients), snippetBox),
      h('div.section-title.row', '智能体活动', h('span.grow'),
        h('label.check.inline', h('input', { type: 'checkbox', checked: showReads, onchange: (e) => { showReads = e.target.checked; renderActs(); } }), h('span', '含只读查询')),
        btn('全部…', { sm: true, onClick: showAllActivity }),
        btn('清空', { sm: true, onClick: async () => {
          if (!(await confirmBox({ title: '清空智能体活动', message: '删除全部智能体活动记录？此操作不可撤销。', okText: '清空', danger: true }))) return;
          try { await deck.core('mcp.clearActivity'); acts = []; renderActs(); } catch (err) { errToast(err); }
        } })),
      h('div.card.set-card', actBox));
  }

  if (m.enabled && !info) deck.invoke('cfg:mcpInfo').then((x) => { info = x; renderSnippet(); }).catch(() => {});
  if (m.enabled && m.requireKey && !key) deck.invoke('cfg:mcpKey').then((k) => { key = k; keyText.textContent = masked(k); renderSnippet(); }).catch(() => {});

  const off = subscribe((kind, data) => {
    if (!wrap.isConnected) { disposeSection(); return; }
    if (kind === 'state' || kind === 'local-state') {
      renderStatus();
      trustPanel.refresh(S.local.state?.mcp);
    }
    if (kind === 'mcp') {
      if (data && data.cleared) acts = []; else if (data) acts.unshift(data);
      renderActs();
    }
  });
  disposeSection = () => { off(); trustPanel.dispose(); disposeSection = null; };
  return wrap;
}
