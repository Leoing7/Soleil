'use strict';
// Recording terminal output to files on this computer, for hosts with "record terminal output"
// on. One file per terminal session (named after the host and the time it started), plain text
// with a time at the start of each line: escape sequences are dropped, and a line redrawn with a
// carriage return (progress bars) keeps only its last state. Passwords typed at prompts are not
// echoed by the server, so they never reach the file.
const fs = require('fs');
const path = require('path');

// CSI, OSC (BEL or ST), other ESC sequences, and lone control characters except \t \n \r
const ESC = /\x1b\[[0-9;?<>=!]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[P^_][\s\S]*?\x1b\\|\x1b[()*+][0-9A-Za-z]|\x1b[ -/]*[0-~]|[\x00-\x07\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

const safeName = (s) => String(s || 'terminal').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 80) || 'terminal';
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// The visible text of one line after carriage returns and backspaces.
function settle(line) {
  const parts = line.split('\r');
  let out = '';
  for (const p of parts) {
    if (!p) continue;
    out = p.length >= out.length ? p : p + out.slice(p.length);
  }
  while (out.includes('\x08')) out = out.replace(/[^\x08]\x08/, '').replace(/^\x08+/, '');
  return out;
}

function createTermLog({ getDir, onError }) {
  const logs = new Map(); // "<target>/<sid>" -> { stream, carry, file }
  const info = new Map(); // "<target>/<sid>" -> session snapshot (termLog, title)

  function dir() { return getDir(); }

  function open(key, s) {
    const d = path.join(dir(), safeName(s.title));
    fs.mkdirSync(d, { recursive: true });
    const now = new Date();
    const file = path.join(d, `${safeName(s.title)}-${stamp(now)}.log`);
    const stream = fs.createWriteStream(file, { flags: 'a', mode: 0o600 });
    stream.on('error', (err) => { onError && onError(`终端记录写入失败：${err.message}`); logs.delete(key); });
    stream.write(`# Soleil 终端记录 · ${s.title} · 开始于 ${now.toLocaleString('zh-CN', { hour12: false })}\n`);
    const l = { stream, carry: '', decoder: new TextDecoder('utf-8'), file };
    logs.set(key, l);
    return l;
  }

  function write(l, text) {
    const all = (l.carry + text.replace(ESC, '')).replace(/\r\n/g, '\n');
    const lines = all.split('\n');
    l.carry = lines.pop();
    if (l.carry.length > 64 * 1024) { lines.push(l.carry); l.carry = ''; }
    if (!lines.length) return;
    const t = clock(new Date());
    l.stream.write(lines.map((x) => `[${t}] ${settle(x)}\n`).join(''));
  }

  return {
    dir,
    // the sessions a core reports: which ones record, under what name
    sessions(target, terms) {
      if (!Array.isArray(terms)) return;
      const seen = new Set();
      for (const s of terms) {
        const key = `${target}/${s.sid}`;
        seen.add(key);
        info.set(key, s);
        if (s.status === 'closed' || !s.termLog) this.close(key);
      }
      for (const key of [...info.keys()]) if (key.startsWith(`${target}/`) && !seen.has(key)) { info.delete(key); this.close(key); }
    },
    data(target, sid, buf) {
      const key = `${target}/${sid}`;
      const s = info.get(key);
      if (!s || !s.termLog) return;
      try {
        const l = logs.get(key) || open(key, s);
        write(l, l.decoder.decode(buf, { stream: true }));
      } catch (err) { onError && onError(`终端记录失败：${err.message}`); info.set(key, { ...s, termLog: false }); }
    },
    close(key) {
      const l = logs.get(key);
      if (!l) return;
      logs.delete(key);
      if (l.carry) l.stream.write(`[${clock(new Date())}] ${settle(l.carry)}\n`);
      l.stream.end(`# 结束于 ${new Date().toLocaleString('zh-CN', { hour12: false })}\n`);
    },
    closeAll() { for (const k of [...logs.keys()]) this.close(k); },
    active() { return [...logs.values()].map((l) => l.file); },
  };
}

module.exports = { createTermLog, safeName, settle, ESC };
