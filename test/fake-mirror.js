'use strict';
// A fake Node.js download mirror (index.json, SHASUMS256.txt, archives) plus small tar.gz / zip
// writers, for the runtime tests. Nothing here touches the network.
const crypto = require('crypto');
const http = require('http');
const zlib = require('zlib');

// ---- tar ----
function tarHeader(name, size, type = '0') {
  const hd = Buffer.alloc(512);
  hd.write(name.slice(0, 100), 0);
  hd.write('0000755\0', 100);
  hd.write('0000000\0', 108);
  hd.write('0000000\0', 116);
  hd.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  hd.write('00000000000\0', 136);
  hd.write('        ', 148);
  hd.write(type, 156);
  hd.write('ustar\0', 257);
  hd.write('00', 263);
  let sum = 0;
  for (const b of hd) sum += b;
  hd.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return hd;
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
function tarEntry(name, data, type = '0') { return Buffer.concat([tarHeader(name, data.length, type), data, pad(data.length)]); }
function paxRecord(k, v) {
  let len = k.length + v.length + 3;
  let s = `${len} ${k}=${v}\n`;
  while (Buffer.byteLength(s) !== len) { len = Buffer.byteLength(s); s = `${len} ${k}=${v}\n`; }
  return s;
}
// entries: [{ name, data, pax, gnu, dir }]
function makeTarGz(entries) {
  const parts = [];
  for (const e of entries) {
    if (e.dir) { parts.push(tarEntry(e.name, Buffer.alloc(0), '5')); continue; }
    if (e.pax) parts.push(tarEntry('PaxHeaders/x', Buffer.from(paxRecord('path', e.name)), 'x'));
    if (e.gnu) parts.push(tarEntry('././@LongLink', Buffer.from(`${e.name}\0`), 'L'));
    parts.push(tarEntry(e.pax || e.gnu ? 'truncated-name' : e.name, e.data));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 1 });
}

// ---- zip ----
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function makeZip(entries, { deflate = true } = {}) {
  const locals = []; const central = []; let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const comp = deflate ? zlib.deflateRawSync(e.data, { level: 1 }) : e.data;
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(off, 42);
    central.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// An archive laid out like the official ones, with `binary` as the node executable.
function makeNodeArchive(version, key, ext, binary) {
  const dir = `node-${version}-${key}`;
  if (ext === 'zip') {
    return makeZip([
      { name: `${dir}/README.md`, data: Buffer.from('# fake node\n') },
      { name: `${dir}/node.exe`, data: binary },
    ], { deflate: binary.length < 20 * 1024 * 1024 });
  }
  return makeTarGz([
    { name: `${dir}/`, dir: true },
    { name: `${dir}/CHANGELOG.md`, data: Buffer.from('changes\n'.repeat(100)) },
    { name: `${dir}/bin/node`, data: binary, pax: true },
    { name: `${dir}/lib/node_modules/npm/a-very-long-path-name-that-needs-a-gnu-long-link-header-to-be-stored-${'x'.repeat(80)}.js`, data: Buffer.from('x'), gnu: true },
  ]);
}

// Serves one version (plus decoys in index.json). Options: corrupt (wrong checksum), failIndex.
function startFakeMirror({ version = 'v22.99.1', key, ext, binary, corrupt = false } = {}) {
  const name = `node-${version}-${key}.${ext}`;
  const archive = makeNodeArchive(version, key, ext, binary);
  const sha = crypto.createHash('sha256').update(corrupt ? Buffer.from('nope') : archive).digest('hex');
  const indexKey = key.startsWith('win-') ? `${key}-zip` : key.startsWith('darwin-') ? `osx-${key.slice(7)}-tar` : key;
  const index = [
    { version: 'v23.0.0', files: [indexKey] },
    { version, files: ['headers', indexKey, 'src'] },
    { version: 'v22.1.0', files: [indexKey] },
    { version: 'v22.200.0', files: ['headers'] }, // newer, but no build for this platform
  ];
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/index.json') { res.setHeader('content-type', 'application/json'); res.end(`[\n${index.map((e) => JSON.stringify(e)).join(',\n')}\n]\n`); return; }
    if (req.url === `/${version}/SHASUMS256.txt`) { res.end(`${'0'.repeat(64)}  node-${version}-other.tar.gz\n${sha}  ${name}\n`); return; }
    if (req.url === `/${version}/${name}`) { res.setHeader('content-length', archive.length); res.end(req.method === 'HEAD' ? undefined : archive); return; }
    res.statusCode = 404; res.end('not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ base: `http://127.0.0.1:${server.address().port}`, version, name, archive, sha, hits, close: () => server.close() });
  }));
}

module.exports = { makeTarGz, makeZip, makeNodeArchive, startFakeMirror, crc32 };
