// @ts-check
// Remote desktop device editor: one dialog, five tabs.
import { h, btn, iconBtn, field, input, select, checkbox, modal, seg, toast, errToast, errMsg, toggleClass } from '../ui.js';
import { formTabs } from '../form-tabs.js';
import { S, hostLabel } from '../store.js';

const deck = window.deck;
export const DEVICE_COLORS = ['coral', 'jade', 'lilac', 'sky', 'amber', 'emerald', 'vermilion'];
const RESOLUTIONS = [[0, 0], [1280, 720], [1366, 768], [1600, 900], [1920, 1080], [2560, 1440], [3840, 2160]];
const SCALES = [0, 100, 125, 150, 175, 200, 250, 300];

// Keep the isolated renderer in step with the shared validator (checked in glass-core-test).
export const MAX_APPS = 100;

const sshHosts = () => S.local.cfg?.hosts || [];

export function routeHostSelect(route) {
  const options = sshHosts().map((x) => ({ value: x.id, label: hostLabel(x) }));
  if (route?.kind === 'ssh' && !options.some((o) => o.value === route.hostId)) {
    options.unshift({ value: '', label: '原 SSH 主机已不存在（请重新选择）' });
    return select(options, '');
  }
  return select(options, route?.hostId || options[0]?.value || '');
}

export function appRows(apps, scanHost) {
  let sequence = 0;
  let scanning = false;
  const list = h('div.dev-apps');
  const rows = [];
  const add = (a = {}) => {
    const name = input({ value: a.name || '', placeholder: '名称' });
    const program = input({ value: a.program || '', placeholder: 'C:\\Program Files\\…\\app.exe 或 ||别名', mono: true });
    const args = input({ value: a.args || '', placeholder: '启动参数', mono: true });
    const row = h('div.dev-app-row', name, program, args,
      iconBtn('trash', '移除', () => { row.remove(); rows.splice(rows.indexOf(entry), 1); sync(); }));
    const entry = { row, read: () => ({ id: a.id, name: name.value.trim(), program: program.value.trim(), args: args.value, workingDir: a.workingDir || '' }) };
    rows.push(entry);
    list.append(row);
    sync();
    return name;
  };
  const none = h('div.muted.dev-apps-empty', '暂无远程程序');
  const quota = h('span.muted');
  const manual = btn('添加程序', { icon: 'plus', onClick: () => { if (rows.length < MAX_APPS) add().focus(); } });
  function sync() {
    toggleClass(none, 'hidden', rows.length > 0);
    manual.disabled = rows.length >= MAX_APPS;
    scan.disabled = scanning || manual.disabled || !scanHost();
    quota.textContent = `已添加 ${rows.length} 项，最多 ${MAX_APPS} 项`;
  }
  const invalidate = () => { sequence++; scanning = false; sync(); };
  const scan = btn('读取已安装程序', { icon: 'search', onClick: async () => {
    const hostId = scanHost();
    if (!hostId || scanning || rows.length >= MAX_APPS) return;
    const seq = ++sequence;
    const current = () => list.isConnected && seq === sequence && hostId === scanHost();
    scanning = true;
    sync();
    try {
      const r = await deck.core('rdp.apps', { hostId });
      if (!current()) return;
      const have = new Set(rows.map((x) => x.read().program.toLowerCase()));
      const found = [...(r.registered || []).map((x) => ({ name: x.name, program: `||${x.alias}` })), ...(r.installed || []).map((x) => ({ name: x.name, program: x.path, args: x.args || '' }))]
        .filter((x) => x.program && !have.has(x.program.toLowerCase()));
      if (!found.length) { toast('没有新的程序', 'info'); return; }
      pickApps(found, MAX_APPS - rows.length, (picked) => {
        if (!current()) return;
        if (picked.length + rows.length > MAX_APPS) {
          toast(`最多添加 ${MAX_APPS} 个远程程序，还可添加 ${MAX_APPS - rows.length} 个`, 'error');
          return false;
        }
        for (const app of picked) add(app);
      });
    } catch (err) { if (current()) errToast(err); }
    finally { if (seq === sequence) { scanning = false; sync(); } }
  } });
  for (const a of apps) add(a);
  sync();
  const bar = h('div.row', manual, scan, quota);
  return { el: h('div.form', bar, none, list), read: () => rows.map((x) => x.read()).filter((x) => x.name || x.program), scan, invalidate };
}

function pickApps(found, remaining, done) {
  const boxes = found.slice(0, 300).map((x) => ({ x, cb: checkbox(x.name, false, x.program) }));
  modal({
    title: `选择程序（还可添加 ${remaining} 个）`, size: 'wide',
    body: h('div.form.dev-pick', boxes.map((b) => b.cb)),
    actions: [{ label: '取消' }, { label: '添加', kind: 'primary', onClick: () => done(boxes.filter((b) => b.cb.input.checked).map((b) => b.x)) }],
  });
}

/** Opens the editor. copy: start from a copy of the device. */
export function editDevice(device = null, { copy = false } = {}) {
  const d = device ? structuredClone(device) : {};
  if (copy) { delete d.id; d.name = `${d.name} 副本`; d.savePassword = false; delete d.hasPassword; }
  const win = deck.platform === 'win32';
  // Windows keeps the password in Credential Manager; Linux seals it with the system keyring.
  const canSave = win || deck.platform === 'linux';

  // 常规
  const name = input({ value: d.name || '', placeholder: '如：办公室电脑' });
  const group = input({ value: d.group || '', placeholder: '可选' });
  const host = input({ value: d.host || '', placeholder: '192.168.1.10 或 pc.example.com', mono: true });
  const port = input({ value: String(d.port || 3389), mono: true, inputmode: 'numeric' });
  const user = input({ value: d.username || '', placeholder: 'DOMAIN\\user 或 user', mono: true });
  let routeKind = d.route?.kind || 'direct';
  const hostSel = routeHostSelect(d.route);
  const routeId = () => routeKind === 'ssh' && sshHosts().some((x) => x.id === hostSel.value) ? hostSel.value : '';
  const hostField = field('SSH 主机', hostSel);
  const routeSeg = seg([{ value: 'direct', label: '直连' }, { value: 'ssh', label: '经 SSH 主机' }], routeKind, (v) => { routeKind = v; syncRoute(); });
  let system = d.system || 'windows';
  const systemSeg = seg([{ value: 'windows', label: 'Windows' }, { value: 'macos', label: 'macOS' }, { value: 'linux', label: 'Linux' }],
    system, (v) => { system = v; syncSystem(); });
  const save = checkbox('保存密码', !!d.savePassword, d.hasPassword ? '已保存；留空则保持不变' : undefined, () => syncPw());
  const pw = input({ type: 'password', placeholder: d.hasPassword ? '••••••' : '密码', autocomplete: 'new-password' });
  const pwField = field(null, pw);
  const mac = input({ value: d.wolMac || '', placeholder: 'AA:BB:CC:DD:EE:FF', mono: true });
  const notes = h('textarea.input', { rows: 2, placeholder: '可选' }, d.notes || '');
  let color = d.color || '';
  const swatches = h('div.dev-swatches', DEVICE_COLORS.map((c) => {
    const b = h(`button.dev-swatch.dev-color-${c}`, { type: 'button', title: c, onclick: () => { color = c; paint(); } });
    return b;
  }));
  const paint = () => [...swatches.children].forEach((b, i) => toggleClass(b, 'on', DEVICE_COLORS[i] === color));
  paint();
  const hostLabelEl = h('label', '地址');
  const syncRoute = () => {
    toggleClass(hostField, 'hidden', routeKind !== 'ssh');
    hostLabelEl.textContent = routeKind === 'ssh' ? '地址（从 SSH 主机访问）' : '地址';
    host.placeholder = routeKind === 'ssh' ? '127.0.0.1' : '192.168.1.10 或 pc.example.com';
    apps.invalidate();
    apps.scan.classList.toggle('hidden', !selfRoute());
  };
  const syncPw = () => toggleClass(pwField, 'hidden', !save.input.checked);
  host.addEventListener('input', syncRoute);
  hostSel.addEventListener('change', syncRoute);

  const general = h('div.form.host-form-panel',
    field('名称', name),
    h('div.grid2', h('div.field', hostLabelEl, host), field('端口', port)),
    field('用户名', user),
    field('连接方式', routeSeg),
    hostField,
    field('服务端系统', systemSeg),
    canSave ? save : null, canSave ? pwField : null,
    h('div.grid2', field('分组', group), field('唤醒 MAC 地址', mac)),
    field('颜色', swatches),
    field('备注', notes));

  // 显示
  const disp = d.display || {};
  let mode = disp.mode || 'window';
  const res = select([...RESOLUTIONS.map(([w, hh]) => ({ value: `${w}x${hh}`, label: w ? `${w} × ${hh}` : '跟随窗口' })), { value: 'custom', label: '自定义' }],
    RESOLUTIONS.some(([w, hh]) => w === (disp.width || 0) && hh === (disp.height || 0)) ? `${disp.width || 0}x${disp.height || 0}` : 'custom');
  const cw = input({ value: String(disp.width || 1920), mono: true }), ch = input({ value: String(disp.height || 1080), mono: true });
  const custom = h('div.grid2', field('宽', cw), field('高', ch));
  const syncRes = () => toggleClass(custom, 'hidden', res.value !== 'custom');
  res.addEventListener('change', syncRes);
  const multimon = checkbox('使用全部显示器', !!disp.multimon);
  const smart = checkbox('窗口缩放时自动适配', disp.smartSizing !== false);
  const dynamic = checkbox('动态分辨率', disp.dynamicResolution !== false);
  const scale = select(SCALES.map((v) => ({ value: v, label: v ? `${v}%` : '跟随系统' })), disp.scale || 0);
  const display = h('div.form.host-form-panel.hidden',
    field('显示方式', seg([{ value: 'window', label: '窗口' }, { value: 'fullscreen', label: '全屏' }], mode, (v) => { mode = v; })),
    field('分辨率', res), custom, field('缩放', scale), multimon, smart, dynamic);

  // 体验
  const exp = d.experience || {};
  let network = exp.network || 'auto';
  const wallpaper = checkbox('桌面背景', exp.wallpaper !== false);
  const smoothing = checkbox('字体平滑', exp.fontSmoothing !== false);
  const cache = checkbox('持久位图缓存', exp.bitmapCache !== false);
  const reconnect = checkbox('断线自动重连', exp.reconnect !== false);
  const experience = h('div.form.host-form-panel.hidden',
    field('网络', seg([{ value: 'auto', label: '自动' }, { value: 'lan', label: '局域网' }, { value: 'broadband', label: '宽带' }, { value: 'mobile', label: '移动网络' }], network, (v) => { network = v; })),
    wallpaper, smoothing, cache, reconnect);

  // 本地资源
  const rd = d.redirect || {};
  let audio = rd.audio || 'local';
  const clip = checkbox('剪贴板', rd.clipboard !== false);
  const drives = checkbox('本机磁盘', !!rd.drives);
  const mic = checkbox('麦克风', !!rd.microphone);
  const printers = checkbox('打印机', !!rd.printers);
  const cards = checkbox('智能卡', !!rd.smartcards);
  const resources = h('div.form.host-form-panel.hidden',
    field('远程音频', seg([{ value: 'local', label: '本机播放' }, { value: 'remote', label: '远端播放' }, { value: 'off', label: '不播放' }], audio, (v) => { audio = v; })),
    clip, drives, mic, printers, cards);

  // 远程程序
  const selfRoute = () => routeKind === 'ssh' && ['', '127.0.0.1', 'localhost', '::1'].includes(host.value.trim());
  const apps = appRows(d.apps || [], () => selfRoute() ? routeId() : '');
  const programs = h('div.form.host-form-panel.hidden', apps.el);

  const tabs = formTabs([['常规', general], ['显示', display], ['体验', experience], ['本地资源', resources], ['远程程序', programs]], '设备设置', 'device');
  // Remote programs only from a Windows client to a Windows server.
  const syncSystem = () => {
    const shown = win && system === 'windows';
    const { tab, panel } = tabs.views[4];
    toggleClass(tab, 'hidden', !shown);
    if (!shown && !panel.classList.contains('hidden')) tabs.show(0);
  };
  syncRoute(); syncPw(); syncRes(); syncSystem();

  const read = () => {
    const [w, hh] = res.value === 'custom' ? [Number(cw.value), Number(ch.value)] : res.value.split('x').map(Number);
    return {
      id: d.id, name: name.value, group: group.value, host: host.value, port: Number(port.value), username: user.value,
      route: routeKind === 'ssh' ? { kind: 'ssh', hostId: hostSel.value } : { kind: 'direct' },
      system,
      color: color || undefined, wolMac: mac.value, notes: notes.value,
      savePassword: canSave ? save.input.checked : false,
      display: { mode, width: w, height: hh, multimon: multimon.input.checked, smartSizing: smart.input.checked, dynamicResolution: dynamic.input.checked, scale: Number(scale.value) },
      experience: { network, wallpaper: wallpaper.input.checked, fontSmoothing: smoothing.input.checked, bitmapCache: cache.input.checked, reconnect: reconnect.input.checked },
      redirect: { clipboard: clip.input.checked, drives: drives.input.checked, audio, microphone: mic.input.checked, printers: printers.input.checked, smartcards: cards.input.checked },
      apps: apps.read(),
    };
  };
  const status = h('div.err.hidden');
  modal({
    title: device && !copy ? `编辑设备：${device.name}` : '添加设备',
    size: 'wide host-dialog', onClose: apps.invalidate,
    body: h('div.dev-form', tabs.body, status),
    actions: [
      { label: '取消' },
      {
        label: '保存', kind: 'primary', icon: 'check',
        onClick: async () => {
          if (!name.value.trim()) { tabs.show(0); name.focus(); return false; }
          if (routeKind === 'direct' && !host.value.trim()) { tabs.show(0); host.focus(); return false; }
          if (routeKind === 'ssh' && !routeId()) { tabs.show(0); hostSel.focus(); toast('请先选择可用的 SSH 主机', 'error'); return false; }
          try {
            await deck.invoke('dev:save', read(), save.input.checked && pw.value ? pw.value : undefined);
            pw.value = '';
            return true;
          } catch (err) {
            status.textContent = errMsg(err);
            status.classList.remove('hidden');
            return false;
          }
        },
      },
    ],
  });
  setTimeout(() => name.focus(), 0);
}
