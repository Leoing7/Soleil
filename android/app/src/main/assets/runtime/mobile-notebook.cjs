'use strict';
const MAX_ITEMS = 2000;
const MAX_SECRET = 4096;
const kinds = new Set(['cmd', 'note', 'secret']);
const fields = { title: 200, text: 20_000, user: 200, machine: 64, hostId: 64 };
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function cleanEntry(input) {
  if (!input || !kinds.has(input.kind) ||
      Object.hasOwn(input, 'secret') || Object.hasOwn(input, 'password')) throw new Error('笔记本条目无效');
  const entry = { kind: input.kind };
  for (const [key, limit] of Object.entries(fields)) {
    const value = input[key] === undefined ? '' : input[key];
    if (typeof value !== 'string' || value.length > limit) throw new Error('笔记本字段无效');
    entry[key] = value;
  }
  if ([entry.machine, entry.hostId].some((value) => /[|\x00-\x1f\x7f-\x9f]/.test(value)) ||
      (entry.hostId && !entry.machine) ||
      !(entry.kind === 'cmd' ? entry.text.trim() : entry.title.trim())) throw new Error('笔记本字段无效');
  return entry;
}

function parsePairNotebook(rows) {
  if (rows === undefined) return undefined;
  if (!Array.isArray(rows) || rows.length > MAX_ITEMS) throw new Error('配对笔记本无效');
  const ids = new Set();
  return rows.map((row) => {
    const entry = cleanEntry(row);
    if (!isId(row.id) || ids.has(row.id)) throw new Error('配对笔记本条目 ID 无效');
    ids.add(row.id);
    for (const key of ['createdAt', 'updatedAt']) {
      const value = row[key] === undefined ? 0 : row[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > 8.64e15) throw new Error('配对笔记本时间无效');
      entry[key] = value;
    }
    return { id: row.id, ...entry };
  });
}

function pairNotebookSecrets(entries, declarations = {}) {
  const owners = new Set((entries || []).filter(({ kind }) => kind === 'secret').map(({ id }) => 'nb:' + id + ':secret'));
  const changes = [];
  for (const [key, value] of Object.entries(declarations)) {
    if (!key.startsWith('nb:')) continue;
    if (!owners.has(key) || typeof value !== 'string' || !value.length || value.length > MAX_SECRET) {
      throw new Error('配对笔记本凭据无效');
    }
    changes.push([key, value]);
  }
  return changes;
}

function saveEntry(book, store, input, secret, kind) {
  const entry = cleanEntry(input);
  const previous = input.id ? book.list().find(({ id }) => id === input.id) : null;
  if ((input.id !== undefined && (!previous || previous.kind !== entry.kind)) ||
      (kind === 'secret' ? entry.kind !== 'secret' : entry.kind === 'secret')) throw new Error('笔记本条目无效');
  const currentBinding = previous && previous.machine === entry.machine && previous.hostId === entry.hostId;
  const localBinding = entry.machine === 'local' && (entry.hostId === '' || store.data.hosts.some(({ id }) => id === entry.hostId));
  if (entry.machine && !currentBinding && !localBinding) throw new Error('请选择本机主机');
  if (secret !== undefined && (typeof secret !== 'string' || secret.length > MAX_SECRET)) throw new Error('密码字段无效');
  return book.save({ ...entry, id: previous?.id }, secret);
}

function createNotebook(dir, codec, store, terminals) {
  const { Notebook } = require('./src/shared/notebook');
  const { PW_PROMPT } = require('./src/core/activity');
  const book = new Notebook(dir, codec);
  return { book, handlers: {
    'notebook.list': () => book.list(),
    'notebook.save': ({ entry }) => saveEntry(book, store, entry),
    'notebook.saveSecret': ({ entry, secret }) => saveEntry(book, store, entry, secret, 'secret'),
    'notebook.delete': ({ id }) => isId(id) && book.delete(id),
    'notebook.readSecret': ({ id }) => book.secret(id),
    'notebook.sendSecret': ({ id, sid }) => {
      const item = book.list().find((row) => row.id === id && row.kind === 'secret');
      if (!item) throw new Error('密码不存在');
      const target = terminals.get(sid);
      const terminal = target.coreId && terminals.engine.terms.get(target.coreId);
      if ((item.machine && item.machine !== 'local') || (item.hostId && item.hostId !== target.hostId)) {
        throw new Error('密码属于另一台主机');
      }
      // A secret entry can only write to the current password prompt on its target session.
      if (target.status !== 'open' || terminal?.status !== 'open' || !PW_PROMPT.test(terminal.screenLine())) {
        throw new Error('当前终端未显示密码提示');
      }
      const value = book.secret(id);
      if (/[\x00-\x1f\x7f-\x9f]/.test(value)) throw new Error('此密码含终端控制字符');
      terminal.write(value + '\r', 'utf8', { source: 'secret' });
      return true;
    },
  } };
}

module.exports = { createNotebook, pairNotebookSecrets, parsePairNotebook };
