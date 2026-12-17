'use strict';
// Node.js runtime handling for remote machines: platform mapping, version resolution, archive
// extraction (tar.gz with pax / GNU long names, zip), download + checksum + cache, imported files,
// and the Windows launcher / PowerShell command sizes. Uses a local fake mirror only.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const rt = require('../src/shared/noderuntime');
const remote = require('../src/core/remote');
const { makeNodeArchive, startFakeMirror } = require('./fake-mirror');

let passed = 0; let failed = 0;
let finished = false;
// a promise that never settles would otherwise end the run quietly with exit code 0
process.on('exit', (code) => { if (!finished && code === 0) { console.log('runtime-test: stopped before the end'); process.exitCode = 1; } });
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const rejects = async (p, re) => { try { await p; return 'no error'; } catch (e) { return re.test(e.message) ? true : e.message; } };

async function main() {
  const tmp = require('./tmp').mkTmp('rtt');
  const bin = Buffer.concat([Buffer.from('FAKE-NODE-BINARY'), crypto.randomBytes(1536 * 1024)]);

  console.log('platforms');
  const t = (o) => rt.targetFor(o);
  let x = t({ os: 'Linux', arch: 'x86_64', libc: { kind: 'glibc', version: '2.35' } });
  ok(x.key === 'linux-x64' && x.line === 22 && x.ext === 'tar.gz' && x.member === 'bin/node', 'Linux x86_64 glibc 2.35 -> linux-x64, 22.x', JSON.stringify(x));
  x = t({ os: 'Linux', arch: 'x86_64', libc: { kind: 'glibc', version: '2.17' } });
  ok(x.key === 'linux-x64' && x.line === 16 && /2\.17/.test(x.note), 'old glibc -> 16.x', JSON.stringify(x));
  x = t({ os: 'Linux', arch: 'aarch64', libc: { kind: 'musl' } });
  ok(x.key === 'linux-arm64-musl' && x.base === rt.UNOFFICIAL, 'musl -> unofficial builds');
  ok(t({ os: 'Linux', arch: 'armv7l' }).key === 'linux-armv7l', 'armv7l');
  x = t({ os: 'Darwin', arch: 'arm64' });
  ok(x.key === 'darwin-arm64' && x.indexKey === 'osx-arm64-tar', 'macOS arm64');
  x = t({ os: 'Windows', arch: 'AMD64' });
  ok(x.key === 'win-x64' && x.ext === 'zip' && x.member === 'node.exe' && x.indexKey === 'win-x64-zip', 'Windows AMD64 -> win-x64.zip');
  ok(t({ os: 'Windows', arch: 'ARM64' }).key === 'win-arm64', 'Windows ARM64');
  ok(!!t({ os: 'Windows', arch: 'x86' }).error && !!t({ os: 'FreeBSD', arch: 'amd64' }).error && !!t({ os: 'Linux', arch: 'i686' }).error, 'no build: 32-bit Windows, FreeBSD, i686');

  console.log('versions and checksums');
  const idx = [{ version: 'v23.1.0', files: ['linux-x64'] }, { version: 'v22.9.0', files: ['linux-x64'] }, { version: 'v22.10.1', files: ['linux-x64'] }, { version: 'v22.11.0', files: ['win-x64-zip'] }];
  ok(rt.resolveVersion(idx, t({ os: 'Linux', arch: 'x86_64' })) === 'v22.10.1', 'picks the newest 22.x that has the build');
  ok(rt.parseShasums(`${'a'.repeat(64)}  node-v1-x.tar.gz\n${'B'.repeat(64)}  node-v1-y.zip\n`, 'node-v1-y.zip') === 'b'.repeat(64), 'parses SHASUMS256.txt');

  console.log('extraction');
  for (const [key, ext] of [['linux-x64', 'tar.gz'], ['win-x64', 'zip']]) {
    const target = { ...t(key === 'win-x64' ? { os: 'Windows', arch: 'x64' } : { os: 'Linux', arch: 'x64' }) };
    const a = path.join(tmp, `a.${ext}`);
    fs.writeFileSync(a, makeNodeArchive('v22.5.0', key, ext, bin));
    const out = path.join(tmp, `${key}.gz`);
    const raw = await rt.extractNode(a, 'v22.5.0', target, out);
    ok(raw === bin.length && zlib.gunzipSync(fs.readFileSync(out)).equals(bin), `${ext}: node binary extracted intact`);
    const small = path.join(tmp, `s.${ext}`);
    fs.writeFileSync(small, makeNodeArchive('v22.5.0', key, ext, Buffer.from('tiny')));
    ok((await rejects(rt.extractNode(small, 'v22.5.0', target, path.join(tmp, 's.gz')), /过小/)) === true, `${ext}: refuses a too-small binary`);
    ok((await rejects(rt.extractNode(a, 'v22.6.0', target, path.join(tmp, 'm.gz')), /中无/)) === true, `${ext}: missing member reported`);
  }
  const stored = path.join(tmp, 'stored.zip');
  fs.writeFileSync(stored, require('./fake-mirror').makeZip([{ name: 'node-v22.5.0-win-x64/node.exe', data: bin }], { deflate: false }));
  ok((await rt.extractNode(stored, 'v22.5.0', t({ os: 'Windows', arch: 'x64' }), path.join(tmp, 'st.gz'))) === bin.length, 'zip: stored (uncompressed) entry');

  console.log('download, verify, cache');
  const lin = t({ os: 'Linux', arch: 'x86_64' });
  const mirror = await startFakeMirror({ key: lin.key, ext: lin.ext, binary: bin });
  process.env.SSHDECK_MIRROR_BASE = mirror.base;
  const cache = path.join(tmp, 'cache');
  const prog = [];
  const r1 = await rt.prepare(lin, { dir: cache, onProgress: (d, total) => prog.push([d, total]) });
  ok(r1.version === mirror.version && !r1.cached && r1.verified && r1.sha256 === mirror.sha, 'downloads the newest matching version and verifies it', JSON.stringify(r1));
  ok(zlib.gunzipSync(fs.readFileSync(r1.file)).equals(bin) && r1.rawSize === bin.length, 'cache holds the gzip-compressed binary');
  ok(prog.some(([d, total]) => total === mirror.archive.length && d === total) && prog.some(([d]) => d === -1), 'reports download progress then extraction');
  ok(fs.readdirSync(cache).every((n) => !/^download-/.test(n)), 'temporary archive removed');
  const hits = mirror.hits.length;
  const r2 = await rt.prepare(lin, { dir: cache });
  ok(r2.cached && r2.file === r1.file && mirror.hits.length === hits + 2, 'second time: same version -> cache, archive not fetched again');
  mirror.close();
  const r3 = await rt.prepare(lin, { dir: cache });
  ok(r3.cached && r3.offline, 'mirror unreachable but cached -> uses the cache');
  ok((await rejects(rt.prepare(t({ os: 'Darwin', arch: 'arm64' }), { dir: cache }), /无法连接下载源/)) === true, 'mirror unreachable, nothing cached -> clear error');
  const bad = await startFakeMirror({ key: 'darwin-arm64', ext: 'tar.gz', binary: bin, corrupt: true });
  process.env.SSHDECK_MIRROR_BASE = bad.base;
  ok((await rejects(rt.prepare(t({ os: 'Darwin', arch: 'arm64' }), { dir: cache }), /校验失败/)) === true, 'checksum mismatch rejected');
  ok(!rt.cached(cache, t({ os: 'Darwin', arch: 'arm64' })), 'nothing cached after a failed check');
  bad.close();
  // a 16.x build for old glibc lives next to the 22.x one
  const m16 = await startFakeMirror({ version: 'v16.20.9', key: 'linux-x64', ext: 'tar.gz', binary: bin });
  process.env.SSHDECK_MIRROR_BASE = m16.base;
  const old = t({ os: 'Linux', arch: 'x86_64', libc: { kind: 'glibc', version: '2.17' } });
  const r16 = await rt.prepare(old, { dir: cache });
  ok(r16.version === 'v16.20.9' && rt.cached(cache, lin) && rt.cached(cache, lin).version === mirror.version, 'keeps one build per release line');
  m16.close();
  delete process.env.SSHDECK_MIRROR_BASE;

  console.log('imported archive files');
  const win = t({ os: 'Windows', arch: 'AMD64' });
  const dl = path.join(tmp, 'dl');
  fs.mkdirSync(dl);
  const zipName = 'node-v22.7.0-win-x64.zip';
  const zipBuf = makeNodeArchive('v22.7.0', 'win-x64', 'zip', bin);
  fs.writeFileSync(path.join(dl, zipName), zipBuf);
  let imp = await rt.importArchive(path.join(dl, zipName), win, { dir: cache });
  ok(imp.version === 'v22.7.0' && !imp.verified && zlib.gunzipSync(fs.readFileSync(imp.file)).equals(bin), 'imports a zip without SHASUMS (not verified)');
  fs.writeFileSync(path.join(dl, 'SHASUMS256.txt'), `${crypto.createHash('sha256').update(zipBuf).digest('hex')}  ${zipName}\n`);
  imp = await rt.importArchive(path.join(dl, zipName), win, { dir: cache });
  ok(imp.verified, 'verified against SHASUMS256.txt next to it');
  fs.writeFileSync(path.join(dl, 'SHASUMS256.txt'), `${'c'.repeat(64)}  ${zipName}\n`);
  ok((await rejects(rt.importArchive(path.join(dl, zipName), win, { dir: cache }), /不一致/)) === true, 'mismatching SHASUMS rejected');
  ok((await rejects(rt.importArchive(path.join(dl, zipName), lin, { dir: cache }), /需要 linux-x64/)) === true, 'wrong platform rejected');
  ok((await rejects(rt.importArchive(path.join(dl, 'node-v22.7.0-linux-x64.tar.xz'), lin, { dir: cache }), /tar\.gz/)) === true, '.tar.xz rejected with advice');
  ok((await rejects(rt.importArchive(path.join(dl, 'node-v14.0.0-linux-x64.tar.gz'), lin, { dir: cache }), /版本过低/)) === true, 'too old rejected');
  ok((await rejects(rt.importArchive(path.join(dl, 'nodejs.zip'), win, { dir: cache }), /文件名/)) === true, 'odd file name rejected');

  console.log('Windows launcher and commands');
  const rc = remote.runCmd('C:\\Users\\张三\\AppData\\Local\\nodejs\\node.exe', false, 'C:\\Users\\张三');
  ok(/set "NODE=%USERPROFILE%\\AppData\\Local\\nodejs\\node\.exe"/.test(rc) && !/[^\x00-\x7f]/.test(rc) && !/chcp/.test(rc), 'node under the profile is written via %USERPROFILE% (ASCII file)', rc);
  ok(/set "NODE=%~dp0runtime\\node\.exe"/.test(remote.runCmd('', true, 'C:\\Users\\x')), 'bundled node is relative to the launcher');
  ok(/^chcp 65001/m.test(remote.runCmd('D:\\工具\\node.exe', false, 'C:\\Users\\x')) && /50%%/.test(remote.runCmd('D:\\50%\\node.exe', false, 'C:\\Users\\x')), 'other non-ASCII paths switch to UTF-8; % escaped');
  ok(remote.bridgeCommand({ platform: 'windows', home: 'C:\\Users\\John Smith' }) === 'cmd /d /c "C:\\Users\\John Smith\\.ssh-deck\\run.cmd" bridge', 'bridge command quotes a home with spaces');
  ok(remote.psCommand(remote.PROBE_PS).length < 7800, 'probe fits on one Windows command line', String(remote.psCommand(remote.PROBE_PS).length));
  ok(remote.decodeText(Buffer.from([0xb2, 0xbb, 0xca, 0xc7])) === '不是' && remote.decodeText(Buffer.from('中文')) === '中文', 'decodes GBK error text from Windows tools');

  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
