'use strict';
// Running things on the other side of an SSH connection: quoting, POSIX sh and PowerShell scripts,
// streaming a command's stdin/stdout, and moving bytes to or from a Windows host through a loopback
// port + SSH port forward. Used by remote-machine deploys and by the file page when a server has no
// SFTP. `c` is a pool connection (src/core/pool.js).
const crypto = require('crypto');
const { EventEmitter } = require('events');
const zlib = require('zlib');

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
// PowerShell also ends a single-quoted string at the typographic quotes U+2018-U+201B; each is
// doubled like ' (a doubled quote stands for the second one).
const psq = (s) => `'${String(s).replace(/['‘-‛]/g, (q) => q + q)}'`;
const lines = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// Windows tools print in the console code page (GBK on Chinese Windows).
function decodeText(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch {}
  try { return new TextDecoder('gb18030').decode(buf); } catch {}
  return buf.toString('latin1');
}

// The first "ERR <message>" line (ERR64 carries base64 UTF-8, safe through any code page), else stderr.
function errLine(r) {
  const all = `${r.stdout}\n${r.stderr}`;
  const b = all.match(/(?:^|\n)\s*ERR64 ([A-Za-z0-9+/=]+)/);
  if (b) return Buffer.from(b[1], 'base64').toString('utf8').slice(0, 500);
  const m = all.match(/(?:^|\n)\s*ERR (.+)/);
  return (m ? m[1] : (r.stderr || r.stdout || '').trim()).slice(0, 500);
}

// A POSIX sh script, whatever the login shell is (bash, zsh, fish, csh...). Its stdout is the
// channel's, so binary output (cat) comes through intact; its stdin is not the channel's.
const shScript = (script) => `printf %s ${Buffer.from(script).toString('base64')} | base64 -d | sh`;

// A PowerShell script with a small prelude. Failures print "ERR64 <base64 message>" and exit 1, so the
// message survives a default SSH shell that re-encodes output.
const PS_EXE = 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass';
const PS_BASE = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
function B64([string]$s) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)) }
`;
const psEncoded = (text) => `${PS_EXE} -EncodedCommand ${Buffer.from(text, 'utf16le').toString('base64')}`;
// cmd.exe, Windows OpenSSH's default shell, takes at most 8191 characters: a longer script goes
// gzipped, unpacked by a short stub (dot-sourced, so it runs as if it were the command itself).
const PS_MAX = 7500;
function psScript(body) {
  const text = `${PS_BASE}try {\n${body}\n} catch { [Console]::Out.WriteLine('ERR64 ' + (B64 $_.Exception.Message)); exit 1 }\n`;
  const plain = psEncoded(text);
  if (plain.length <= PS_MAX) return plain;
  const z = zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).toString('base64');
  return psEncoded(`$z_ = New-Object IO.MemoryStream(,[Convert]::FromBase64String('${z}')); $z_ = New-Object IO.StreamReader((New-Object IO.Compression.GZipStream($z_, [IO.Compression.CompressionMode]::Decompress)), (New-Object Text.UTF8Encoding $false)); . ([ScriptBlock]::Create($z_.ReadToEnd()))`);
}

// PowerShell: listen on a loopback port, print "PORT n", accept one connection and check that it
// starts with the 32-byte token in $want. Leaves $c (TcpClient) and $s (its stream).
const PS_TCP_ACCEPT = String.raw`
$l = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
$l.Start()
[Console]::Out.WriteLine('PORT ' + $l.LocalEndpoint.Port); [Console]::Out.Flush()
$ar = $l.BeginAcceptTcpClient($null, $null)
if (-not $ar.AsyncWaitHandle.WaitOne(60000)) { $l.Stop(); throw '等待传输连接超时' }
$c = $l.EndAcceptTcpClient($ar); $l.Stop()
$s = $c.GetStream(); $s.ReadTimeout = 120000
$tok = New-Object byte[] 32; $n = 0
while ($n -lt 32) { $r = $s.Read($tok, $n, 32 - $n); if ($r -le 0) { break }; $n += $r }
if ([BitConverter]::ToString($tok).Replace('-', '').ToLower() -ne $want) { $c.Close(); throw '传输连接校验失败' }
`;

const NO_FORWARD = '远程主机未提供 SFTP，且不允许端口转发，无法传输文件';

// Windows: run makeCmd(tokenHex) (a script using PS_TCP_ACCEPT), connect to the port it prints
// through the SSH connection, send the token, then send `input` (Buffer or readable stream) and/or
// pipe what comes back into `output` (writable). With a PowerShell default shell a command's own
// stdin/stdout mangle binary data, a port forward does not.
function winTcp(c, makeCmd, { input = null, output = null, timeoutMs = 30 * 60000 } = {}) {
  const token = crypto.randomBytes(32);
  const source = input && !Buffer.isBuffer(input) ? input : null;
  const drop = () => source?.destroy();
  return new Promise((resolve, reject) => {
    c.client.exec(makeCmd(token.toString('hex')), (err, st) => {
      if (err) { drop(); reject(err); return; }
      const out = []; const errs = []; let sent = false; let fail = null;
      let channel = null;
      let closed = false;
      const stop = (error) => {
        if (fail) return;
        fail = error;
        channel?.destroy();
        output?.destroy();
        if (!closed) st.close();
      };
      const timer = setTimeout(() => stop(new Error('传输超时')), timeoutMs);
      source?.once('error', stop);
      output?.once('error', stop);
      st.on('error', () => {});
      st.end();
      st.stderr.on('data', (d) => { if (errs.length < 50) errs.push(d); });
      st.on('data', (d) => {
        if (out.length < 200) out.push(d);
        const m = !sent && Buffer.concat(out).toString('latin1').match(/PORT (\d+)/);
        if (!m) return;
        sent = true;
        c.client.forwardOut('127.0.0.1', 0, '127.0.0.1', +m[1], (e, ch) => {
          if (closed) { ch?.destroy(); return; }
          if (e) { drop(); stop(new Error(`${NO_FORWARD}（${e.message}）`)); return; }
          channel = ch;
          ch.on('error', stop);
          if (source?.destroyed || output?.destroyed) { stop(new Error('传输已结束')); return; }
          ch.write(token);
          if (output) {
            ch.pipe(output);
            ch.on('end', () => ch.end());
          }
          if (source) source.pipe(ch);
          else if (input) ch.end(input);
        });
      });
      st.on('close', async (code) => {
        closed = true;
        source?.removeListener('error', stop);
        drop();
        if (!fail && channel && output) {
          if (typeof code === 'number' && code !== 0) output.end();
          try { await waitForOutput(output); } catch (error) { stop(error); }
        }
        clearTimeout(timer);
        output?.removeListener('error', stop);
        channel?.destroy();
        if (fail) reject(fail);
        else resolve({ code, stdout: decodeText(Buffer.concat(out)), stderr: decodeText(Buffer.concat(errs)) });
      });
      if (source?.destroyed || output?.destroyed) stop(new Error('传输已结束'));
    });
  });
}

// Windows: a long-running script (made by makeCmd(tokenHex), using PS_TCP_ACCEPT) that writes its
// output to the forwarded socket $s instead of stdout. Resolves to an object used like an exec
// stream: 'data' (Buffer), stderr 'data' (an ERR64 line the script printed lands here too), 'close'
// (exit code), close(). Why not stdout: with a PowerShell default shell the command outlives its
// channel and even the whole connection, while a forwarded socket does close, so the script can see
// that ($c.Client.Poll) and stop.
const PS_GONE = String.raw`($c.Client.Poll(0, [Net.Sockets.SelectMode]::SelectRead) -and $c.Client.Available -eq 0)`;
function winLive(c, makeCmd) {
  const token = crypto.randomBytes(32);
  return new Promise((resolve, reject) => {
    c.client.exec(makeCmd(token.toString('hex')), (err, st) => {
      if (err) { reject(err); return; }
      const ev = new EventEmitter();
      ev.stderr = new EventEmitter();
      let ctl = ''; let asked = false; let ch = null; let chOpen = false; let code = null; let stClosed = false; let done = false; let grace = null; let errSent = false;
      const finish = () => {
        if (done || !stClosed || chOpen) return;
        done = true; clearTimeout(grace);
        ev.emit('close', code);
      };
      ev.close = () => { try { if (ch) ch.close(); } catch {} try { st.close(); } catch {} };
      ev.write = () => true;
      st.on('error', () => {});
      st.end();
      st.stderr.on('data', (d) => ev.stderr.emit('data', d));
      st.on('data', (d) => {
        if (ctl.length < 65536) ctl += d.toString('latin1');
        const e = !errSent && ctl.match(/ERR64 [A-Za-z0-9+/=]+/);
        if (e) { errSent = true; ev.stderr.emit('data', Buffer.from(`${e[0]}\n`)); }
        const m = !asked && ctl.match(/PORT (\d+)/);
        if (!m) return;
        asked = true; chOpen = true;
        c.client.forwardOut('127.0.0.1', 0, '127.0.0.1', +m[1], (e2, chan) => {
          if (e2) {
            ev.stderr.emit('data', Buffer.from(`ERR 服务器不允许端口转发（${e2.message}）\n`));
            chOpen = false; ev.close(); finish(); return;
          }
          ch = chan;
          chan.on('error', () => {});
          chan.write(token);
          chan.on('data', (b) => ev.emit('data', b));
          chan.on('close', () => { chOpen = false; try { st.close(); } catch {} finish(); });
        });
      });
      st.on('exit', (x) => { if (x != null) code = x; });
      st.on('close', (x) => {
        if (code == null && typeof x === 'number') code = x;
        stClosed = true;
        // the socket's last data may still be on its way
        grace = setTimeout(() => { chOpen = false; try { if (ch) ch.close(); } catch {} finish(); }, 3000);
        finish();
      });
      resolve(ev);
    });
  });
}

function waitForOutput(output) {
  if (output.writableFinished) return Promise.resolve();
  if (output.destroyed) return Promise.reject(new Error('输出流已关闭'));
  return new Promise((resolve, reject) => {
    const done = (error) => {
      output.removeListener('finish', finish);
      output.removeListener('close', close);
      output.removeListener('error', done);
      if (error) reject(error); else resolve(undefined);
    };
    const finish = () => done(null);
    const close = () => output.writableFinished ? finish() : done(new Error('输出流已关闭'));
    output.once('finish', finish);
    output.once('close', close);
    output.once('error', done);
  });
}

// Run a command with `input` (Buffer or readable stream) as its stdin and/or its stdout piped into
// `output` (writable). Resolves { code, stdout, stderr } once the command and `output` are done.
function execStream(c, cmd, { input = null, output = null, timeoutMs = 30 * 60000 } = {}) {
  const drop = () => { if (input && !Buffer.isBuffer(input)) { input.unpipe(); input.destroy(); } };
  return new Promise((resolve, reject) => {
    c.client.exec(cmd, (err, st) => {
      if (err) { drop(); reject(err); return; }
      const source = input && !Buffer.isBuffer(input) ? input : null;
      const out = []; const errs = []; let timedOut = false; let fail = null;
      const stop = (error) => { fail ||= error; st.close(); };
      const timer = setTimeout(() => {
        timedOut = true;
        stop(new Error('操作超时'));
        output?.destroy();
      }, timeoutMs);
      st.on('error', () => {});
      st.stderr.on('data', (d) => { if (errs.length < 50) errs.push(d); });
      st.on('close', async (code) => {
        source?.removeListener('error', stop);
        drop();
        if (output && !fail) {
          if (!output.writableEnded) output.end();
          try { await waitForOutput(output); } catch (error) { fail ||= error; }
        }
        clearTimeout(timer);
        output?.removeListener('error', stop);
        if (timedOut) reject(new Error('操作超时'));
        else if (fail) reject(fail);
        else resolve({ code, stdout: decodeText(Buffer.concat(out)), stderr: decodeText(Buffer.concat(errs)) });
      });
      if (source?.destroyed || output?.destroyed) { stop(new Error('传输已结束')); return; }
      if (output) { output.once('error', stop); st.pipe(output); }
      else st.on('data', (d) => { if (out.length < 400) out.push(d); });
      if (source) { source.once('error', stop); source.pipe(st); }
      else st.end(input || undefined);
    });
  });
}

module.exports = { shq, psq, lines, decodeText, errLine, shScript, PS_EXE, psScript, PS_TCP_ACCEPT, PS_GONE, winTcp, winLive, execStream, NO_FORWARD };
