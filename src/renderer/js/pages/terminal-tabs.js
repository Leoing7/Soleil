// @ts-check
import { h, icon, input, reconcile, setAttr, setText, toggleClass } from '../ui.js';
import { agentDeadline, mcpBadge } from '../mcp-motion.js';
import { hostLabel, targetName } from '../store.js';
import { paneDot, panesOf } from './terminal-panes.js';
import { HOST_ENVIRONMENTS, updateEnvironmentBadge } from './terminal-guard.js';

const MIME = 'application/x-sshdeck-terminal-tab';

/** @template Tab @param {Tab[]} tabs @param {() => void} render */
export function tabDrag(tabs, render) {
  /** @type {Tab | null} */
  let source = null;
  /** @type {HTMLElement | null} */
  let sourceNode = null;
  /** @type {HTMLElement | null} */
  let marked = null;

  function clearMarker() {
    marked?.classList.remove('drop-before', 'drop-after');
    marked = null;
  }

  function finish() {
    clearMarker();
    if (source === null) return;
    source = null;
    sourceNode?.classList.remove('dragging');
    sourceNode = null;
    render();
  }

  return {
    active: () => source !== null,
    finish,
    /** @param {HTMLElement} el @param {Tab} tab */
    bind(el, tab) {
      el.draggable = true;
      const after = (/** @type {DragEvent} */ e) => {
        const r = el.getBoundingClientRect();
        return e.clientX >= r.left + r.width / 2;
      };
      el.addEventListener('dragstart', (e) => {
        if (!el.draggable || !e.dataTransfer || (e.target instanceof Element && e.target.closest('button, input'))) { e.preventDefault(); return; }
        source = tab;
        sourceNode = el;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(MIME, 'tab');
        el.classList.add('dragging');
      });
      el.addEventListener('dragover', (e) => {
        if (!el.draggable || source === null || !e.dataTransfer?.types.includes(MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const cls = after(e) ? 'drop-after' : 'drop-before';
        if (marked === el && el.classList.contains(cls)) return;
        clearMarker();
        marked = el;
        el.classList.add(cls);
      });
      el.addEventListener('dragleave', (e) => {
        if (marked === el && !(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) clearMarker();
      });
      el.addEventListener('drop', (e) => {
        if (!el.draggable || source === null || !e.dataTransfer?.types.includes(MIME)) return;
        e.preventDefault();
        const from = tabs.indexOf(source);
        if (from >= 0 && source !== tab && tabs.includes(tab)) {
          tabs.splice(from, 1);
          tabs.splice(tabs.indexOf(tab) + Number(after(e)), 0, source);
        }
        finish();
      });
      el.addEventListener('dragend', finish);
      return el;
    },
  };
}

export function terminalTabStrip(root, tabs, commands) {
  const view = root.ownerDocument.defaultView;
  const list = h('div.term-tab-rows');
  root.append(list);
  const drag = tabDrag(tabs, commands.refresh);
  const views = new WeakMap();
  let timer;
  let disposed = false;
  let previousActive;

  function create(model) {
    const { tab } = model;
    const dot = h('span.dot');
    const agent = h('span.tab-agent', icon('bot'));
    const live = mcpBadge(root.ownerDocument);
    const startup = icon('loader', 'spin');
    const tmux = h('span.tab-badge', 'tmux');
    const container = h('span.tab-badge', '容器');
    const rec = h('span.tab-rec', { title: '正在记录输出' });
    const label = h('span.ellipsis.term-tab-title');
    const environment = h('span.tab-badge.env-badge');
    const count = h('span.tab-badge');
    const zoom = h('span.tab-badge.tab-zoom', '放大');
    const close = h('button.icon-btn.sm.x', { type: 'button', title: '关闭',
      onclick: (e) => { e.stopPropagation(); commands.closeTab(tab); } }, icon('x'));
    /** @type {HTMLInputElement | null} */
    let editor = null;
    const el = drag.bind(h('div.tab', { onclick: (e) => { if (!editor && e.detail < 2) commands.activate(tab); },
      onauxclick: (e) => { if (!editor && e.button === 1) commands.closeTab(tab); } },
      dot, agent, live, startup, tmux, container, rec, label, environment, count, zoom, close), tab);

    label.addEventListener('dblclick', (event) => {
      if (editor || drag.active()) return;
      event.preventDefault();
      const field = /** @type {HTMLInputElement} */ (input({ class: 'term-tab-title-input', value: label.textContent, 'aria-label': '终端标签名称' }));
      editor = field;
      el.draggable = false;
      toggleClass(el, 'renaming', true);
      toggleClass(label, 'hidden', true);
      el.insertBefore(field, environment);
      let composing = false;
      const finish = (/** @type {boolean} */ save, keyboard = false) => {
        if (editor !== field) return;
        const restore = keyboard && field === root.ownerDocument.activeElement && el.classList.contains('on');
        if (save) tab.customTitle = field.value.trim();
        editor = null;
        field.remove();
        el.draggable = true;
        toggleClass(el, 'renaming', false);
        toggleClass(label, 'hidden', false);
        if (restore) commands.activate(tab);
        else commands.refresh();
      };
      field.addEventListener('blur', () => finish(true));
      field.addEventListener('compositionstart', () => { composing = true; });
      field.addEventListener('compositionend', () => { composing = false; });
      field.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (composing || e.isComposing || e.keyCode === 229 || (e.key !== 'Enter' && e.key !== 'Escape')) return;
        e.preventDefault();
        finish(e.key === 'Enter', true);
      });
      field.focus({ preventScroll: true });
      field.select();
    });

    function update(m) {
      const { pane, session } = m;
      toggleClass(el, 'on', m.active);
      toggleClass(el, 'agent-live', !!m.until);
      const dotClass = paneDot(pane.status);
      setAttr(dot, 'class', dotClass ? 'dot ' + dotClass : 'dot');
      setAttr(el, 'title', m.tip);
      setAttr(el, 'data-env', m.env);
      toggleClass(agent, 'hidden', !m.agent);
      toggleClass(live, 'hidden', !m.until);
      toggleClass(startup, 'hidden', !session?.startup);
      toggleClass(tmux, 'hidden', !session?.tmux);
      toggleClass(container, 'hidden', !pane.container);
      toggleClass(rec, 'hidden', !session?.termLog);
      setText(label, m.label);
      updateEnvironmentBadge(environment, m.env);
      toggleClass(count, 'hidden', m.count <= 1);
      setText(count, m.count);
      toggleClass(zoom, 'hidden', !tab.zoomed);
    }
    views.set(el, update);
    update(model);
    return el;
  }

  function render(active, multiple) {
    view.clearTimeout(timer);
    if (disposed || drag.active()) return;
    const now = Date.now();
    const names = new Map();
    let earliest = Infinity;
    const models = tabs.map((tab) => {
      const pane = tab.focus;
      const host = commands.hostOf(pane);
      const base = (multiple ? targetName(pane.target) + ' ▸ ' : '') + hostLabel(host) + (pane.container ? ' › ' + pane.container.name : '');
      const copies = (names.get(base) || 0) + 1;
      names.set(base, copies);
      const defaultLabel = copies > 1 ? base + ' (' + copies + ')' : base;
      const label = tab.customTitle || defaultLabel;
      const session = commands.sessionOf(pane);
      const agent = session && (session.origin === 'mcp' || session.agent) ? session.agent || '智能体' : null;
      const panes = panesOf(tab.root);
      const count = panes.length;
      const until = agentDeadline(panes.map(commands.sessionOf), now);
      if (until) earliest = Math.min(earliest, until);
      const environmentName = HOST_ENVIRONMENTS.find(({ value }) => value === host?.env)?.label;
      const tip = [label, pane.title && pane.title !== label ? pane.title : '',
        environmentName ? '环境：' + environmentName : '',
        pane.container ? '容器：' + pane.container.name + (pane.container.sudo ? '（root 模式）' : '') : '',
        session?.tmux ? 'tmux 会话：' + session.tmux : '', count > 1 ? count + ' 个窗格' : '',
        agent ? (session.origin === 'mcp' ? '由智能体打开：' : '智能体操作过：') + agent : '',
        until ? '智能体有近期活动' : '',
        session?.startup ? '正在执行登录指令 ' + session.startup.done + '/' + session.startup.total : '',
        session?.termLog ? '正在记录输出' : ''].filter(Boolean).join('\n');
      return { tab, pane, session, agent, label, count, until, tip, env: host?.env, active: tab === active };
    });
    const nodes = reconcile(list, models, { key: (m) => m.tab.id, create, update: (el, m) => views.get(el)(m) });
    if (previousActive !== active) {
      previousActive = active;
      const selected = active && nodes.get(active.id);
      if (selected && selected.offsetTop < list.scrollTop) list.scrollTop = selected.offsetTop;
      else if (selected && selected.offsetTop + selected.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = selected.offsetTop + selected.offsetHeight - list.clientHeight;
      }
    }
    if (earliest < Infinity) timer = view.setTimeout(commands.refresh, earliest - now);
  }

  return { render, dispose() { disposed = true; view.clearTimeout(timer); drag.finish(); } };
}
