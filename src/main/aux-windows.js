'use strict';

// Extra windows: index.html#<kind>?target=..&hostId=..&path=..
//   files: a file manager; monitor: system monitor (with containers); logview: follows a file, or a
//   container's log, as it grows
const AUX = {
  files: { title: '文件', width: 1040, height: 680, minWidth: 640, minHeight: 420, keys: ['target', 'hostId', 'path'] },
  monitor: { title: '系统监控', width: 1180, height: 780, minWidth: 720, minHeight: 480, keys: ['target', 'hostId', 'path', 'tab'] },
  logview: { title: '日志', width: 1000, height: 680, minWidth: 560, minHeight: 360, keys: ['target', 'hostId', 'path', 'sudo', 'container', 'unit', 'scope'] },
  // one settings window, kept above the main one
  settings: { title: '设置', width: 920, height: 660, minWidth: 720, minHeight: 480, keys: ['target', 'section'], single: true, child: true },
};

function paletteFor(dark) {
  const background = dark ? '#1c1c1f' : '#f6f6f8';
  const symbols = dark ? '#c4c4cc' : '#3a3a40';
  return { background, symbols, overlay: { color: background, symbolColor: symbols, height: 44 } };
}

module.exports = { AUX, paletteFor };
