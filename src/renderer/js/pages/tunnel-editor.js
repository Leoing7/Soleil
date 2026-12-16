// @ts-check
import { shakeElement } from '../motion.js';
import { h, icon, put, field, input, select, seg, checkbox, modal, toast, errToast } from '../ui.js';
import { S, cfgOf, stateOf, targetName, coreFor } from '../store.js';
import { mountTunnelPac, pacWarning } from './tunnel-pac.js';
import { circuitView } from './tunnels-circuit.js';
import { allInterfaces, bindOf, drawRoute, groupInput, here, hostOptions, isReverse, routeKey, routePicker, routeWarning, setCircuitHops, sshCommand, supportsDirect, supportsRoute, tunnelConfig, TYPES, UPDATE_ROUTE } from './tunnel-route.js';

const NAME_HINT = { local: '如：实验室 Jupyter', remote: '如：本机 3000 端口', dynamic: '如：实验室网络', rdynamic: '如：服务器 pip 代理' };

export async function startTunnel(tunnel, target = S.target) {
  const warning = routeWarning(tunnel, target) || pacWarning(tunnel, target);
  if (warning) { toast(warning, 'error'); return; }
  try {
    const result = await coreFor(target, 'tunnel.start', { id: tunnel.id });
    if (result.status === 'error') toast(`「${tunnel.name || '隧道'}」：${result.error}`, 'error');
  } catch (err) { errToast(err); }
}

/**
 * @param {any} existing
 * @param {any} [preset]
 * @param {ReturnType<typeof import('./tunnels-circuit.js').tunnelFlow>} [liveFlow]
 * @param {string} [target]
 */
export function editTunnel(existing, preset = {}, liveFlow = undefined, target = S.target) {
  const config = cfgOf(target) || (target === S.target ? S.cfg : null);
  const hosts = config?.hosts || [];
  if (!hosts.length) { toast('请先添加主机', 'error'); return; }
  const remote = target !== 'local';
  const custom = supportsRoute(target);
  const t = { type: 'local', proxyMode: 'mixed', autoStart: true, hostId: hosts[0].id, ...preset, ...(existing || {}) };
  /** @param {object} props */
  const textInput = (props) => /** @type {HTMLInputElement} */ (input(props));
  const f = {
    name: textInput({ value: t.name || '', placeholder: '如：实验室 Jupyter' }),
    host: /** @type {HTMLSelectElement} */ (select(hostOptions(hosts), t.hostId)),
    bindPort: textInput({ value: t.bindPort ?? '', placeholder: '端口', mono: true, inputmode: 'numeric' }),
    destHost: textInput({ value: t.destHost || (existing ? '' : '127.0.0.1'), mono: true, 'aria-label': '目标地址' }),
    destPort: textInput({ value: t.destPort || '', placeholder: '端口', mono: true, inputmode: 'numeric' }),
    proxyUser: textInput({ value: t.proxyUser || '', placeholder: '不填则无需认证', mono: true }),
    proxyPass: textInput({ type: 'password', placeholder: t.hasProxyPass ? '已保存（留空不修改）' : '', mono: true }),
    auto: checkbox(remote ? `${targetName(target)} 后台启动时自动建立` : '启动时自动建立', t.autoStart, '断线自动重连'),
  };
  const lanCb = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
  const lanText = h('span');
  const lanSub = h('span.sub');
  const lan = h('label.check', lanCb, h('span', lanText, lanSub));
  let mode = t.proxyMode || 'mixed';
  let type = t.type;
  let saving = false;
  let autoPort = existing ? null : String(t.bindPort ?? '');
  const bindDefault = () => bindOf({ type }).host;
  const bindHost = () => {
    if (lanCb.checked) return t.type === type && allInterfaces(t.bindHost) ? t.bindHost : '0.0.0.0';
    return t.type === type && !allInterfaces(t.bindHost) ? t.bindHost : undefined;
  };
  lanCb.checked = allInterfaces(t.bindHost);
  const hops = routePicker({
    hosts, hostId: () => f.host.value, initial: t.viaHostIds, initialDirect: t.direct,
    allowDirect: supportsDirect(target), focusFallback: () => f.host.focus(), onChange: refresh,
  });
  const group = groupInput(config.tunnels, t.group);
  const scheme = /** @type {HTMLSelectElement} */ (select([
    { value: '', label: '无' }, { value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' },
  ], t.openScheme || ''));
  const browser = field('浏览器打开', scheme);
  const pac = mountTunnelPac(t, target);

  const desc = h('div.callout', icon('info'), h('span'));
  const route = h('div.tunnel-diagram-route');
  const trace = circuitView();
  /** @type {Parameters<typeof trace.update>[0]} */
  let liveBand = 'off';
  const diagram = h('div.diagram.tunnel-topology', route, trace.el);
  const cmd = h('div.code');
  const body = h('div.form');

  const destLabel = h('label');
  const destRow = h('div.grid3', h('div.field', destLabel, f.destHost), field('端口', f.destPort));
  const bindLabel = h('label');
  const bindAddr = h('div.mono.muted', { style: { height: '34px', display: 'flex', alignItems: 'center' } });
  const bindRow = h('div.grid3', h('div.field', bindLabel, bindAddr), field('端口', f.bindPort));
  let genPass = null;
  let authEdited = false;
  const rdNote = h('div.hint.hidden', '服务器上的其他用户也可使用该端口，因此默认生成用户名和随机密码，复制的 export 命令已包含。');
  const proxyRow = h('div.form',
    field('代理协议', seg([{ value: 'mixed', label: '混合（SOCKS5 + HTTP）' }, { value: 'socks5', label: 'SOCKS5' }, { value: 'http', label: 'HTTP' }], mode, (v) => { mode = v; refresh(); })),
    h('div.grid2', field('代理用户名（可选）', f.proxyUser), field('代理密码', f.proxyPass)), rdNote, pac.el);

  const current = () => ({
    ...t, type, name: f.name.value.trim(), hostId: f.host.value,
    bindHost: bindHost(),
    bindPort: f.bindPort.value.trim(), destHost: f.destHost.value.trim(), destPort: f.destPort.value.trim(),
    proxyMode: mode, proxyUser: f.proxyUser.value.trim() || undefined, autoStart: f.auto.input.checked,
    ...(custom ? { viaHostIds: hops.value(), direct: hops.direct(), group: group.input.value,
      ...(!remote && { openScheme: type === 'local' ? scheme.value : undefined }) } : {}),
  });

  function refreshTrace() {
    const c = current();
    const appliedRoute = stateOf(target)?.tunnels.find((state) => state.id === existing?.id)?.appliedRoute;
    const applied = appliedRoute || existing;
    const matches = existing && c.type === existing.type && routeKey(c) === routeKey(applied) &&
      (c.bindHost || bindDefault()) === (existing.bindHost || bindDefault()) &&
      Number(c.bindPort) === Number(existing.bindPort) &&
      (type !== 'local' && type !== 'remote' || c.destHost === existing.destHost && Number(c.destPort) === Number(existing.destPort));
    trace.update(matches ? liveBand : 'off');
  }

  function refresh() {
    const info = TYPES[type];
    desc.lastChild.textContent = info.desc;
    const remoteSide = isReverse(type);
    bindLabel.textContent = remoteSide ? '服务器监听' : `${here(target)}监听`;
    bindAddr.textContent = lanCb.checked ? `${bindHost()}（所有网卡）` : bindHost() || bindDefault();
    destLabel.textContent = type === 'local' ? '目标（出口主机视角）' : `目标（${targetName(target)}视角）`;
    browser.classList.toggle('hidden', type !== 'local');
    // A reverse proxy on a shared server can be used by every user there: suggest credentials.
    if (!existing && type === 'rdynamic' && !f.proxyUser.value && !f.proxyPass.value && !genPass && !authEdited) {
      const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      genPass = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => alphabet[b % alphabet.length]).join('');
      f.proxyUser.value = 'deck';
      f.proxyPass.value = genPass;
    }
    rdNote.classList.toggle('hidden', type !== 'rdynamic');
    f.bindPort.placeholder = remoteSide ? '0 为自动分配' : '端口';
    lanText.textContent = remoteSide ? '允许外部访问' : '允许局域网访问（监听所有网卡）';
    lanSub.textContent = remoteSide ? '启动时自动开启服务器 sshd 的 GatewayPorts（需 sudo）；服务器防火墙需放行该端口' : '同一网络内的设备均可访问';
    destRow.classList.toggle('hidden', !(type === 'local' || type === 'remote'));
    proxyRow.classList.toggle('hidden', !(type === 'dynamic' || type === 'rdynamic'));
    pac.show(type === 'dynamic');
    f.name.placeholder = NAME_HINT[type];
    const c = current();
    const count = drawRoute(route, c, hosts, target);
    setCircuitHops(trace.el, count);
    refreshTrace();
    cmd.textContent = `等价命令：${sshCommand(c, hosts)}`;
  }

  const typeSeg = seg(Object.entries(TYPES).map(([k, v]) => ({ value: k, label: v.label, small: v.flag })), type, (v) => {
    if (type === 'rdynamic' && v !== 'rdynamic' && genPass) {
      if (!authEdited && f.proxyUser.value === 'deck' && f.proxyPass.value === genPass) {
        f.proxyUser.value = '';
        f.proxyPass.value = '';
      }
      genPass = null;
    }
    type = v;
    // keep filling a suggested port until the user types their own
    if (!existing && (!f.bindPort.value || f.bindPort.value === autoPort)) {
      autoPort = v === 'dynamic' ? '1080' : v === 'rdynamic' ? '7890' : '';
      f.bindPort.value = autoPort;
    }
    refresh();
  });
  for (const el of [f.name, f.bindPort, f.destHost, f.destPort]) el.addEventListener('input', refresh);
  for (const el of [f.proxyUser, f.proxyPass]) el.addEventListener('input', () => { authEdited = true; });
  f.host.addEventListener('change', () => { hops.update(); refresh(); });
  lanCb.addEventListener('change', refresh);

  put(body,
    remote ? h('div.callout.accent', icon('server'), h('span', `隧道运行于 ${targetName(target)}。`)) : null,
    field('类型', typeSeg),
    desc,
    h('div.grid2', field('名称', f.name), field('出口主机', f.host)),
    custom ? field('中转主机（按连接顺序）', hops.el) : h('div.hint', UPDATE_ROUTE),
    custom ? h('div.grid2', group.el, remote ? null : browser) : null,
    bindRow,
    destRow,
    proxyRow,
    lan,
    f.auto,
    diagram,
    cmd,
  );
  if (!existing && type === 'dynamic' && !f.bindPort.value) f.bindPort.value = '1080';
  refresh();

  const invalid = (el, message) => {
    el.focus();
    shakeElement(el);
    toast(message, 'error');
    return false;
  };
  const stopTrace = liveFlow?.watch((band) => { liveBand = band; refreshTrace(); });
  modal({
    title: existing ? '编辑隧道' : '新建隧道',
    size: 'wide', dismissable: false, onClose: () => { stopTrace?.(); pac.dispose(); },
    body,
    actions: [
      { label: '取消', onClick: () => !saving },
      {
        label: existing ? '保存' : '创建并启动', kind: 'primary',
        onClick: async () => {
          if (saving) return false;
          const c = current();
          delete c.pacMode;
          delete c.pacRules;
          if (type === 'dynamic') Object.assign(c, pac.draft());
          const warning = routeWarning(c, target);
          if (warning) return invalid(f.host, warning);
          if ((type === 'local' || type === 'dynamic') && !c.bindPort) return invalid(f.bindPort, '请填写本机端口');
          if (type === 'local' || type === 'remote') {
            if (!c.destHost) return invalid(f.destHost, '请填写目标地址');
            if (!c.destPort) return invalid(f.destPort, '请填写目标端口');
          }
          if (custom && !hops.valid()) {
            return invalid(f.host, c.viaHostIds.includes(c.hostId)
              ? '中转链包含出口主机，请移除该中转主机或点击「清空」'
              : '中转链最多 5 台主机，且不能包含重复或已删除的主机');
          }
          if (!c.name) c.name = `${TYPES[type].label} ${c.bindPort || ''}`.trim();
          const secrets = {};
          if (f.proxyPass.value) secrets.proxyPass = f.proxyPass.value;
          if (!c.proxyUser) secrets.proxyPass = null;
          saving = true;
          try {
            const saved = await tunnelConfig(target, 'saveTunnel', c, secrets);
            if (!existing) startTunnel(saved, target);
            return true;
          } catch (err) { errToast(err); return false; }
          finally { saving = false; }
        },
      },
    ],
  });
}
