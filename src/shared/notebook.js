'use strict';
// Notebook passwords use the configuration store's codec. Export metadata and passwords
// separately, so only the caller building an encrypted envelope can collect the latter.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KINDS = new Set(['cmd', 'secret', 'note']);
const MAX_ITEMS = 2000;
const TEXT_MAX = 20000;
const SECRET_MAX = 4096;

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64 && !/[^A-Za-z0-9_-]/.test(v);
const validSecret = (v) => typeof v === 'string' && v.length > 0 && v.length <= SECRET_MAX;
const timestamp = (v, fallback) => Number.isSafeInteger(v) && v >= 0 && v <= 8.64e15 ? v : fallback;
const secretKey = (id) => 'nb:' + id + ':secret';
const bookData = (items) => ({ version: 1, items });

function hostRef(value) {
  const ref = str(value, 64);
  // The notebook UI uses a pipe to separate the two IDs.
  // eslint-disable-next-line no-control-regex
  return /[|\x00-\x1f\x7f-\x9f]/.test(ref) ? '' : ref;
}

function entryFields(input) {
  const { id, kind, createdAt, updatedAt } = input;
  const machine = hostRef(input.machine);
  return {
    id, kind,
    title: str(input.title, 200).trim(),
    text: str(input.text, TEXT_MAX),
    user: kind === 'secret' ? str(input.user, 200).trim() : '',
    machine,
    hostId: machine ? hostRef(input.hostId) : '',
    createdAt,
    updatedAt,
  };
}

function cleanEntry(input) {
  if (!validId(input?.id) || !KINDS.has(input.kind)) return null;
  const item = entryFields(input);
  if (item.kind === 'cmd' ? !item.text.trim() : !item.title) return null;
  item.createdAt = timestamp(item.createdAt, 0);
  item.updatedAt = Math.max(item.createdAt, timestamp(item.updatedAt, item.createdAt));
  return item;
}

class Notebook {
  constructor(dir, codec) {
    this.file = path.join(dir, 'notebook.json');
    this.codec = codec;
    this.items = [];
    this.loadFailed = false;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(data?.items) || (data.version !== undefined && data.version !== 1)) {
        this.loadFailed = true;
        return;
      }
      const ids = new Set();
      for (const raw of data.items) {
        const item = cleanEntry(raw);
        if (!item || ids.has(item.id)) continue;
        if (item.kind === 'secret' && typeof raw.secret === 'string' && raw.secret) item.secret = raw.secret;
        ids.add(item.id);
        this.items.push(item);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.loadFailed = true;
    }
  }

  _checkWritable() {
    if (this.loadFailed) throw new Error('无法读取本机笔记本，无法保存更改');
  }

  _save(items) {
    this._checkWritable();
    const tmp = this.file + '.' + newId() + '.tmp';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, JSON.stringify(bookData(items), null, 1)); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.file);
    } finally { try { fs.unlinkSync(tmp); } catch {} }
    this.items = items;
  }

  // Secrets imported from another profile arrive as raw: values; seal them with this codec.
  resealRaw() {
    if (this.loadFailed) return 0;
    let n = 0;
    const items = this.items.map((item) => {
      if (item.kind !== 'secret' || typeof item.secret !== 'string' || !item.secret.startsWith('raw:')) return item;
      const value = this._open(item);
      if (value === undefined) return item;
      try { n++; return { ...item, secret: this._seal(value) }; } catch { n--; return item; }
    });
    if (n) this._save(items);
    return n;
  }

  _view(item) { return { ...entryFields(item), hasSecret: !!item.secret }; }

  _seal(value) {
    try {
      const sealed = this.codec.seal(value);
      if (typeof sealed === 'string' && sealed && sealed !== value) return sealed;
    } catch {}
    throw new Error('无法加密笔记本密码');
  }

  _open(item) {
    try {
      const value = this.codec.open(item.secret);
      if (validSecret(value)) return value;
    } catch {}
    return undefined;
  }

  list() { return this.items.map((x) => this._view(x)); }

  exportItems() { return this.items.map(entryFields); }

  forEachExportSecret(items, addSecret) {
    const selected = new Set(items.filter((x) => x.kind === 'secret').map((x) => x.id));
    for (const item of this.items) {
      if (item.kind !== 'secret' || !item.secret || !selected.has(item.id)) continue;
      const value = this._open(item);
      if (value !== undefined) addSecret(secretKey(item.id), value);
    }
  }

  // Build a sealed snapshot. ConfigStore writes it in the same transaction as the other sections.
  stageImport(rows, secrets, mode) {
    this._checkWritable();
    if (rows.length > MAX_ITEMS) throw new Error('导入的笔记本最多可包含 ' + MAX_ITEMS + ' 条');
    const incoming = new Map();
    for (const raw of rows) {
      const item = cleanEntry(raw);
      if (item && !incoming.has(item.id)) incoming.set(item.id, item);
    }
    const skipped = rows.length - incoming.size;
    // An explicit empty list can clear the notebook. An entirely invalid list cannot.
    if (rows.length && !incoming.size) return { skipped, count: 0, secrets: 0, removed: [], write: null };

    const current = new Map(this.items.map((item) => [item.id, item]));
    const next = mode === 'replace' ? new Map() : new Map(current);
    const applied = [...incoming.values()].filter((item) => mode !== 'merge' || !current.has(item.id));
    const total = next.size + applied.filter((item) => !next.has(item.id)).length;
    if (total > MAX_ITEMS) throw new Error('最多保存 ' + MAX_ITEMS + ' 条笔记本内容');

    let sealed = 0;
    for (const item of applied) {
      const key = secretKey(item.id);
      const value = item.kind === 'secret' && secrets && Object.hasOwn(secrets, key) ? secrets[key] : undefined;
      if (validSecret(value)) { item.secret = this._seal(value); sealed++; }
      next.set(item.id, item);
    }
    const removed = mode === 'replace' ? [...current.keys()].filter((id) => !next.has(id)) : [];
    const write = applied.length || removed.length ? { file: this.file, data: bookData([...next.values()]) } : null;
    return { skipped, count: applied.length, secrets: sealed, removed, write };
  }

  acceptImport(write) { this.items = write.data.items; }

  // `secret`: undefined keeps the stored password, '' clears it.
  save(input, secret) {
    const kind = KINDS.has(input.kind) ? input.kind : 'note';
    const cur = input.id ? this.items.find((x) => x.id === input.id) : null;
    if (!cur && this.items.length >= MAX_ITEMS) throw new Error('最多保存 ' + MAX_ITEMS + ' 条');
    const now = Date.now();
    const item = entryFields({ ...input, id: cur ? cur.id : newId(), kind, createdAt: cur ? cur.createdAt : now, updatedAt: now });
    if (kind === 'cmd' && !item.text.trim()) throw new Error('请填写指令');
    if (kind !== 'cmd' && !item.title) throw new Error('请填写标题');
    if (kind === 'secret') {
      if (secret === undefined && cur?.secret) item.secret = cur.secret;
      else if (secret) {
        if (!validSecret(secret)) throw new Error('密码最多 ' + SECRET_MAX + ' 字符');
        item.secret = this._seal(secret);
      }
    }
    const items = cur ? this.items.map((x) => x === cur ? item : x) : [item, ...this.items];
    this._save(items);
    return this._view(item);
  }

  delete(id) {
    const items = this.items.filter((x) => x.id !== id);
    if (items.length === this.items.length) return false;
    this._save(items);
    return true;
  }

  secret(id) {
    const item = this.items.find((x) => x.id === id && x.kind === 'secret');
    if (!item?.secret) throw new Error('没有保存密码');
    const value = this._open(item);
    if (value === undefined) throw new Error('无法解密，可能来自另一台电脑');
    return value;
  }
}

module.exports = { Notebook };
