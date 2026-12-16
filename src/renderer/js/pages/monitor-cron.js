import { hasUnescapedPercent } from './cron-command.js';
import { h, btn, input, select, field, menuButton, modal, confirmBox, toast, errMsg } from '../ui.js';
import { coreFor, featuresOf, cfgOf, hostLabel, targetName } from '../store.js';

const views = new WeakMap();
const labels = { add: '新增', disable: '停用', enable: '启用', delete: '删除' };
const presets = [
  { value: '0 3 * * *', label: '每天 3:00' },
  { value: '30 9 * * 1', label: '每周一 9:30' },
  { value: '*/5 * * * *', label: '每 5 分钟' },
  { value: '@hourly', label: '每小时（@hourly）' },
  { value: '@daily', label: '每天（@daily）' },
  { value: '@reboot', label: '启动时（@reboot）' },
  { value: '', label: '自定义' },
];

function dateText(time, offset) {
  if (!Number.isFinite(time)) return '—';
  return new Date(time + offset * 60000).toISOString().slice(0, 16).replace('T', ' ');
}

function offsetText(minutes) {
  const abs = Math.abs(minutes);
  return 'UTC' + (minutes < 0 ? '−' : '+') + String(Math.floor(abs / 60)).padStart(2, '0') + ':' + String(abs % 60).padStart(2, '0');
}

function cronPanel(card) {
  let scope = 'user';
  let snapshot;
  let reading = false;
  let working = false;
  const notice = h('p.mon-msg', '正在读取定时任务…');
  const records = h('div.form');
  const source = h('span.muted');
  const user = h('button.on', { type: 'button', onclick: () => load('user') }, '当前用户');
  const root = h('button', { type: 'button', onclick: () => load('root') }, 'root');
  const add = btn('新增任务', { sm: true, kind: 'primary', icon: 'plus', onClick: showAdd });
  add.disabled = true;
  const refresh = btn('刷新', { sm: true, icon: 'refresh', onClick: () => load(scope) });
  const bar = h('div.row.mon-admin-bar', h('div.seg', { 'aria-label': '定时任务身份' }, user, root), source, refresh, add);
  const el = h('section.mon-admin.mon-cron-panel', bar, notice, records);
  const call = (method, args) => coreFor(card.target, method, { hostId: card.hostId, ...args });
  const update = () => card.target === 'local' ? '后台版本较旧，请先更新 Soleil' : '请更新远程机器上的 Soleil';
  function where() {
    const host = hostLabel(cfgOf(card.target)?.hosts.find((item) => item.id === card.hostId));
    return host + (card.target === 'local' ? '' : '（经 ' + targetName(card.target) + '）');
  }

  async function load(next = scope) {
    if (reading || card.stopped) return;
    reading = true;
    try {
      if (next === 'root' && scope !== 'root' && !await confirmBox({
        title: '查看 root 定时任务', message: '使用 sudo 查看 ' + where() + ' 上的 root 定时任务？', okText: '使用 sudo',
      })) return;
      if (card.stopped) return;
      scope = next;
      snapshot = null;
      notice.textContent = '正在读取定时任务…';
      paint();
      const features = featuresOf(card.target);
      if (features && !features.includes('cron.list')) { notice.textContent = update(); return; }
      snapshot = await call('cron.list', { scope, confirmed: scope === 'root' });
      notice.textContent = snapshot.supported ? '' : snapshot.message;
    } catch (err) {
      const message = errMsg(err);
      notice.textContent = /未知方法/.test(message) ? update() : message;
    } finally { reading = false; paint(); }
  }

  function viewTask(row) {
    const loaded = snapshot;
    const owner = scope;
    const actions = row.disabled ? ['enable', 'delete'] : ['disable', 'delete'];
    const menu = menuButton(() => actions.map((action) => ({
      label: labels[action], danger: action === 'delete', disabled: working,
      onClick: () => approve({ action, line: row.line }, row, loaded, owner),
    })), '任务操作');
    return h('tr', { 'data-cron-line': row.line },
      h('td', h('b', row.description), row.description !== row.expression ? h('div.mono.muted', row.expression) : null),
      h('td.mono.cmd', row.command),
      h('td', row.disabled ? '停用' : '启用'),
      h('td.mono', dateText(row.nextAt, loaded.offsetMinutes)),
      h('td.mon-acts', menu));
  }

  function paint() {
    user.classList.toggle('on', scope === 'user');
    root.classList.toggle('on', scope === 'root');
    add.disabled = reading || working || !snapshot?.supported;
    root.disabled = reading || working || snapshot?.supported === false;
    user.disabled = reading || working;
    refresh.disabled = reading || working;
    source.textContent = snapshot?.supported ? '主机时区 ' + offsetText(snapshot.offsetMinutes) : '';
    records.replaceChildren();
    if (!snapshot?.supported) { notice.classList.remove('hidden'); return; }
    const tasks = snapshot.rows.filter((row) => row.kind === 'task');
    const environment = snapshot.rows.filter((row) => row.kind === 'environment');
    const other = snapshot.rows.filter((row) => row.kind === 'comment' || row.kind === 'unknown');
    notice.classList.toggle('hidden', !!tasks.length);
    if (!tasks.length) notice.textContent = snapshot.present ? '暂无定时任务' : '当前身份尚未安装 crontab';
    if (tasks.length) records.append(h('div.mon-scroll', h('table.mon-t.mon-cron',
      h('thead', h('tr', ['计划', '命令', '状态', '下次运行（主机时间）', ''].map((name) => h('th', { scope: 'col' }, name)))),
      h('tbody', ...tasks.map(viewTask)))));
    if (environment.length) records.append(h('section.cron-env', h('b', '环境变量'),
      h('ul', ...environment.map((row) => h('li.mono', row.text)))));
    if (other.length) records.append(h('details.cron-other', h('summary', '注释和其他行'),
      h('pre.mono', other.map((row) => row.text).join('\n'))));
  }

  async function approve(args, task, loaded, selected) {
    if (working || !loaded?.version || scope !== selected) return false;
    const action = labels[args.action];
    const identity = selected === 'root' ? 'root（sudo）' : '当前用户';
    if (!await confirmBox({
      title: action + '定时任务',
      message: h('div.form', h('p', where() + ' · ' + identity),
        args.line ? h('p', '第 ' + args.line + ' 行') : null,
        task.description !== task.expression ? h('p', task.description) : null,
        h('p.mono', task.expression), h('pre.mono.mon-log', task.command)),
      okText: action, danger: args.action === 'delete',
    })) return false;
    if (card.stopped || working || scope !== selected) return false;
    working = true;
    paint();
    try {
      snapshot = await call('cron.change', { ...args, scope: selected, version: loaded.version, confirmed: true });
      toast('已' + action + '。备份：' + snapshot.backup, 'ok');
      return true;
    } catch (err) {
      const message = errMsg(err);
      toast(message, 'error');
      if (/重新读取/.test(message)) {
        snapshot = null;
        notice.textContent = message;
        paint();
        await load(selected);
      }
      return false;
    } finally { working = false; paint(); }
  }

  function showAdd() {
    if (working || !snapshot?.supported) return;
    const loaded = snapshot;
    const owner = scope;
    const preset = select(presets, presets[0].value, { 'aria-label': '时间预设' });
    const expr = input({ mono: true, value: preset.value, 'aria-label': '时间表达式' });
    const command = input({ mono: true, 'aria-label': '任务命令' });
    const hint = h('p.muted.cron-percent.hidden', { role: 'status' }, 'cron 会把 % 当作换行，命令中需写成 \\%');
    command.addEventListener('input', () => hint.classList.toggle('hidden', !hasUnescapedPercent(command.value)));
    const error = h('p.mon-bad', { role: 'status' });
    preset.addEventListener('change', () => { if (preset.value) expr.value = preset.value; error.textContent = ''; });
    expr.addEventListener('input', () => { preset.value = ''; error.textContent = ''; });
    modal({
      title: '新增定时任务',
      body: h('div.form', field('常用时间', preset), field('时间表达式', expr, '分 时 日 月 周，例如 0 3 * * *'),
        field('任务命令', command), hint, error),
      actions: [
        { label: '取消' },
        { label: '预览', kind: 'primary', onClick: async () => {
          error.textContent = '';
          try {
            const task = await call('cron.preview', { expression: expr.value, command: command.value });
            return await approve({ action: 'add', expression: task.expression, command: task.command }, task, loaded, owner);
          } catch (err) { error.textContent = errMsg(err); return false; }
        } },
      ],
    });
  }

  return { el, load: () => load(scope) };
}

export function renderCron(card, mount) {
  if (!views.has(card)) views.set(card, cronPanel(card));
  const view = views.get(card);
  if (view.el.parentNode === mount) return;
  mount.replaceChildren(view.el);
  view.load();
}
