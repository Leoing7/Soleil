import { h, icon, clear, btn, input, select, toggle, checkbox, seg, field, modal, toast, errToast, bytes, duration, dateTime, cssColor, confirmBox, setAttr, setText, toggleClass } from '../ui.js';
import { S, subscribe, isRemote, targetName, api } from '../store.js';
import { remotesSection, setTarget } from '../remotes.js';
import { mcpSection } from '../mcp.js';
import { TERMINAL_PALETTES } from './terminal-palettes.js';
import { sshSettings } from './ssh-config-ui.js';
import { securitySection } from './security-settings.js';
import { shortcutHelpKey, showShortcuts } from '../shortcuts.js';

import { openShareMobile } from './share-mobile.js';

const deck = window.deck;
const isMac = deck.platform === 'darwin';
let meterEls = null;

async function set(patch) {
  try { return await deck.invoke('cfg:setSettings', patch) !== false; }
  catch (err) { errToast(err); return false; }
}

export function settingsSwitch(read, patch, restart = false) {
  const control = toggle(read(), async (value) => {
    control.classList.add('busy');
    input.disabled = true;
    try {
      if (!await set(patch(value))) input.checked = read();
      else if (restart) toast('重启后生效');
    } finally {
      input.disabled = false;
      control.classList.remove('busy');
      control.dispatchEvent(new Event('settings-settled', { bubbles: true }));
    }
  });
  const input = control.querySelector('input');
  return control;
}

function radios(name, value, options, onChange) {
  const wrap = h('div.radio-list');
  for (const o of options) {
    const r = h('input', { type: 'radio', name, value: o.value, checked: o.value === value });
    const row = h(`label.radio${o.value === value ? '.on' : ''}`, r, h('div', h('b', o.label), h('span', o.desc)));
    r.addEventListener('change', () => {
      for (const el of wrap.children) el.classList.remove('on');
      row.classList.add('on');
      onChange(o.value);
    });
    wrap.append(row);
  }
  return wrap;
}

function row(label, desc, ctl) {
  const name = h('b', label);
  const hint = desc ? h('span', desc) : null;
  const row = h('div.set-row', h('div.label', name, hint), h('div.ctl', ctl));
  const switches = row.querySelectorAll('.switch input');
  if (switches.length) {
    name.id = 'setting-' + crypto.randomUUID();
    if (hint) hint.id = name.id + '-hint';
    for (const cb of switches) {
      setAttr(cb, 'aria-labelledby', name.id);
      if (hint) setAttr(cb, 'aria-describedby', hint.id);
    }
  }
  return row;
}

// Keyword colours (terminals and the log viewer): the built-in ones plus the user's own rules.
function rulesDialog() {
  const t = S.local.cfg.settings.terminal;
  const list = (t.rules || []).map((r) => ({ ...r }));
  const box = h('div.hl-rules');
  const styles = getComputedStyle(document.documentElement);
  const colors = ['red', 'amber', 'green', 'blue', 'purple', 'accent'].map((token) => cssColor(token, styles));
  const draw = () => {
    clear(box);
    if (!list.length) box.append(h('div.faint', { style: { padding: '6px 0' } }, '暂无自定义规则'));
    list.forEach((r, i) => {
      const text = input({ value: r.text, mono: true, placeholder: '关键词或正则' });
      text.addEventListener('input', () => { r.text = text.value; });
      const color = h('input.hl-color', { type: 'color', value: r.color || colors[0] });
      color.addEventListener('input', () => { r.color = color.value; });
      box.append(h('div.hl-rule', text,
        checkbox('正则', !!r.regex, null, (v) => { r.regex = v; }),
        color,
        h('button.icon-btn', { type: 'button', title: '删除', onclick: () => { list.splice(i, 1); draw(); } }, icon('trash'))));
    });
  };
  draw();
  modal({
    title: '关键词高亮规则', size: 'wide',
    body: h('div',
      h('p.muted', { style: { marginTop: 0 } }, '内置：error / failed / exception / Traceback / OOM / CUDA error 标红，warning 标黄，nan / inf 标紫。以下规则追加其后，不区分大小写。'),
      box,
      btn('添加规则', { sm: true, icon: 'plus', onClick: () => { list.push({ text: '', regex: false, color: colors[list.length % colors.length] }); draw(); } })),
    actions: [{ label: '取消' }, { label: '保存', kind: 'primary', onClick: async () => {
      const out = [];
      for (const r of list) {
        if (!r.text.trim()) continue;
        if (r.regex) { try { new RegExp(r.text); } catch { toast(`正则无效：${r.text}`, 'error'); return false; } }
        out.push({ text: r.text.trim(), regex: !!r.regex, color: r.color || colors[0] });
      }
      await deck.invoke('cfg:setSettings', { terminal: { rules: out } });
      toast('已保存', 'ok');
      return true;
    } }],
  });
}

async function showLogs() {
  const box = h('div.logs', '读取中…');
  const m = modal({
    title: '核心进程日志', size: 'wide', body: box,
    actions: [
      { label: '打开日志文件夹', left: true, icon: 'folder', onClick: () => { deck.invoke('app:openPath', S.info.logDir); return false; } },
      { label: '关闭', kind: 'primary' },
    ],
  });
  try {
    const logs = await deck.core('logs.get');
    clear(box);
    for (const l of logs) {
      const d = new Date(l.t);
      box.append(h(`div.${l.level}`, h('span.t', `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`), l.msg));
    }
    if (!logs.length) box.textContent = '暂无日志';
    box.scrollTop = box.scrollHeight;
  } catch (err) { box.textContent = String(err.message || err); }
  return m;
}

const SECTION_LABELS = {
  hosts: ['主机', '地址、用户名、认证方式、跳板机'],
  tunnels: ['隧道与代理', '全部隧道及其自动启动设置'],
  knownHosts: ['已信任的主机密钥', '换机后无需重新确认服务器身份'],
  settings: ['应用设置', '开机启动、关闭窗口行为、终端外观、下载位置'],
  remotes: ['远程机器', '已部署的远程后台'],
  notebook: ['笔记本', '常用指令、加密密码和笔记'],
};

function exportDialog() {
  const checks = {};
  const list = h('div.check-list');
  for (const [k, [label, sub]] of Object.entries(SECTION_LABELS)) {
    checks[k] = checkbox(label, true, sub);
    list.append(checks[k]);
  }
  const withPw = checkbox('同时导出密码', false, '以口令加密（AES-256-GCM），导入时需输入相同口令');
  const pass = input({ type: 'password', placeholder: '至少 8 位' });
  const pass2 = input({ type: 'password', placeholder: '再次输入' });
  const pwRow = h('div.grid2.hidden', field('导出口令', pass), field('确认口令', pass2));
  withPw.input.addEventListener('change', () => pwRow.classList.toggle('hidden', !withPw.input.checked));
  modal({
    title: '导出配置',
    body: h('div.form', h('p.muted', '选择导出内容。文件可在其他 macOS 或 Windows 电脑上导入。'),
      S.info.documentsFallback ? h('p.muted', '系统文稿文件夹不可用。默认保存位置为 ' + S.info.documents) : null, list,
      h('div', { style: { borderTop: '1px solid var(--line)', paddingTop: '14px' } }, withPw), pwRow),
    actions: [
      { label: '取消' },
      {
        label: '导出…', kind: 'primary', icon: 'upload',
        onClick: async () => {
          const sections = Object.keys(checks).filter((k) => checks[k].input.checked);
          if (!sections.length) { toast('请至少选择一项', 'error'); return false; }
          let passphrase;
          if (withPw.input.checked) {
            if (pass.value.length < 8) { toast('口令至少 8 位', 'error'); return false; }
            if (pass.value !== pass2.value) { toast('两次口令不一致', 'error'); return false; }
            passphrase = pass.value;
          }
          const r = await deck.invoke('cfg:export', { sections, passphrase });
          if (!r) return false;
          toast(`已导出到 ${r.path}${passphrase && !r.secrets ? '（无已保存的密码）' : ''}`, 'ok');
          return true;
        },
      },
    ],
  });
}

async function importDialog() {
  let opened;
  try { opened = await deck.invoke('cfg:importOpen'); } catch (err) { errToast(err); return; }
  if (!opened) return;
  const pv = opened.preview;
  const checks = {};
  const list = h('div.check-list');
  for (const [k, [label]] of Object.entries(SECTION_LABELS)) {
    const info = pv[k];
    if (!info) continue;
    const sub = k === 'settings' ? '将覆盖本机设置' : `${info.total} 项${info.existing ? `，${info.existing} 项本机已有` : ''}`;
    checks[k] = checkbox(label, k !== 'settings', sub);
    list.append(checks[k]);
  }
  if (!Object.keys(checks).length) { toast('文件中无可导入的内容', 'error'); return; }
  let mode = 'merge';
  const modeSeg = seg([
    { value: 'merge', label: '仅添加新项' }, { value: 'overwrite', label: '添加并覆盖同名项' }, { value: 'replace', label: '完全替换' },
  ], mode, (v) => { mode = v; modeHint.textContent = MODE_HINT[v]; });
  const MODE_HINT = {
    merge: '保留本机已有条目，仅添加新条目。',
    overwrite: '文件中的条目覆盖本机同一条目。',
    replace: '所选部分与文件完全一致，本机多余条目将被删除。',
  };
  const modeHint = h('div.hint', MODE_HINT[mode]);
  const notebookHint = checks.notebook ? h('div.hint', '覆盖或替换时，未随文件导入的笔记本密码需重新填写。') : null;
  const pass = input({ type: 'password', placeholder: '导出时设置的口令，留空则不导入密码' });
  const from = pv.from ? `来自 ${pv.from.host}（${pv.from.platform === 'darwin' ? 'macOS' : pv.from.platform === 'win32' ? 'Windows' : pv.from.platform}）` : '';
  modal({
    title: '导入配置',
    body: h('div.form',
      h('p.muted', h('span.mono', opened.file), h('br'), [from, pv.exportedAt ? `导出于 ${dateTime(Date.parse(pv.exportedAt) / 1000)}` : ''].filter(Boolean).join(' · ')),
      list,
      field('导入方式', h('div', modeSeg, modeHint, notebookHint)),
      pv.secrets ? field('密码口令', pass, '文件含加密的密码') : null),
    actions: [
      { label: '取消' },
      {
        label: '导入', kind: 'primary', icon: 'importFile',
        onClick: async () => {
          const sections = Object.keys(checks).filter((k) => checks[k].input.checked);
          if (!sections.length) { toast('请至少选择一项', 'error'); return false; }
          const r = await deck.invoke('cfg:importApply', { sections, mode, passphrase: pass.value || undefined });
          const parts = [];
          if (r.hosts) parts.push(`${r.hosts} 台主机`);
          if (r.tunnels) parts.push(`${r.tunnels} 条隧道`);
          if (r.remotes) parts.push(`${r.remotes} 台远程机器`);
          if (r.knownHosts) parts.push(`${r.knownHosts} 个主机密钥`);
          if (r.settings) parts.push('应用设置');
          if (r.notebook) parts.push(`${r.notebook} 条笔记本条目`);
          const removedNotes = r.removed?.filter((id) => id.startsWith('notebook:')).length;
          if (removedNotes) parts.push(`已替换 ${removedNotes} 条旧笔记本条目`);
          if (r.secrets) parts.push(`${r.secrets} 个密码`);
          toast(parts.length ? `已导入：${parts.join('、')}${r.skipped ? `（跳过 ${r.skipped} 项无效条目）` : ''}` : '无新内容需要导入', 'ok');
          return true;
        },
      },
    ],
  });
}

async function refreshMeter() {
  const meter = meterEls;
  if (!meter) return;
  let metrics;
  try { metrics = await deck.invoke('app:metrics'); } catch { return; }
  // Leaving General clears meterEls, and a new render replaces it with a new set of nodes.
  if (meter !== meterEls || !meter.gui.isConnected || S.page !== 'settings') return;
  const gui = metrics.processes.reduce((a, p) => a + p.mem, 0);
  const core = S.local.state?.core?.mem || S.local.state?.core?.rss || 0;
  meter.gui.textContent = bytes(gui);
  meter.guiN.textContent = `界面进程（${metrics.processes.length} 个：${[...new Set(metrics.processes.map((p) => p.type))].join(' / ')}）`;
  meter.core.textContent = core ? bytes(core) : '—';
  meter.light.textContent = core ? bytes(core) : '—';
}

function editorRow() {
  const cur = (S.local.cfg.settings.files && S.local.cfg.settings.files.editor) || '';
  const inp = input({ value: cur, mono: true, placeholder: '系统默认', style: { width: '240px' } });
  inp.addEventListener('change', () => set({ files: { editor: inp.value.trim() } }));
  return h('div.row', inp, btn('选择…', { sm: true, onClick: async () => {
    const f = await deck.invoke('dlg:openFiles', { title: '选择编辑器', single: true, ...(isMac ? { defaultPath: '/Applications' } : {}) });
    const p = Array.isArray(f) ? f[0] : f;
    if (p) set({ files: { editor: p } });
  } }));
}

function transferRate(current) {
  const choices = [
    { value: '0', label: '不限' }, { value: '5120', label: '5 MB/s' },
    { value: '20480', label: '20 MB/s' }, { value: '51200', label: '50 MB/s' },
    { value: 'custom', label: '自定义' },
  ];
  const value = choices.some((item) => item.value === String(current)) ? String(current) : 'custom';
  const mode = select(choices, value, { 'aria-label': '传输限速' });
  const limit = input({ type: 'number', min: 64, max: 1048576, step: 1, mono: true, 'aria-label': '自定义传输限速（KB/s）',
    value: value === 'custom' ? current : 5120, style: { width: '100px' } });
  const custom = h('div.row', limit, h('span.muted', 'KB/s'), btn('应用', { sm: true, onClick: () => {
    if (limit.reportValidity() && limit.value) set({ files: { rateLimitKBps: +limit.value } });
  } }));
  toggleClass(custom, 'hidden', value !== 'custom');
  mode.addEventListener('change', () => {
    toggleClass(custom, 'hidden', mode.value !== 'custom');
    if (mode.value === 'custom') limit.focus();
    else set({ files: { rateLimitKBps: +mode.value } });
  });
  return h('div.row', mode, custom);
}

async function confirmLight() {
  const core = S.local.state?.core;
  const coreMem = core ? (core.mem || core.rss) : 0;
  const running = (S.local.state?.tunnels || []).filter((t) => t.status !== 'stopped' && t.status !== 'error').length;
  const ok = await confirmBox({
    title: '进入轻量模式',
    message: h('div',
      h('p', `关闭全部窗口和托盘，仅保留后台核心${coreMem ? `（当前 ${bytes(coreMem)}）` : ''}维持隧道。`),
      h('p', running ? `${running} 条隧道及终端会话保持运行。` : '当前无运行中的隧道，核心进程空闲 30 秒后自动退出。')),
    okText: '进入轻量模式',
  });
  if (ok) deck.invoke('app:lightMode');
}

async function confirmQuit() {
  const running = (S.local.state?.tunnels || []).filter((t) => t.status === 'running').length;
  const terms = (S.local.state?.terms || []).filter((t) => t.status === 'open').length;
  const ok = await confirmBox({
    title: '完全退出 Soleil',
    message: h('div',
      h('p', '退出界面和后台核心。'),
      running || terms ? h('p', [running ? `${running} 条隧道` : '', terms ? `${terms} 个终端会话` : ''].filter(Boolean).join('、') + '将断开。') : null,
      h('p.muted', '远程机器上的后台不受影响。')),
    okText: '完全退出', danger: true,
  });
  if (ok) deck.invoke('app:quitAll');
}

function general(root, s) {
  const currentTheme = () => S.local.cfg.settings.ui?.theme || 'system';
  const appearance = seg([
    { value: 'system', label: '跟随系统', icon: 'monitor' },
    { value: 'dark', label: '深色', icon: 'moon' },
    { value: 'light', label: '浅色', icon: 'sun' },
  ], currentTheme(), async (theme) => {
    try { await deck.invoke('cfg:setSettings', { ui: { theme } }); }
    catch (err) { appearance.setValue(currentTheme()); errToast(err); }
  });
  appearance.setAttribute('role', 'group');
  appearance.setAttribute('aria-label', '外观');
  const lite = settingsSwitch(() => S.local.cfg.settings.ui?.lite === true, (v) => ({ ui: { lite: v } }));
  root.append(h('div.section-title', '外观'), h('div.card.set-card',
    row('主题', null, appearance),
    row('精简界面', '关闭玻璃模糊和动画', lite)));

  root.append(
    h('div.section-title', '启动'),
    h('div.card.set-card',
      row('开机自动启动', S.info.isPackaged ? '登录后自动运行，并建立「自动」隧道' : '开发模式下不注册登录项',
        toggle(!!s.launchAtLogin, (v) => set({ launchAtLogin: v }))),
      h('div', { style: { padding: '12px 0 0' } }, h('b', { style: { fontWeight: 500 } }, '开机启动后')),
      radios('loginMode', s.loginMode, [
        { value: 'light', label: '轻量模式（推荐）', desc: '仅后台运行隧道，不显示界面，占用最小' },
        { value: 'tray', label: '托盘模式', desc: `仅显示${isMac ? '菜单栏' : '托盘'}图标，可快速开关隧道` },
        { value: 'window', label: '打开主窗口', desc: '与手动启动相同' },
      ], (v) => set({ loginMode: v }))));

  root.append(
    h('div.section-title', '窗口'),
    h('div.card.set-card',
      h('div', { style: { padding: '12px 0 0' } }, h('b', { style: { fontWeight: 500 } }, '关闭主窗口时')),
      radios('closeAction', s.closeAction, [
        { value: 'tray', label: `留在${isMac ? '菜单栏' : '托盘'}`, desc: '销毁窗口以释放内存，隧道和终端保持运行' },
        { value: 'light', label: '进入轻量模式', desc: '不保留托盘，仅后台核心' },
        { value: 'quit', label: '完全退出', desc: '断开所有隧道和终端' },
      ], (v) => set({ closeAction: v })),
      isMac ? row('托盘模式下隐藏程序坞图标', '无窗口时不显示于程序坞', toggle(s.hideDockInTray !== false, (v) => set({ hideDockInTray: v }))) : null));

  meterEls = { gui: h('b', '—'), guiN: h('span', '界面进程'), core: h('b', '—'), light: h('b', '—') };
  root.append(
    h('div.section-title', '资源占用'),
    h('div.card.set-card',
      h('div.meter', { style: { margin: '14px 0 6px' } },
        h('div', meterEls.gui, meterEls.guiN),
        h('div', meterEls.core, h('span', '后台核心（隧道、终端、文件传输）')),
        h('div', meterEls.light, h('span', '轻量模式总占用'))),
      row('轻量模式', '关闭界面、托盘和图形进程，仅保留后台核心。再次打开 Soleil 即恢复完整界面。',
        btn('立即进入', { icon: 'feather', onClick: confirmLight })),
      row('使用硬件加速', '用 GPU 渲染界面。关闭可降低显存和内存占用，重启后生效。',
        settingsSwitch(() => S.local.cfg.settings.hardwareAcceleration === true, (v) => ({ hardwareAcceleration: v }), true))));
  refreshMeter();
}

function terminalSection(root) {
  const t = S.local.cfg.settings.terminal;
  const palette = select(TERMINAL_PALETTES.map(({ id, label }) => ({ value: id, label })), t.palette || 'default', { 'aria-label': '配色方案' });
  palette.addEventListener('change', () => set({ terminal: { palette: palette.value } }));
  const fontSize = input({ value: t.fontSize, mono: true, style: { width: '70px' }, inputmode: 'numeric' });
  fontSize.addEventListener('change', () => set({ terminal: { fontSize: Math.min(28, Math.max(9, +fontSize.value || 13)) } }));
  const fontFamily = input({ value: t.fontFamily || '', placeholder: isMac ? 'SF Mono, Menlo' : 'Cascadia Mono, Consolas', style: { width: '240px' } });
  fontFamily.addEventListener('change', () => set({ terminal: { fontFamily: fontFamily.value.trim() } }));
  const scrollback = select([1000, 5000, 10000, 50000].map((n) => ({ value: n, label: `${n} 行` })), t.scrollback, { style: { width: '120px' } });
  scrollback.addEventListener('change', () => set({ terminal: { scrollback: +scrollback.value } }));
  const imageDir = input({ value: t.imagePasteDir || '', 'aria-label': '图片上传子目录', placeholder: '如 screenshots', maxlength: 512 });
  imageDir.disabled = t.imagePaste === false;
  imageDir.addEventListener('change', () => set({ terminal: { imagePasteDir: imageDir.value.trim() } }));
  const logDirEl = h('span.mono.muted.ellipsis', { title: t.logDir || '', style: { maxWidth: '300px' } }, t.logDir || '…');
  if (!t.logDir) deck.invoke('term:logDir').then((d) => { logDirEl.textContent = d; logDirEl.title = d; }).catch(() => {});
  root.append(
    h('div.section-title', '外观'),
    h('div.card.set-card',
      row('配色方案', null, palette),
      row('字号', null, fontSize),
      row('字体', '留空使用系统等宽字体', fontFamily),
      row('回滚行数', null, scrollback),
      row('光标闪烁', null, toggle(t.cursorBlink !== false, (v) => set({ terminal: { cursorBlink: v } }))),
      row('关键词高亮', '终端和日志窗口中，错误、警告等关键词着色', h('div.row', toggle(t.highlight !== false, (v) => set({ terminal: { highlight: v } })),
        btn(`自定义规则${(t.rules || []).length ? `（${t.rules.length}）` : ''}…`, { sm: true, onClick: rulesDialog })))),
    h('div.section-title', '输入与粘贴'),
    h('div.card.set-card',
      row('选中即复制', null, toggle(!!t.copyOnSelect, (v) => set({ terminal: { copyOnSelect: v } }))),
      row('多行粘贴前确认', null, toggle(t.pasteConfirm !== false, (v) => set({ terminal: { pasteConfirm: v } }))),
      row('生产主机高危指令确认', '粘贴和发送笔记本指令时生效', toggle(t.prodGuard !== false, (v) => set({ terminal: { prodGuard: v } }))),
      row('粘贴剪贴板图片自动上传', '剪贴板无文本时将图片上传到终端或文件抽屉所在目录，最大 10 MiB',
        toggle(t.imagePaste !== false, (v) => set({ terminal: { imagePaste: v } }))),
      row('图片上传子目录', '相对于终端当前目录，留空则使用当前目录', imageDir),
      row('快捷键', null, btn(h('span.shortcut-trigger', '查看全部快捷键', h('kbd.kbd', shortcutHelpKey(deck.platform))),
        { sm: true, icon: 'keyboard', onClick: showShortcuts }))),
    h('div.section-title', '记录'),
    h('div.card.set-card',
      row('终端记录位置', '在主机设置中开启「记录终端输出」后，输出按会话保存为文本文件', h('div.row', logDirEl,
        btn('更改…', { sm: true, onClick: async () => {
          const d = await deck.invoke('dlg:openDir', { title: '终端记录位置', defaultPath: await deck.invoke('term:logDir') });
          if (d) set({ terminal: { logDir: d } });
        } }),
        btn('打开', { sm: true, icon: 'folder', onClick: async () => deck.invoke('app:openPath', await deck.invoke('term:logDir')) }),
        t.logDir ? btn('恢复默认', { sm: true, kind: 'ghost', onClick: () => set({ terminal: { logDir: '' } }) }) : null))));
}

function filesSection(root, s) {
  const downloadDir = s.downloadDir || S.info.downloads;
  const dl = h('span.mono.muted.ellipsis', { title: downloadDir, style: { maxWidth: '320px' } }, downloadDir);
  root.append(
    h('div.section-title', '下载与编辑'),
    h('div.card.set-card',
      row('下载位置', !s.downloadDir && S.info.downloadsFallback ? '系统下载文件夹不可用，使用主目录。' : null, h('div.row', dl, btn('更改…', { sm: true, onClick: async () => {
        const d = await deck.invoke('dlg:openDir', { title: '下载位置', defaultPath: s.downloadDir || S.info.downloads });
        if (d) set({ downloadDir: d });
      } }))),
      row('本地编辑器', `「用本地编辑器打开」所用的程序。留空使用系统默认程序；可填命令（如 code）${isMac ? '或 .app 路径' : '或 .exe 路径'}`, editorRow())),
    h('div.section-title', '传输'),
    h('div.card.set-card',
      row('传输限速', '对本机后台的每项文件传输生效', transferRate(s.files?.rateLimitKBps ?? 0)),
      row('传输后校验', '下载、上传完成后比对两端的 SHA-256，较大的文件会多花一些时间', toggle(!!(s.files && s.files.verify), (v) => set({ files: { verify: v } })))));
}

function dataSection(root) {
  const act = S.local.cfg.settings.activity || {};
  const ract = isRemote() ? (S.cfg.settings && S.cfg.settings.activity) || {} : null;
  root.append(
    h('div.section-title', '操作记录'),
    h('div.card.set-card',
      row('记录操作', '保存终端指令、文件传输和文件操作，最多 5000 条，可在「记录」页查看。密码提示后的输入及 vim 等全屏程序中的按键不记录。',
        toggle(act.enabled !== false, (v) => set({ activity: { enabled: v } }))),
      ract ? row(`${targetName()} 上的记录`, '远程机器上的操作由其后台记录，保存在该机器',
        toggle(ract.enabled !== false, (v) => api.cfg('setActivity', { enabled: v }).catch(errToast))) : null),
    h('div.section-title', '配置'),
    h('div.card.set-card',
      row('传到手机', '通过局域网加密传输所选主机和隧道', btn('传到手机', { sm: true, icon: 'upload', onClick: () => openShareMobile() })),
      row('导出配置', '将主机、隧道、主机密钥、应用设置和远程机器导出为单个文件，密码可加密导出', btn('导出…', { sm: true, icon: 'upload', onClick: exportDialog })),
      row('导入配置', '从配置文件导入，可选择范围及合并或替换', btn('导入…', { sm: true, icon: 'importFile', onClick: importDialog })),
      row('数据目录', S.info.userData, btn('打开', { sm: true, icon: 'folder', onClick: () => deck.invoke('app:openPath', S.info.userData) })),
      row('日志', '连接、断线及重连记录', btn('查看', { sm: true, icon: 'logs', onClick: showLogs }))));
}

function aboutSection(root) {
  const coreInfo = S.local.state?.core;
  root.append(
    h('div.card.set-card',
      row(`Soleil ${S.info.version}`, `Electron ${S.info.electron} · Node ${S.info.node} · ${S.info.platform}-${S.info.arch}`, null),
      row('后台核心', coreInfo ? `PID ${coreInfo.pid} · 构建 ${coreInfo.build} · 已运行 ${duration(Date.now() - coreInfo.startedAt)}` : '未连接',
        btn('完全退出', { sm: true, kind: 'danger', icon: 'power', onClick: confirmQuit }))));
}

const SECTIONS = [
  { id: 'general', label: '通用', icon: 'settings', desc: '外观、启动、窗口和资源占用', build: general },
  { id: 'terminal', label: '终端', icon: 'terminal', desc: '终端外观、粘贴保护和输出记录', build: terminalSection },
  { id: 'files', label: '文件与传输', icon: 'folder', desc: '下载位置、本地编辑器、限速和校验', build: filesSection },
  { id: 'ssh', label: 'SSH 配置', icon: 'fileCode', desc: '本机的主机保存在 OpenSSH 配置中的方式', build: (root) => root.append(sshSettings()), when: () => !!S.local.cfg?.sshConfig },
  { id: 'remotes', label: '远程机器', icon: 'server', desc: '部署在服务器上的 Soleil 后台', build: (root) => root.append(remotesSection()) },
  { id: 'mcp', label: '智能体 MCP', icon: 'bot', desc: '让 AI 智能体经 Soleil 操作主机', build: (root) => root.append(mcpSection(row)) },
  { id: 'security', label: '安全', icon: 'lock', desc: '应用锁和敏感操作保护', build: (root, s) => root.append(securitySection(s.security, row)) },
  { id: 'data', label: '数据与记录', icon: 'box', desc: '操作记录、导入导出和日志', build: dataSection },
  { id: 'about', label: '关于', icon: 'info', desc: '版本和后台核心', build: aboutSection },
];
const sectionById = (id) => SECTIONS.find((x) => x.id === id && (!x.when || x.when()));

export default {
  id: 'settings',
  title: '设置',
  icon: 'settings',
  mount(el) {
    let current = 'general';
    const nav = h('nav.set-side-nav', { 'aria-label': '设置分类' });
    const title = h('h1.set-pane-title');
    const desc = h('p.set-pane-desc');
    const note = h('p.callout.hidden');
    const body = h('div.set-pane-body');
    const scroll = h('div.set-pane-scroll', h('div.set-pane-inner', h('div.set-pane-head', title, desc), note, body));
    el.append(
      h('aside.set-side', h('div.set-side-top.drag'), h('div.set-side-title', '设置'), nav),
      h('section.set-pane', h('div.set-pane-top.drag'), scroll));
    const links = new Map();
    const drawNav = () => {
      nav.replaceChildren();
      links.clear();
      for (const sec of SECTIONS) {
        if (sec.when && !sec.when()) continue;
        const b = h('button.set-side-item', { type: 'button', onclick: () => this.select(sec.id) }, icon(sec.icon), h('span', sec.label));
        links.set(sec.id, b);
        nav.append(b);
      }
    };
    this.select = (id) => {
      const sec = sectionById(id) || SECTIONS[0];
      const changed = sec.id !== current;
      current = sec.id;
      this.render();
      if (changed) scroll.scrollTop = 0;
    };
    let pending = false;
    this.render = () => {
      pending = false;
      const sec = sectionById(current) || SECTIONS[0];
      current = sec.id;
      drawNav();
      for (const [id, b] of links) {
        toggleClass(b, 'active', id === current);
        setAttr(b, 'aria-current', id === current ? 'page' : null);
      }
      setText(title, sec.label);
      setText(desc, sec.desc);
      toggleClass(note, 'hidden', !isRemote());
      setText(note, isRemote() ? `本窗口的设置作用于本机；${targetName()} 的隧道和主机请在主窗口管理。` : '');
      const before = scroll.scrollTop;
      meterEls = null;
      clear(body);
      sec.build(body, S.local.cfg.settings);
      scroll.scrollTop = before;
    };
    const isTextControl = (el) => {
      if (!el?.matches?.('input, textarea, select')) return false;
      if (!el.matches('input')) return true;
      return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(el.type || el.getAttribute?.('type') || '');
    };
    const flush = () => {
      if (pending && S.page === 'settings' && !isTextControl(document.activeElement)
          && !body.querySelector('.switch.busy')) this.render();
    };
    body.addEventListener('focusout', () => { if (pending) setTimeout(flush, 0); });
    body.addEventListener('settings-settled', flush);
    subscribe((kind) => {
      if (!['cfg', 'local-cfg', 'remote', 'target', 'mcp-cfg'].includes(kind)) return;
      pending = true;
      flush();
    });
    // a second "open settings" for this window: show the section asked for
    deck.on('nav', (page) => { if (page && typeof page === 'object') this.show(page); });
    setInterval(() => { if (S.page === 'settings' && current === 'general') refreshMeter(); }, 3000);
  },
  show(arg) {
    // A reused window also receives explicit local navigation. SSH settings always use local.cfg.
    if (arg?.section) this.select(arg.section); else this.render();
    return setTarget(arg?.target || 'local');
  },
};
