'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { remotePathInfo } = require('./file-integrity');

function changed(file) {
  return new Error('同步路径已变化或包含链接、特殊项，请重新预览：' + file);
}

function localPathInfo(file) {
  const { root } = path.parse(file);
  const parts = file.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  let stat = fs.lstatSync(root);
  for (let i = 0; i < parts.length; i++) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw changed(file);
    current = path.join(current, parts[i]);
    try { stat = fs.lstatSync(current); }
    catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  }
  const type = stat.isSymbolicLink() ? 'l' : stat.isDirectory() ? 'd' : stat.isFile() ? 'f' : 'special';
  return { type, size: stat.size, mtime: stat.mtimeMs, identity: [stat.dev, stat.ino, stat.ctimeMs].join(':') };
}

function stamp(info) {
  if (!info) return null;
  // Our own writes change directory timestamps. Only bind ordinary-file versions here.
  return info.type === 'd' ? ['d'] : [info.type, info.size, info.mtime, info.identity];
}

async function hashLocal(file) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw changed(file);
    const hash = crypto.createHash('sha256');
    for await (const data of fs.createReadStream(file, { fd, autoClose: false })) hash.update(data);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

async function version(file, inspect, hash, type, required) {
  const info = await inspect(file);
  if (!info && !required) return null;
  if (info?.type !== type) throw changed(file);
  const mark = stamp(info);
  if (type === 'd') return mark;
  const digest = await hash(file);
  if (!/^[a-f0-9]{64}$/i.test(digest || '') || JSON.stringify(mark) !== JSON.stringify(stamp(await inspect(file)))) throw changed(file);
  return [...mark, digest];
}

function syncIntegrity(files, backend, conn, localRoot, remoteRoot, direction) {
  const remotePath = (rel) => remoteRoot.replace(/\/?$/, '/') + rel;
  const localPath = (rel) => path.join(localRoot, ...rel.split('/'));
  const local = (rel, type, required) => version(localPath(rel), localPathInfo, hashLocal, type, required);
  const remote = (rel, type, required) => version(remotePath(rel), (file) => remotePathInfo(backend, conn, file),
    (file) => files.hashWith(backend, conn, file), type, required);
  const push = direction === 'push';
  const sides = (rel, type) => Promise.all([local(rel, type, push), remote(rel, type, !push)]);
  return {
    root: () => sides('', 'd'),
    sides,
    remoteFile: (rel) => remote(rel, 'f', true),
    missingLocal(rel) {
      const file = localPath(rel);
      if (localPathInfo(file)) throw changed(file);
    },
    async fileTypes(rel) {
      const localFile = localPath(rel);
      const remoteFile = remotePath(rel);
      if (localPathInfo(localFile)?.type !== 'f') throw changed(localFile);
      if ((await remotePathInfo(backend, conn, remoteFile))?.type !== 'f') throw changed(remoteFile);
    },
  };
}

function assertVersion(expected, actual, file) {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw changed(file);
}

module.exports = { syncIntegrity, assertVersion };
