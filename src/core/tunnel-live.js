// @ts-check
'use strict';

// Live view of one tunnel's traffic while it runs: bytes per second for the last couple of minutes,
// the connections open now (where from, where to, how much each moved), the ones closed lately and
// the destinations used most. Kept in memory only; the hourly history is tunnel-traffic.js.

const SERIES = 150; // seconds, as many as a monitor chart shows
const RECENT = 40;
const TARGETS = 200;
const MAX_CONNS = 200;

/** @typedef {{ id: number, from: string, to: string, since: number, up: number, down: number, rateUp: number, rateDown: number, seenUp: number, seenDown: number, closedAt?: number, close: () => void }} Conn */
/** @typedef {{ to: string, conns: number, up: number, down: number, last: number }} Target */

const endpoint = (host, port) => {
  if (!host) return port ? `:${port}` : '';
  const h = String(host).replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  return port ? (h.includes(':') ? `[${h}]:${port}` : `${h}:${port}`) : h;
};

class LiveTraffic {
  constructor() {
    /** @type {Map<number, Conn>} */
    this.conns = new Map();
    /** @type {Conn[]} */
    this.recent = [];
    /** @type {Map<string, Target>} closed connections' totals by destination */
    this.targets = new Map();
    /** @type {{ at: number, up: number, down: number }[]} */
    this.series = [];
    this.seq = 0;
    this.timer = null;
    this.stats = null;
    this.base = { up: 0, down: 0 };
    this.last = null;
    this.peak = { up: 0, down: 0, at: 0 };
  }

  /** Begin sampling a tunnel's counters, once per second. */
  start(stats) {
    if (this.timer) return;
    this.stats = stats;
    this.base = { up: stats.up, down: stats.down };
    this.last = { up: stats.up, down: stats.down };
    this.series = [];
    this.peak = { up: 0, down: 0, at: 0 };
    this.timer = setInterval(() => this.sample(), 1000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const c of [...this.conns.values()]) c.close();
    this.last = null;
  }

  sample(now = Date.now()) {
    const s = this.stats;
    if (!s || !this.last) return;
    // a cleared display count resets nothing here: the counters themselves only grow
    const up = Math.max(0, s.up - this.last.up);
    const down = Math.max(0, s.down - this.last.down);
    this.last = { up: s.up, down: s.down };
    this.series.push({ at: now, up, down });
    if (this.series.length > SERIES) this.series.splice(0, this.series.length - SERIES);
    if (up > this.peak.up || down > this.peak.down) {
      this.peak = { up: Math.max(this.peak.up, up), down: Math.max(this.peak.down, down), at: now };
    }
    for (const c of this.conns.values()) {
      c.rateUp = c.up - c.seenUp;
      c.rateDown = c.down - c.seenDown;
      c.seenUp = c.up;
      c.seenDown = c.down;
    }
  }

  /** A new connection through the tunnel. @param {{ from?: string, to?: string }} info @returns {Conn} */
  open({ from = '', to = '' } = {}) {
    const conn = /** @type {Conn} */ ({ id: ++this.seq, from, to, since: Date.now(), up: 0, down: 0, rateUp: 0, rateDown: 0, seenUp: 0, seenDown: 0 });
    let open = true;
    conn.close = () => {
      if (!open) return;
      open = false;
      this.conns.delete(conn.id);
      conn.closedAt = Date.now();
      this.recent.unshift(conn);
      if (this.recent.length > RECENT) this.recent.length = RECENT;
      const key = conn.to || '—';
      const t = this.targets.get(key) || { to: key, conns: 0, up: 0, down: 0, last: 0 };
      t.conns++;
      t.up += conn.up;
      t.down += conn.down;
      t.last = conn.closedAt;
      this.targets.delete(key);
      this.targets.set(key, t);
      if (this.targets.size > TARGETS) this.targets.delete(this.targets.keys().next().value);
    };
    this.conns.set(conn.id, conn);
    return conn;
  }

  snapshot() {
    const pick = ({ id, from, to, since, up, down, rateUp, rateDown, closedAt }) => ({ id, from, to, since, up, down, rateUp, rateDown, ...(closedAt ? { closedAt } : {}) });
    const active = [...this.conns.values()];
    const targets = new Map([...this.targets].map(([k, v]) => [k, { ...v, active: 0 }]));
    for (const c of active) {
      const key = c.to || '—';
      const t = targets.get(key) || { to: key, conns: 0, up: 0, down: 0, last: 0, active: 0 };
      t.conns++;
      t.active++;
      t.up += c.up;
      t.down += c.down;
      t.last = Date.now();
      targets.set(key, t);
    }
    const tail = this.series.slice(-2);
    const rate = this.timer && tail.length ? {
      up: Math.round(tail.reduce((a, p) => a + p.up, 0) / tail.length),
      down: Math.round(tail.reduce((a, p) => a + p.down, 0) / tail.length),
    } : { up: 0, down: 0 };
    const s = this.stats || { up: 0, down: 0 };
    return {
      rate,
      peak: this.peak,
      session: { up: Math.max(0, s.up - this.base.up), down: Math.max(0, s.down - this.base.down) },
      series: this.series.slice(),
      active: active.length,
      conns: active.sort((a, b) => (b.rateUp + b.rateDown) - (a.rateUp + a.rateDown) || (b.up + b.down) - (a.up + a.down))
        .slice(0, MAX_CONNS).map(pick),
      recent: this.recent.map(pick),
      targets: [...targets.values()].sort((a, b) => (b.up + b.down) - (a.up + a.down)).slice(0, 20),
    };
  }
}

module.exports = { LiveTraffic, endpoint, SERIES };
