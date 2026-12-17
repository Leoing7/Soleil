import { formTabs } from '../form-tabs.js';
import { shakeElement } from '../motion.js';
import { h, icon, clear, btn, iconBtn, field, input, select, seg, checkbox, modal, toast, errToast, setAttr, toggleClass } from '../ui.js';
import { S, hostById, hostLabel, isRemote, targetName } from '../store.js';
import { testHost } from './host-diagnostics.js';
import { hasHostBatch, hostConfig, hostGroupField } from './host-batch.js';
import { aliasEditor } from './ssh-config-ui.js';
import { HOST_ENVIRONMENTS } from './terminal-guard.js';

const deck = window.deck;

// Commands typed into a new terminal of this host, in order.
function startupEditor(list) {
  const items = [...(list || [])];
  const box = h('div.startup-list');
  const render = (focus) => {
    clear(box);
    items.forEach((c, i) => {
      const inp = input({ value: c, mono: true, placeholder: i ? '如：cd /data' : '如：sudo -i' });
      inp.addEventListener('input', () => { items[i] = inp.value; });
      box.append(h('div.startup-row', h('span.startup-n', String(i + 1)), inp,
        iconBtn('arrowUp', '上移', () => { if (i) { [items[i - 1], items[i]] = [items[i], items[i - 1]]; render(); } }),
        iconBtn('arrowDown', '下移', () => { if (i < items.length - 1) { [items[i + 1], items[i]] = [items[i], items[i + 1]]; render(); } }),
        iconBtn('x', '删除', () => { items.splice(i, 1); render(); })));
      if (focus === i) setTimeout(() => inp.focus(), 0);
    });
    if (items.length < 20) box.append(h('div', btn('添加指令', { sm: true, icon: 'plus', onClick: () => { items.push(''); render(items.length - 1); } })));
  };
  render();
  box.values = () => items.map((x) => x.trim()).filter(Boolean);
  return box;
}

// Passwords for switching user (sudo / su / doas), one row per user. changes() gives what to save:
// { user: password } for new or changed ones, { user: null } for removed ones.
function suEditor(users) {
  const rows = (users || []).map((u) => ({ orig: u, user: u, pw: '' }));
  const box = h('div.su-list');
  const fields = new Map();
  const render = (focus) => {
    fields.clear();
    clear(box);
    rows.forEach((r, i) => {
      const user = input({ value: r.user, mono: true, placeholder: '用户名，如 root' });
      const pw = input({ type: 'password', value: r.pw, placeholder: r.orig ? '已保存（留空不修改）' : '密码' });
      fields.set(r, { user, pw });
      user.addEventListener('input', () => { r.user = user.value.trim(); });
      pw.addEventListener('input', () => { r.pw = pw.value; });
      box.append(h('div.su-row', user, pw, iconBtn('x', '删除', () => { rows.splice(i, 1); render(); })));
      if (focus === i) setTimeout(() => user.focus(), 0);
    });
    if (rows.length < 20) box.append(h('div', btn('添加用户', { sm: true, icon: 'plus', onClick: () => { rows.push({ orig: null, user: '', pw: '' }); render(rows.length - 1); } })));
  };
  render();
  box.changes = (invalid) => {
    const out = Object.create(null);
    const kept = new Set();
    for (const r of rows) {
      if (!r.user) {
        if (r.pw) invalid(fields.get(r).user, '请填写此密码对应的切换用户名');
        continue;
      }
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.@$-]{0,63}$/.test(r.user)) {
        invalid(fields.get(r).user, '请输入有效的切换用户名');
      } else if (r.pw) out[r.user] = r.pw;
      else if (r.orig !== r.user) invalid(fields.get(r).pw, `请填写 ${r.user} 的密码`);
      kept.add(r.user);
    }
    for (const u of users || []) if (!kept.has(u)) out[u] = null;
    return out;
  };
  return box;
}

// Node timers take milliseconds, with a signed 32-bit maximum delay.
const MAX_KEEPALIVE = 2147483;

function readInteger(control, min, max, label, invalid) {
  const raw = control.value.trim();
  const value = Number(raw);
  if (control.validity?.badInput || !/^\d+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) {
    invalid(control, `${label}须为 ${min}–${max} 之间的整数`);
  }
  return value;
}

export function editHost(existing, duplicate = false) {
  const target = S.target;
  if (duplicate && !hasHostBatch(target)) { toast('请更新远程机器上的 Soleil', 'error'); return; }
  const sourceId = duplicate ? existing.id : null;
  if (duplicate) existing = { ...existing, id: undefined, alias:undefined, sshSource:undefined, name: hostLabel(existing) + ' 副本',
    hasPassword: false, hasPassphrase: false, suUsers: [], syncs: undefined };
  const copyPasswords = duplicate ? checkbox('同时复制已保存的密码', false, '包括登录密码、私钥口令及切换用户的密码') : null;
  const x = { port: 22, auth: 'auto', keepalive: 20, ...(existing || {}) };
  let auth = x.auth || 'auto';
  let env = x.env || '';
  const f = {
    name: input({ value: x.name || '', placeholder: '如：实验室服务器' }),
    group: input({ value: typeof x.group === 'string' ? x.group : '', placeholder: '可选，如：实验室' }),
    host: input({ value: x.host || '', placeholder: '域名或 IP', 'aria-label': '地址', mono: true }),
    port: input({ type: 'number', min: 1, max: 65535, step: 1, value: x.port ?? 22, mono: true, 'aria-label': '端口' }),
    username: input({ value: x.username || '', placeholder: '默认为本机用户名', mono: true }),
    keyPath: input({ value: x.keyPath || '', placeholder: '留空依次尝试 ~/.ssh/id_ed25519、id_ecdsa、id_rsa', mono: true }),
    passphrase: input({ type: 'password', placeholder: x.hasPassphrase ? '已保存（留空不修改）' : '无口令则留空' }),
    password: input({ type: 'password', placeholder: x.hasPassword ? '已保存（留空不修改）' : '留空则连接时询问' }),
    jump: select([{ value: '', label: '无（直连）' }, ...(x.jump && !S.cfg.hosts.some(o=>o.id===x.jumpHostId) ? [{value:x.jumpHostId,label:x.jump}] : []), ...S.cfg.hosts.filter((o) => o.id !== x.id).map((o) => ({ value: o.id, label: `${hostLabel(o)}（${o.host}）` }))], x.jumpHostId || ''),
    keepalive: input({ type: 'number', min: 0, max: MAX_KEEPALIVE, step: 1, value: x.keepalive ?? 20, mono: true, 'aria-label': '心跳间隔（秒）' }),
    compress: checkbox('启用压缩', !!x.compress, '适用于慢速网络，高速网络下可能更慢'),
    notes: h('textarea.input', { rows: 2, placeholder: '备注（可选）' }, x.notes || ''),
    clearPw: checkbox('清除已保存的密码 / 口令', false),
    startup: startupEditor(x.startup),
    suAuto: checkbox('自动输入切换用户的密码', !!x.suAuto, 'sudo、su、doas 在终端中提示输入密码时自动输入，每条命令仅输入一次。sudo 询问登录用户的密码时，如未单独填写则使用登录密码。'),
    su: suEditor(x.suUsers),
    tmux: checkbox('终端使用 tmux 托管', !!x.tmux, '会话保留在服务器上：断线或关闭窗口后不中断，重新打开终端回到原会话。服务器未安装 tmux 时使用普通 shell。'),
    tmuxName: input({ value: x.tmuxName || '', placeholder: 'sshdeck', mono: true }),
    termLog: checkbox('记录终端输出', !!x.termLog, '按会话保存为本机文本文件（位置见 设置 → 终端），Soleil 界面运行时有效'),
  };
  const tmuxBox = h('div.form.indent', field('会话名称', f.tmuxName, '字母、数字、- 和 _；同名会话共用'));
  const tmuxRefresh = () => tmuxBox.classList.toggle('hidden', !f.tmux.input.checked);
  f.tmux.input.addEventListener('change', tmuxRefresh);
  tmuxRefresh();
  const browse = btn('选择…', { onClick: async () => {
    const r = await deck.invoke('dlg:openFiles', { title: '选择私钥文件', single: true, hidden: true, defaultPath: `${S.info.home}/.ssh` });
    if (r[0]) f.keyPath.value = r[0];
  } });
  const keyBox = h('div.form', field(isRemote() ? `私钥文件（${targetName()} 路径）` : '私钥文件', isRemote() ? f.keyPath : h('div.input-group', f.keyPath, browse)), field('私钥口令', f.passphrase));
  const pwBox = h('div.form', field('密码', f.password, isRemote()
    ? `明文保存于 ${targetName()} 的 ~/.ssh-deck/data/secrets.json（仅本人可读），建议改用密钥认证`
    : '加密保存于本机（macOS 钥匙串 / Windows DPAPI），供后台自动连接使用'));
  const refresh = () => {
    keyBox.classList.toggle('hidden', !(auth === 'auto' || auth === 'key'));
    pwBox.classList.toggle('hidden', !(auth === 'auto' || auth === 'password'));
  };
  const alias = S.cfg?.sshConfig?.enabled ? aliasEditor(target,x,f) : null;
  const jumpText = alias && input({value:x.jump || '',mono:true,'aria-label':'ProxyJump 路径'});
  const agent = alias && input({value:x.agentPath || '',mono:true,'aria-label':'IdentityAgent'});
  if (alias) {
    alias.section.append(field('多跳路径',jumpText,'逗号分隔的 ProxyJump，可使用 user@host:port。'),field('SSH Agent 路径',agent));
    f.jump.addEventListener('change',()=>{jumpText.value=S.cfg.hosts.find(h=>h.id===f.jump.value)?.alias || '';});
  }
  const known = existing ? Object.entries(S.cfg.knownHosts || {}).filter(([k]) => k === `${x.host}:${x.port || 22}`) : [];
  const connection = h('div.form.host-form-panel',
    alias?.info, h('div.grid2', field('名称', f.name), alias ? alias.field : hostGroupField(f.group,S.cfg.hosts)),
    alias ? hostGroupField(f.group,S.cfg.hosts) : null,
    field('环境', seg([{ value: '', label: '无' }, ...HOST_ENVIRONMENTS], env, (v) => { env = v; })),
    h('div.grid3', field('地址', f.host), field('端口', f.port)),
    field('用户名', f.username),
    field('认证方式', seg([
      { value: 'auto', label: '自动' }, { value: 'key', label: '私钥' }, { value: 'password', label: '密码' }, { value: 'agent', label: 'SSH Agent' },
    ], auth, (v) => { auth = v; refresh(); }), '「自动」依次尝试 SSH Agent、私钥、密码，与 ssh 命令一致'),
    keyBox, pwBox,
    h('div.grid2', field('跳板机（ProxyJump）', f.jump), field('心跳间隔（秒）', f.keepalive, '0 为关闭；断线检测约为 3 倍间隔')),
    f.compress, alias?.section,
    copyPasswords,
    (x.hasPassword || x.hasPassphrase) ? f.clearPw : null,
    known.length ? h('div.callout', icon('shield'), h('div', h('div', `已记住主机密钥 ${known[0][1].fingerprint || ''}`),
      h('a', { href: '#', style: { color: 'var(--accent-hover)' }, onclick: async (e) => {
        e.preventDefault();
        try { await hostConfig(target, 'forgetHostKey', known[0][0]); } catch (err) { errToast(err); return; }
        e.target.textContent = '已忘记，下次连接时重新确认';
      } }, '忘记主机密钥'))) : null);
  const terminal = h('div.form.host-form-panel',
    h('div.form', f.tmux, tmuxBox, f.termLog),
    field('登录后执行', f.startup, '打开终端后依次执行，前一条输出停止后再执行下一条；遇到密码提示时等待输入后继续；回到已有的 tmux 会话时不执行'));
  const switchUser = h('div.form.host-form-panel',
    field(null, h('div.form', f.suAuto, f.su), isRemote()
      ? `密码明文保存于 ${targetName()} 的 ~/.ssh-deck/data/secrets.json（仅本人可读），不会写入操作记录`
      : '密码加密保存于本机，不会写入操作记录'),
  );
  const notes = h('div.form.host-form-panel', f.notes);
  const { views, show, body } = formTabs([['连接', connection], ['终端', terminal], ['切换用户', switchUser], ['备注', notes]], '主机设置', 'host');
  refresh();
  const collect = (invalid) => ({
    ...x, ...(alias ? {alias:alias.control.value,agentPath:agent.value.trim() || undefined,sshJump:jumpText.value !== (x.jump || '') && f.jump.value === (x.jumpHostId || '') ? jumpText.value.trim() : undefined} : {}), name: f.name.value.trim(), group: f.group.value.trim() || undefined, env: env || undefined, host: f.host.value.trim(),
    port: readInteger(f.port, 1, 65535, '端口', invalid),
    username: f.username.value.trim() || undefined, auth, keyPath: f.keyPath.value.trim() || undefined, jumpHostId: f.jump.value || undefined,
    keepalive: x.sshSource && x.keepalive === undefined && f.keepalive.value === '20' ? undefined : readInteger(f.keepalive, 0, MAX_KEEPALIVE, '心跳间隔', invalid), compress: f.compress.input.checked || (x.compress === undefined ? undefined : false), notes: f.notes.value.trim() || undefined,
    startup: f.startup.values().length ? f.startup.values() : undefined,
    suAuto: f.suAuto.input.checked || undefined,
    tmux: f.tmux.input.checked || undefined, tmuxName: f.tmuxName.value.trim() || undefined, termLog: f.termLog.input.checked || undefined,
    hasPassword: undefined, hasPassphrase: undefined, suUsers: undefined,
  });
  const secrets = (invalid) => {
    const s = {};
    if (f.clearPw.input.checked) { s.password = null; s.passphrase = null; }
    if (f.password.value) s.password = f.password.value;
    if (f.passphrase.value) s.passphrase = f.passphrase.value;
    const su = f.su.changes(invalid);
    if (Object.keys(su).length) s.su = su;
    return s;
  };
  const invalidFields = new Map();
  const save = async () => {
    for (const el of invalidFields.keys()) setAttr(el, 'aria-invalid', null);
    invalidFields.clear();
    const invalid = (el, message) => {
      invalidFields.set(el, message);
      setAttr(el, 'aria-invalid', true);
    };
    const host = collect(invalid);
    if (alias?.update()) invalid(alias.control,alias.update());
    if (!host.host) invalid(f.host, '请填写主机地址');
    const seen = new Set(x.id ? [x.id] : []);
    for (let jump = host.jumpHostId; jump; jump = hostById(jump)?.jumpHostId) {
      if (seen.has(jump)) { invalid(f.jump, '跳板机设置成了环'); break; }
      seen.add(jump);
    }
    const tn = host.tmuxName;
    const badTmux = tn && !/^[A-Za-z0-9_-]{1,40}$/.test(tn);
    if (badTmux) invalid(f.tmuxName, 'tmux 会话名称只能包含字母、数字、- 和 _');
    toggleClass(tmuxBox, 'hidden', !badTmux && !f.tmux.input.checked);
    const secretChanges = secrets(invalid);
    views.forEach(({ tab, panel }) => {
      const hasError = [...invalidFields.keys()].some((el) => panel.contains(el));
      toggleClass(tab, 'has-error', hasError);
      setAttr(tab, 'aria-label', hasError ? `${tab.textContent}（有错误）` : null);
    });
    if (invalidFields.size) {
      const [[el, message]] = invalidFields;
      show(views.findIndex(({ panel }) => panel.contains(el)));
      el.focus();
      shakeElement(el);
      toast(message, 'error');
      return false;
    }
    const consent = alias && !sourceId ? await alias.consent(host) : {};
    if (!consent) return false;
    return sourceId ? hostConfig(target, 'duplicateHost', sourceId, host, secretChanges, copyPasswords.input.checked)
      : hostConfig(target, 'saveHost', host, secretChanges,...(consent.token ? [consent.token] : []));
  };
  const unsubscribe = alias?.connect(body,()=>collect(()=>{}),current=>{dialog.close(); if(current) editHost(current);});
  const dialog = modal({
    onClose:()=>unsubscribe?.(),
    title: duplicate ? '复制主机' : existing ? '编辑主机' : '添加主机',
    size: 'wide host-dialog',
    dismissable: false,
    body,
    actions: [
      { label: '保存并测试连接', left: true, icon: 'zap', onClick: async () => { const h2 = await save(); if (h2 === false) return false; testHost(h2, target); return undefined; } },
      { label: '取消' },
      { label: '保存', kind: 'primary', onClick: save },
    ],
  });
}
