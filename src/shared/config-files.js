// @ts-check
'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

function stage(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
  } catch (error) { discard(file); throw error; }
}

function discard(file) {
  if (file) { try { fs.unlinkSync(file); } catch {} }
}

// Prepare all writes before publishing. Only earlier renames need rollback
// if a later rename fails. Keep a backup when its restoration fails.
function writeJsonFiles(entries) {
  const transaction = randomUUID();
  const staged = entries.map(([file, data]) => ({
    file, data, tmp: `${file}.${transaction}.tmp`, backup: '', published: false, prepared: false,
  }));
  try {
    for (const [index, item] of staged.entries()) {
      stage(item.tmp, JSON.stringify(item.data, null, 2));
      item.prepared = true;
      if (index === staged.length - 1) continue;
      let original;
      try { original = fs.readFileSync(item.file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (original) {
        const backup = `${item.tmp}.backup`;
        stage(backup, original);
        item.backup = backup;
      }
    }
    for (const item of staged) {
      fs.renameSync(item.tmp, item.file);
      item.published = true;
    }
  } catch (error) {
    const failures = [];
    for (const item of [...staged].reverse()) {
      if (!item.published) continue;
      try {
        if (item.backup) fs.renameSync(item.backup, item.file);
        else fs.unlinkSync(item.file);
      } catch (restoreError) {
        failures.push(restoreError);
        item.backup = '';
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], '保存配置失败，且无法恢复原文件：' + failures[0].message);
    }
    throw error;
  } finally {
    for (const item of staged) {
      if (item.prepared && !item.published) discard(item.tmp);
      discard(item.backup);
    }
  }
}

module.exports = { writeJsonFiles };
