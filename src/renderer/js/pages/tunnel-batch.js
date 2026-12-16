// @ts-check
import { shakeElement } from '../motion.js';
import { h, btn, checkbox, field, input, select, seg, modal, setText, toggleClass, errMsg, toast } from '../ui.js';
import { S, cfgOf, coreFor, targetName } from '../store.js';
import { groupInput, hostOptions, routeHosts, routePicker, routeWarning, supportsDirect, supportsRoute, tunnelConfig, UPDATE_ROUTE } from './tunnel-route.js';

const limit = 100;
const ADDRESS_LABEL = '目标地址（IP / 主机名）';
const PORT_LABEL = '目标端口';
const BIND_LABEL = '本机端口';
const NAME_LABEL = '名称（可选）';

const text = (label, props) => /** @type {HTMLInputElement} */ (input({ ...props, 'aria-label': label }));
const listenerFields = () => ({
  name: text(NAME_LABEL, { placeholder: '如：Jupyter，留空自动命名' }),
  bindPort: text(BIND_LABEL, { placeholder: '如：18888', mono: true, inputmode: 'numeric' }),
});
const destinationFields = () => ({
  destHost: text(ADDRESS_LABEL, { value: '127.0.0.1', mono: true }),
  destPort: text(PORT_LABEL, { placeholder: '8888', mono: true, inputmode: 'numeric' }),
});

/** @typedef {{ title: string, index: number }} BatchRowContext */
/** @typedef {{ name?: string, bindPort?: string | number, destHost?: string, destPort?: string | number }} BatchTargetInput */

class BatchFieldError extends Error {
  /** @param {BatchRowContext} [row] */
  constructor(message, field, row) {
    super(row ? `${row.title} ${row.index + 1}：${message}` : message);
    this.field = field;
    this.row = row;
  }
}

/** @param {unknown} value */
function port(value, key, row) {
  const label = key === 'bindPort' ? BIND_LABEL : PORT_LABEL;
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (!text) throw new BatchFieldError(`请填写${label}`, key, row);
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    throw new BatchFieldError(`${label}须为 1–65535 的整数`, key, row);
  }
  return port;
}

function destination(value, portValue, row = undefined) {
  let host = typeof value === 'string' ? value.trim() : '';
  if (!host) throw new BatchFieldError('请填写目标地址', 'destHost', row);
  const ipv6 = host.includes(':');
  if (ipv6 && host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (/[\s/\\<>#?%@[\]]/.test(host)) throw new BatchFieldError('请填写有效的目标地址', 'destHost', row);
  try {
    const address = new URL(ipv6 ? `http://[${host}]` : `http://${host}`);
    if (!ipv6) {
      const hostname = address.hostname.replace(/\.$/, '');
      if (hostname.length > 253 || !hostname.split('.').every((label) => /^[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?$/i.test(label))) throw new Error();
    }
  } catch {
    throw new BatchFieldError(ipv6 ? '请填写有效的 IPv6 地址' : '请填写有效的目标地址', 'destHost', row);
  }
  return { destHost: host, destPort: port(portValue, 'destPort', row) };
}

/** @param {BatchTargetInput[]} rows */
export function buildBatchTargets(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > limit) throw new Error('请输入 1–100 条目标');
  return Array.from(rows, (row, index) => {
    const context = { title: '目标', index };
    const bindPort = port(row?.bindPort, 'bindPort', context);
    const name = (typeof row?.name === 'string' && row.name.trim()) || `本地转发 ${bindPort}`;
    return { name, bindPort, ...destination(row?.destHost, row?.destPort, context) };
  });
}

function conflictingPorts(definitions, existing) {
  const taken = new Set(existing.filter((t) => t.type === 'local' || t.type === 'dynamic').map((t) => +t.bindPort));
  const conflicts = new Map();
  for (const [index, { bindPort }] of definitions.entries()) {
    if (taken.has(bindPort) && !conflicts.has(bindPort)) conflicts.set(bindPort, index);
    taken.add(bindPort);
  }
  return conflicts;
}

export function batchPortConflicts(definitions, existing) {
  return [...conflictingPorts(definitions, existing).keys()];
}

function routeEditor(hosts, target, selectedHost = hosts[0].id) {
  const exit = /** @type {HTMLSelectElement} */ (select(hostOptions(hosts), selectedHost, { 'aria-label': '出口主机' }));
  const via = routePicker({ hosts, hostId: () => exit.value, allowDirect: supportsDirect(target), focusFallback: () => exit.focus() });
  exit.addEventListener('change', via.update);
  return {
    exit,
    el: h('div.form', field('出口主机', exit), field('中转主机（按连接顺序）', via.el)),
    /** @param {BatchRowContext} [row] */
    read(row) {
      if (!exit.value) throw new BatchFieldError('请选择出口主机', 'hostId', row);
      if (!via.valid()) throw new BatchFieldError('中转链包含出口主机，请移除该中转主机或点击「清空」', 'hostId', row);
      return { hostId: exit.value, viaHostIds: via.value(), ...(via.direct() ? { direct: true } : {}) };
    },
  };
}

/**
 * @template {{ controls: { name: HTMLInputElement }, content: HTMLElement }} Row
 * @param {string} title
 * @param {(index: number) => Row} create
 * @param {number} min
 */
function batchRows(title, create, min) {
  /** @type {(Row & { el: HTMLElement, heading: HTMLElement, remove: HTMLButtonElement })[]} */
  const rows = [];
  const list = h('div.form');
  const add = /** @type {HTMLButtonElement} */ (btn(`添加${title}`, { icon: 'plus', onClick: () => appendRow(true) }));

  function update() {
    for (const [index, row] of rows.entries()) {
      setText(row.heading, `${title} ${index + 1}`);
      row.remove.disabled = rows.length <= min;
    }
    add.disabled = rows.length >= limit;
  }

  function appendRow(focus = false) {
    if (rows.length >= limit) return;
    const data = create(rows.length);
    const heading = h('strong');
    const remove = /** @type {HTMLButtonElement} */ (btn(`移除${title}`, { sm: true, onClick: () => {
      if (rows.length <= min) return;
      rows.splice(rows.indexOf(row), 1);
      row.el.remove();
      update();
      add.focus();
    } }));
    const el = h('section.tunnel-batch-route.form', h('div.row', heading, h('span.grow'), remove), data.content);
    const row = { ...data, el, heading, remove };
    rows.push(row);
    list.append(el);
    update();
    if (focus) row.controls.name.focus();
  }

  appendRow();
  appendRow();
  return { rows, add, el: h('div.form', list, h('div.row', add)) };
}

export function openTunnelBatch(target = S.target) {
  if (!supportsRoute(target)) { toast(UPDATE_ROUTE, 'error'); return; }
  const cfg = cfgOf(target) || (target === S.target ? S.cfg : null);
  if (!cfg?.hosts?.length) { toast('请先添加主机', 'error'); return; }
  const hosts = cfg.hosts;
  const group = groupInput(cfg.tunnels, '', '分组名称（必填）');
  const auto = checkbox('启动时自动建立', false);
  const scheme = /** @type {HTMLSelectElement} */ (select([
    { value: '', label: '无' }, { value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' },
  ], '', { 'aria-label': '浏览器打开' }));
  const sharedRoute = routeEditor(hosts, target);
  const sharedDestination = destinationFields();
  const targetList = batchRows('目标', () => {
    const controls = { ...listenerFields(), ...destinationFields() };
    const { name, bindPort, destHost, destPort } = controls;
    return {
      controls,
      content: h('div.grid2', field(NAME_LABEL, name), field(BIND_LABEL, bindPort), field(ADDRESS_LABEL, destHost), field(PORT_LABEL, destPort)),
    };
  }, 1);
  const routeRows = batchRows('路线', (index) => {
    const previous = hosts.find((host) => host.id !== hosts[0].id);
    const route = routeEditor(hosts, target, index === 1 ? previous?.id : undefined);
    const { name, bindPort } = listenerFields();
    return {
      controls: { name, bindPort, hostId: route.exit }, route,
      content: h('div.form', h('div.grid2', field(NAME_LABEL, name), field(BIND_LABEL, bindPort)), route.el),
    };
  }, 2);
  const targets = h('div.form', sharedRoute.el, targetList.el);
  const routes = h('div.form.hidden',
    h('div.grid2', field(ADDRESS_LABEL, sharedDestination.destHost), field(PORT_LABEL, sharedDestination.destPort)),
    routeRows.el);
  let mode = 'targets';
  let saving = false;
  let closed = false;
  const notice = h('p.err.hidden', { role: 'alert' });
  const modePicker = seg([{ value: 'targets', label: '同中转链 → 多目标' },
    { value: 'routes', label: '同目标 → 多中转路线' }], mode, (value) => {
    mode = value;
    toggleClass(targets, 'hidden', mode !== 'targets');
    toggleClass(routes, 'hidden', mode !== 'routes');
    toggleClass(notice, 'hidden', true);
  });
  const editable = h('div.form', group.el, modePicker, targets, routes, auto, target === 'local' ? field('浏览器打开', scheme) : null);

  function definitions() {
    const name = group.input.value.trim();
    if (!name) throw new BatchFieldError('请填写分组名称', 'group');
    let rows;
    if (mode === 'targets') {
      const route = sharedRoute.read();
      const input = targetList.rows.map(({ controls: { name, bindPort, destHost, destPort } }) => ({
        name: name.value, bindPort: bindPort.value, destHost: destHost.value, destPort: destPort.value,
      }));
      rows = buildBatchTargets(input).map((row) => ({ ...row, ...route }));
    } else {
      if (routeRows.rows.length < 2) throw new BatchFieldError('请添加至少两条中转路线', 'addRoute');
      const dest = destination(sharedDestination.destHost.value, sharedDestination.destPort.value);
      const paths = new Set();
      rows = routeRows.rows.map(({ controls, route }, index) => {
        const context = { title: '路线', index };
        const bindPort = port(controls.bindPort.value, 'bindPort', context);
        const routeDef = route.read(context);
        const path = JSON.stringify(routeHosts(routeDef, hosts).map((host) => host?.id));
        if (paths.has(path)) throw new BatchFieldError('请选择不同的中转路线', 'hostId', context);
        paths.add(path);
        return { name: controls.name.value.trim() || `本地转发 ${bindPort}`, bindPort, ...routeDef, ...dest };
      });
    }
    return rows.map((row) => ({ ...row, type: 'local', autoStart: auto.input.checked, group: name,
      ...(target === 'local' && scheme.value && { openScheme: scheme.value }) }));
  }

  async function save() {
    if (saving || closed) return false;
    saving = true;
    editable.inert = true;
    toggleClass(notice, 'hidden', true);
    const title = mode === 'targets' ? '目标' : '路线';
    const rows = mode === 'targets' ? targetList.rows : routeRows.rows;
    const controls = { group: group.input, hostId: sharedRoute.exit, addRoute: routeRows.add, ...sharedDestination };
    const rowContext = (index) => ({ title, index });
    let failure;
    try {
      const defs = definitions();
      const conflicts = conflictingPorts(defs, (cfgOf(target) || cfg).tunnels);
      if (conflicts.size) {
        const index = conflicts.values().next().value;
        throw new BatchFieldError(`本机端口冲突：${[...conflicts.keys()].join('、')}`, 'bindPort', rowContext(index));
      }
      for (let i = 0; i < defs.length; i += 8) {
        const check = await Promise.all(defs.slice(i, i + 8).map(({ bindPort }) =>
          coreFor(target, 'net.checkPort', { host: '127.0.0.1', port: bindPort })));
        if (closed) return false;
        const index = check.findIndex((result) => !result.free);
        if (index >= 0) {
          const blocked = check.filter((result) => !result.free).map((result) => result.port);
          throw new BatchFieldError(`本机端口不可用：${blocked.join('、')}`, 'bindPort', rowContext(i + index));
        }
      }
      if (closed) return false;
      if (!supportsRoute(target)) throw new Error(UPDATE_ROUTE);
      const warning = defs.map((def) => routeWarning(def, target)).find(Boolean);
      if (warning) throw new Error(warning);
      const saved = await tunnelConfig(target, 'batchTunnels', defs);
      toast(`已创建 ${saved.length} 条隧道`, 'ok');
      return true;
    } catch (err) {
      if (closed) return false;
      failure = err;
    } finally {
      editable.inert = false;
      saving = false;
    }
    setText(notice, errMsg(failure));
    toggleClass(notice, 'hidden', false);
    const field = failure instanceof BatchFieldError && (failure.row
      ? rows[failure.row.index]?.controls[failure.field] : controls[failure.field]);
    if (field) {
      field.focus();
      shakeElement(field);
    }
    return false;
  }

  modal({ title: '批量新建隧道', size: 'wide', dismissable: false, onClose: () => { closed = true; },
    body: h('div.form', target === 'local' ? null : h('div.callout.accent', `隧道运行于 ${targetName(target)}。`),
      editable, notice),
    actions: [{ label: '取消' }, { label: '创建本组', kind: 'primary', onClick: save }] });
}
