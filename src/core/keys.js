'use strict';
// ~/.ssh key listing, generation (ssh-keygen), installing a public key (ssh-copy-id, also on
// Windows OpenSSH servers) and one-click passwordless login.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { utils } = require('ssh2');
const log = require('./log');
const { expandHome } = require('./pool');
const { relativeKey, portableRoot, mapSshPath } = require('../shared/ssh-locations');
const { shq, psq, errLine, shScript, psScript } = require('./rexec');
const { sshDir, privateHeader, permissions, fixPerm, agentList } = require('./keys-audit');

const { WINDOWS_AUTHORIZED_PATH } = require('./authorized-path');

const SKIP = new Set(['config', 'known_hosts', 'known_hosts.old', 'known_hosts2', 'authorized_keys', 'authorized_keys2', 'environment']);

function fp(blob) {
  return 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

function parsePubLine(line) {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2) return null;
  try {
    const blob = Buffer.from(parts[1], 'base64');
    return { type: parts[0], comment: parts.slice(2).join(' '), fingerprint: fp(blob), line: line.trim() };
  } catch { return null; }
}

function list() {
  const dir = sshDir();
  let names;
  try { names = fs.readdirSync(dir); } catch { return { dir, keys: [] }; }
  const keys = [];
  for (const n of names) {
    if (SKIP.has(n) || n.endsWith('.pub') || n.startsWith('.')) continue;
    const file = path.join(dir, n);
    let stat;
    try {
      if (!(portableRoot() ? fs.lstatSync(file) : fs.statSync(file)).isFile()) continue;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const b = Buffer.alloc(64);
      try {
        stat = fs.fstatSync(fd);
        if (!stat.isFile()) continue;
        fs.readSync(fd, b, 0, b.length, 0);
      } finally { fs.closeSync(fd); }
      if (!privateHeader(b)) continue;
    } catch { continue; }
    const item = { name: n, path: file, encrypted: false, type: '?', comment: '', fingerprint: '', publicKey: '', mtime: stat.mtimeMs, ...permissions(stat) };
    let parsed;
    try { parsed = utils.parseKey(fs.readFileSync(file)); } catch (e) { parsed = e; }
    if (parsed instanceof Error) {
      if (/encrypted|passphrase/i.test(parsed.message)) item.encrypted = true;
      else { item.error = parsed.message; }
    } else if (parsed) {
      const k = Array.isArray(parsed) ? parsed[0] : parsed;
      item.type = k.type;
      item.comment = k.comment || '';
      const blob = k.getPublicSSH();
      item.fingerprint = fp(blob);
      item.publicKey = `${k.type} ${blob.toString('base64')}${k.comment ? ' ' + k.comment : ''}`;
    }
    try {
      const pub = parsePubLine(fs.readFileSync(mapSshPath(file + '.pub'), 'utf8').split(/\r?\n/)[0]);
      if (pub) {
        item.type = pub.type; item.fingerprint = pub.fingerprint; item.publicKey = pub.line;
        if (pub.comment) item.comment = pub.comment;
      }
    } catch {}
    keys.push(item);
  }
  keys.sort((a, b) => a.name.localeCompare(b.name));
  return { dir, keys };
}

function generate({ type = 'ed25519', bits, comment, passphrase, name }) {
  // eslint-disable-next-line no-control-regex
  if (typeof name !== 'string' || !name.trim() || /[\\/\x00-\x1f\x7f-\x9f]/.test(name) || name.startsWith('.') || /\.pub$/i.test(name)) throw new Error('文件名不合法');
  if (process.platform === 'win32' && /[:<>|?*"]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) throw new Error('文件名不合法');
  const dir = sshDir();
  const file = path.join(dir, name);
  if (fs.existsSync(file) || fs.existsSync(file + '.pub')) throw new Error(`${file} 已存在`);
  const opts = { comment: comment || `${os.userInfo().username}@${os.hostname()}` };
  if (type === 'rsa') opts.bits = bits || 4096;
  if (type === 'ecdsa') opts.bits = bits || 256;
  if (passphrase) { opts.passphrase = passphrase; opts.cipher = 'aes256-ctr'; }
  let kp;
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = utils.generateKeyPairSync(type, opts);
    // ssh2 can produce an OpenSSH key that its parser rejects.
    try {
      const parsed = utils.parseKey(candidate.private, passphrase || undefined);
      if (!(parsed instanceof Error) && !Array.isArray(parsed) && parsed.isPrivateKey()) {
        kp = candidate;
        break;
      }
    } catch { /* Try a fresh candidate. */ }
  }
  if (!kp) throw new Error('未能生成可解析的私钥，请重试');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = [];
  function write(target, text, mode) {
    const fd = fs.openSync(target, 'wx', mode);
    try {
      created.push({ target, stat: fs.fstatSync(fd) });
      fs.writeFileSync(fd, text);
    } finally { fs.closeSync(fd); }
  }
  try {
    write(file, kp.private, 0o600);
    write(file + '.pub', kp.public + '\n', 0o644);
  } catch (err) {
    for (const { target, stat } of created) {
      try {
        const current = fs.lstatSync(target);
        if (current.dev === stat.dev && current.ino === stat.ino) fs.unlinkSync(target);
      } catch {}
    }
    if (err.code === 'EEXIST') throw new Error('同名密钥文件已存在');
    throw err;
  }
  return { path: file, publicKey: kp.public.trim() };
}

// ---- installing a public key on a server ----
const pubLineOf = (publicKey) => {
  const line = String(publicKey || '').trim().split(/\r?\n/)[0].trim();
  if (!/^(ssh-|ecdsa-|sk-)\S+ [A-Za-z0-9+/=]+( .*)?$/.test(line)) throw new Error('无效的 OpenSSH 公钥');
  return line;
};

// POSIX: ~/.ssh (700) / authorized_keys (600), the key appended on a line of its own unless it
// is there already, SELinux labels restored. A home directory others can write to makes sshd
// (StrictModes) ignore the file: reported, not changed.
const INSTALL_SH = (line) => `umask 077
k=${shq(line)}
d="$HOME/.ssh"; f="$d/authorized_keys"
mkdir -p "$d" && chmod 700 "$d" || { echo "ERR 无法创建 $d"; exit 1; }
[ -f "$f" ] || : > "$f" || { echo "ERR 无法写入 $f"; exit 1; }
chmod 600 "$f" 2>/dev/null
key=\${k%% *}; rest=\${k#* }; blob=\${rest%% *}
command -v awk >/dev/null 2>&1 || { echo "ERR 无法检查已有公钥"; exit 1; }
awk -v key="$key" -v blob="$blob" '
  function matches(text, record, bytes) {
    sub(/^[[:blank:]]+/, "", text)
    split(text, record, /[[:blank:]]+/)
    bytes = record[2]
    sub(/=+$/, "", bytes)
    return record[1] == key && bytes == blob
  }
  BEGIN { sub(/=+$/, "", blob) }
  {
    row = $0
    sub(/\\r$/, "", row)
    sub(/^[[:blank:]]+/, "", row)
    if (row == "" || row ~ /^#/) next
    if (matches(row)) { found = 1; exit }
    quoted = 0
    for (i = 1; i <= length(row); i++) {
      c = substr(row, i, 1)
      if (quoted && c == "\\\\") { i++; continue }
      if (c == "\\"") quoted = !quoted
      else if (!quoted && c ~ /[[:blank:]]/) break
    }
    if (!quoted && matches(substr(row, i + 1))) { found = 1; exit }
  }
  END { exit !found }
' "$f"
rc=$?
if [ "$rc" = 0 ]; then echo SSHDECK_EXISTS
elif [ "$rc" = 1 ]; then
  if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then printf '\\n' >> "$f"; fi
  printf '%s\\n' "$k" >> "$f" && echo SSHDECK_ADDED || { echo "ERR 无法写入 $f"; exit 1; }
else echo "ERR 无法检查已有公钥"; exit 1
fi
command -v restorecon >/dev/null 2>&1 && restorecon -R "$d" >/dev/null 2>&1
[ -n "$(find "$HOME" -maxdepth 0 \\( -perm -g+w -o -perm -o+w \\) 2>/dev/null)" ] && echo SSHDECK_HOME_WRITABLE
echo "SSHDECK_FILE $f"
`;

// Windows OpenSSH: members of Administrators use %ProgramData%\ssh\administrators_authorized_keys
// (the default sshd_config's "Match Group administrators"), which must be owned by Administrators
// and SYSTEM only; everybody else %USERPROFILE%\.ssh\authorized_keys. UTF-8 without BOM.
const INSTALL_PS = (line) => String.raw`$k = ` + psq(line) + String.raw`
` + WINDOWS_AUTHORIZED_PATH + String.raw`
New-Item -ItemType Directory -Force -Path $d | Out-Null
$have = @()
if (Test-Path -LiteralPath $f) { $have = @([IO.File]::ReadAllLines($f) | ForEach-Object { $_.Trim() }) }
$pair = $k.Split(' ')
$alg = [Regex]::Escape($pair[0])
$blob = [Regex]::Escape($pair[1].TrimEnd('='))
$prefix = '(?:[^"\s]|"(?:\\.|[^"\\])*")+'
$pattern = '^(?:' + $prefix + '\s+)?' + $alg + '\s+' + $blob + '={0,2}(?:\s|$)'
$match = $have | Where-Object { -not $_.StartsWith('#') -and [Regex]::IsMatch($_, $pattern) }
if ($match) { [Console]::Out.WriteLine('SSHDECK_EXISTS') } else {
  $pre = ''
  if ((Test-Path -LiteralPath $f) -and (Get-Item -LiteralPath $f).Length -gt 0) {
    $b = [IO.File]::ReadAllBytes($f)
    if ($b[$b.Length - 1] -ne 10) { $pre = [string][char]10 }
  }
  [IO.File]::AppendAllText($f, $pre + $k + [char]10, (New-Object Text.UTF8Encoding $false))
  [Console]::Out.WriteLine('SSHDECK_ADDED')
}
if ($adminFile) { & icacls.exe $f /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null }
[Console]::Out.WriteLine('SSHDECK_FILE ' + $f)
`;

// Runs the installer that fits the server (Windows first when its SSH version says so).
// Returns { added, file, platform, homeWritable }.
async function install(c, line) {
  const tries = /windows/i.test(c.client._remoteVer || '') ? ['windows', 'posix'] : ['posix', 'windows'];
  let last = null;
  for (const t of tries) {
    const r = await c.exec(t === 'windows' ? psScript(INSTALL_PS(line)) : shScript(INSTALL_SH(line)), { timeoutMs: 45000 });
    const out = r.stdout || '';
    if (/SSHDECK_(ADDED|EXISTS)/.test(out)) {
      const file = (out.match(/SSHDECK_FILE ([^\r\n]+)/) || [])[1];
      return { added: /SSHDECK_ADDED/.test(out), file: file ? file.trim() : null, platform: t, homeWritable: /SSHDECK_HOME_WRITABLE/.test(out) };
    }
    last = r;
    if (/(^|\n)\s*ERR(64)? /.test(`${r.stdout}\n${r.stderr}`)) break; // it ran there and failed
  }
  throw new Error(`安装公钥失败：${errLine(last) || `退出码 ${last.code}`}`);
}

// Append a public key to the server's authorized keys unless it is already there.
async function copyId(engine, hostId, publicKey, check) {
  const line = pubLineOf(publicKey);
  const c = await engine.pool.acquire(hostId, { interactive: true });
  try {
    await check?.(c);
    return await install(c, line);
  } finally { c.unref(); }
}

function configuredHosts(engine, ids) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('请选择至少一台主机');
  const hosts = [];
  for (const id of new Set(ids)) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('主机标识无效');
    const host = engine.host(id);
    if (!host) throw new Error('所选主机不存在，请刷新后重试');
    hosts.push(host);
  }
  return hosts;
}

async function batchCopyId(engine, { hostIds, publicKey } = {}) {
  const hosts = configuredHosts(engine, hostIds);
  const line = pubLineOf(publicKey);
  if (utils.parseKey(line) instanceof Error) throw new Error('无效的 OpenSSH 公钥');
  const groups = new Map();
  for (const [i, host] of hosts.entries()) {
    const address = JSON.stringify([host.host.toLowerCase(), host.port || 22, host.jumpHostId || '']);
    if (!groups.has(address)) groups.set(address, []);
    groups.get(address).push({ i, host });
  }
  const pending = groups.values();
  const results = new Array(hosts.length);
  async function worker() {
    for (const group of pending) {
      // Windows administrators can share an authorized_keys file across accounts.
      for (const { i, host } of group) {
        try {
          const installed = await copyId(engine, host.id, line);
          results[i] = { hostId: host.id, status: installed.added ? 'added' : 'exists' };
        } catch {
          results[i] = { hostId: host.id, status: 'error', error: '安装失败，请检查连接和公钥写入权限' };
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, groups.size) }, worker));
  return { results };
}

// A private key of this machine and its public line. A key with a passphrase is usable only
// when `passphrase` (the host's saved one) opens it.
function readKey(file, passphrase) {
  let data;
  try { data = fs.readFileSync(file); } catch (e) { throw new Error(`读取私钥失败：${file}（${e.code || e.message}）`); }
  let k = utils.parseKey(data);
  let used;
  if (k instanceof Error && /encrypted|passphrase/i.test(k.message)) {
    const k2 = passphrase ? utils.parseKey(data, passphrase) : k;
    if (k2 instanceof Error) throw new Error('这个私钥有口令。请选择没有口令的私钥，或先在主机设置中保存它的口令');
    k = k2; used = passphrase;
  }
  if (k instanceof Error) throw new Error(`无法解析私钥：${k.message}`);
  const key = Array.isArray(k) ? k[0] : k;
  if (typeof key.isPrivateKey === 'function' && !key.isPrivateKey()) throw new Error('这是公钥，请选择私钥文件');
  let comment = key.comment || '';
  try { const pub = parsePubLine(fs.readFileSync(mapSshPath(file + '.pub'), 'utf8').split(/\r?\n/)[0]); if (pub && pub.comment) comment = pub.comment; } catch {}
  return { publicKey: `${key.type} ${key.getPublicSSH().toString('base64')}${comment ? ` ${comment}` : ''}`, passphrase: used };
}

// '~/.ssh/x' for a file in this machine's home, so the host entry reads the same everywhere
function homeRel(file) {
  if (portableRoot()) return relativeKey(file);
  const rel = path.relative(os.homedir(), file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : file;
}

// One-click passwordless login: take the chosen key (or make a new Ed25519 one), install its
// public key with the host's current login, then log in with that key alone. The caller switches
// the host to key authentication only after this succeeded.
async function setup(engine, hostId, { keyPath, generate: gen } = {}) {
  const h = engine.host(hostId);
  if (!h) throw new Error('主机不存在');
  let file; let pub; let passphrase;
  if (gen) {
    const dir = sshDir();
    let name = 'id_ed25519';
    for (let i = 1; fs.existsSync(path.join(dir, name)) || fs.existsSync(path.join(dir, `${name}.pub`)); i++) name = `id_ed25519_sshdeck${i > 1 ? i : ''}`;
    const g = generate({ type: 'ed25519', name });
    file = g.path; pub = g.publicKey;
    log.info(`已生成密钥 ${file}`);
  } else {
    file = expandHome(String(keyPath || '').trim());
    if (!file) throw new Error('请选择私钥');
    ({ publicKey: pub, passphrase } = readKey(file, h.passphrase));
  }
  const line = pubLineOf(pub);
  const c = await engine.pool.acquire(hostId, { interactive: true });
  let inst;
  try { inst = await install(c, line); } finally { c.unref(); }
  try {
    await engine.pool.probe({ ...h, auth: 'key', keyPath: file, passphrase, password: undefined, agentPath: undefined }, { interactive: false });
  } catch (err) {
    const where = inst.platform === 'windows' ? 'sshd_config 中的 PubkeyAuthentication、AuthorizedKeysFile' : `sshd_config 中的 PubkeyAuthentication、AuthorizedKeysFile${inst.homeWritable ? '，以及主目录权限（不能允许组或其他用户写入）' : ''}`;
    throw new Error(`公钥已写入 ${inst.file || 'authorized_keys'}，但用该密钥登录未成功（${err.message}）。主机设置未修改，请检查服务器 ${where}`);
  }
  log.info(`${h.name || h.host}：已配置免密登录（${homeRel(file)}）`);
  return { keyPath: homeRel(file), publicKey: line, generated: !!gen, added: inst.added, file: inst.file, platform: inst.platform };
}

function rotate(engine, params, options) { return require('./keys-rotate').rotate(engine, params, options); }

module.exports = { list, generate, copyId, setup, agentList, fixPerm, batchCopyId, rotate, configuredHosts, INSTALL_SH, INSTALL_PS };
