// @ts-check
'use strict';
// Scripts, deployment payloads, and the remote core's SSH RPC connection.
const { randomUUID } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Transform } = require('stream');
const log = require('./log');
const { Peer } = require('../shared/rpc');
const { shq, psq, errLine, decodeText, PS_TCP_ACCEPT, winTcp } = require('./rexec');
const rt = require('../shared/noderuntime');

// Name of the Windows scheduled task / Run value used for autostart (tests use their own).
const TASK = process.env.SSHDECK_REMOTE_TASK || 'SSH Deck';
const SKIP_DIRS = new Set(['test', 'tests', 'example', 'examples', 'bench', 'benchmark', 'benchmarks', '.github', 'docs', 'coverage']);

const p = (fn) => new Promise((resolve, reject) => fn((err, v) => (err ? reject(err) : resolve(v))));

// ---- running scripts on the other side ----

// A PowerShell script. Works whether the account's default SSH shell is cmd or PowerShell.
const PS_PRELUDE = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
$root = Join-Path $env:USERPROFILE '.ssh-deck'
$task = ${psq(TASK)}
$runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
function Stop-Leftovers {
  $pat = '*' + $root + '\\app\\core\\*'
  $rtd = $root + '\\runtime\\'
  $ps = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { ($_.CommandLine -like $pat) -or ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($rtd, [StringComparison]::OrdinalIgnoreCase)) })
  foreach ($x in $ps) { try { Stop-Process -Id $x.ProcessId -Force -ErrorAction Stop } catch {} }
  if ($ps.Count) { Start-Sleep -Milliseconds 600 }
  return $ps.Count
}
`;
const psBody = (body) => `${PS_PRELUDE}try {\n${body}\n} catch { [Console]::Out.WriteLine('ERR ' + $_.Exception.Message); exit 1 }\n`;
const PS_EXE = 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass';
const psCommand = (body) => `${PS_EXE} -EncodedCommand ${Buffer.from(psBody(body), 'utf16le').toString('base64')}`;

// ---- copying files over ----
// SFTP when the server offers it. Some servers run commands but have no sftp-server (not installed,
// disabled by policy, or SFTP broken by a shell rc file that prints text); then the file goes
// through the command channel's stdin. Remote paths are relative to the home directory.

const safeRel = (rel) => {
  if (!/^[\w./-]+$/.test(rel) || rel.split('/').includes('..')) throw new Error(`路径无效：${rel}`);
  return rel;
};

function sftpXfer(s) {
  return {
    via: 'sftp',
    mkdir: (rel) => p((cb) => s.mkdir(rel, cb)).catch(() => {}),
    put: (local, rel, onStep) => new Promise((resolve, reject) => {
      s.fastPut(local, rel, { step: (done, _chunk, total) => onStep && onStep(done, total) }, (err) => (err ? reject(err) : resolve()));
    }),
    write: (rel, data, mode) => p((cb) => (mode ? s.writeFile(rel, data, { mode }, cb) : s.writeFile(rel, data, cb))),
    unlink: (rel) => p((cb) => s.unlink(rel, cb)),
  };
}

// POSIX: the receiver writes the command's stdin to <file>.part, moves it into place and prints the
// size it got. It is a single-quoted one-liner so that any login shell (sh, bash, zsh, fish, csh)
// passes it to sh unchanged.
const shRecv = (rel, mode) => `sh -c 'umask 077; f="$HOME/${safeRel(rel)}"; mkdir -p "$(dirname "$f")" && cat > "$f.part" && mv -f "$f.part" "$f"${mode ? ` && chmod ${mode.toString(8)} "$f"` : ''} && echo "SIZE $(wc -c < "$f")"'`;

// Windows: when the account's default SSH shell is PowerShell, the command's stdin goes through that
// PowerShell, which stalls on binary or long input. So the receiver listens on a loopback port and the
// file comes through an SSH port forward, after a random token so no other local process can feed it.
const psRecvTcp = (rel, token) => psCommand(`$f = Join-Path $env:USERPROFILE ${psq(safeRel(rel).replace(/\//g, '\\'))}; $want = '${token}'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $f) | Out-Null` + PS_TCP_ACCEPT + String.raw`
try {
  $out = [IO.File]::Create("$f.part")
  try { $s.CopyTo($out) } finally { $out.Close() }
} finally { $c.Close() }
Move-Item -Force -LiteralPath "$f.part" -Destination $f
'SIZE ' + (Get-Item -LiteralPath $f).Length`);

const tcpRecv = (c, rel, input, timeoutMs) => winTcp(c, (token) => psRecvTcp(rel, token), { input, timeoutMs });

function execXfer(c, win) {
  const recv = async (rel, input, size, mode, timeoutMs) => {
    const r = win ? await tcpRecv(c, rel, input, timeoutMs) : await c.exec(shRecv(rel, mode), { input, timeoutMs });
    const got = Number((r.stdout.match(/SIZE\s+(\d+)/) || [])[1]);
    if (got !== size) throw new Error(`传输 ${rel} 失败：${got >= 0 ? `仅收到 ${got}/${size} 字节` : (errLine(r) || `退出码 ${r.code}`)}`);
  };
  return {
    via: 'exec',
    mkdir: async () => {}, // the receiver creates directories
    put: (local, rel, onStep) => {
      const size = fs.statSync(local).size;
      let done = 0;
      // counts what goes out; it buffers until the receiver is ready and piped
      const counter = new Transform({ transform(d, _enc, cb) { done += d.length; if (onStep) onStep(done, size); cb(null, d); } });
      const rs = fs.createReadStream(local, { highWaterMark: 256 * 1024 });
      rs.on('error', (e) => counter.destroy(e));
      rs.pipe(counter);
      return recv(rel, counter, size, 0, 30 * 60000);
    },
    write: (rel, data, mode) => { const b = Buffer.from(data); return recv(rel, b, b.length, mode, 60000); },
    unlink: (rel) => c.exec(win ? psCommand(`Remove-Item -Force -LiteralPath (Join-Path $env:USERPROFILE ${psq(safeRel(rel).replace(/\//g, '\\'))})`)
      : `sh -c 'rm -f "$HOME/${safeRel(rel)}"'`, { timeoutMs: 20000 }),
  };
}

const PROBE_SH = `
uname -s; uname -m; echo "HOME $HOME"
for n in "$(command -v node 2>/dev/null)" /usr/local/bin/node /usr/bin/node /opt/homebrew/bin/node "$HOME"/.local/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node "$HOME"/n/bin/node "$HOME"/.fnm/aliases/default/bin/node "$HOME/.ssh-deck/runtime/node"; do
  if [ -n "$n" ] && [ -x "$n" ]; then v=$("$n" -e 'process.stdout.write(process.versions.node)' 2>/dev/null) && echo "NODE $v $n"; fi
done
if [ "$(uname -s)" = Linux ]; then
  if ls /lib/ld-musl-* /usr/lib/ld-musl-* >/dev/null 2>&1; then echo "LIBC musl"
  else v=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}'); [ -n "$v" ] || v=$(ldd --version 2>&1 | head -n1 | grep -o '[0-9][0-9]*\\.[0-9][0-9]*$'); echo "LIBC glibc $v"; fi
fi
for t in gzip curl wget sha256sum shasum openssl tar; do command -v $t >/dev/null 2>&1 && echo "TOOL $t"; done
[ -f "$HOME/.ssh-deck/app/package.json" ] && echo "INSTALLED $(tr -d '\\n' < "$HOME/.ssh-deck/app/package.json")"
crontab -l 2>/dev/null | grep -q 'ssh-deck/run.sh' && echo "AUTOSTART cron"
command -v crontab >/dev/null 2>&1 && echo HASCRON
[ -f "$HOME/.ssh-deck/run.sh" ] && sh "$HOME/.ssh-deck/run.sh" status 2>/dev/null | sed 's/^/STATUS /'
true
`;

const PROBE_PS = String.raw`
$arch = $env:PROCESSOR_ARCHITECTURE; if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
'Windows'; $arch; "HOME $env:USERPROFILE"
'OSVER ' + [Environment]::OSVersion.Version.ToString()
$cands = @(Get-Command node.exe -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
$cands += @("$env:ProgramFiles\nodejs\node.exe", ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)') + '\nodejs\node.exe'), "$env:LOCALAPPDATA\Programs\nodejs\node.exe", "$env:NVM_SYMLINK\node.exe", "$env:USERPROFILE\scoop\apps\nodejs\current\node.exe", "$env:USERPROFILE\scoop\apps\nodejs-lts\current\node.exe", "$root\runtime\node.exe")
$seen = @{}
foreach ($n in $cands) {
  if (-not $n -or $seen.ContainsKey($n)) { continue }
  $seen[$n] = 1
  if (-not (Test-Path -LiteralPath $n -PathType Leaf)) { continue }
  try { $v = & $n -p process.versions.node; if ($LASTEXITCODE -eq 0 -and $v) { "NODE $v $n" } } catch {}
}
if (Test-Path -LiteralPath "$root\app\package.json") { 'INSTALLED ' + ((Get-Content -Raw -LiteralPath "$root\app\package.json") -replace '\s+', ' ') }
try { if (Get-ScheduledTask -TaskName $task -ErrorAction Stop) { 'AUTOSTART task' } } catch {}
try { if ((Get-ItemProperty -Path $runKey -Name $task -ErrorAction Stop).$task) { 'AUTOSTART run' } } catch {}
'HASCRON'
foreach ($t in 'tar.exe', 'curl.exe') { if (Get-Command $t -ErrorAction SilentlyContinue) { 'TOOL ' + $t.Replace('.exe', '') } }
'TOOL powershell'
if (Test-Path -LiteralPath "$root\run.cmd") { try { $s = & "$root\run.cmd" status; if ($s) { 'STATUS ' + ($s -join '') } } catch {} }
`;

// ---- what gets deployed ----

// Files that make up the remote app: our core + shared code and ssh2 with its dependencies.
function collectFiles() {
  const files = [];
  const add = (abs, rel) => files.push({ rel, abs });
  const walk = (dir, relBase, filter) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const rel = `${relBase}/${ent.name}`;
      if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) walk(abs, rel, filter); } else if (filter(ent.name)) add(abs, rel);
    }
  };
  const js = (n) => n.endsWith('.js') || n.endsWith('.json');
  walk(path.join(__dirname), 'core', js);
  walk(path.join(__dirname, '..', 'shared'), 'shared', js);
  const pkgDir = (name, from) => path.dirname(require.resolve(`${name}/package.json`, { paths: [from] }));
  const ssh2 = pkgDir('ssh2', __dirname);
  const deps = [['ssh2', ssh2], ['asn1', pkgDir('asn1', ssh2)], ['bcrypt-pbkdf', pkgDir('bcrypt-pbkdf', ssh2)]];
  deps.push(['safer-buffer', pkgDir('safer-buffer', deps[1][1])], ['tweetnacl', pkgDir('tweetnacl', deps[2][1])]);
  for (const [name, dir] of deps) walk(dir, `node_modules/${name}`, (n) => (js(n) && !/\.min\.js$/.test(n) && n !== 'install.js') || n === 'LICENSE');
  // node-tar (packed transfers) and its dependencies: their CommonJS builds only
  const tarDir = pkgDir('tar', __dirname);
  const dual = [['tar', tarDir], ['@isaacs/fs-minipass', pkgDir('@isaacs/fs-minipass', tarDir)], ['minipass', pkgDir('minipass', tarDir)],
    ['chownr', pkgDir('chownr', tarDir)], ['minizlib', pkgDir('minizlib', tarDir)]];
  const walkCjs = (dir, relBase) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const rel = `${relBase}/${ent.name}`;
      if (ent.isDirectory()) { if (ent.name !== 'esm' && !SKIP_DIRS.has(ent.name)) walkCjs(abs, rel); } else if (js(ent.name) || ent.name === 'LICENSE' || ent.name === 'LICENSE.md') add(abs, rel);
    }
  };
  for (const [name, dir] of dual) walkCjs(dir, `node_modules/${name}`);
  return files;
}

function makeBundle(build, version) {
  const files = {};
  for (const f of collectFiles()) files[f.rel] = fs.readFileSync(f.abs).toString('base64');
  files['package.json'] = Buffer.from(JSON.stringify({ name: 'ssh-deck-remote', private: true, version, build })).toString('base64');
  return zlib.gzipSync(Buffer.from(JSON.stringify(files)));
}

// Runs on the remote side with its node, from ~/.ssh-deck: unpack the bundle into app.new, then swap it in.
const UNPACK_JS = `
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const root = __dirname;
const files = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(root, 'bundle.json.gz'))));
const next = path.join(root, 'app.new');
fs.rmSync(next, { recursive: true, force: true });
for (const [rel, b64] of Object.entries(files)) {
  const f = path.join(next, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.from(b64, 'base64'));
}
const app = path.join(root, 'app'), old = path.join(root, 'app.old');
fs.rmSync(old, { recursive: true, force: true });
if (fs.existsSync(app)) fs.renameSync(app, old);
fs.renameSync(next, app);
fs.rmSync(old, { recursive: true, force: true });
fs.rmSync(path.join(root, 'bundle.json.gz'), { force: true });
fs.rmSync(path.join(root, 'unpack.js'), { force: true });
fs.mkdirSync(path.join(root, 'data'), { recursive: true, mode: 0o700 });
console.log('UNPACKED ' + Object.keys(files).length);
`;

const runSh = (node, bundled) => `#!/bin/sh
# SSH Deck remote launcher. Written by SSH Deck; everything it uses lives in ~/.ssh-deck.
D=$(cd "$(dirname "$0")" && pwd)
NODE=${bundled ? '"$D/runtime/node"' : shq(node)}
[ -x "$NODE" ] || NODE=$(command -v node)
if [ -z "$NODE" ]; then echo "ssh-deck: 未找到 node" >&2; exit 127; fi
exec "$NODE" "$D/app/core/bridge.js" "$@"
`;

// Windows launcher. cmd reads .cmd files in the OEM code page, so a node under the user's profile
// is written relative to %USERPROFILE% (user names are the usual source of non-ASCII paths).
function runCmd(node, bundled, home) {
  if ((!bundled && (typeof node !== 'string' || !node))
      || (typeof node === 'string' && (node.includes('\0') || /[\r\n"&|<>^]/.test(node)))) {
    throw new Error('Node.js 路径包含 Windows 启动脚本不支持的字符');
  }
  let n;
  if (bundled) n = '%~dp0runtime\\node.exe';
  else {
    const under = home && node.toLowerCase().startsWith(`${home.toLowerCase()}\\`);
    n = under ? `%USERPROFILE%${node.slice(home.length).replace(/%/g, '%%')}` : node.replace(/%/g, '%%');
  }
  return [
    '@echo off',
    // eslint-disable-next-line no-control-regex
    /[^\x00-\x7f]/.test(n) ? 'chcp 65001 >nul' : null,
    'rem SSH Deck remote launcher. Written by SSH Deck; everything it uses lives in %USERPROFILE%\\.ssh-deck.',
    'setlocal DisableDelayedExpansion',
    `set "NODE=${n}"`,
    'if not exist "%NODE%" set "NODE=node"',
    '"%NODE%" "%~dp0app\\core\\bridge.js" %*',
    '',
  ].filter((x) => x !== null).join('\r\n');
}

// Started from the Run key at logon: launches run.cmd without a console window.
const START_VBS = [
  'Set sh = CreateObject("WScript.Shell")',
  'd = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)',
  'sh.Run "cmd /d /c """ & d & "\\run.cmd"" start", 0, False',
  '',
].join('\r\n');

// ---- runtime staging scripts: leave a tested node at runtime/node.new (node-new.exe) ----

const SH_TEST_NEW = `chmod 755 node.new
if ! V=$(./node.new -e 'process.stdout.write(process.versions.node)' 2>node.err); then echo "ERR Node.js 无法运行：$(head -c 300 node.err)" >&2; rm -f node.new node.err; exit 4; fi
rm -f node.err
echo "STAGED $V"`;

const shStageUpload = (gz) => `set -e
cd "$HOME/.ssh-deck/runtime"
${gz ? 'gzip -dc node.gz > node.new || { rm -f node.new; echo "ERR 解压 Node.js 失败" >&2; exit 3; }\nrm -f node.gz' : ''}
${SH_TEST_NEW}
`;

const shStageDownload = (d) => `BASE=${shq(d.base)}; VER=${shq(d.version || '')}; SHA=${shq(d.sha256 || '')}; KEY=${shq(d.key)}; LINE=${shq(d.line)}; IDX=${shq(d.indexKey)}
set -e
R="$HOME/.ssh-deck/runtime"; mkdir -p "$R"; cd "$R"
fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 15 -o "$2" "$1"; elif command -v wget >/dev/null 2>&1; then wget -q -T 30 -O "$2" "$1"; else echo "ERR 缺少 curl 或 wget" >&2; exit 3; fi; }
if [ -z "$VER" ]; then
  fetch "$BASE/index.json" index.json || { rm -f index.json; echo "ERR 下载版本列表失败：$BASE/index.json" >&2; exit 5; }
  VER=$(grep "\\"version\\":\\"v$LINE\\." index.json | grep "\\"$IDX\\"" | head -n1 | sed 's/.*"version":"\\(v[0-9.]*\\)".*/\\1/')
  rm -f index.json
  [ -n "$VER" ] || { echo "ERR 下载源中无 Node.js $LINE.x（$KEY）" >&2; exit 5; }
fi
NAME="node-$VER-$KEY.tar.gz"
if [ -z "$SHA" ]; then
  fetch "$BASE/$VER/SHASUMS256.txt" sums.txt || { rm -f sums.txt; echo "ERR 下载校验和失败" >&2; exit 5; }
  SHA=$(grep " $NAME\\$" sums.txt | head -n1 | cut -d' ' -f1); rm -f sums.txt
  [ -n "$SHA" ] || { echo "ERR 校验和文件中无 $NAME" >&2; exit 5; }
fi
fetch "$BASE/$VER/$NAME" dl.tar.gz || { rm -f dl.tar.gz; echo "ERR 下载 $NAME 失败" >&2; exit 5; }
if command -v sha256sum >/dev/null 2>&1; then GOT=$(sha256sum dl.tar.gz | cut -d' ' -f1)
elif command -v shasum >/dev/null 2>&1; then GOT=$(shasum -a 256 dl.tar.gz | cut -d' ' -f1)
elif command -v openssl >/dev/null 2>&1; then GOT=$(openssl dgst -sha256 dl.tar.gz | sed 's/.*= *//')
else rm -f dl.tar.gz; echo "ERR 缺少 sha256sum、shasum 或 openssl，无法校验" >&2; exit 6; fi
[ "$GOT" = "$SHA" ] || { rm -f dl.tar.gz; echo "ERR 安装包 SHA-256 校验失败" >&2; exit 6; }
tar -xzf dl.tar.gz -O "node-$VER-$KEY/bin/node" > node.new || { rm -f dl.tar.gz node.new; echo "ERR 解压安装包失败" >&2; exit 7; }
rm -f dl.tar.gz
${SH_TEST_NEW}
`;

const PS_TEST_NEW = String.raw`
$v = & "$R\node-new.exe" -p process.versions.node
if ($LASTEXITCODE -ne 0 -or -not $v) { Remove-Item -LiteralPath "$R\node-new.exe" -Force -ErrorAction SilentlyContinue; throw 'Node.js 无法运行' }
"STAGED $v"`;

const PS_STAGE_UPLOAD = String.raw`
$R = Join-Path $root 'runtime'
$in = [IO.File]::OpenRead("$R\node.gz")
try {
  $gz = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
  $out = [IO.File]::Create("$R\node-new.exe")
  try { $gz.CopyTo($out) } finally { $out.Close(); $gz.Close() }
} finally { $in.Close() }
Remove-Item -LiteralPath "$R\node.gz" -Force` + PS_TEST_NEW;

const psStageDownload = (d) => `$base = ${psq(d.base)}; $ver = ${psq(d.version || '')}; $sha = ${psq(d.sha256 || '')}; $key = ${psq(d.key)}; $line = ${psq(d.line)}; $idx = ${psq(d.indexKey)}` + String.raw`
$R = Join-Path $root 'runtime'
New-Item -ItemType Directory -Force -Path $R | Out-Null
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch {}
$curl = Get-Command curl.exe -ErrorAction SilentlyContinue
function Fetch([string]$u, [string]$o) {
  if ($curl) { & $curl.Source -fsSL --retry 2 --connect-timeout 15 -o $o $u; if ($LASTEXITCODE -ne 0) { throw "下载失败：$u" } }
  else { Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $o }
}
if (-not $ver) {
  Fetch "$base/index.json" "$R\index.json"
  $all = Get-Content -Raw -LiteralPath "$R\index.json" | ConvertFrom-Json
  Remove-Item -LiteralPath "$R\index.json" -Force
  $hit = $all | Where-Object { $_.version -like "v$line.*" -and $_.files -contains $idx } | Select-Object -First 1
  if (-not $hit) { throw "下载源中无 Node.js $line.x（$key）" }
  $ver = $hit.version
}
$name = "node-$ver-$key.zip"
if (-not $sha) {
  Fetch "$base/$ver/SHASUMS256.txt" "$R\sums.txt"
  $m = Select-String -LiteralPath "$R\sums.txt" -Pattern ('^([0-9a-f]{64})\s+' + [regex]::Escape($name) + '$')
  Remove-Item -LiteralPath "$R\sums.txt" -Force
  if (-not $m) { throw "校验和文件中无 $name" }
  $sha = $m.Matches[0].Groups[1].Value
}
Fetch "$base/$ver/$name" "$R\dl.zip"
if ((Get-FileHash -Algorithm SHA256 -LiteralPath "$R\dl.zip").Hash -ne $sha) { Remove-Item -LiteralPath "$R\dl.zip" -Force; throw '安装包 SHA-256 校验失败' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead("$R\dl.zip")
try {
  $e = $z.GetEntry("node-$ver-$key/node.exe")
  if (-not $e) { throw "安装包中无 node.exe" }
  [IO.Compression.ZipFileExtensions]::ExtractToFile($e, "$R\node-new.exe", $true)
} finally { $z.Dispose() }
Remove-Item -LiteralPath "$R\dl.zip" -Force` + PS_TEST_NEW;

// ---- connection to a deployed core ----

const notDeployedText = /No such file|not found|can't open|not recognized|cannot find|不是内部或外部命令|找不到/i;

const relayOpts = (o) => {
  const r = {};
  for (const k of ['sudo', 'verify', 'pack']) if (o && o[k]) r[k] = true;
  return r;
};

class Link {
  constructor(remotes, id, hostId) {
    this.remotes = remotes;
    this.engine = remotes.engine;
    this.id = id;
    this.hostId = hostId;
    this.status = 'idle';
    this.error = null;
    this.info = null;
    this.peer = null;
    this.conn = null;
    this.connecting = null;
    this.rotations = new Map();
  }

  snapshot() { return { id: this.id, hostId: this.hostId, status: this.status, error: this.error, info: this.info }; }

  _set(status, error = null) {
    this.status = status;
    this.error = error;
    this.engine.emitEvent('remote.status', this.snapshot());
    this.engine.touchState();
  }

  connect() {
    if (this.status === 'connected' && this.peer && !this.peer.closed) return Promise.resolve(this);
    if (this.connecting) return this.connecting;
    this.connecting = this._connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async _connect() {
    this._set('connecting');
    let conn;
    try {
      conn = await this.engine.pool.acquire(this.hostId, { interactive: true });
      const where = this.remotes.where(this.id, conn);
      const ch = await p((cb) => conn.client.exec(bridgeCommand(where), cb));
      const errs = [];
      ch.stderr.on('data', (d) => { if (errs.length < 20) errs.push(d); });
      const peer = new Peer(ch);
      const banner = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('远程后台无响应')), 20000);
        peer.once('event', (name, data) => { clearTimeout(timer); if (name === 'bridge') resolve(data); else reject(new Error('远程后台响应异常')); });
        peer.once('close', async () => {
          clearTimeout(timer);
          const msg = decodeText(Buffer.concat(errs)).trim();
          const there = await this.remotes.deployedFile(conn, where);
          const missing = there === false || (there === null && notDeployedText.test(msg));
          reject(Object.assign(new Error(missing ? '尚未部署 SSH Deck 后台' : (msg || '远程后台连接已关闭')), { code: missing ? 'NOT_DEPLOYED' : 'BRIDGE' }));
        });
      });
      const hello = await peer.call('hello', { token: banner.token }, 15000);
      this.peer = peer;
      this.conn = conn;
      // older: the remote core is an earlier release (update offered); newer: a later one;
      // build: same version, different build (a development build)
      const cmp = rt.cmpVer(hello.version || '0.0.0', this.engine.version || '0.0.0');
      const update = cmp < 0 ? 'older' : cmp > 0 ? 'newer' : (hello.build !== this.engine.build ? 'build' : null);
      this.info = {
        build: hello.build, version: hello.version, node: banner.node, platform: banner.platform || where.platform, pid: hello.pid, startedAt: hello.startedAt,
        localVersion: this.engine.version, update, outdated: update === 'older' || update === 'build', features: hello.features || [],
      };
      peer.on('event', (name, data) => this.engine.emitEvent('remote.event', { id: this.id, name, data }));
      peer.on('request', async (message) => {
        try {
          const operation = this.rotations.get(message.params?.rotationId);
          if (message.method !== 'gui.remoteRotationCheck' || operation?.connection !== peer) throw new Error('密钥轮换会话已结束');
          const { gui, sessionEpoch } = operation;
          if (gui.closed || await gui.call('gui.rotationCheck', { sessionEpoch }, 10000) !== true) throw new Error('密钥轮换会话已结束');
          peer.reply(message.id, true);
        } catch (error) { peer.replyError(message.id, error); }
      });
      peer.on('close', () => {
        if (this.peer !== peer) return;
        this.peer = null;
        if (this.conn) { this.conn.unref(); this.conn = null; }
        this._set('disconnected');
      });
      log.info(`已连接远程后台 ${this.engine.host(this.hostId)?.name || this.hostId}（版本 ${hello.version}）`);
      this._set('connected');
      return this;
    } catch (err) {
      if (conn) conn.unref();
      this._set('error', err.message);
      throw err;
    }
  }

  // timeoutMs: give up waiting for the answer. Errors other than the remote core's own answer (no
  // link, link closed, no answer in time) are marked `lost`: the request may or may not have run there.
  async call(method, params, timeoutMs = 0) {
    if (method === 'hello' || method === 'config.set') throw new Error('not allowed');
    try {
      await this.connect();
      return await this.peer.call(method, params, timeoutMs);
    } catch (err) {
      if (!err.remote) err.lost = true;
      throw err;
    }
  }

  async rotate(params, gui) {
    const sessionEpoch = params?.sessionEpoch;
    if (!gui || gui.role !== 'gui' || gui.closed || !Number.isSafeInteger(sessionEpoch)) throw new Error('密钥轮换会话已结束');
    await this.connect();
    if (!this.info.features.includes('keys.batch')) throw new Error('请先更新远程后台');
    const connection = this.peer;
    const rotationId = randomUUID();
    this.rotations.set(rotationId, { connection, gui, sessionEpoch });
    try { return await connection.call('keys.rotate', { ...params, rotationId }); }
    finally { this.rotations.delete(rotationId); }
  }

  close() {
    if (this.peer) { const pr = this.peer; this.peer = null; pr.close(); }
    if (this.conn) { this.conn.unref(); this.conn = null; }
    if (this.status !== 'idle') this._set('idle');
  }
}

function bridgeCommand(where) {
  if (where.platform === 'windows') {
    // cmd /d /c "<path>" works from both cmd and PowerShell as the account's SSH shell
    const f = where.home ? `${where.home}\\.ssh-deck\\run.cmd` : '%USERPROFILE%\\.ssh-deck\\run.cmd';
    return `cmd /d /c "${f}" bridge`;
  }
  return 'sh "$HOME/.ssh-deck/run.sh" bridge';
}

// Relayed transfers: how long to wait for one answer of the remote core, and how long to keep
// retrying while following its job before the second leg's state counts as unknown.
const RELAY = { callMs: 15000, lostMs: 120000 };

// Start the second leg on the remote machine. If the answer is lost, the job may have started there.
const relayCall = (link, method, params) => link.call(method, params, RELAY.callMs)
  .catch((err) => { if (err.lost) err.unsettled = true; throw err; });

// End a relayed transfer. The relay folder is removed unless the remote job may still be using it;
// such a folder is left to the remote core, which removes left-overs after a day.
function relayEnd(running, link, prep, job, files) {
  running.then(() => null, (err) => err).then(async (err) => {
    if (err && err.unsettled) log.warn(`中转目录 ${prep.id} 暂不删除：${err.message}`);
    else await link.call('xfer.cleanup', { id: prep.id }, RELAY.callMs).catch(() => {});
    if (err) files._finish(job, err); else files._finish(job);
  });
}

module.exports = {
  Link, RELAY, p, relayCall, relayEnd, relayOpts, sftpXfer, execXfer, PS_EXE, psBody, psCommand,
  PROBE_SH, PROBE_PS, collectFiles, makeBundle, UNPACK_JS, runSh, runCmd, START_VBS, bridgeCommand,
  shStageUpload, shStageDownload, PS_STAGE_UPLOAD, psStageDownload,
};
