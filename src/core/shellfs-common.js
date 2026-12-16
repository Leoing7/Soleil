// @ts-check
'use strict';

const fs = require('fs');
const { Transform, Writable } = require('stream');
const { finished } = require('stream/promises');
const { errLine } = require('./rexec');

const fail = (what, r) => Object.assign(new Error(`${what}：${errLine(r) || `退出码 ${r.code}`}`), { exitCode: r.code });

// Counts the bytes passing through, starting from `start` (a resumed transfer).
function counter(onBytes, start = 0) {
  let n = start;
  const t = new Transform({ transform(d, _e, cb) { n += d.length; if (onBytes) onBytes(n); cb(null, d); } });
  t.count = () => n;
  return t;
}

// Download into a local file from `start` on: `send(output)` streams the remote file into output.
async function intoFile(local, onBytes, send, start = 0) {
  if (start) fs.truncateSync(local, start);
  const file = fs.createWriteStream(local, start ? { flags: 'r+', start } : {});
  const cnt = counter(onBytes, start);
  cnt.pipe(file);
  let r;
  try { r = await send(cnt); } finally {
    if (!cnt.writableEnded) cnt.end();
    await finished(file).catch(() => {});
  }
  return { r, got: cnt.count() };
}

function upload(local, onBytes, start = 0) {
  const cnt = counter(onBytes, start);
  const rs = fs.createReadStream(local, { highWaterMark: 256 * 1024, start });
  rs.on('error', (e) => cnt.destroy(e));
  rs.pipe(cnt); // buffers until the other side is connected
  return cnt;
}

// Everything a writable gets, as one Buffer (at most `max` bytes).
function collector(max) {
  const parts = []; let n = 0;
  const w = new Writable({ write(d, _e, cb) { n += d.length; if (n > max) { cb(new Error(`超过 ${max} 字节`)); return; } parts.push(d); cb(); } });
  w.buffer = () => Buffer.concat(parts);
  return w;
}

// The kind of archive a file name says, for extracting it on the server.
function archiveKind(name) {
  const n = String(name).toLowerCase();
  if (n.endsWith('.zip')) return 'zip';
  if (/\.(tar\.gz|tgz)$/.test(n)) return 'tgz';
  if (/\.(tar\.bz2|tbz2?)$/.test(n)) return 'tbz';
  if (/\.(tar\.xz|txz)$/.test(n)) return 'txz';
  if (n.endsWith('.tar')) return 'tar';
  return null;
}

// A command that ran out of time: marked, so callers can tell it from a failing command.
const timedOut = (what) => Object.assign(new Error(`${what}：超时`), { timeout: true });

// A name for tar's command line: one starting with - would be an option, @ an archive to include.
const tarName = (n) => (/^[-@]/.test(n) ? `./${n}` : n);

module.exports = { fail, intoFile, upload, collector, archiveKind, timedOut, tarName };
