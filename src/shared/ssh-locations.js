'use strict';
const os = require('node:os');
const path = require('node:path');
const { contained } = require('./ssh-files');

// The GUI and detached core share one portable data directory, including keys.
function portableRoot() {
  const { PORTABLE_EXECUTABLE_DIR: portable, SSHDECK_CFGDIR: core, SSHDECK_USERDATA: gui } = process.env;
  if (!portable && process.env.SSHDECK_PORTABLE !== '1') return null;
  const root = core || gui || (portable && path.join(portable, 'ssh-deck-data'));
  if (!root || !path.isAbsolute(root)) throw new Error('缺少便携数据目录');
  return root;
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function sshDir() {
  const root = portableRoot();
  if (!root) return path.join(os.homedir(), '.ssh');
  const dir = path.join(root, 'ssh');
  if (!contained(root, dir)) throw new Error('便携 SSH 目录指向数据目录之外');
  return dir;
}

// Also handle an absolute host-profile path persisted by an earlier version.
function mapSshPath(file, root = portableRoot(), home = os.homedir()) {
  if (!root || !file || !path.isAbsolute(file)) return file;
  const host = path.join(home, '.ssh');
  const dir = path.join(root, 'ssh');
  const mapped = inside(host, file) ? path.join(dir, path.relative(host, file)) : file;
  if (inside(dir, mapped) && !contained(root, mapped)) throw new Error('便携 SSH 路径指向数据目录之外');
  return mapped;
}

function relativeKey(file, root = portableRoot()) {
  if (!file || !root || !path.isAbsolute(file)) return file;
  const dir = path.join(root, 'ssh');
  return inside(dir, file) ? '~/.ssh/' + path.relative(dir, file).split(path.sep).join('/') : file;
}

module.exports = { sshDir, mapSshPath, relativeKey, portableRoot };
