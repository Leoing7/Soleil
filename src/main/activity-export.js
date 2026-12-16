// @ts-check
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { documentDestination } = require('./known-folders');

const STRINGS = ['kind', 'hostId', 'host', 'text', 'op', 'direction', 'toHostId', 'via', 'status', 'error', 'source', 'client'];
const NUMBERS = ['t', 'files', 'bytes'];
const FLAGS = ['approx', 'sudo', 'pack', 'verify'];
const ARRAY_FIELDS = ['names', 'paths'];
const FIELDS = ['t', ...STRINGS, ...ARRAY_FIELDS, 'files', 'bytes', ...FLAGS];

function exportEntry(entry) {
  if (!entry || !['cmd', 'file', 'transfer'].includes(entry.kind)) throw new Error('操作记录格式无效');
  const result = {};
  for (const field of STRINGS) if (typeof entry[field] === 'string') result[field] = entry[field].slice(0, 4096);
  for (const field of NUMBERS) if (Number.isFinite(entry[field])) result[field] = entry[field];
  for (const field of FLAGS) if (typeof entry[field] === 'boolean') result[field] = entry[field];
  for (const field of ARRAY_FIELDS) {
    if (Array.isArray(entry[field])) result[field] = entry[field].slice(0, 100).filter((value) => typeof value === 'string').map((value) => value.slice(0, 4096));
  }
  return result;
}

function csvCell(value) {
  let text = Array.isArray(value) ? value.join('、') : String(value ?? '');
  if (/^[\p{White_Space}\p{Cf}]*[=+@-]|^\p{Cc}/u.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function serializeActivity(format, entries) {
  if (!['csv', 'json'].includes(format) || !Array.isArray(entries) || entries.length > 1000) throw new Error('操作记录导出请求无效');
  const rows = entries.map(exportEntry);
  return format === 'json' ? JSON.stringify(rows, null, 2) + '\n'
    : '\ufeff' + [FIELDS, ...rows.map((row) => FIELDS.map((field) => row[field]))]
      .map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function writeExport(file, format, content) {
  if (!path.isAbsolute(file) || file.includes('\0') || path.extname(file).toLowerCase() !== '.' + format) {
    throw new Error('导出文件路径无效');
  }
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error('选择普通文件作为导出目标');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path.join(path.dirname(file), `.sshdeck-activity-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content, 'utf8'); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}

async function saveActivity({ app, dialog, parent, continueSession }, { format, entries } = {}) {
  const content = serializeActivity(format, entries);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const result = await dialog.showSaveDialog(parent, {
    ...documentDestination(app, `ssh-deck-activity-${stamp}.${format}`, '导出操作记录'),
    filters: [{ name: format.toUpperCase(), extensions: [format] }],
  });
  continueSession();
  if (result.canceled || !result.filePath) return null;
  writeExport(result.filePath, format, content);
  return { path: result.filePath, count: entries.length };
}

module.exports = { serializeActivity, saveActivity };
