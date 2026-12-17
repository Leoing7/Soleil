// @ts-check
import { nbItems } from '../notebook-data.js';
import { encodeQr, createQrSvg } from '../qr.js';
import { S } from '../store.js';
import { btn, checkbox, errMsg, h, modal, toast } from '../ui.js';

/** @typedef {{id: string, state: string, expiresAt?: number}} ShareStatus */
/** @typedef {{id: string, address: string, hostIds: string[], tunnelIds: string[], includeNotebook: boolean, includePasswords: boolean, includePrivateKeys: boolean}} ShareOptions */
/** @typedef {{interfaces(): Promise<{name: string, address: string}[]>, start(options: ShareOptions): Promise<ShareStatus & {uri: string}>, status(id: string): Promise<ShareStatus>, stop(id: string): Promise<ShareStatus>}} ShareBridge */

const failures = {
  delivered: '已送达手机',
  expired: '配对已过期，请重新生成二维码',
  stopped: '传输已停止',
  failed: '传输未完成，请重新生成二维码',
  idle: '传输已结束',
};
let dialogOpen = false;

function choiceList(title, rows, selected, onChange) {
  const toggle = btn('全选', { sm: true, onClick: () => {
    const check = picked.size !== entries.length;
    for (const [id, element] of entries) {
      element.input.checked = check;
      if (check) picked.add(id); else picked.delete(id);
    }
    update();
  } });
  const picked = new Set(rows.filter(({ id }) => selected.includes(id)).map(({ id }) => id));
  const entries = rows.map(({ id, label }) => [id, checkbox(label, picked.has(id), null, (checked) => {
    if (checked) picked.add(id); else picked.delete(id);
    update();
  })]);
  function update() {
    toggle.textContent = picked.size === entries.length ? '清除' : '全选';
    onChange();
  }
  toggle.textContent = picked.size === entries.length ? '清除' : '全选';
  const list = h('div.host-checks', { style: { overflowY: 'auto', maxHeight: '145px' } }, entries.map(([, element]) => element));
  return {
    picked,
    element: h('section.field', { 'aria-label': title },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, h('strong', title), rows.length ? toggle : null),
      rows.length ? list : h('div.hint', '暂无配置')),
  };
}

function relatedHosts(hosts, tunnels, pickedHosts, pickedTunnels) {
  const seen = new Set(pickedHosts);
  const toVisit = [...pickedHosts];
  for (const tunnel of tunnels) if (pickedTunnels.has(tunnel.id)) {
    toVisit.push(tunnel.hostId, ...(tunnel.viaHostIds || []));
  }
  const visited = new Set();
  while (toVisit.length) {
    const id = toVisit.pop();
    if (!id || visited.has(id)) continue;
    const host = hosts.get(id);
    if (!host) continue;
    visited.add(id);
    seen.add(id);
    toVisit.push(host.jumpHostId);
  }
  return [...seen].filter((id) => !pickedHosts.has(id)).map((id) => hosts.get(id));
}

/** @param {{hostIds?: string[], tunnelIds?: string[]}} [initial] */
export function openShareMobile({ hostIds = [], tunnelIds = [] } = {}) {
  if (dialogOpen) return;
  const deck = /** @type {Window['deck'] & {share?: ShareBridge}} */ (window.deck);
  if (!deck.share) { toast('当前版本无法启动手机配对', 'error'); return; }
  const share = deck.share;
  const config = S.local.cfg;
  const hosts = config?.hosts || [];
  const tunnels = config?.tunnels || [];
  if (!hosts.length && !tunnels.length) { toast('当前没有可传送到手机的本机配置'); return; }

  dialogOpen = true;
  let closed = false;
  let id = '';
  let uri = '';
  let expiresAt = 0;
  let frame = 0;
  let ready = false;
  let busy = false;

  const screen = h('div');
  const setupMessage = h('div.hint', { role: 'status' });
  const selectionMessage = h('div.hint', { role: 'status' });
  const included = h('div.hint');
  const network = /** @type {HTMLSelectElement} */ (h('select.input', { disabled: true, id: 'share-mobile-network' }));
  const notebookLabel = h('span', '同时发送笔记本（' + nbItems().length + ' 条）');
  const notebook = checkbox(notebookLabel, false, '需接收端支持笔记本。', null);
  notebook.input.disabled = nbItems().length === 0;
  const passwords = checkbox('携带密码和口令', false, '包括主机密码、私钥口令、隧道代理密码和所选笔记本的密码。', null);
  const privateKeys = checkbox('携带引用的私钥文件', false, '只在确认接收手机可信时勾选。', null);
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const hostNames = (host) => host.name || host.host;
  const hostChoices = choiceList('主机', hosts.map((host) => ({ id: host.id, label: hostNames(host) })), hostIds, refreshChoices);
  const tunnelChoices = choiceList('隧道', tunnels.map((tunnel) => ({ id: tunnel.id, label: tunnel.name || String(tunnel.bindPort) })), tunnelIds, refreshChoices);
  const controls = /** @type {HTMLFieldSetElement} */ (h('fieldset.form', { style: { border: '0', margin: '0', padding: '0', minWidth: '0' } },
    h('div.field', h('label', { for: network.id }, '局域网网卡'), network),
    hostChoices.element, tunnelChoices.element, included, notebook, passwords, privateKeys));
  const setup = h('div.form',
    h('p', '在手机的 Soleil 中打开「设置 → 扫码从电脑导入」。选择两台设备能互通的网络。'), selectionMessage, setupMessage, controls);

  const qr = h('div', { style: { textAlign: 'center' } });
  const shareMessage = h('p', { role: 'status' });
  const countdown = h('p.mono', { 'aria-live': 'off' });
  const copyButton = /** @type {HTMLButtonElement} */ (btn('复制配对链接', { icon: 'copy', onClick: copy }));
  const stopButton = /** @type {HTMLButtonElement} */ (btn('立即停止', { kind: 'danger', icon: 'stop', onClick: stop }));
  const transfer = h('div.form', shareMessage, qr, countdown,
    h('div', { style: { display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: '8px' } }, copyButton, stopButton));
  const resultMessage = h('p', { role: 'status' });
  const result = h('div.form', resultMessage, h('div', btn('返回选择', { onClick: () => {
    setupMessage.textContent = '';
    screen.replaceChildren(setup);
    refreshChoices();
    if (!network.disabled) network.focus();
  } })));

  const hasChoice = () => hostChoices.picked.size > 0 || tunnelChoices.picked.size > 0;
  const cannotStart = () => closed || busy || !screen.contains(setup) || !network.value || !hasChoice();

  function refreshAction() {
    dialog.primaryBtn.disabled = cannotStart();
    const hidden = !screen.contains(setup);
    dialog.primaryBtn.hidden = hidden;
    dialog.primaryBtn.classList.toggle('hidden', hidden);
  }

  function refreshChoices() {
    const extra = relatedHosts(byId, tunnels, hostChoices.picked, tunnelChoices.picked);
    const labels = extra.map(hostNames).join('、');
    included.textContent = extra.length ? `同时包含 ${extra.length} 台关联主机（${labels}）` : '';
    selectionMessage.textContent = hasChoice() ? '' : '请至少勾选 1 台主机或隧道';
    selectionMessage.classList.toggle('hidden', hasChoice());
    controls.disabled = busy;
    refreshAction();
  }

  function clearLink() {
    uri = '';
    qr.replaceChildren();
    copyButton.disabled = true;
    countdown.textContent = '';
  }

  function finish(message) {
    clearLink();
    clearTimeout(frame);
    id = '';
    ready = false;
    busy = false;
    resultMessage.textContent = message;
    screen.replaceChildren(result);
    refreshAction();
  }

  function applyState(status) {
    if (closed || !id || (status.id && status.id !== id)) return;
    if (status.state === 'sending') {
      ready = false;
      clearLink();
      shareMessage.textContent = '正在发送到手机…';
    } else if (Object.hasOwn(failures, status.state)) {
      finish(failures[status.state]);
    }
  }

  async function watch(expected) {
    if (closed || id !== expected) return;
    const remaining = Math.ceil((expiresAt - Date.now()) / 1000);
    if (ready && remaining > 0) countdown.textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后过期`;
    if (ready && remaining <= 0) clearLink();
    try {
      const status = await share.status(expected);
      if (id === expected) applyState(status);
    } catch {
      if (!closed && id === expected) {
        finish('传输已结束');
        share.stop(expected).catch(() => {});
      }
    }
    if (!closed && id === expected) frame = window.setTimeout(() => watch(expected), 1000);
  }

  async function start() {
    if (cannotStart()) return;
    busy = true;
    const expected = crypto.randomUUID();
    id = expected;
    expiresAt = 0;
    setupMessage.textContent = '正在准备传输…';
    refreshChoices();
    try {
      let session = await share.start({
        id: expected, address: network.value, hostIds: [...hostChoices.picked], tunnelIds: [...tunnelChoices.picked],
        includeNotebook: notebook.input.checked === true, includePasswords: passwords.input.checked === true,
        includePrivateKeys: privateKeys.input.checked === true,
      });
      if (closed || id !== expected) {
        share.stop(expected).catch(() => {});
        return;
      }
      uri = session.uri;
      expiresAt = session.expiresAt;
      session = null;
      if (expiresAt <= Date.now()) {
        finish(failures.expired);
        share.stop(expected).catch(() => {});
        return;
      }
      const { matrix } = encodeQr(uri);
      try {
        const svg = createQrSvg(matrix);
        svg.setAttribute('style', 'max-width: 100%; height: auto');
        qr.replaceChildren(svg);
      } finally { for (const row of matrix) row.fill(0); }
      copyButton.disabled = false;
      stopButton.disabled = false;
      ready = true;
      shareMessage.textContent = '请用手机扫描二维码。无法扫码时，可复制配对链接。';
      screen.replaceChildren(transfer);
      refreshAction();
      watch(expected);
    } catch (error) {
      if (closed || id !== expected) return;
      clearLink();
      id = '';
      busy = false;
      share.stop(expected).catch(() => {});
      setupMessage.textContent = errMsg(error);
      refreshChoices();
    }
  }

  async function copy() {
    const expected = id;
    if (!uri || !id || !ready || Date.now() >= expiresAt) return;
    try {
      await deck.invoke('clip:write', uri, { shareId: expected });
      if (!closed && id === expected && uri) shareMessage.textContent = '已复制配对链接，请在手机上粘贴。';
    } catch {
      if (!closed && id === expected && uri) shareMessage.textContent = '无法复制配对链接，请扫描二维码。';
    }
  }

  async function stop() {
    if (!id) return;
    const expected = id;
    ready = false;
    clearLink();
    stopButton.disabled = true;
    try {
      const status = await share.stop(expected);
      if (id === expected) applyState(status);
    } catch { if (!closed && id === expected) finish(failures.stopped); }
  }

  function dispose() {
    closed = true;
    dialogOpen = false;
    const expected = id;
    id = '';
    ready = false;
    clearLink();
    clearTimeout(frame);
    unsubscribe();
    window.removeEventListener('pagehide', leave);
    if (expected) share.stop(expected).catch(() => {});
  }

  const unsubscribe = deck.on('share:ended', (status) => {
    if (status?.id === id && (status.state !== 'failed' || !screen.contains(setup))) applyState(status);
  });
  const leave = () => dialog.close();
  screen.append(setup);
  const dialog = modal({
    title: '传到手机', body: screen,
    actions: [
      { label: '关闭' },
      { label: '生成配对二维码', kind: 'primary', disabled: cannotStart, onClick: async () => { await start(); return false; } },
    ],
    onClose: dispose,
  });
  refreshChoices();
  window.addEventListener('pagehide', leave, { once: true });
  deck.invoke('nb:list').then((items) => {
    if (closed || !Array.isArray(items)) return;
    notebookLabel.textContent = '同时发送笔记本（' + items.length + ' 条）';
    notebook.input.disabled = items.length === 0;
    if (!items.length) notebook.input.checked = false;
  }).catch(() => {});
  share.interfaces().then((entries) => {
    if (closed) return;
    for (const entry of entries) network.append(new Option(`${entry.name} · ${entry.address}`, entry.address));
    network.disabled = !entries.length;
    if (entries.length) network.addEventListener('change', refreshChoices);
    else setupMessage.textContent = '没有可用的局域网 IPv4 网卡';
    refreshChoices();
  }).catch(() => { if (!closed) setupMessage.textContent = '无法读取本机网卡'; });
}
