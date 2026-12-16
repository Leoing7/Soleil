// @ts-check
import { closeMenus, h, modal } from './ui.js';

/** @param {KeyboardEvent} event @param {string} platform */
export function isTerminalDrawerShortcut(event, platform) {
  if (event.code !== 'KeyE' || !event.shiftKey || event.altKey || event.isComposing) return false;
  return platform === 'darwin' ? !!event.metaKey && !event.ctrlKey : !!event.ctrlKey && !event.metaKey;
}

/** @param {string} platform */
export function terminalDrawerKey(platform) {
  return platform === 'darwin' ? '⌘⇧E' : 'Ctrl+Shift+E';
}

/** @param {string} platform */
export function shortcutGroups(platform) {
  const mac = platform === 'darwin';
  const mod = mac ? '⌘' : 'Ctrl+';
  const term = mac ? '⌘' : 'Ctrl+Shift+';
  /** @type {{title: string, rows: [string, string[]][]}[]} */
  const groups = [
    { title: '全局', rows: [
      ['切换页面', [mod + '1–9']],
      ['设置', [mod + ',']],
      ['折叠侧栏', [term + '\\']],
      ['快捷键速查', [shortcutHelpKey(platform)]],
      ['立即锁定', [mac ? '⌘⇧L' : 'Ctrl+Shift+L']],
    ] },
    { title: '终端', rows: [
      ['新建终端', [term + 'T']],
      ['关闭窗格', [term + 'W']],
      ['左右分屏', [term + 'D']],
      ['上下分屏', [mac ? '⌘⇧D' : 'Ctrl+Alt+Shift+D']],
      ['切换焦点窗格', [term + '[', term + ']']],
      ['最大化窗格', [mac ? '⌘⇧Z' : term + 'Z']],
      ['搜索', [term + 'F']],
      ['目录', [terminalDrawerKey(platform)]],
      ['复制和粘贴', [term + 'C', term + 'V']],
      ['增大字号', [mod + '=']],
      ['减小字号', [mod + '-']],
      ['复原字号', [mod + '0']],
    ] },
    { title: '文件', rows: [
      ['新建标签', [mod + 'T']],
      ['关闭标签', [mod + 'W']],
      ['新窗口', [mod + 'N']],
      ['快速预览', ['Space']],
      ['过滤当前目录', ['/', mod + 'F']],
      ['上一级', [mod + '↑']],
      ['全选', [mod + 'A']],
      ['删除', ['Delete', mod + 'Backspace']],
    ] },
  ];
  if (mac) groups[1].rows.splice(8, 0, ['清屏', ['⌘K']]);
  return groups;
}

let shortcutDialog;

/** @param {string} platform */
export function shortcutHelpKey(platform) {
  return platform === 'darwin' ? '⌘/' : 'Ctrl+Shift+/';
}

export function showShortcuts() {
  if (shortcutDialog) { shortcutDialog.close(); return; }
  if (document.querySelector('.modal-back')) return;
  closeMenus();
  const groups = shortcutGroups(window.deck.platform);
  shortcutDialog = modal({
    title: '快捷键速查', size: 'shortcuts-modal',
    body: h('div.shortcuts-grid', groups.map(({ title, rows }) => h('section.shortcuts-group',
      h('h3', title),
      rows.map(([action, keys]) => h('div.shortcut-row', h('span', action),
        h('span.shortcut-keys', keys.map((key) => h('kbd.kbd', key)))))))),
    actions: [{ label: '关闭' }],
    onClose: () => { shortcutDialog = null; },
  });
  shortcutDialog.el.querySelector('button').focus();
}
