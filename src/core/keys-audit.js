// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { expandHome } = require('./pool');

const { sshDir, portableRoot } = require('../shared/ssh-locations');
const privateHeader = (bytes) => /^(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-[23]:)/.test(bytes.toString('latin1'));
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function permissions(stat) {
  if (process.platform === 'win32') return {};
  return {
    mode: (stat.mode & 0o7777).toString(8).padStart(4, '0'),
    permWarning: (stat.mode & 0o077) !== 0,
  };
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function fixPerm({ path: requested } = {}) {
  if (process.platform === 'win32') throw new Error('Windows 主机使用访问控制列表管理私钥权限');
  const scopeError = () => new Error('只能修复 ~/.ssh 目录内的普通私钥文件');
  // eslint-disable-next-line no-control-regex
  if (typeof requested !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(requested) || requested.split(/[/\\]/).includes('..')) throw scopeError();
  const file = expandHome(requested);
  const dir = sshDir();
  if (!path.isAbsolute(file) || !inside(dir, file) || file.split('/').includes('..') || /\.pub$/i.test(file)) throw scopeError();
  const expectedRoot = portableRoot() ? path.join(fs.realpathSync(portableRoot()), 'ssh') : path.join(fs.realpathSync(os.homedir()), '.ssh');
  const real = fs.realpathSync(file);
  if (real !== path.join(expectedRoot, path.relative(dir, file)) || fs.realpathSync(dir) !== expectedRoot) throw scopeError();
  const before = fs.lstatSync(real);
  if (!before.isFile() || before.nlink !== 1) throw scopeError();

  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !sameFile(before, stat)) throw scopeError();
    const head = Buffer.alloc(64);
    fs.readSync(fd, head, 0, head.length, 0);
    if (!privateHeader(head) || fs.realpathSync(real) !== real || !sameFile(fs.lstatSync(real), stat)) throw scopeError();
    fs.fchmodSync(fd, 0o600);
    return { path: file, ...permissions(fs.fstatSync(fd)) };
  } finally { fs.closeSync(fd); }
}

function parseAgentList(stdout) {
  const out = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parts = /^(\d+)\s+(SHA256:[A-Za-z0-9+/=]+|(?:MD5:)?(?:[A-Fa-f0-9]{2}:){15}[A-Fa-f0-9]{2})(?:[ \t]+(.*?))?(?:[ \t]+\(([^()]+)\))?[ \t]*$/.exec(line);
    if (parts) out.push({ bits: Number(parts[1]), fingerprint: parts[2], comment: parts[3] || '', type: parts[4] || '' });
  }
  return out;
}

function agentList() {
  return new Promise((resolve) => {
    execFile('ssh-add', ['-l'], { timeout: 3000, windowsHide: true, maxBuffer: 256 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      if (!err) { resolve({ available: true, keys: parseAgentList(stdout) }); return; }
      resolve({ available: err.code === 1 && /The agent has no identities\./.test(stdout + stderr), keys: [] });
    });
  });
}

module.exports = { sshDir, privateHeader, permissions, fixPerm, agentList, parseAgentList };
