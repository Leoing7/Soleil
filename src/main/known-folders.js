'use strict';

const os = require('node:os');
const path = require('node:path');

function knownFolder(app, key, home = os.homedir()) {
  try {
    const folder = app.getPath(key);
    if (folder) return { folder, fallback: false };
  } catch { /* A redirected system folder can be unavailable. */ }
  return { folder: home, fallback: true };
}

function documentDestination(app, filename, title) {
  const { folder, fallback } = knownFolder(app, 'documents');
  return {
    title: fallback ? title + '（默认目录 ' + folder + '）' : title,
    defaultPath: path.join(folder, filename),
    ...(fallback ? { message: '系统文稿文件夹不可用。默认保存位置为 ' + folder } : {}),
  };
}

function terminalLogDir(app, configured) {
  return configured || path.join(knownFolder(app, 'documents').folder, 'Soleil 终端记录');
}

module.exports = { knownFolder, documentDestination, terminalLogDir };
