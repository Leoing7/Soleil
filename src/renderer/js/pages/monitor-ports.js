// @ts-check
import { h, btn, input, confirmBox, errMsg, errToast, setText, setAttr, reconcile, pager } from '../ui.js';
import { S, coreFor, featuresOf, cfgOf, hostLabel } from '../store.js';

const views = new WeakMap();
const UPDATE = '请更新远程机器上的 Soleil 以查看监听端口';

function makeView(card) {
  const call = (method, params) => coreFor(card.target, method, params);
  const search = input({ placeholder: '搜索端口或进程', 'aria-label': '搜索端口或进程', type: 'search' });
  const guest = h('button.on', { type: 'button', onclick: () => switchUser(false) }, '当前用户');
  const root = h('button', { type: 'button', onclick: () => switchUser(true) }, 'sudo 查看进程');
  const refresh = btn('刷新', { sm: true, icon: 'refresh', onClick: () => load() });
  const notice = h('p.mon-msg', { role: 'status' });
  const rows = h('tbody');
  const rowPorts = new WeakMap();
  const head = h('thead', h('tr', ['协议', '监听地址', '端口', 'PID', '进程', ''].map((label) => h('th', { scope: 'col' }, label))));
  const table = h('div.mon-scroll', h('table.mon-t', head, rows));
  const paging = pager({ onChange: () => paint() });
  const el = h('section.mon-admin', h('div.row.mon-admin-bar', search, h('div.seg', { 'aria-label': '监听进程查询身份' }, guest, root), refresh), notice, table, paging.bar);
  let ports = [];
  let sudo = false;
  let busy = false;
  let pendingForward = false;
  let message = '';
  let oldCore = false;
  const isCurrent = () => S.page === 'monitor' && !document.hidden && card.tab === 'ports' && !card.stopped && el.isConnected;

  async function load() {
    if (busy || card.stopped) return;
    const features = featuresOf(card.target);
    if (features && !features.includes('ports')) {
      oldCore = true;
      message = UPDATE;
      paint();
      return;
    }
    oldCore = false;
    busy = true;
    message = '正在读取监听端口…';
    paint();
    try {
      ports = await call('ports.list', { hostId: card.hostId, sudo, confirmed: sudo });
      message = '';
    } catch (err) {
      message = errMsg(err);
      oldCore = /未知方法/.test(message);
      if (oldCore) message = UPDATE;
    } finally {
      busy = false;
      paint();
    }
  }

  async function switchUser(next) {
    if (busy || next === sudo) return;
    if (next) {
      const host = hostLabel(cfgOf(card.target)?.hosts.find((item) => item.id === card.hostId));
      busy = true;
      paint();
      const ok = await confirmBox({ title: '使用 sudo 查看监听进程', message: `在 ${host} 上以 root 身份查询监听进程？`, okText: '使用 sudo' });
      busy = false;
      if (!ok || !isCurrent()) { paint(); return; }
    }
    sudo = next;
    ports = [];
    await load();
  }

  async function forward(port, owner) {
    if (pendingForward || !isCurrent()) return;
    pendingForward = true;
    owner.disabled = true;
    try {
      const check = await call('net.checkPort', { host: '127.0.0.1', port: port.port });
      if (!isCurrent()) return;
      const bindPort = check.free ? port.port : check.suggestion ?? port.port;
      const address = port.addr.split('%', 1)[0];
      const ipv6Wildcard = address.includes(':') && /^[0:]+$/.test(address);
      const destHost = ipv6Wildcard ? '::1' : address === '0.0.0.0' ? '127.0.0.1' : port.addr;
      const { editTunnel } = await import('./tunnels.js');
      if (!isCurrent()) return;
      editTunnel(null, { type: 'local', hostId: card.hostId, bindPort, destHost, destPort: port.port, name: port.process || '', autoStart: false }, undefined, card.target);
    } catch (err) { if (isCurrent()) errToast(err); }
    finally { pendingForward = false; owner.disabled = false; }
  }

  function paint() {
    const term = search.value.trim().toLowerCase();
    const shown = ports.filter((p) => !term || String(p.port).includes(term) || (p.process || '').toLowerCase().includes(term) || String(p.pid ?? '').includes(term));
    guest.disabled = root.disabled = busy || oldCore;
    refresh.disabled = busy;
    search.disabled = oldCore;
    setAttr(guest, 'aria-pressed', !sudo);
    setAttr(root, 'aria-pressed', sudo);
    guest.classList.toggle('on', !sudo);
    root.classList.toggle('on', sudo);
    table.classList.toggle('hidden', !shown.length);
    const status = message || (!shown.length ? (term && ports.length ? '没有匹配的端口' : '没有监听中的 TCP 端口') : '');
    setText(notice, status);
    notice.classList.toggle('hidden', !status);
    reconcile(rows, paging.slice(shown), {
      key: (p) => `${p.addr}/${p.port}/${p.pid}`,
      create: (p) => {
        const forwardBtn = btn('转发', { sm: true, onClick: () => forward(rowPorts.get(row), forwardBtn) });
        const row = h('tr', h('td', p.proto.toUpperCase()), h('td.mono', p.addr, p.localOnly ? h('small.muted', ' 仅回环') : null),
          h('td.mono', p.port), h('td.mono', p.pid ?? '—'), h('td', p.process || '—'), h('td.mon-acts', forwardBtn));
        rowPorts.set(row, p);
        return row;
      },
      update: (row, p) => {
        rowPorts.set(row, p);
        setText(row.children[4], p.process || '—');
      },
    });
  }

  search.addEventListener('input', () => { paging.reset(); paint(); });
  void load();
  return el;
}

export function renderPorts(card, body) {
  let view = views.get(card);
  if (!view) { view = makeView(card); views.set(card, view); }
  if (view.parentNode !== body) body.append(view);
}
