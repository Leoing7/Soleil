'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MINUTES_TO_KEEP = 48 * HOUR;
const HOURS_TO_KEEP = 30 * 24 * HOUR;
const FIELDS = ['up', 'down', 'total'];
const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const timeBucket = (time, width) => Math.floor(time / width) * width;
const counters = (stats = {}) => Object.fromEntries(FIELDS.map((key) => [key, count(stats[key])]));

const fileId = (id) => 'tunnel-' + crypto.createHash('sha256').update(String(id)).digest('hex');
const trafficFile = /^tunnel-[a-f0-9]{64}(?:\.zero)?\.json$/;


function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function atomicJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

function readBuckets(rows) {
  const map = new Map();
  if (Array.isArray(rows)) for (const row of rows) {
    if (Array.isArray(row) && Number.isSafeInteger(row[0])) map.set(row[0], [count(row[1]), count(row[2])]);
  }
  return map;
}

function bump(map, time, up, down) {
  const [previousUp, previousDown] = map.get(time) || [0, 0];
  map.set(time, [previousUp + up, previousDown + down]);
}

class TrafficHistory {
  constructor(baseDir, { now = Date.now, onError = () => {} } = {}) {
    this.dir = baseDir && path.join(baseDir, 'traffic');
    this.now = now;
    this.onError = onError;
    this.entries = new Map();
  }

  entry(id) {
    if (this.entries.has(id)) return this.entries.get(id);
    const file = this.dir && path.join(this.dir, fileId(id) + '.json');
    const zeroFile = this.dir && path.join(this.dir, fileId(id) + '.zero.json');
    const saved = readJson(file);
    const zero = counters(readJson(zeroFile) || {});
    const sums = counters(saved?.sums);
    // A user can clear midway through a sample. Its durable origin may be newer than a minute sample.
    for (const key of FIELDS) sums[key] = Math.max(sums[key], zero[key]);
    const entry = {
      file, zeroFile, zero, sums, cursor: counters(),
      minutes: readBuckets(saved?.minutes), hours: readBuckets(saved?.hours),
      lastPrune: -Infinity, lastWrite: saved?.at ?? -Infinity, dirty: false,
    };
    this.entries.set(id, entry);
    return entry;
  }

  prune(entry, now) {
    const minute = timeBucket(now, MINUTE);
    if (entry.lastPrune === minute) return;
    entry.lastPrune = minute;
    const toHours = minute - MINUTES_TO_KEEP;
    const forget = timeBucket(now, HOUR) - HOURS_TO_KEEP;
    for (const [time, [up, down]] of entry.minutes) {
      if (time >= toHours) continue;
      bump(entry.hours, timeBucket(time, HOUR), up, down);
      entry.minutes.delete(time);
      entry.dirty = true;
    }
    for (const time of entry.hours.keys()) {
      if (time >= forget) continue;
      entry.hours.delete(time);
      entry.dirty = true;
    }
  }

  save(entry, now) {
    if (!entry.dirty || !entry.file || now - entry.lastWrite < MINUTE) return;
    entry.lastWrite = now;
    const buckets = (map) => [...map].map(([time, [up, down]]) => [time, up, down]);
    try {
      atomicJson(entry.file, { at: now, sums: entry.sums, minutes: buckets(entry.minutes), hours: buckets(entry.hours) });
      entry.dirty = false;
    } catch (err) { this.onError(err); }
  }

  observe(id, stats) {
    const entry = this.entry(id);
    const now = this.now();
    const next = counters(stats);
    const delta = {};
    for (const key of FIELDS) {
      delta[key] = next[key] < entry.cursor[key] ? next[key] : next[key] - entry.cursor[key];
      entry.sums[key] += delta[key];
    }
    entry.cursor = next;
    if (delta.up || delta.down) bump(entry.minutes, timeBucket(now, MINUTE), delta.up, delta.down);
    entry.dirty ||= !!(delta.up || delta.down || delta.total);
    this.prune(entry, now);
    this.save(entry, now);
  }

  query(id, hours = 24) {
    if (![24, 7 * 24, 30 * 24].includes(hours)) throw new Error('无效的流量时间范围');
    const entry = this.entry(id);
    const now = this.now();
    this.prune(entry, now);
    const start = timeBucket(now - hours * HOUR, hours === 24 ? MINUTE : HOUR);
    const width = hours === 24 ? 15 * MINUTE : hours === 7 * 24 ? 2 * HOUR : 6 * HOUR;
    const bins = new Map();
    for (const bucket of [entry.hours, entry.minutes]) for (const [time, [up, down]] of bucket) {
      if (time >= start && time <= now) bump(bins, timeBucket(time, width), up, down);
    }
    let up = 0;
    let down = 0;
    const points = [];
    for (let at = timeBucket(start, width); at <= now; at += width) {
      const [u, d] = bins.get(at) || [0, 0];
      up += u;
      down += d;
      points.push({ at, up: u, down: d });
    }
    return { points, up, down };
  }

  display(id) {
    const { sums, zero } = this.entry(id);
    return Object.fromEntries(FIELDS.map((key) => [key, sums[key] - zero[key]]));
  }

  clear(id) {
    const entry = this.entry(id);
    const origin = { ...entry.sums };
    if (entry.zeroFile) atomicJson(entry.zeroFile, origin);
    entry.zero = origin;
    return this.display(id);
  }

  keep(ids) {
    if (!this.dir) return;
    const live = new Set(ids.map(fileId));
    let files;
    try { files = fs.readdirSync(this.dir); }
    catch (err) { if (err.code !== 'ENOENT') this.onError(err); return; }
    for (const name of files) {
      if (!trafficFile.test(name) || live.has(name.split('.')[0])) continue;
      this.unlink(path.join(this.dir, name));
    }
  }

  unlink(file) {
    try { fs.unlinkSync(file); }
    catch (err) { if (err.code !== 'ENOENT') this.onError(err); }
  }

  remove(id) {
    const entry = this.entry(id);
    for (const file of [entry.file, entry.zeroFile]) if (file) this.unlink(file);
    this.entries.delete(id);
  }
}

module.exports = { TrafficHistory };
