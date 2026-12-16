// Dialogs the core asks for while connecting: host key, password, passphrase, keyboard-interactive.
import { h, modal, input, field, checkbox, icon, iconBtn, copyText } from './ui.js';
import { shakeElement } from './motion.js';
import { mountApprovalMotion } from './mcp-motion.js';
import { hostLabel, coreFor, cfgOf, targetName } from './store.js';

const open = new Map();

// Prompts come from the local core or, relayed, from a remote machine's core (p.target).
const keyOf = (p) => `${p.target || 'local'}/${p.id}`;

function answer(p, ans) {
  coreFor(p.target || 'local', 'prompt.answer', { id: p.id, answer: ans }).catch(() => {});
}

export function cancelPrompt(id, target = 'local') {
  const k = `${target}/${id}`;
  const m = open.get(k);
  if (m) { open.delete(k); m.close('__remote'); }
}

export function showPrompt(p, { timed = true } = {}) {
  const k = keyOf(p);
  if (open.has(k)) return;
  let answered = false;
  const done = (ans) => { answered = true; answer(p, ans); };
  const onClose = (v) => { open.delete(k); if (!answered && v !== '__remote') answer(p, null); };
  const remote = p.target && p.target !== 'local';
  const host = (cfgOf(p.target || 'local')?.hosts || []).find((x) => x.id === p.hostId);
  const where = remote ? `（${targetName(p.target)}）` : '';

  if (p.kind === 'hostkey') {
    const copyFingerprint = iconBtn('copy', '复制指纹', () => copyText(p.fingerprint, copyFingerprint));
    const m = modal({
      title: `确认服务器身份${where}`,
      body: h('div',
        h('p', '首次连接 ', h('b', hostLabel(host)), `（${p.host}:${p.port}），${p.keyType} 主机密钥指纹：`),
        h('div.row', h('div.fingerprint.grow', p.fingerprint), copyFingerprint),
        h('p', { style: { marginTop: '12px' } }, '请与服务器上 ', h('span.mono', 'ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub'), ' 的输出核对。信任后将记住该密钥，密钥变化时拒绝连接。')),
      actions: [
        { label: '拒绝', onClick: () => done({ accept: false }) },
        { label: '信任并连接', kind: 'primary', icon: 'shield', onClick: () => done({ accept: true }) },
      ],
      onClose,
    });
    open.set(k, m);
    return;
  }

  if (p.kind === 'password' || p.kind === 'passphrase') {
    const passwordLabel = p.kind === 'password' ? '密码' : '私钥口令';
    const pw = input({ type: 'password', 'aria-label': passwordLabel, 'aria-required': 'true' });
    const error = h('div.motion-field-error', { role: 'status' });
    const passwordField = field(p.message, pw);
    passwordField.append(error);
    const invalid = () => {
      pw.setAttribute('aria-invalid', 'true');
      shakeElement(pw);
    };
    pw.addEventListener('input', () => { pw.removeAttribute('aria-invalid'); error.textContent = ''; });
    const remember = checkbox(remote ? `记住（明文保存于 ${targetName(p.target)}）` : '记住（加密保存于本机）', false, p.kind === 'password' ? '供开机自动建立隧道时使用' : '无需每次输入口令');
    const m = modal({
      title: (p.title || (p.kind === 'password' ? '输入密码' : '输入私钥口令')) + where,
      size: 'narrow',
      body: h('div.form', passwordField, p.canRemember ? remember : null),
      actions: [
        { label: '取消', onClick: () => done(null) },
        { label: '登录', kind: 'primary', onClick: () => {
          if (pw.value) return done({ value: pw.value, remember: remember.input.checked });
          error.textContent = '请输入' + passwordLabel;
          pw.focus();
          invalid();
          return false;
        } },
      ],
      onClose,
    });
    if (/(?:密码|口令)(?:错误|不正确)|认证失败|上次输入不正确|(?:wrong|incorrect|invalid) (?:password|passphrase)|authentication failed/i.test(p.message || '')) invalid();
    open.set(k, m);
    return;
  }

  if (p.kind === 'mcp') {
    // an agent wants to change something through the built-in MCP server
    const trust = p.trustable ? checkbox(p.trustLabel || '在免确认时长内信任该智能体的修改', false, p.trustHint) : null;
    const m = modal({
      title: `智能体请求：${p.title}`,
      size: 'mcp-approval',
      body: h('div.mcp-ask',
        h('div.who', h('span.sw-icon', icon('bot')), h('div', h('b', p.client), h('div.muted', `通过 MCP 请求在${p.machine === '本机' ? '本机' : ` ${p.machine} `}执行以下操作`))),
        h('div.kv', ...(p.lines || []).map(([k, v]) => h('div', h('span', k), k === '命令' || k === '输入' ? h('b', h('pre.mono', v)) : h('b', v)))),
        p.note ? h(`div.callout${p.danger ? '.warn' : ''}`, icon(p.danger ? 'alert' : 'info'), h('span', p.note)) : null,
        trust),
      actions: [
        { label: '拒绝', onClick: () => done({ accept: false }) },
        { label: '允许', kind: p.danger ? 'danger' : 'primary', icon: 'check', onClick: () => done({ accept: true, trust: !!(trust && trust.input.checked) }) },
      ],
      onClose: (value) => { stopMotion(); onClose(value); },
    });
    const stopMotion = mountApprovalMotion(m.el, !!p.danger, timed);
    open.set(k, m);
    return;
  }

  if (p.kind === 'kbd') {
    const inputs = (p.prompts || []).map((q) => input({ type: q.echo ? 'text' : 'password' }));
    const m = modal({
      title: (p.title || '登录') + where,
      size: 'narrow',
      body: h('div.form', p.message ? h('p', p.message) : null, ...(p.prompts || []).map((q, i) => field(q.prompt, inputs[i]))),
      actions: [
        { label: '取消', onClick: () => done(null) },
        { label: '提交', kind: 'primary', onClick: () => done({ values: inputs.map((x) => x.value) }) },
      ],
      onClose,
    });
    open.set(k, m);
    return;
  }
  answer(p, null);
}

export { icon };
