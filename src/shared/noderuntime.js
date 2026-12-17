'use strict';
// Node.js for remote machines that have none (or only an old one): pick the matching official
// build, download it and check its SHA-256, and keep only the node binary, gzip-compressed, in a
// local cache. The remote side then needs nothing but gzip (or PowerShell) to unpack it.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Readable, Writable } = require('stream');
const { pipeline } = require('stream/promises');

const MIRRORS = {
  official: { label: 'nodejs.org（官方）', base: 'https://nodejs.org/dist' },
  npmmirror: { label: 'npmmirror（国内镜像）', base: 'https://cdn.npmmirror.com/binaries/node' },
};
// musl (Alpine) builds only exist here.
const UNOFFICIAL = 'https://unofficial-builds.nodejs.org/download/release';
const LINE = 22; // the release line we install
const LEGACY_LINE = 16; // the newest line that still runs on glibc older than 2.28
const MIN_NODE = 16; // what the Soleil core needs

const cmpVer = (a, b) => {
  const x = String(a).replace(/^v/, '').split('.').map(Number);
  const y = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

function normArch(a) {
  a = String(a || '').toLowerCase();
  if (/^(x86_64|amd64|x64)$/.test(a)) return 'x64';
  if (/^(aarch64|arm64|armv8.*)$/.test(a)) return 'arm64';
  if (/^armv7/.test(a)) return 'armv7l';
  if (a === 'ppc64le' || a === 's390x') return a;
  return null;
}

// What to install on a machine, from its probe ({ os, arch, libc }). Returns { error } if no
// official build fits.
function targetFor({ os, arch, libc } = {}) {
  const a = normArch(arch);
  const none = (what) => ({ error: `无适用于 ${what} 的官方 Node.js 版本，需手动安装` });
  if (/^windows/i.test(os || '')) {
    if (a !== 'x64' && a !== 'arm64') return none(`Windows ${arch || ''}`.trim());
    return { key: `win-${a}`, ext: 'zip', indexKey: `win-${a}-zip`, member: 'node.exe', exe: 'node.exe', line: LINE, windows: true };
  }
  if (os === 'Darwin') {
    if (a !== 'x64' && a !== 'arm64') return none(`macOS ${arch}`);
    return { key: `darwin-${a}`, ext: 'tar.gz', indexKey: `osx-${a}-tar`, member: 'bin/node', exe: 'node', line: LINE };
  }
  if (os === 'Linux') {
    if (!a) return none(`Linux ${arch}`);
    if (libc && libc.kind === 'musl') {
      if (a !== 'x64' && a !== 'arm64') return none(`musl Linux ${arch}`);
      return { key: `linux-${a}-musl`, ext: 'tar.gz', indexKey: `linux-${a}-musl`, member: 'bin/node', exe: 'node', line: LINE, base: UNOFFICIAL, note: '' };
    }
    const old = libc && libc.kind === 'glibc' && libc.version && cmpVer(libc.version, '2.28') < 0;
    return {
      key: `linux-${a}`, ext: 'tar.gz', indexKey: `linux-${a}`, member: 'bin/node', exe: 'node', line: old ? LEGACY_LINE : LINE,
      note: old ? `glibc ${libc.version} 版本过低，改用 ${LEGACY_LINE}.x` : '',
    };
  }
  return none(os || '该系统');
}

const archiveName = (version, target) => `node-${version}-${target.key}.${target.ext}`;
// SSHDECK_MIRROR_BASE points every download at a test server.
const baseFor = (target, mirror) => process.env.SSHDECK_MIRROR_BASE || (target && target.base) || (MIRRORS[mirror] || MIRRORS.official).base;

// Newest version of the target's line that has a build for it, from a dist index.json.
function resolveVersion(index, target) {
  const want = `v${target.line}.`;
  const hits = (Array.isArray(index) ? index : []).filter((e) => e && typeof e.version === 'string' && e.version.startsWith(want)
    && /^v\d+\.\d+\.\d+$/.test(e.version) && Array.isArray(e.files) && e.files.includes(target.indexKey));
  hits.sort((a, b) => cmpVer(b.version, a.version));
  return hits.length ? hits[0].version : null;
}

function parseShasums(text, name) {
  for (const line of String(text).split('\n')) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/i);
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

async function fetchOk(fetchImpl, url, what) {
  let res;
  try { res = await fetchImpl(url); } catch (err) { throw new Error(`无法连接下载源（${what}）：${err.message}`); }
  if (!res.ok) throw new Error(`下载源返回 ${res.status}（${what}）：${url}`);
  return res;
}

// The version, URL and checksum to install from a mirror.
async function latest(target, { mirror = 'official', fetchImpl = globalThis.fetch } = {}) {
  const base = baseFor(target, mirror);
  const index = await (await fetchOk(fetchImpl, `${base}/index.json`, '版本列表')).json();
  const version = resolveVersion(index, target);
  if (!version) throw new Error(`下载源中无 Node.js ${target.line}.x（${target.key}）`);
  const name = archiveName(version, target);
  const sums = await (await fetchOk(fetchImpl, `${base}/${version}/SHASUMS256.txt`, '校验和')).text();
  const sha256 = parseShasums(sums, name);
  if (!sha256) throw new Error(`校验和文件中无 ${name}`);
  return { version, name, url: `${base}/${version}/${name}`, sha256, base };
}

async function download(url, dest, { fetchImpl = globalThis.fetch, sha256, onProgress } = {}) {
  const res = await fetchOk(fetchImpl, url, '安装包');
  const total = Number(res.headers.get('content-length')) || 0;
  const hash = crypto.createHash('sha256');
  let done = 0; let last = 0;
  const meter = new (require('stream').Transform)({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      done += chunk.length;
      const now = Date.now();
      if (onProgress && now - last > 150) { last = now; onProgress(done, total); }
      cb(null, chunk);
    },
  });
  const body = typeof res.body?.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
  await pipeline(body, meter, fs.createWriteStream(dest));
  if (onProgress) onProgress(done, total || done);
  const got = hash.digest('hex');
  if (sha256 && got !== sha256) {
    try { fs.unlinkSync(dest); } catch {}
    throw new Error(`安装包 SHA-256 校验失败，文件可能不完整或被篡改（期望 ${sha256.slice(0, 16)}…，实际 ${got.slice(0, 16)}…）`);
  }
  return { bytes: done, sha256: got };
}

// ---- pulling one file out of an archive, straight into a .gz ----

// Streaming tar reader (ustar, pax and GNU long names) that passes one member's bytes on.
class TarPick extends Writable {
  constructor(want, out) {
    super();
    this.want = want; this.out = out;
    this.buf = Buffer.alloc(0);
    this.left = 0; this.pad = 0; this.cur = null; this.nextName = null; this.found = false; this.ended = false;
  }

  _write(chunk, _enc, cb) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this._drain(cb);
  }

  _drain(cb) {
    while (this.buf.length) {
      if (this.left > 0) {
        const n = Math.min(this.left, this.buf.length);
        const part = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        this.left -= n;
        if (this.cur.kind === 'data' && this.cur.pick) {
          const more = this.out.write(part);
          if (this.left === 0) { this._endEntry(); continue; }
          if (!more) { this.out.once('drain', () => this._drain(cb)); return; }
        } else if (this.cur.kind === 'meta') this.cur.chunks.push(part);
        if (this.left === 0) this._endEntry();
        continue;
      }
      if (this.pad > 0) { const n = Math.min(this.pad, this.buf.length); this.buf = this.buf.subarray(n); this.pad -= n; continue; }
      if (this.ended || this.buf.length < 512) break;
      const hd = this.buf.subarray(0, 512);
      this.buf = this.buf.subarray(512);
      if (hd.every((b) => b === 0)) { this.ended = true; break; }
      const str = (o, l) => { const s = hd.subarray(o, o + l); const z = s.indexOf(0); return s.subarray(0, z < 0 ? l : z).toString('utf8'); };
      let size;
      if (hd[124] & 0x80) { size = 0; for (let i = 125; i < 136; i++) size = size * 256 + hd[i]; } else size = parseInt(str(124, 12).trim() || '0', 8);
      const type = String.fromCharCode(hd[156] || 48);
      let name = str(0, 100);
      if (str(257, 5) === 'ustar') { const pre = str(345, 155); if (pre) name = `${pre}/${name}`; }
      if (this.nextName) { name = this.nextName; this.nextName = null; }
      const meta = type === 'x' || type === 'L';
      this.cur = meta ? { kind: 'meta', type, chunks: [] } : { kind: 'data', name, pick: !this.found && (type === '0' || type === '\0' || type === '7') && name === this.want };
      if (this.cur.pick) this.found = true;
      this.left = size;
      this.pad = (512 - (size % 512)) % 512;
      if (size === 0) this._endEntry();
    }
    cb();
  }

  _endEntry() {
    const c = this.cur;
    if (c && c.kind === 'meta') {
      const body = Buffer.concat(c.chunks).toString('utf8');
      if (c.type === 'L') this.nextName = body.replace(/\0+$/, '');
      else { const m = body.match(/(?:^|\n)\d+ path=([^\n]*)\n/); if (m) this.nextName = m[1]; }
    }
    if (c && c.pick) this.out.end();
    this.cur = null;
  }
}

async function tarGzMember(archive, member, outStream) {
  const pick = new TarPick(member, outStream);
  await pipeline(fs.createReadStream(archive), zlib.createGunzip(), pick);
  if (!pick.found) throw new Error(`安装包中无 ${member}`);
}

async function zipMember(archive, member, outStream) {
  const fh = await fs.promises.open(archive, 'r');
  let start; let method; let comp;
  try {
    const { size } = await fh.stat();
    const read = async (pos, len) => { const b = Buffer.alloc(len); await fh.read(b, 0, len, pos); return b; };
    const tailLen = Math.min(size, 65557);
    const tail = await read(size - tailLen, tailLen);
    const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (e < 0) throw new Error('无效的 zip 文件');
    let cdSize = tail.readUInt32LE(e + 12); let cdOff = tail.readUInt32LE(e + 16);
    if (cdOff === 0xffffffff && e >= 20 && tail.readUInt32LE(e - 20) === 0x07064b50) {
      const z = await read(Number(tail.readBigUInt64LE(e - 20 + 8)), 56);
      cdSize = Number(z.readBigUInt64LE(40)); cdOff = Number(z.readBigUInt64LE(48));
    }
    const cd = await read(cdOff, cdSize);
    for (let o = 0; o + 46 <= cd.length && cd.readUInt32LE(o) === 0x02014b50;) {
      const nLen = cd.readUInt16LE(o + 28); const xLen = cd.readUInt16LE(o + 30); const cLen = cd.readUInt16LE(o + 32);
      const name = cd.subarray(o + 46, o + 46 + nLen).toString('utf8');
      if (name === member) {
        method = cd.readUInt16LE(o + 10);
        comp = cd.readUInt32LE(o + 20);
        let local = cd.readUInt32LE(o + 42);
        if (comp === 0xffffffff || local === 0xffffffff) {
          // zip64 extra field: uncompressed, compressed, local offset (only the ones that overflowed)
          const x = cd.subarray(o + 46 + nLen, o + 46 + nLen + xLen);
          for (let p = 0; p + 4 <= x.length;) {
            const id = x.readUInt16LE(p); const l = x.readUInt16LE(p + 2);
            if (id === 1) {
              let q = p + 4;
              if (cd.readUInt32LE(o + 24) === 0xffffffff) q += 8;
              if (comp === 0xffffffff) { comp = Number(x.readBigUInt64LE(q)); q += 8; }
              if (local === 0xffffffff) local = Number(x.readBigUInt64LE(q));
            }
            p += 4 + l;
          }
        }
        const lh = await read(local, 30);
        start = local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
        break;
      }
      o += 46 + nLen + xLen + cLen;
    }
  } finally { await fh.close(); }
  if (start === undefined) throw new Error(`安装包中无 ${member}`);
  if (method !== 0 && method !== 8) throw new Error(`不支持的压缩方式 ${method}`);
  const src = fs.createReadStream(archive, { start, end: start + comp - 1 });
  if (method === 8) await pipeline(src, zlib.createInflateRaw(), outStream);
  else await pipeline(src, outStream);
}

// Extract the node binary from an official archive into a gzip file. Returns its raw size.
async function extractNode(archive, version, target, outGz) {
  const member = `node-${version}-${target.key}/${target.member}`;
  let raw = 0;
  const count = new (require('stream').Transform)({ transform(c, _e, cb) { raw += c.length; cb(null, c); } });
  const gz = zlib.createGzip({ level: 6 });
  const sink = pipeline(count, gz, fs.createWriteStream(outGz));
  try {
    if (target.ext === 'zip') await zipMember(archive, member, count);
    else await tarGzMember(archive, member, count);
  } catch (err) {
    count.destroy(err);
    await sink.catch(() => {});
    throw err;
  }
  await sink;
  if (raw < 1024 * 1024) throw new Error('解压出的 node 文件过小，安装包可能有误');
  return raw;
}

// ---- local cache: <dir>/node-<version>-<key>.gz plus a .json next to it ----

function cached(dir, target) {
  let best = null;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      const file = path.join(dir, n.replace(/\.json$/, '.gz'));
      if (m.key !== target.key || !String(m.version).startsWith(`v${target.line}.`) || !fs.existsSync(file)) continue;
      if (!best || cmpVer(m.version, best.version) > 0) best = { ...m, file, size: fs.statSync(file).size };
    } catch {}
  }
  return best;
}

async function store(dir, archive, { version, target, sha256, source, verified }) {
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.join(dir, `node-${version}-${target.key}`);
  const tmp = `${stem}.gz.part`;
  const rawSize = await extractNode(archive, version, target, tmp).catch((err) => { try { fs.unlinkSync(tmp); } catch {} throw err; });
  fs.renameSync(tmp, `${stem}.gz`);
  const meta = { version, key: target.key, rawSize, sha256: sha256 || null, source, verified: !!verified, at: Date.now() };
  fs.writeFileSync(`${stem}.json`, JSON.stringify(meta));
  // keep only the newest build per platform and release line
  const major = (v) => v.slice(1).split('.')[0];
  for (const n of fs.readdirSync(dir)) {
    const m = n.match(/^node-(v[\d.]+)-(.+)\.(gz|json)$/);
    if (m && m[2] === target.key && m[1] !== version && major(m[1]) === major(version)) { try { fs.unlinkSync(path.join(dir, n)); } catch {} }
  }
  return { ...meta, file: `${stem}.gz`, size: fs.statSync(`${stem}.gz`).size };
}

// Make sure the cache has the newest build for the target; download it if not.
async function prepare(target, { dir, mirror = 'official', fetchImpl = globalThis.fetch, onProgress } = {}) {
  if (target.error) throw new Error(target.error);
  const have = cached(dir, target);
  let info;
  try { info = await latest(target, { mirror, fetchImpl }); } catch (err) {
    if (have) return { ...have, cached: true, offline: true };
    throw err;
  }
  if (have && have.version === info.version) return { ...have, cached: true };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `download-${crypto.randomBytes(4).toString('hex')}.${target.ext}`);
  try {
    await download(info.url, tmp, { fetchImpl, sha256: info.sha256, onProgress });
    if (onProgress) onProgress(-1, 0); // extracting
    return { ...(await store(dir, tmp, { version: info.version, target, sha256: info.sha256, source: info.url, verified: true })), cached: false };
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

// An archive the user downloaded by hand. A SHASUMS256.txt next to it is used when present.
async function importArchive(file, target, { dir } = {}) {
  if (target.error) throw new Error(target.error);
  const base = path.basename(file);
  if (/\.tar\.xz$/.test(base)) throw new Error('不支持 .tar.xz，请使用 .tar.gz 安装包');
  const m = base.match(/^node-(v\d+\.\d+\.\d+)-(.+)\.(tar\.gz|zip)$/);
  if (!m) throw new Error(`文件名不符合官方安装包格式（应为 ${archiveName(`v${target.line}.x.y`, target)}）`);
  const [, version, key, ext] = m;
  if (key !== target.key || ext !== target.ext) throw new Error(`安装包平台为 ${key}.${ext}，需要 ${target.key}.${target.ext}`);
  if (Number(version.slice(1).split('.')[0]) < MIN_NODE) throw new Error(`Node.js ${version} 版本过低，需 ${MIN_NODE}+`);
  let sha256 = null; let verified = false;
  try {
    const want = parseShasums(fs.readFileSync(path.join(path.dirname(file), 'SHASUMS256.txt'), 'utf8'), base);
    if (want) {
      const got = crypto.createHash('sha256');
      await pipeline(fs.createReadStream(file), got);
      sha256 = got.digest('hex');
      if (sha256 !== want) throw Object.assign(new Error('安装包与 SHASUMS256.txt 不一致，文件可能已损坏'), { bad: true });
      verified = true;
    }
  } catch (err) { if (err.bad) throw err; }
  return store(dir, file, { version, target: { ...target, line: Number(version.slice(1).split('.')[0]) }, sha256, source: file, verified });
}

module.exports = {
  MIRRORS, UNOFFICIAL, LINE, LEGACY_LINE, MIN_NODE,
  cmpVer, normArch, targetFor, archiveName, baseFor, resolveVersion, parseShasums,
  latest, download, extractNode, cached, prepare, importArchive,
};
