'use strict';
// Following a file as it grows (log viewer window): `tail -F` on POSIX hosts (as root through sudo
// when asked), Get-Content -Wait on Windows. New text goes out as `tail.data` events.
const { shq, psScript, psq, PS_TCP_ACCEPT, PS_GONE, winLive } = require('./rexec');
const { detect, sudoCmd, win } = require('./shellfs');
const { FIND, ID_RE, NO_WINDOWS } = require('./docker');
const { journalScript, unsupported: NO_JOURNAL } = require('./services');

// A container's log as it grows. `docker logs -f` ends by itself when the container stops or is
// removed: then the script says so (LOGEND on stderr) and ends instead of waiting for the viewer.
// The shell waits for docker (wait also reaps it: a finished docker left unreaped would still
// count as running); a background reader on the channel's stdin, saved as fd 3 because a
// background job's own stdin is /dev/null, stops docker once the viewer closes the channel.
const containerLog = (name, n, ts) => `${FIND}[ -n "$D" ] || { echo "ERR 服务器上没有找到 Docker 或 Podman" >&2; exit 2; }
exec 3<&0
"$D" logs -f --tail ${n}${ts ? ' --timestamps' : ''} ${name} 2>&1 & t=$!
( while read -r _; do :; done; kill $t 2>/dev/null ) <&3 &
r=$!
exec 3<&-
trap 'kill $t $r 2>/dev/null' EXIT HUP TERM
wait $t
echo LOGEND >&2`;

const FLUSH_MS = 120;
const MAX_CHUNK = 512 * 1024;
let seq = 0;

// Windows: the last lines, then new bytes as they are written, passed through unchanged over a port
// forward (see winLive): it ends when the viewer closes the forward or the connection goes.
// Get-Content -Wait on stdout would keep running on the server after both.
const WIN_TAIL = String.raw`
if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "文件不存在：$p" }
$share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
$open = { New-Object IO.FileStream($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share) }
try { $fs = & $open } catch { throw "没有读取权限：$p" }
$len = $fs.Length; $start = $len
if ($lines -gt 0 -and $len -gt 0) {
  $got = [int][Math]::Min($len, 8MB); $b = New-Object byte[] $got
  [void]$fs.Seek($len - $got, 'Begin'); $k = 0
  while ($k -lt $got) { $r = $fs.Read($b, $k, $got - $k); if ($r -le 0) { break }; $k += $r }
  $start = $len - $got; $i = $k - 1; if ($i -ge 0 -and $b[$i] -eq 10) { $i-- }; $n = 0
  while ($i -ge 0) { $j = [Array]::LastIndexOf($b, [byte]10, $i); if ($j -lt 0) { break }; $n++; if ($n -ge $lines) { $start = $len - $got + $j + 1; break }; $i = $j - 1 }
}
[void]$fs.Seek($start, 'Begin')` + PS_TCP_ACCEPT + String.raw`
$born = [IO.File]::GetCreationTimeUtc($p)
$buf = New-Object byte[] 262144; $tick = 0
while ($true) {
  $n = $fs.Read($buf, 0, $buf.Length)
  if ($n -gt 0) { $s.Write($buf, 0, $n); $s.Flush(); continue }
  if (` + PS_GONE + String.raw`) { break }
  Start-Sleep -Milliseconds 300; $tick++
  if ($tick % 10) { continue }
  # replaced (log rotation) or cut short: start again from the top of the file now there
  if ([IO.File]::Exists($p)) {
    $now = [IO.File]::GetCreationTimeUtc($p)
    if ($now -ne $born -or (New-Object IO.FileInfo $p).Length -lt $fs.Position) {
      try { $nf = & $open; $fs.Dispose(); $fs = $nf; $born = $now } catch {}
    }
  }
}
$c.Close()`;

class Tails {
  constructor(engine) {
    this.engine = engine;
    this.items = new Map();
  }

  // container: follow that container's log (docker / podman logs -f) instead of a file.
  async open(hostId, file, { lines = 500, sudo = false, container = '', timestamps = false, journal = null } = {}, peer) {
    const p = String(file || '');
    const ctr = String(container || '');
    if (!p && !ctr && !journal) throw new Error('请指定文件');
    if (ctr && !ID_RE.test(ctr)) throw new Error(`容器名称不对：${ctr.slice(0, 80)}`);
    const n = Math.max(0, Math.min(100000, Math.round(+lines || 0)));
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    const retired = () => journal && peer && !this.engine.clients.has(peer);
    const checkPeer = () => { if (retired()) throw new Error('日志窗口已断开'); };
    let st;
    try {
      checkPeer();
      const kind = await detect(c);
      let cmd; let input = null; let winCmd = null;
      if (kind === 'windows') {
        if (ctr) throw new Error(NO_WINDOWS);
        if (journal) throw new Error(NO_JOURNAL);
        if (sudo) throw new Error('Windows 主机不支持以 root 身份查看');
        winCmd = (tok) => psScript(`$p = ${psq(win(p))}; $lines = ${n}; $want = '${tok}'` + WIN_TAIL);
      } else {
        const body = journal ? await journalScript(c, journal, n, sudo) : ctr ? containerLog(ctr, n, timestamps) : `f=${shq(p)}; [ -e "$f" ] || { echo "ERR 文件不存在：$f" >&2; exit 2; }; [ -r "$f" ] || { echo "ERR 没有读取权限：$f" >&2; exit 3; }; tail -n ${n} -F "$f" & t=$!
# this channel's stdin stays open until the viewer closes it: then tail goes too (it would only
# notice on its next write otherwise)
trap 'kill $t 2>/dev/null' EXIT HUP TERM
while read -r _; do :; done
kill $t 2>/dev/null`;
        checkPeer();
        if (sudo) {
          const pw = await this.engine.files._sudo(c, hostId, journal ? '以 root 身份查看系统日志' : ctr ? '以 root 身份查看容器日志' : undefined);
          cmd = sudoCmd(body);
          input = pw.pw ? Buffer.from(`${pw.pw}\n`) : null;
        } else {
          // the script travels in the arguments: its stdin must stay the channel's (see above)
          cmd = `sh -c 'exec sh -c "$(printf %s "$1" | base64 -d)"' sh ${Buffer.from(body).toString('base64')}`;
        }
      }
      checkPeer();
      st = winCmd ? await winLive(c, winCmd) : await new Promise((resolve, reject) => c.client.exec(cmd, (err, s) => (err ? reject(err) : resolve(s))));
      if (retired()) {
        st.on('error', () => {});
        st.end();
        st.close();
        checkPeer();
      }
      if (input) st.write(input);
    } catch (err) { c.unref(); throw err; }
    const id = `l${++seq}`;
    const it = { id, hostId, file: p, container: ctr, c, st, pending: [], size: 0, timer: null, peer, err: '' };
    this.items.set(id, it);
    if (peer) { peer.tails = peer.tails || new Set(); peer.tails.add(id); }
    const flush = () => {
      it.timer = null;
      if (!it.pending.length) return;
      const data = Buffer.concat(it.pending).toString('base64');
      it.pending = []; it.size = 0;
      this.engine.emitEvent('tail.data', { id, data });
    };
    st.on('data', (d) => {
      it.pending.push(d); it.size += d.length;
      if (it.size > MAX_CHUNK) { clearTimeout(it.timer); flush(); } else if (!it.timer) it.timer = setTimeout(flush, FLUSH_MS);
    });
    st.stderr.on('data', (d) => { if (it.err.length < 2000) it.err += d.toString('utf8'); });
    st.on('error', () => {});
    st.on('close', (code) => {
      clearTimeout(it.timer); flush();
      const m = it.err.match(/ERR64 ([A-Za-z0-9+/=]+)/) || it.err.match(/ERR (.+)/);
      const ended = !it.closing && !m && /(^|\n)LOGEND/.test(it.err);
      const error = it.closing || ended ? null : m ? (m[0].startsWith('ERR64') ? Buffer.from(m[1], 'base64').toString('utf8') : m[1]) : code ? (it.err.trim().split('\n').pop() || `已结束（${code}）`).slice(0, 300) : '连接已断开';
      this.engine.emitEvent('tail.end', { id, error, info: ended ? '日志已结束（容器已停止或已删除）' : undefined });
      this._drop(id);
    });
    if (this.engine.activity && sudo) {
      if (journal) this.engine.activity.add({ kind: 'cmd', hostId, text: 'sudo journalctl -f -u ' + journal.unit, source: 'service' });
      else if (ctr) this.engine.activity.add({ kind: 'cmd', hostId, text: `sudo docker logs -f ${ctr}`, source: 'docker' });
      else this.engine.activity.add({ kind: 'file', op: 'view', hostId, paths: [p], sudo: true });
    }
    return { id };
  }

  _drop(id) {
    const it = this.items.get(id);
    if (!it) return;
    this.items.delete(id);
    if (it.peer && it.peer.tails) it.peer.tails.delete(id);
    try { it.c.unref(); } catch {}
  }

  close(id) {
    const it = this.items.get(id);
    if (!it) return false;
    it.closing = true;
    try { it.st.close(); } catch {}
    setTimeout(() => this._drop(id), 2000).unref();
    return true;
  }

  dropPeer(peer) { for (const id of [...(peer.tails || [])]) this.close(id); }
  closeAll() { for (const id of [...this.items.keys()]) this.close(id); }
  count() { return this.items.size; }
}

module.exports = { Tails, WIN_TAIL };
