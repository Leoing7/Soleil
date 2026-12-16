// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '../..');
const source = path.join(repo, 'mobile/web');
const lock = require('../../package-lock.json').packages;

function installedAssets() {
  const assets = new Map();
  for (const [name, files] of [
    ['@xterm/xterm', ['lib/xterm.js', 'css/xterm.css', 'LICENSE']],
    ['@xterm/addon-fit', ['lib/addon-fit.js', 'LICENSE']],
  ]) {
    const relative = 'node_modules/' + name;
    const root = path.join(repo, relative);
    if (require(path.join(root, 'package.json')).version !== lock[relative]?.version) {
      throw new Error('Unexpected mobile dependency version: ' + name);
    }
    for (const file of files) {
      const target = file === 'LICENSE' ? name.split('/')[1] + '-LICENSE' : path.basename(file);
      assets.set(target, path.join(root, file));
    }
  }
  assets.set('markdown-lite.js', path.join(repo, 'src/renderer/js/markdown-lite.js'));
  return assets;
}

function stageWeb(destination) {
  const files = installedAssets();
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-z0-9-]+\.(html|css|js)$/.test(entry.name)) {
      throw new Error('Unexpected shared Web asset: ' + entry.name);
    }
    if (files.has(entry.name)) throw new Error('Bundled asset name is reserved: ' + entry.name);
    files.set(entry.name, path.join(source, entry.name));
  }

  fs.mkdirSync(destination, { recursive: true });
  const stale = fs.readdirSync(destination).filter((name) => !files.has(name));
  if (stale.length) {
    const date = new Intl.DateTimeFormat('sv-SE').format(new Date());
    const retired = path.join(repo, 'mobile/smoke-out/_rubbish', date);
    fs.mkdirSync(retired, { recursive: true });
    const backup = fs.mkdtempSync(path.join(retired, 'generated-web-'));
    for (const name of stale) fs.renameSync(path.join(destination, name), path.join(backup, name));
  }
  for (const [name, input] of files) fs.copyFileSync(input, path.join(destination, name));
}

if (require.main === module) {
  if (process.argv.length > 3) throw new Error('Usage: node sync-web.cjs [generated-web-directory]');
  if (process.argv[2]) stageWeb(path.resolve(process.argv[2]));
  else for (const relative of ['android/app/src/main/assets/web', 'ios/SSHDeckApp/Resources/web']) {
    stageWeb(path.join(repo, relative));
  }
}
module.exports = { stageWeb };
