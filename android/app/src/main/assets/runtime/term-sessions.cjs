'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { TerminalOutput } = require('./terminal-output.cjs');

const MAX_SESSIONS = 24;
const delays = [1000, 2000, 5000, 10000, 20000, 30000];
const dimension = (value, cap, fallback) => Math.max(2, Math.min(cap, Math.trunc(+value) || fallback));
const fatalAuth = (error) => /主机密钥|认证失败|主机不存在|已拒绝|私钥/.test(error?.message || '');

class MobileTerminals {
  constructor(engine, dir, send, changed) {
    this.engine = engine;
    this.file = path.join(dir, 'terminal-sessions.json');
    this.entries = new Map();
    this.changed = changed;
    this.output = new TerminalOutput(send);
    this.visible = false;
    this.online = true;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const row of saved.slice(0, MAX_SESSIONS)) {
        if (!this.engine.host(row.hostId) || typeof row.id !== 'string') continue;
        this.entries.set(row.id, { id: row.id, hostId: row.hostId, cols: dimension(row.cols, 480, 80),
          rows: dimension(row.rows, 256, 24), status: 'closed', lost: true });
      }
    } catch {}
  }

  persist() {
    const records = [...this.entries.values()].map(({ id, hostId, cols, rows }) => ({ id, hostId, cols, rows }));
    const temporary = this.file + '.pending';
    fs.writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  snapshot(entry) {
    const host = this.engine.host(entry.hostId);
    return { sid: entry.id, hostId: entry.hostId, title: host?.name || host?.host || '终端',
      status: entry.status, lost: !!entry.lost, error: entry.error || '', tmux: entry.tmux || null };
  }

  view() { return [...this.entries.values()].map((entry) => this.snapshot(entry)); }

  count() {
    return [...this.entries.values()].filter(({ status }) => status !== 'closed').length;
  }

  get(id) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('终端会话不存在');
    return entry;
  }

  async open(p) {
    if (!this.engine.host(p.hostId)) throw new Error('请选择主机');
    if (!this.online) throw new Error('网络尚未连接');
    if (this.entries.size >= MAX_SESSIONS) throw new Error('请先关闭一个终端');
    const entry = { id: randomUUID(), hostId: p.hostId, cols: dimension(p.cols, 480, 80), rows: dimension(p.rows, 256, 24) };
    this.entries.set(entry.id, entry);
    try {
      this.persist();
      await this.connect(entry);
      return this.snapshot(entry);
    } catch (error) {
      this.close(entry.id);
      throw error;
    }
  }

  async connect(entry, retry = false) {
    const attempt = {};
    clearTimeout(entry.timer);
    delete entry.timer;
    entry.attempt = attempt;
    entry.status = 'connecting';
    entry.error = '';
    this.changed();
    try {
      const result = await this.engine.terms.open({ hostId: entry.hostId, cols: entry.cols, rows: entry.rows },
        { interactive: !retry || this.visible });
      if (entry.attempt !== attempt || !this.online) {
        this.engine.terms.dismiss(result.sid);
        throw new Error('已断开连接');
      }
      if (result.status !== 'open') {
        this.engine.terms.dismiss(result.sid);
        throw new Error('终端已断开');
      }
      entry.coreId = result.sid;
      entry.status = 'open';
      entry.lost = false;
      entry.tmux = result.tmux;
      entry.retry = 0;
    } catch (error) {
      if (entry.attempt === attempt) {
        entry.error = error.message;
        if (retry && (!this.online || !fatalAuth(error))) this.schedule(entry);
        else entry.status = 'closed';
      }
      throw error;
    } finally {
      if (entry.attempt === attempt) { delete entry.attempt; this.changed(); }
    }
  }

  async reconnect(id) {
    if (!this.online) throw new Error('网络尚未连接');
    const entry = this.get(id);
    if (entry.status === 'open' || entry.attempt) return this.snapshot(entry);
    await this.connect(entry);
    return this.snapshot(entry);
  }

  lost(coreId) {
    const entry = this.byCore(coreId);
    if (!entry) return;
    delete entry.coreId;
    this.releaseOutput(entry.id);
    this.engine.terms.dismiss(coreId);
    entry.error = 'SSH 连接已断开';
    this.schedule(entry);
  }

  networkChanged(online) {
    this.online = online;
    for (const entry of this.entries.values()) {
      if (!online && entry.coreId) this.lost(entry.coreId);
      else if (entry.status === 'reconnecting') {
        clearTimeout(entry.timer);
        delete entry.timer;
        if (online && !entry.attempt) {
          entry.retry = 0;
          void this.connect(entry, true).catch(() => {});
        }
      }
    }
  }

  schedule(entry) {
    if (!this.entries.has(entry.id)) return;
    entry.status = 'reconnecting';
    const i = entry.retry || 0;
    entry.retry = i + 1;
    if (this.online) {
      entry.timer = setTimeout(() => {
        this.connect(entry, true).catch(() => {});
      }, delays[Math.min(i, delays.length - 1)]);
    } else entry.error = '网络已断开，正在等待网络恢复';
    this.changed();
  }

  byCore(coreId) {
    return [...this.entries.values()].find((entry) => entry.coreId === coreId);
  }

  close(id) {
    const entry = this.entries.get(id);
    if (!entry) return true;
    delete entry.attempt;
    clearTimeout(entry.timer);
    this.entries.delete(id);
    this.releaseOutput(id);
    if (entry.coreId) this.engine.terms.dismiss(entry.coreId);
    this.persist();
    this.changed();
    return true;
  }

  suspend() {
    this.releaseOutput();
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      delete entry.attempt;
      const coreId = entry.coreId;
      delete entry.coreId;
      if (coreId) this.engine.terms.dismiss(coreId);
      entry.status = 'closed';
      entry.lost = true;
    }
    this.persist();
  }

  attach(id) {
    const entry = this.get(id);
    if (this.visible && entry.coreId) {
      const core = this.engine.terms.get(entry.coreId);
      this.output.attach({ id, backlog: () => core.backlog(), get stream() { return core.stream; } });
    }
    return entry.coreId || null;
  }

  releaseOutput(id) {
    if (!id || id === this.output.session?.id) this.output.detach();
  }

  offer(data) {
    if (!this.visible) return;
    const entry = this.byCore(data.sid);
    if (entry) this.output.offer({ ...data, sid: entry.id });
  }

  write(id, data) {
    const entry = this.get(id);
    if (!entry.coreId) return false;
    return this.engine.handle('term.write', { sid: entry.coreId, data });
  }

  resize(id, cols, rows) {
    const entry = this.get(id);
    const dimensions = [dimension(cols, 480, 80), dimension(rows, 256, 24)];
    if (entry.cols === dimensions[0] && entry.rows === dimensions[1]) return true;
    [entry.cols, entry.rows] = dimensions;
    this.persist();
    if (!entry.coreId) return true;
    return this.engine.handle('term.resize', { sid: entry.coreId, cols: entry.cols, rows: entry.rows });
  }
}

module.exports = { MobileTerminals };
