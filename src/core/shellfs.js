'use strict';
// File operations through SSH commands, for servers that run commands but offer no SFTP (sftp-server
// missing or disabled). Same interface as the SFTP backend in sftp.js:
//   home() list(dir) stat(p) mkdir(p) mkdirp(p) rename(a, b) remove(p) readText(p, max)
//   get(remote, localFile, onBytes) put(localFile, remote, onBytes)
// Errors come out ready to show ("新建 /x：已存在"). Paths are what the file page shows: POSIX paths,
// or /C:/Users/x on Windows (as Windows' own sftp-server shows them, with / listing the drives).
// POSIX hosts use sh, stat, find, cat, mkdir, mv, rm. Windows hosts use PowerShell; file contents go
// through a loopback port + SSH port forward there (see rexec.winTcp).
const fs = require('fs');
const { PassThrough } = require('stream');
const { shq, errLine, shScript, psScript, execStream } = require('./rexec');
const { fail, intoFile, upload, collector, archiveKind, timedOut, tarName } = require('./shellfs-common');
const { winFs, win, fromWin } = require('./shellfs-windows');
const { destinationExists, rparent } = require('./sftp-support');
const { stageName, stagedPosix } = require('./sftp-publish');
const { posix } = require('node:path');

const kindOf = (mode) => { const t = mode & 0o170000; return t === 0o040000 ? 'd' : t === 0o120000 ? 'l' : 'f'; };
const trimSlash = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

// Once per connection; calls made while it runs wait for the same answer (a failure is retried later).
function detect(c) {
  if (!c._shellKind) c._shellKind = detectNow(c).catch((err) => { c._shellKind = null; throw err; });
  return c._shellKind;
}

async function detectNow(c) {
  let kind = null;
  if (/windows/i.test(c.client._remoteVer || '')) kind = 'windows';
  else {
    const r = await c.exec(shScript('echo SDPOSIX'), { timeoutMs: 20000 });
    if (/SDPOSIX/.test(r.stdout)) kind = 'posix';
    else if (/SDWIN/.test((await c.exec(psScript("'SDWIN'"), { timeoutMs: 30000 })).stdout)) kind = 'windows';
  }
  if (!kind) throw new Error('无法识别远程主机的系统，无法经命令通道操作文件');
  return kind;
}

// opts.sudo: { pw } — every operation as root through sudo (POSIX hosts only).
async function shellFs(c, opts = {}) {
  const kind = await detect(c);
  if (opts.sudo && kind === 'windows') throw new Error('Windows 主机不支持以 root 身份管理文件');
  return kind === 'windows' ? winFs(c) : posixFs(c, opts.sudo || null);
}

// ---- Linux / macOS / BSD ----

const SH_FUNCS = `ex() { [ -e "$1" ] || [ -L "$1" ]; }
size() { stat -L -c %s "$1" 2>/dev/null || stat -L -f %z "$1"; }
`;

// A script run as root through sudo: the script travels base64-encoded in the arguments, so the
// command's stdin stays free for the password (first line, read by sudo -S) and file contents.
// -k: sudo asks for the password even when it has cached credentials (a ticket from an earlier
// sudo on this connection), so it always reads that first line; otherwise the line would end up in
// the file or archive being written.
function sudoCmd(script) {
  return `sh -c 'exec sudo -k -S -p "" sh -c "$(printf %s "$1" | base64 -d)"' sh ${Buffer.from(script).toString('base64')}`;
}

// sudo: { pw } runs every operation as root (pw: the password sudo asks for, null when it asks for
// none).
function posixFs(c, sudo = null) {
  const wrap = (script) => (sudo ? sudoCmd(script) : shScript(script));
  // for commands that read data from stdin: the script travels in the arguments instead
  const argCmd = (script) => (sudo ? sudoCmd(script) : `sh -c 'exec sh -c "$(printf %s "$1" | base64 -d)"' sh ${Buffer.from(script).toString('base64')}`);
  // the password line goes first on the command's stdin, then any data
  const pwIn = (input = null) => {
    if (!sudo || !sudo.pw) return input;
    const head = Buffer.from(`${sudo.pw}\n`);
    if (!input) return head;
    const pt = new PassThrough();
    pt.write(head);
    input.on('error', (e) => pt.destroy(e));
    input.pipe(pt);
    return pt;
  };
  // Write stdin into a file (appended from `start`, whose size must then be `start`). Without sudo
  // a single-quoted one-liner (any login shell passes it to sh unchanged) with the path in base64.
  const putCmd = (remote, start) => {
    const b64 = Buffer.from(remote).toString('base64');
    const body = `f=$(printf %s ${b64} | base64 -d) || exit 3; `
      + (start
        ? `n=$({ stat -c %s "$f" || stat -f %z "$f"; } 2>/dev/null); [ "$n" = "${start}" ] || { echo "ERR 续传位置不符（服务器上为 $n 字节）" >&2; exit 4; }; cat >> "$f" || exit 3; `
        : '{ : > "$f"; } 2>/dev/null || { echo "ERR 无法写入（权限不足或文件夹不存在）" >&2; exit 3; }; cat > "$f" || exit 3; ')
      + 'echo "SIZE $(wc -c < "$f")"';
    return sudo ? sudoCmd(body) : `sh -c ${shq(body)}`;
  };
  const run = async (what, script, timeoutMs = 60000) => {
    const r = await c.exec(wrap(SH_FUNCS + script), { timeoutMs, maxBytes: 64 * 1024 * 1024, input: pwIn() });
    if (r.timedOut) throw timedOut(what);
    if (r.code !== 0) throw fail(what, r);
    return r;
  };
  return {
    sudo: !!sudo,
    via: 'exec',
    async home() {
      const r = await run('读取主目录', 'cd && echo "PWD $(pwd -P)"');
      return (r.stdout.match(/^PWD (.*)$/m) || [])[1] || '/';
    },
    async list(dir) {
      // stat over find -exec +: one process per batch; GNU/busybox stat first, then BSD/macOS stat.
      const r = await run(dir || '主目录', `d=${shq(dir || '')}
[ -n "$d" ] || d=$HOME
ex "$d" || { echo "ERR 不存在" >&2; exit 2; }
[ -d "$d" ] || { echo "ERR 不是文件夹" >&2; exit 2; }
cd "$d" 2>/dev/null && [ -r . ] || { echo "ERR 权限不足" >&2; exit 3; }
echo "PWD $(pwd -P)"
if stat -c %f . >/dev/null 2>&1; then
  find . ! -name . -prune -exec stat -c 'E%f/%s/%Y/%n' {} + 2>/dev/null
  find . ! -name . -prune -type l -exec stat -L -c 'L%f/%n' {} + 2>/dev/null
else
  find . ! -name . -prune -exec stat -f 'E%Xp/%z/%m/%N' {} + 2>/dev/null
  find . ! -name . -prune -type l -exec stat -L -f 'L%Xp/%N' {} + 2>/dev/null
fi
true`);
      const entries = new Map(); const links = new Map(); let real = null;
      for (const l of r.stdout.split('\n')) {
        let m;
        if (real === null && l.startsWith('PWD ')) real = l.slice(4);
        else if ((m = l.match(/^E([0-9a-fA-F]+)\/(\d+)\/(\d+)\/\.\/(.+)$/))) {
          const mode = parseInt(m[1], 16);
          entries.set(m[4], { name: m[4], type: kindOf(mode), size: +m[2], mtime: +m[3], mode: mode & 0o7777 });
        } else if ((m = l.match(/^L([0-9a-fA-F]+)\/\.\/(.+)$/))) links.set(m[2], kindOf(parseInt(m[1], 16)));
      }
      // BSD stat -L reports a broken link as the link itself
      for (const e of entries.values()) if (e.type === 'l') { const t = links.get(e.name); e.target = t && t !== 'l' ? t : null; }
      return { path: real || dir, entries: [...entries.values()] };
    },
    async stat(p) {
      const r = await run(p, `p=${shq(p)}
ex "$p" || { echo "ERR 不存在" >&2; exit 2; }
[ -e "$p" ] || { echo "ERR 链接目标不存在" >&2; exit 2; }
if [ -d "$p" ]; then echo "T d 0"; else echo "T f $(size "$p")"; fi`);
      const m = r.stdout.match(/T ([df]) (\d+)/);
      if (!m) throw fail(p, r);
      return { type: m[1], size: +m[2] };
    },
    async mkdir(p) {
      await run(`新建 ${p}`, `p=${shq(trimSlash(p))}
ex "$p" && { echo "ERR 已存在" >&2; exit 2; }
mkdir "$p" 2>/dev/null || { if [ -d "$(dirname "$p")" ]; then echo "ERR 权限不足" >&2; else echo "ERR 上级文件夹不存在" >&2; fi; exit 3; }`);
    },
    async mkdirp(p) {
      await run(`新建 ${p}`, `mkdir -p ${shq(p)} 2>/dev/null || { echo "ERR 无法创建（权限不足）" >&2; exit 3; }`);
    },
    async rename(a, b) {
      await run(`重命名 ${a}`, `a=${shq(trimSlash(a))}; b=${shq(trimSlash(b))}
ex "$a" || { echo "ERR 不存在" >&2; exit 2; }
ex "$b" && { echo "ERR 目标已存在" >&2; exit 2; }
mv "$a" "$b" 2>/dev/null || { echo "ERR 权限不足" >&2; exit 3; }`);
    },
    async remove(p) {
      const t = trimSlash(p);
      if (!t || t === '/' || t === '.' || t === '..') throw new Error(`删除 ${p}：拒绝删除该路径`);
      await run(`删除 ${p}`, `p=${shq(t)}
ex "$p" || { echo "ERR 不存在" >&2; exit 2; }
rm -rf "$p" 2>/dev/null
ex "$p" && { echo "ERR 部分内容无法删除（权限不足）" >&2; exit 3; }
true`, 600000);
    },
    async readText(f, max) {
      const r = await run(f, `f=${shq(f)}
ex "$f" || { echo "ERR 不存在" >&2; exit 2; }
[ -f "$f" ] || { echo "ERR 不是文件" >&2; exit 2; }
[ -r "$f" ] || { echo "ERR 权限不足" >&2; exit 3; }
n=$(size "$f"); echo "SIZE $n"
[ "$n" -le ${max} ] || exit 0
echo DATA
cat "$f"`);
      const n = Number((r.stdout.match(/^SIZE (\d+)/m) || [])[1]);
      if (n > max) throw new Error(`文件过大（${n} 字节），仅可预览 ${max} 字节以内的文件`);
      const i = r.stdout.indexOf('DATA\n');
      return i >= 0 ? r.stdout.slice(i + 5) : '';
    },
    // Download from byte `start` on (a resumed transfer cuts the local file back to `start`).
    async get(remote, local, onBytes, start = 0) {
      const { r } = await intoFile(local, onBytes, (output) => this.copyOut(remote, output, { start, raw: true }), start);
      if (r.code !== 0) throw fail(`下载 ${remote}`, r);
    },
    // Upload from byte `start` on: the remote file must then be exactly `start` bytes long.
    async put(local, remote, onBytes, start = 0) {
      const size = fs.statSync(local).size;
      const r = await execStream(c, putCmd(remote, start), { input: pwIn(upload(local, onBytes, start)) });
      const got = Number((r.stdout.match(/SIZE\s+(\d+)/) || [])[1]);
      if (r.code !== 0 || got !== size) throw new Error(`上传到 ${remote}：${got >= 0 && r.code === 0 ? `仅写入 ${got}/${size} 字节` : (errLine(r) || `退出码 ${r.code}`)}`);
    },
    // A remote file (from byte `start`) into a writable stream.
    async copyOut(remote, output, { start = 0, raw = false } = {}) {
      const r = await execStream(c, wrap(`f=${shq(remote)}
[ -f "$f" ] && [ -r "$f" ] || { echo "ERR 无法读取（不存在或权限不足）" >&2; exit 2; }
${start ? `exec tail -c +${start + 1} "$f"` : 'exec cat "$f"'}`), { output, input: pwIn() });
      if (raw) return r;
      if (r.code !== 0) throw fail(`读取 ${remote}`, r);
      return r;
    },
    // A readable stream into a remote file (appended from byte `start`); resolves with its size.
    async copyIn(input, remote, { start = 0, noClobber = false, size = 0 } = {}) {
      let command = putCmd(remote, start);
      if (noClobber) {
        const write = `cat > "$out" && n=$(wc -c < "$out") && [ "$n" -eq ${size} ] && echo "SIZE $n"`;
        command = argCmd(stagedPosix(rparent(remote), posix.basename(remote), stageName('upload'), write));
      }
      const r = await execStream(c, command, { input: pwIn(input) });
      if (noClobber && r.stdout.split(/\r?\n/).includes('SSHDECK_EXISTS')) throw destinationExists();
      if (r.code !== 0) throw fail(`写入 ${remote}`, r);
      return Number((r.stdout.match(/SIZE\s+(\d+)/) || [])[1]);
    },
    // Size of a file, -1 when there is none.
    async size(p) {
      const r = await run(p, `p=${shq(p)}; if [ -f "$p" ]; then echo "S $(size "$p")"; else echo "S -1"; fi`);
      return Number((r.stdout.match(/^S (-?\d+)/m) || [])[1]);
    },
    // Modification time, in seconds since 1970 (as transfers and folder sync compare it).
    async setMtime(p, mtime) {
      const t = new Date(mtime * 1000).toISOString().replace(/[-T:]/g, '').replace(/^(\d{12})(\d{2}).*$/, '$1.$2');
      await run(`设置修改时间 ${p}`, `TZ=UTC0 touch -m -t ${t} ${shq(p)} 2>/dev/null || { echo "ERR 权限不足" >&2; exit 3; }`);
    },
    async chmod(p, mode, recursive) {
      await run(`修改权限 ${p}`, `chmod ${recursive ? '-R ' : ''}${(mode & 0o7777).toString(8).padStart(4, '0')} ${shq(p)} 2>/dev/null || { echo "ERR 权限不足，或部分文件无法修改" >&2; exit 3; }`, 600000);
    },
    async hash(p) {
      const r = await run(`校验 ${p}`, `f=${shq(p)}
[ -f "$f" ] || { echo "ERR 不存在" >&2; exit 2; }
{ sha256sum "$f" 2>/dev/null || shasum -a 256 "$f" 2>/dev/null || openssl dgst -sha256 -r "$f" 2>/dev/null; } | head -n 1`, 3600000);
      const m = r.stdout.match(/\b([0-9a-f]{64})\b/i);
      if (!m) throw new Error(`校验 ${p}：服务器上没有 sha256sum、shasum 或 openssl`);
      return m[1].toLowerCase();
    },
    async readBytes(p, max) {
      const n = await this.size(p);
      if (n < 0) throw new Error(`${p}：不存在或不是文件`);
      if (n > max) throw new Error(`文件过大（${n} 字节），仅可预览 ${max} 字节以内的文件`);
      const out = collector(max + 1);
      await this.copyOut(p, out);
      return out.buffer();
    },
    async renameOver(a, b) {
      await run(`重命名 ${a}`, `mv -f ${shq(a)} ${shq(b)} 2>/dev/null || { echo "ERR 权限不足" >&2; exit 3; }`);
    },
    // Everything below `dir`: [{ rel, type, size, mtime }]; links are not followed and other file
    // systems mounted inside are skipped.
    async walk(dir) {
      const r = await run(dir, `cd ${shq(dir)} 2>/dev/null || { echo "ERR 无法进入" >&2; exit 2; }
if stat -c %f . >/dev/null 2>&1; then find . -xdev ! -name . -exec stat -c 'E%f/%s/%Y/%n' {} + 2>/dev/null
else find . -xdev ! -name . -exec stat -f 'E%Xp/%z/%m/%N' {} + 2>/dev/null; fi
true`, 600000);
      const out = [];
      for (const l of r.stdout.split('\n')) {
        const m = l.match(/^E([0-9a-fA-F]+)\/(\d+)\/(\d+)\/\.\/(.+)$/);
        if (m) out.push({ rel: m[4], type: kindOf(parseInt(m[1], 16)), size: +m[2], mtime: +m[3] });
      }
      return out;
    },
    // Unpack an archive (zip, tar, tar.gz / bz2 / xz) into a folder, created if needed.
    async extract(archive, dest) {
      const kind = archiveKind(archive);
      if (!kind) throw new Error('不支持的压缩格式（支持 zip、tar、tar.gz、tar.bz2、tar.xz）');
      const flag = { tar: '', tgz: 'z', tbz: 'j', txz: 'J' }[kind];
      await run(`解压 ${archive}`, `a=${shq(archive)}; d=${shq(dest)}
[ -f "$a" ] || { echo "ERR 不存在" >&2; exit 2; }
mkdir -p "$d" 2>/dev/null || { echo "ERR 无法创建目标文件夹" >&2; exit 3; }
${kind === 'zip'
    ? `if command -v unzip >/dev/null 2>&1; then unzip -o -q "$a" -d "$d"
elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$a" "$d"
else echo "ERR 服务器上没有 unzip 或 python3" >&2; exit 4; fi`
    : `tar -x${flag}f "$a" -C "$d"`}`, 3600000);
    },
    // Entries of one folder as a gzipped tar, into a writable stream.
    async packOut(dir, names, output) {
      const r = await execStream(c, wrap(`d=${shq(dir)}
cd "$d" 2>/dev/null || { echo "ERR 无法进入 $d" >&2; exit 2; }
exec tar -czf - ${names.map((n) => shq(tarName(n))).join(' ')}`), { output, input: pwIn() });
      if (r.code !== 0) throw fail('打包', r);
    },
    // A gzipped tar from a readable stream, unpacked into `dir` (created if needed).
    async packIn(input, dir) {
      const r = await execStream(c, argCmd(`d=${shq(dir)}; mkdir -p "$d" 2>/dev/null && cd "$d" || { echo "ERR 无法进入目标文件夹" >&2; exit 3; }
exec tar -xzf -`), { input: pwIn(input) });
      if (r.code !== 0) throw fail('解包', r);
    },
    // Disk usage of what is directly inside `dir` (folders summed up), largest first, plus the
    // largest files below it.
    async usage(dir) {
      const r = await run(dir, `d=${shq(trimSlash(dir))}
[ -d "$d" ] || { echo "ERR 不是文件夹" >&2; exit 2; }
cd "$d" 2>/dev/null || { echo "ERR 权限不足" >&2; exit 3; }
for e in .[!.]* ..?* *; do
  [ -e "$e" ] || [ -L "$e" ] || continue
  if [ -d "$e" ] && [ ! -L "$e" ]; then printf 'D\\t%s\\t%s\\n' "$(du -xsk "$e" 2>/dev/null | cut -f1)" "$e"
  else printf 'F\\t%s\\t%s\\n' "$(( ($(size "$e" 2>/dev/null || echo 0) + 1023) / 1024 ))" "$e"; fi
done
echo BIG
if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then find . -xdev -type f -size +10M -printf '%s\\t%P\\n' 2>/dev/null | sort -nr | head -n 30
else find . -xdev -type f -size +20480 -exec stat -f '%z%t%N' {} + 2>/dev/null | sort -nr | head -n 30; fi
true`, 900000);
      const items = []; const big = []; let inBig = false;
      for (const l of r.stdout.split('\n')) {
        if (l === 'BIG') { inBig = true; continue; }
        const f = l.split('\t');
        if (!inBig && f.length >= 3 && (f[0] === 'D' || f[0] === 'F')) items.push({ name: f.slice(2).join('\t'), dir: f[0] === 'D', bytes: (+f[1] || 0) * 1024 });
        else if (inBig && f.length >= 2 && /^\d+$/.test(f[0])) big.push({ path: f.slice(1).join('\t').replace(/^\.\//, ''), bytes: +f[0] });
      }
      items.sort((a, b) => b.bytes - a.bytes);
      return { path: dir, items, big };
    },
    // Items directly inside each sub-folder (links to folders followed): { name: count }. Every
    // sub-folder is listed first ("D name"), so empty ones come out as 0.
    async counts(dir) {
      const r = await run(dir, `cd ${shq(dir)} 2>/dev/null || { echo "ERR 无法进入" >&2; exit 2; }
find -L . -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sed 's|^\\./|D |'
find -L . -mindepth 2 -maxdepth 2 2>/dev/null | cut -d/ -f2 | sort | uniq -c
true`, 120000);
      const out = {};
      for (const l of r.stdout.split('\n')) {
        let m;
        if ((m = l.match(/^D (.+)$/))) { if (!(m[1] in out)) out[m[1]] = 0; } else if ((m = l.match(/^\s*(\d+) (.+)$/))) out[m[2]] = +m[1];
      }
      return out;
    },
    // Total size of a file or folder: { bytes, files, dirs }. The link asked about is followed, links
    // inside are not (as over SFTP); other file systems mounted inside (/proc, network shares) are skipped.
    async du(p) {
      const r = await run(p, `p=${shq(trimSlash(p))}
ex "$p" || { echo "ERR 不存在" >&2; exit 2; }
if stat -c %s . >/dev/null 2>&1; then S='stat -c %s'; else S='stat -f %z'; fi
find -H "$p" -xdev -type f -exec $S {} + 2>/dev/null | awk '{s+=$1; n++} END {printf "S %.0f %d\\n", s, n}'
echo "D $(find -H "$p" -xdev -type d 2>/dev/null | wc -l | tr -d ' ')"`, 600000);
      const s = r.stdout.match(/^S (\d+) (\d+)/m);
      const d = r.stdout.match(/^D (\d+)/m);
      if (!s) throw fail(p, r);
      return { bytes: +s[1], files: +s[2], dirs: Math.max(0, (d ? +d[1] : 1) - 1) };
    },
  };
}

module.exports = { shellFs, detect, win, fromWin, archiveKind, sudoCmd };
