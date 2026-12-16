'use strict';
// Operation log: commands typed or sent into terminals, commands run on hosts, file transfers and
// file changes. One JSON line per entry in <logDir>/activity.jsonl (rotated at 4 MB, one older
// file kept); the latest entries stay in memory and survive a restart by re-reading the files.
//
// Terminal commands are rebuilt from keystrokes (LineCapture). When the line was edited in ways
// keystrokes cannot follow (Tab completion, history, cursor keys) the screen line is stored instead
// and the entry is marked approximate. Input typed at a password prompt, inside full-screen
// programs (vim, less, top) or sent from the password notebook is never stored.
const fs = require('fs');
const path = require('path');

const RING = 5000;
const FILE_MAX = 4 * 1024 * 1024;
const TEXT_MAX = 2000;
const KINDS = new Set(['cmd', 'transfer', 'file']);

// ---- ANSI / screen helpers (shared with the MCP terminal tools) ----
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\x1b[()][0-9A-Za-z]/g;

// Terminal output to plain text: escape sequences removed, CR overwrites, backspaces applied.
function plainText(s) {
  const out = [];
  for (const raw of String(s).replace(ANSI, '').replace(/\r\n/g, '\n').split('\n')) {
    let line = '';
    for (const seg of raw.split('\r')) line = seg.length >= line.length ? seg : seg + line.slice(seg.length);
    let r = '';
    // eslint-disable-next-line no-control-regex
    for (const ch of line) { if (ch === '\b') r = r.slice(0, -1); else if (ch >= ' ' || ch === '\t') r += ch; }
    out.push(r);
  }
  return out.join('\n');
}

const lastLine = (s) => { const t = plainText(s); const i = t.lastIndexOf('\n'); return (i >= 0 ? t.slice(i + 1) : t); };
const PW_PROMPT = /(password|passphrase|passcode|密码|口令|verification code|otp)[^\n]*[:：?？]\s*$/i;

// Secrets typed from the password notebook into any terminal of this core (memory only). A command
// recalled from shell history may contain one; recorded lines have them masked.
const SECRETS_MAX = 64;
const secrets = new Set();
function rememberSecret(str) {
  const s = String(str).replace(/[\r\n]+$/, '');
  if (s.length < 4) return;
  secrets.delete(s);
  secrets.add(s);
  if (secrets.size > SECRETS_MAX) secrets.delete(secrets.values().next().value);
}
function maskSecrets(text) {
  let t = text;
  for (const s of secrets) if (t.includes(s)) t = t.split(s).join('••••••');
  return t;
}

// Escape sequences the terminal sends on its own (answers to queries, focus reports); any other
// one is a key, which may edit the line or put text in it (Meta-., PageUp bound to history search).
// eslint-disable-next-line no-control-regex
const TERM_REPLY = /^\x1b\[(?:[?>=].*|[\d;]*[cnRtIO])$/;

// Rebuilds the command line a user types, from the bytes sent to the shell.
class LineCapture {
  constructor(onLine) {
    this.onLine = onLine;
    this.buf = '';
    this.approx = false;
    this.secret = false;
    this.started = false;
    this.esc = '';
    this.paste = false;
    // The shell's line may hold input not seen whole here: anything typed or keyed since the last
    // line was entered (^U leaves what is after the cursor, ^Y and Meta keys put text back), or a
    // newline inside a bracketed paste (kept in the line, not run). Cleared when a line is entered
    // or discarded with ^C.
    this.touched = false;
  }

  reset() { this.buf = ''; this.approx = false; this.secret = false; this.started = false; this.esc = ''; }

  // screen(): the current output line (plain text). alt: a full-screen program is running.
  feed(str, { source = 'user', screen = () => '', alt = false } = {}) {
    if (source === 'secret') { rememberSecret(str); this.reset(); return; }
    if (alt) { this.reset(); return; }
    for (const ch of String(str)) {
      if (this.esc) {
        this.esc += ch;
        if (this.esc === '\x1b[200~') { this.paste = true; this.esc = ''; continue; }
        if (this.esc === '\x1b[201~') { this.paste = false; this.esc = ''; continue; }
        // CSI ends with a byte in @-~ ; SS3 (ESC O x) is three bytes
        if ((this.esc.startsWith('\x1b[') && this.esc.length > 2 && /[@-~]/.test(ch)) || (this.esc.startsWith('\x1bO') && this.esc.length === 3) || (this.esc.length === 2 && !/[[O]/.test(ch))) {
          if (this.started || /[AB]$/.test(this.esc)) { this._start(screen); this.approx = true; }
          if (!TERM_REPLY.test(this.esc)) this.touched = true;
          this.esc = '';
        } else if (this.esc.length > 16) { this.esc = ''; this.touched = true; }
        continue;
      }
      if (ch === '\x1b') { this.esc = ch; continue; }
      if (ch === '\r' || ch === '\n') { this.touched = this.paste; this._commit(source, screen); continue; }
      this._start(screen);
      this.touched = true;
      if (ch === '\x7f' || ch === '\b') this.buf = this.buf.replace(/(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])$/, ''); // one code point (emoji are two UTF-16 units)
      else if (ch === '\x03' || ch === '\x15') { this.reset(); if (ch === '\x03' && !this.paste) this.touched = false; }
      else if (ch === '\x17') this.buf = this.buf.replace(/\S+\s*$/, '');
      else if (ch === '\t') this.approx = true;
      else if (ch === '\x12' || ch === '\x01' || ch === '\x05' || ch === '\x02' || ch === '\x06' || ch === '\x10' || ch === '\x0e') this.approx = true; // ^R ^A ^E ^B ^F ^P ^N
      else if (ch >= ' ') this.buf += ch;
    }
  }

  _start(screen) {
    if (this.started) return;
    this.started = true;
    this.secret = PW_PROMPT.test(screen());
  }

  _commit(source, screen) {
    const { buf, approx } = this;
    const line = screen();
    // the prompt may have appeared only after the first key of the line (slow link, typed ahead)
    const secret = this.secret || PW_PROMPT.test(line);
    let text = buf;
    if (approx && !secret && line.trim()) text = line.trim();
    this.reset();
    if (secret || !text.trim()) return;
    this.onLine({ text: maskSecrets(text.trim()).slice(0, TEXT_MAX), approx: approx || undefined, source });
  }
}

class Activity {
  constructor(engine, dir) {
    this.engine = engine;
    this.file = dir ? path.join(dir, 'activity.jsonl') : null;
    this.ring = [];
    this.enabled = true;
    this._load();
  }

  _load() {
    if (!this.file) return;
    for (const f of [`${this.file}.1`, this.file]) {
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        try { const e = JSON.parse(line); if (e && e.t && KINDS.has(e.kind)) this.ring.push(e); } catch {}
      }
    }
    if (this.ring.length > RING) this.ring = this.ring.slice(-RING);
  }

  configure(o = {}) { this.enabled = o.enabled !== false; }

  add(e) {
    if (!this.enabled || !e || !KINDS.has(e.kind)) return null;
    const entry = { t: Date.now(), ...e };
    if (entry.hostId && !entry.host) { const h = this.engine.host(entry.hostId); if (h) entry.host = h.name || h.host; }
    this.ring.push(entry);
    if (this.ring.length > RING) this.ring.shift();
    this.engine.emitEvent('activity', entry);
    if (this.file) {
      try {
        try { if (fs.statSync(this.file).size > FILE_MAX) fs.renameSync(this.file, `${this.file}.1`); } catch {}
        fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      } catch {}
    }
    return entry;
  }

  // newest first; kind / hostId / q (text) filter
  list({ limit = 500, kind, hostId, q, before } = {}) {
    const out = [];
    const needle = q ? String(q).toLowerCase() : '';
    for (let i = this.ring.length - 1; i >= 0 && out.length < Math.min(+limit || 500, RING); i--) {
      const e = this.ring[i];
      if (kind && e.kind !== kind) continue;
      if (hostId && e.hostId !== hostId) continue;
      if (before && e.t >= before) continue;
      if (needle) {
        const hay = [e.text, e.host, e.via, ...(e.names || []), ...(e.paths || []), e.client].filter(Boolean).join('\n').toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      out.push(e);
    }
    return out;
  }

  clear() {
    this.ring = [];
    if (this.file) {
      for (const f of [this.file, `${this.file}.1`]) { try { fs.unlinkSync(f); } catch {} }
    }
    this.engine.emitEvent('activity', { cleared: true });
    return true;
  }
}

module.exports = { Activity, LineCapture, plainText, lastLine, PW_PROMPT, ANSI };
