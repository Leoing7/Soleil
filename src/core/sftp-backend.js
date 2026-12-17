// @ts-check
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { pAny, rjoin, kindOf, sftpErr, chunked, destinationExists } = require('./sftp-support');
const { sftpText } = require('./sftp-text');

// The SFTP backend; shellfs.js has the same interface. Errors come out ready to show.
function sftpFs(s) {
  const at = (what) => (e) => { throw sftpErr(e, what); };
  // ssh2 accepts requests on a channel that has already closed and never answers them: fail
  // those at once (the transfer then reconnects or stops) instead of waiting forever
  // (after the server goes away ssh2 marks the channel unreadable but leaves its state "open")
  const dead = () => s.readable === false || !!(s.outgoing && s.outgoing.state !== 'open');
  const gone = () => Object.assign(new Error('连接已断开'), { code: 'ECONNRESET' });
  const p = (fn) => (dead() ? Promise.reject(gone()) : pAny(fn));
  const close = (h) => (dead() ? Promise.resolve() : new Promise((r) => s.close(h, () => r())));
  async function readHandle(h, max) {
    const parts = [];
    let offset = 0;
    while (offset <= max) {
      const b = Buffer.allocUnsafe(Math.min(max + 1 - offset, 64 * 1024));
      const n = await p((cb) => s.read(h, b, 0, b.length, offset, cb));
      if (!n) break;
      parts.push(b.subarray(0, n));
      offset += n;
    }
    if (offset > max) throw new Error(`文件过大，仅可预览 ${max} 字节以内的文件`);
    return Buffer.concat(parts, offset);
  }
  async function readSmall(file, max) {
    const h = await p((cb) => s.open(file, 'r', cb)).catch(at(file));
    try {
      const st = await p((cb) => s.fstat(h, cb)).catch(at(file));
      if (kindOf(st.mode) === 'd') throw new Error(`${file}：是文件夹`);
      if (st.size > max) throw new Error(`文件过大（${st.size} 字节），仅可预览 ${max} 字节以内的文件`);
      return await readHandle(h, Math.floor(max)).catch(at(file));
    } finally { await close(h); }
  }
  return {
    via: 'sftp',
    ...sftpText(s, p, readHandle),
    home: () => p((cb) => s.realpath('.', cb)),
    async list(dir) {
      const real = await p((cb) => s.realpath(dir || '.', cb)).catch(at(dir));
      const items = await p((cb) => s.readdir(real, cb)).catch(at(real));
      const entries = items.map((it) => ({
        name: it.filename,
        type: kindOf(it.attrs.mode),
        size: it.attrs.size,
        mtime: it.attrs.mtime,
        mode: it.attrs.mode & 0o7777,
      }));
      // Resolve whether symlinks point at directories.
      await Promise.all(entries.filter((e) => e.type === 'l').map(async (e) => {
        try { const st = await p((cb) => s.stat(rjoin(real, e.name), cb)); e.target = kindOf(st.mode); } catch { e.target = null; }
      }));
      return { path: real, entries };
    },
    async stat(target) {
      const st = await p((cb) => s.stat(target, cb)).catch(at(target));
      return { type: kindOf(st.mode) === 'd' ? 'd' : 'f', size: st.size, mtime: st.mtime };
    },
    mkdir: (dir) => p((cb) => s.mkdir(dir, cb)).catch(at(`新建 ${dir}`)),
    // creates the missing parents too; a folder that is already there is fine
    async mkdirp(dir) {
      const parts = dir.split('/').filter(Boolean);
      let cur = dir.startsWith('/') ? '' : '.';
      for (const part of parts) {
        cur = cur === '.' ? part : `${cur}/${part}`;
        try { await p((cb) => s.mkdir(cur, cb)); } catch {}
      }
    },
    rename: (from, to) => p((cb) => s.rename(from, to, cb)).catch(at(`重命名 ${from}`)),
    async renameOver(from, to) {
      try { await p((cb) => s.ext_openssh_rename(from, to, cb)); return; } catch {}
      try { await p((cb) => s.unlink(to, cb)); } catch {}
      await p((cb) => s.rename(from, to, cb)).catch(at(`重命名 ${from}`));
    },
    async remove(target) {
      const rm = async (t) => {
        const st = await p((cb) => s.lstat(t, cb));
        if (kindOf(st.mode) === 'd') {
          const items = await p((cb) => s.readdir(t, cb));
          for (const it of items) await rm(rjoin(t, it.filename));
          await p((cb) => s.rmdir(t, cb));
        } else {
          await p((cb) => s.unlink(t, cb));
        }
      };
      await rm(target).catch(at(`删除 ${target}`));
    },
    async readText(file, max) { return (await readSmall(file, max)).toString('utf8'); },
    readBytes: readSmall,
    async size(file) {
      try { const st = await p((cb) => s.stat(file, cb)); return kindOf(st.mode) === 'd' ? -1 : st.size; } catch { return -1; }
    },
    // Download from byte `start` on (a resumed transfer cuts the local file back to `start`).
    async get(remote, local, onBytes, start = 0) {
      const h = await p((cb) => s.open(remote, 'r', cb)).catch(at(`下载 ${remote}`));
      let fd;
      try {
        const size = (await p((cb) => s.fstat(h, cb))).size;
        if (start) fs.truncateSync(local, start);
        fd = fs.openSync(local, start ? 'r+' : 'w');
        await chunked(start, size, (off, len) => new Promise((res, rej) => {
          if (dead()) { rej(gone()); return; }
          const b = Buffer.allocUnsafe(len);
          s.read(h, b, 0, len, off, (err, n) => {
            if (err) { rej(err); return; }
            try { if (n) fs.writeSync(fd, b, 0, n, off); res(n); } catch (e) { rej(e); }
          });
        }), onBytes);
      } catch (e) { throw sftpErr(e, `下载 ${remote}`); } finally {
        if (fd !== undefined) fs.closeSync(fd);
        await close(h);
      }
    },
    // Upload from byte `start` on.
    async put(local, remote, onBytes, start = 0) {
      const size = fs.statSync(local).size;
      const h = await p((cb) => s.open(remote, start ? 'r+' : 'w', cb)).catch(at(`上传到 ${remote}`));
      const fd = fs.openSync(local, 'r');
      try {
        await chunked(start, size, (off, len) => new Promise((res, rej) => {
          const b = Buffer.allocUnsafe(len);
          const n = fs.readSync(fd, b, 0, len, off);
          if (!n) { res(0); return; }
          if (dead()) { rej(gone()); return; }
          s.write(h, b, 0, n, off, (err) => (err ? rej(err) : res(n)));
        }), onBytes);
      } catch (e) { throw sftpErr(e, `上传到 ${remote}`); } finally {
        fs.closeSync(fd);
        await close(h);
      }
    },
    // A remote file (from byte `start`) into a writable stream.
    async copyOut(remote, output, { start = 0 } = {}) {
      await pipeline(s.createReadStream(remote, { start, highWaterMark: 256 * 1024 }), output).catch(at(`读取 ${remote}`));
    },
    // A readable stream into a remote file (written from byte `start`); resolves with its size.
    async copyIn(input, remote, { start = 0, noClobber = false } = {}) {
      let options = start ? { flags: 'r+', start } : { flags: 'w' };
      if (noClobber) {
        try {
          const handle = await p((cb) => s.open(remote, 'wx', 0o600, cb));
          options = { flags: 'wx', handle };
        } catch (error) {
          if (await p((cb) => s.lstat(remote, cb)).catch(() => false)) throw destinationExists();
          throw sftpErr(error, `写入 ${remote}`);
        }
      }
      await pipeline(input, s.createWriteStream(remote, options)).catch(at(`写入 ${remote}`));
      return (await p((cb) => s.stat(remote, cb)).catch(at(remote))).size;
    },
    setMtime: (file, mtime) => p((cb) => s.utimes(file, mtime, mtime, cb)).catch(at(`设置修改时间 ${file}`)),
    async chmod(target, mode, recursive) {
      const one = (t, m) => p((cb) => s.chmod(t, m, cb)).catch(at(`修改权限 ${t}`));
      await one(target, mode);
      if (!recursive) return;
      const queue = [target];
      while (queue.length) {
        const d = queue.pop();
        let items;
        try { items = await p((cb) => s.readdir(d, cb)); } catch { continue; }
        for (const it of items) {
          const t = rjoin(d, it.filename);
          const k = kindOf(it.attrs.mode);
          if (k === 'l') continue;
          await one(t, mode);
          if (k === 'd') queue.push(t);
        }
      }
    },
    // Only through reading the whole file here (servers that run commands hash on their side).
    async hash(file) {
      const h = crypto.createHash('sha256');
      await pipeline(s.createReadStream(file, { highWaterMark: 256 * 1024 }), h).catch(at(`校验 ${file}`));
      return h.digest('hex');
    },
    // Everything below `dir`: [{ rel, type, size, mtime }]; links are not followed.
    async walk(dir) {
      const out = [];
      const queue = [''];
      while (queue.length) {
        if (out.length > 500000) throw new Error(`${dir}：文件过多（超过 50 万项）`);
        const rel = queue.pop();
        const items = await p((cb) => s.readdir(rel ? rjoin(dir, rel) : dir, cb)).catch(at(rel ? rjoin(dir, rel) : dir));
        for (const it of items) {
          const r = rel ? `${rel}/${it.filename}` : it.filename;
          const type = kindOf(it.attrs.mode);
          out.push({ rel: r, type, size: it.attrs.size, mtime: it.attrs.mtime });
          if (type === 'd') queue.push(r);
        }
      }
      return out;
    },
    // Items directly inside each sub-folder (and folder link): { name: count }.
    async counts(dir) {
      const real = await p((cb) => s.realpath(dir || '.', cb)).catch(at(dir));
      const items = await p((cb) => s.readdir(real, cb)).catch(at(real));
      const dirs = [];
      for (const it of items) {
        const k = kindOf(it.attrs.mode);
        if (k === 'd') dirs.push(it.filename);
        else if (k === 'l') {
          try { if (kindOf((await p((cb) => s.stat(rjoin(real, it.filename), cb))).mode) === 'd') dirs.push(it.filename); } catch {}
        }
      }
      const out = {};
      let i = 0;
      const worker = async () => {
        while (i < dirs.length) {
          const n = dirs[i++];
          try { out[n] = (await p((cb) => s.readdir(rjoin(real, n), cb))).length; } catch {}
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, dirs.length) }, worker));
      return out;
    },
    // Total size: the link asked about is followed, links inside are not. Stops after 300 000
    // entries or 3 minutes: partial.
    async du(target) {
      const st = await p((cb) => s.stat(target, cb)).catch(at(target));
      if (kindOf(st.mode) !== 'd') return { bytes: st.size, files: 1, dirs: 0 };
      const r = { bytes: 0, files: 0, dirs: 0 };
      const t0 = Date.now();
      let seen = 0;
      const queue = [target];
      while (queue.length) {
        if (seen > 300000 || Date.now() - t0 > 180000) { r.partial = true; break; }
        const d = queue.pop();
        let items;
        try { items = await p((cb) => s.readdir(d, cb)); } catch { r.partial = true; continue; }
        for (const it of items) {
          seen++;
          const k = kindOf(it.attrs.mode);
          if (k === 'd') { r.dirs++; queue.push(rjoin(d, it.filename)); } else if (k === 'f') { r.files++; r.bytes += it.attrs.size || 0; }
        }
      }
      return r;
    },
  };
}

module.exports = { sftpFs };
