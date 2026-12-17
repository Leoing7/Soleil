// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const pAny = (fn) => new Promise((resolve, reject) => fn((err, v) => (err ? reject(err) : resolve(v))));
const rjoin = (a, b) => (a.endsWith('/') ? a + b : `${a}/${b}`);
const rparent = (x) => { const t = x.replace(/\/+$/, ''); const i = t.lastIndexOf('/'); return i <= 0 ? '/' : t.slice(0, i); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lsize = (f) => { try { return fs.statSync(f).size; } catch { return -1; } };

// A name sent by the server, made safe to use as one path component on this machine: names that
// would leave the target folder ('.', '..', anything with a separator) are refused; characters
// Windows does not allow in file names become '_' there, as Explorer-style tools do.
// eslint-disable-next-line no-control-regex
const WIN_BAD = /[<>:"|?*\\\x00-\x1f]/g;
function localName(name) {
  const n = String(name);
  if (!n || n === '.' || n === '..' || n.includes('/') || n.includes('\0')) return null;
  if (process.platform !== 'win32') return n;
  const w = n.replace(WIN_BAD, '_').replace(/[. ]+$/, (m) => '_'.repeat(m.length));
  return w === '.' || w === '..' ? null : w;
}
// path.join(dir, name) that is guaranteed to stay inside dir
function inside(dir, name) {
  const n = localName(name);
  if (n === null) return null;
  const full = path.join(dir, n);
  const root = path.resolve(dir);
  return path.resolve(full).startsWith(root.endsWith(path.sep) ? root : root + path.sep) ? full : null;
}
// A name for the remote side: one path component, nothing that leaves the folder.
const remoteName = (n) => (n && n !== '.' && n !== '..' && !n.includes('/') && !n.includes('\0') ? n : null);

function kindOf(mode) {
  const t = mode & S_IFMT;
  if (t === S_IFDIR) return 'd';
  if (t === S_IFLNK) return 'l';
  return 'f';
}

function sftpErr(err, what) {
  const code = err && err.code;
  const m = code === 2 ? '不存在' : code === 3 ? '权限不足' : code === 4 ? '操作失败（目录非空或其他原因）' : (err && err.message) || String(err);
  return new Error(`${what}：${m}`);
}

// Counts the bytes passing through, from `start` on.
function counter(onBytes, start = 0) {
  let n = start;
  return new Transform({ transform(d, _e, cb) { n += d.length; if (onBytes) onBytes(n); cb(null, d); } });
}

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

// Moves bytes [start, size) in chunks with many requests in flight. doChunk(offset, length)
// resolves with the bytes it moved (fewer: asked again for the rest). onBytes(n): everything
// before n is in place, so a retry can go on from there.
async function chunked(start, size, doChunk, onBytes, { chunk = 32768, conc = 64 } = {}) {
  let next = start;
  let prefix = start;
  const ends = new Map();
  let failed = null;
  const worker = async () => {
    while (!failed && next < size) {
      const off = next;
      const len = Math.min(chunk, size - off);
      next += len;
      let got = 0;
      while (got < len) {
        const n = await doChunk(off + got, len - got);
        if (!n) throw new Error('文件在传输过程中变短了');
        got += n;
      }
      ends.set(off, off + len);
      while (ends.has(prefix)) { const e = ends.get(prefix); ends.delete(prefix); prefix = e; }
      if (onBytes) onBytes(prefix);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, conc) }, () => worker().catch((e) => { failed = failed || e; })));
  if (failed) throw failed;
  return prefix;
}

const destinationExists = () => Object.assign(new Error('目标文件已存在'), { code: 'DESTINATION_EXISTS' });

module.exports = { destinationExists, pAny, rjoin, rparent, sleep, lsize, localName, inside, remoteName, kindOf, sftpErr, counter, sha256File, chunked };
