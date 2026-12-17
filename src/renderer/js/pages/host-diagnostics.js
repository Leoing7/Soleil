import { h, modal, toast, errMsg } from '../ui.js';
import { motionDots } from '../motion.js';
import { S, cfgOf, coreFor, hostLabel, featuresOf } from '../store.js';

const deck = window.deck;
const keyStatus = { match: '与记录一致', first: '首次', changed: '已变化', revoked: '已吊销' };
const authStatus = { accepted: '通过', rejected: '未通过', partial: '部分通过', pending: '待确认' };
const authLabel = { none: '空认证探测', publickey: '公钥', agent: 'SSH Agent', password: '密码', 'keyboard-interactive': '键盘交互' };

function report(r) {
  const lines = r.stages.map((s, i) => [
    (i + 1) + '. ' + s.name,
    s.forwarded ? (s.tcpMs === null ? '转发失败' : '转发通过 · ' + s.tcpMs + ' ms')
      : [s.address, s.tcpMs === null ? 'TCP 未连接' : 'TCP ' + s.tcpMs + ' ms'].filter(Boolean).join(' · '),
    s.sshVersion, s.hostKey ? '主机密钥' + keyStatus[s.hostKey] + ' · ' + s.fingerprint : '',
    s.allowed.length ? '允许认证：' + s.allowed.map((m) => authLabel[m] || m).join('、') : '',
    s.attempts.length ? '实际认证：' + s.attempts.map((a) => (authLabel[a.method] || a.method) + ' ' + authStatus[a.result]).join('、') : '',
    s.reason, s.advice,
  ].filter(Boolean).join(' ｜ '));
  if (!lines.length && r.reason) lines.push(r.reason + ' ｜ ' + r.advice);
  if (r.shell !== null) lines.push(r.shell ? '命令通道：echo 通过' : '命令通道：echo 失败');
  if (r.sftp) lines.push(r.sftp === 'available' ? 'SFTP 可用' : 'SFTP 不可用，文件操作将使用命令通道');
  return lines;
}

const statusLabels = { pass: '通过', fail: '失败', skip: '跳过' };

function check(label, state, detail) {
  const badge = state === 'pass' ? 'badge.green' : state === 'fail' ? 'badge.red' : 'badge';
  return h('li.diag-check', { 'data-status': state }, h('span.' + badge, statusLabels[state]),
    h('b', label), detail ? h('span', detail) : null);
}

function stageCard(stage, index) {
  const tcp = stage.tcpMs !== null;
  const identified = !!stage.sshVersion;
  const verified = stage.hostKey === 'match';
  const connected = stage.attempts.some((attempt) => attempt.result === 'accepted');
  const attempts = stage.attempts.map((a) => (authLabel[a.method] || a.method) + ' ' + authStatus[a.result]).join('、');
  const authOffered = stage.allowed.map((method) => authLabel[method] || method).join('、');
  const resolved = !!stage.address;
  return h('section.card.diag-stage',
    h('h3', (index + 1) + '. ' + stage.name),
    h('ul.diag-checks',
      !stage.forwarded ? check('地址解析', resolved ? 'pass' : 'fail', stage.address) : null,
      check(stage.forwarded ? '跳板转发' : 'TCP 连接', tcp ? 'pass' : stage.forwarded || resolved ? 'fail' : 'skip',
        tcp ? stage.tcpMs + ' ms' : ''),
      check('SSH 版本', identified ? 'pass' : tcp ? 'fail' : 'skip', stage.sshVersion),
      check('主机密钥', verified ? 'pass' : identified ? 'fail' : 'skip',
        stage.hostKey ? [keyStatus[stage.hostKey], stage.fingerprint].filter(Boolean).join(' · ') : ''),
      check('允许认证', authOffered || connected ? 'pass' : 'skip', authOffered || (connected ? '空认证' : '')),
      check('实际认证', connected ? 'pass' : verified ? 'fail' : 'skip', attempts)),
    stage.reason ? h('p.diag-reason', stage.reason) : null,
    stage.advice ? h('p.muted', stage.advice) : null);
}

function renderResult(result) {
  const tests = result.shell !== null || result.sftp;
  return [
    h('div', { class: result.ok ? 'muted' : 'diag-reason' }, result.ok ? '连接诊断通过' : '连接诊断发现问题'),
    ...result.stages.map(stageCard),
    !result.stages.length && result.reason ? h('div', h('p.diag-reason', result.reason), h('p.muted', result.advice)) : null,
    h('section.card.diag-stage', h('h3', '目标机通道'), h('ul.diag-checks',
      check('命令通道', result.shell === null ? 'skip' : result.shell ? 'pass' : 'fail',
        result.shell === null ? '' : result.shell ? 'echo 通过' : 'echo 失败'),
      check('文件通道', result.sftp === 'available' ? 'pass' : tests && result.sftp ? 'fail' : 'skip',
        result.sftp === 'available' ? 'SFTP 可用' : result.sftp ? 'SFTP 不可用，文件操作将使用命令通道' : ''))),
  ];
}

function checkingRoute(hostId, target) {
  const hosts = new Map((cfgOf(target)?.hosts || []).map((host) => [host.id, host]));
  const route = [];
  const seen = new Set();
  for (let next = hostId; hosts.has(next) && !seen.has(next); next = hosts.get(next).jumpHostId) {
    seen.add(next);
    route.unshift(hostLabel(hosts.get(next)));
  }
  const hops = route.map((label, i) => {
    const hop = h('li.diagnose-hop', label);
    hop.style.setProperty('--hop-index', String(i));
    hop.style.setProperty('--hop-count', String(route.length));
    return hop;
  });
  return h('div.diag-progress', { role: 'status' }, h('span.row', motionDots(document), '正在逐段检查连接…'),
    hops.length > 1 ? h('ol.diagnose-route', { 'aria-label': '配置的连接路径' }, ...hops) : null);
}

export function diagnoseHost(hostId, target = S.target) {
  const body = h('div.form.connection-diagnostics', checkingRoute(hostId, target));
  let lines = [];
  let open = true;
  modal({
    title: '诊断连接', body, size: 'wide', onClose: () => { open = false; },
    actions: [
      { label: '复制结果', left: true, icon: 'copy', onClick: async () => {
        if (lines.length) { await deck.invoke('clip:write', lines.join('\n')); toast('已复制诊断结果', 'ok'); }
        return false;
      } },
      { label: '关闭' },
    ],
  });
  const features = featuresOf(target);
  const update = '请更新远程机器上的 Soleil';
  if (features && !features.includes('host.diagnose')) { body.textContent = update; return; }
  coreFor(target, 'host.diagnose', { id: hostId }).then((result) => {
    if (!open) return;
    lines = report(result);
    body.replaceChildren(...renderResult(result).filter(Boolean));
  }, (err) => {
    if (open) body.textContent = /未知方法/.test(errMsg(err)) && target !== 'local' ? update : errMsg(err);
  });
}

export function connectionFailure(hostId, target, label, err) {
  toast(label + '：' + errMsg(err), 'error', { label: '诊断', onClick: () => diagnoseHost(hostId, target) });
}

export async function testHost(host, target = S.target) {
  toast('正在连接 ' + hostLabel(host) + '…');
  try {
    const result = await coreFor(target, 'host.test', { id: host.id });
    toast(hostLabel(host) + ' 连接成功（' + result.ms + ' ms）' + (result.info ? '：' + result.info : ''), 'ok');
  } catch (err) { connectionFailure(host.id, target, hostLabel(host), err); }
}
