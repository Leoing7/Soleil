// @ts-check
import { call, isIOS, notify, on } from './bridge.js';
import { actions, button, card, confirmAction, el, fromBase64, label, modal, muted, pre, select } from './ui.js';

const names = { start: '启动', stop: '停止', restart: '重启', running: '运行中', exited: '已退出', active: '运行中', inactive: '未运行' };
let openViewer;

function streamViewer(options) {
  const log = pre('');
  log.id = 'live-log';
  const hint = muted('正在读取日志');
  const dialog = modal(options.title, [hint, log], { close: '关闭' });
  openViewer?.dialog.close();
  const reader = { dialog, decoder: new TextDecoder(), log, hint };
  openViewer = reader;
  let timer;
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    if (reader.id) notify('logs.close', { id: reader.id });
    if (reader === openViewer) openViewer = null;
  }, { once: true });

  if (options.job) {
    const tick = async () => {
      if (!dialog.open) return;
      try {
        const result = await call('jobs.log', { hostId: options.hostId, id: options.job });
        const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
        log.textContent = result.text;
        if (follow) log.scrollTop = log.scrollHeight;
        hint.textContent = result.truncated ? '持续刷新 · 显示最新 128 KiB' : '持续刷新';
        if (dialog.open) timer = setTimeout(() => { void tick(); }, 1500);
      } catch (error) { hint.textContent = error.message; }
    };
    void tick();
  } else {
    void call('logs.open', options).then(({ id }) => {
      if (dialog.open) { reader.id = id; hint.textContent = '正在跟随'; }
      else notify('logs.close', { id });
    }, (error) => { hint.textContent = error.message; });
  }
}

on('tail.data', ({ id, data }) => {
  const viewer = openViewer;
  if (viewer?.id !== id || !viewer.dialog.open) return;
  const log = viewer.log;
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  log.textContent = (log.textContent + viewer.decoder.decode(fromBase64(data), { stream: true })).slice(-256 * 1024);
  if (follow) log.scrollTop = log.scrollHeight;
});
on('tail.end', ({ id, error, info }) => {
  if (openViewer?.id !== id) return;
  openViewer.log.append(openViewer.decoder.decode());
  openViewer.hint.textContent = error || info || '日志已结束';
});

export function closeViewer() {
  openViewer?.dialog.close();
}
on('deck.hidden', closeViewer);

export function operationsPage(kind, hostId, root) {
  let active = true;
  let revision = 0;
  const list = el('div', { class: 'stack', id: kind + '-list' });
  const mode = kind === 'services' ? select('scope', [['system', '系统服务'], ['user', '用户服务']])
    : kind === 'containers' && !isIOS() ? select('access', [['user', '当前用户'], ['sudo', 'root（sudo）']]) : null;
  const hint = muted('');
  mode?.addEventListener('change', () => { void refresh(); });
  root.replaceChildren(card(mode && label(kind === 'services' ? '范围' : '容器权限', mode), actions(button('刷新', refresh)), hint), list);
  void refresh();

  async function refresh() {
    const request = ++revision;
    const scope = kind === 'services' ? mode.value : undefined;
    const sudo = kind === 'containers' && mode?.value === 'sudo';
    closeViewer();
    list.replaceChildren();
    hint.textContent = '正在读取';
    try {
      const result = await call(kind + '.list', { hostId, scope, sudo });
      if (!active || request !== revision) return;
      if (typeof result === 'string') {
        hint.textContent = '';
        list.replaceChildren(pre(result.trim() || '没有容器'));
        return;
      }
      const items = kind === 'jobs' ? result : result[kind];
      hint.textContent = result.supported === false ? result.message : [result.engine, items.length + ' 项'].filter(Boolean).join(' · ');
      list.replaceChildren(...items.map((item) => row(item, scope, sudo)));
    } catch (error) {
      if (!active || request !== revision) return;
      hint.textContent = error.message;
      list.replaceChildren();
    }
  }

  function row(item, scope, sudo) {
    const title = item.name || item.id;
    const running = kind === 'jobs' ? item.running : item.state === 'running' || item.active === 'active';
    const status = kind === 'jobs' ? item.running ? '运行中' : item.exit == null ? '已停止' : '退出码 ' + item.exit
      : item.status || names[item.active] || item.active || names[item.state] || item.state;
    const base = { hostId, name: item.id || item.name, scope, sudo };
    const logs = (root = sudo) => {
      if (kind === 'jobs') streamViewer({ title, hostId, job: item.id });
      else streamViewer({ ...base, title, kind: kind === 'services' ? 'service' : 'container', sudo: root, confirmed: root });
    };
    const privilegedLogs = () => confirmAction('以 root 身份查看日志', '确认在主机上使用 sudo？', () => logs(true));
    const choices = kind === 'jobs' ? item.running ? ['stop'] : [] : running ? ['stop', 'restart'] : ['start', 'restart'];
    const menu = choices.map((action) => button(names[action], () => {
      const context = kind === 'services' ? (scope === 'system' ? '系统服务' : '用户服务') : sudo ? 'root（sudo）' : '';
      confirmAction(names[action] + '「' + title + '」', [context, '确认执行' + names[action] + '操作？'].filter(Boolean).join(' · '), async () => {
        if (kind === 'jobs') await call('jobs.stop', { hostId, id: item.id, confirmed: true });
        else await call(kind + '.action', { ...base, action, confirmed: true });
        await refresh();
      });
    }, action === 'stop' ? 'danger' : ''));
    return card(el('div', { class: 'section-head' }, el('h2', null, title), muted(status)),
      (item.image || item.description) && muted(item.image || item.description),
      actions(button('日志', () => {
        if (sudo) privilegedLogs();
        else logs();
      }), kind === 'services' && scope === 'system' ? button('root 日志', privilegedLogs) : null, ...menu));
  }

  return () => { active = false; revision++; closeViewer(); };
}
