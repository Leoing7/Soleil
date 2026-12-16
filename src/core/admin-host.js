'use strict';

const { detect } = require('./shellfs');
const { shq } = require('./rexec');

const platforms = new WeakMap();

function commandOk(result) {
  return result.code === 0 && !result.signal && !result.timedOut && !result.truncated;
}

function commandProblem(result) {
  if (result.timedOut) return '命令执行超时';
  if (result.truncated) return '命令输出不完整';
  return String(result.stderr || result.stdout || '命令未成功完成').trim().slice(0, 300);
}

function serverPlatform(conn) {
  if (!platforms.has(conn)) {
    const found = (async () => {
      if (await detect(conn) === 'windows') return 'Windows';
      const result = await conn.exec('uname -s', { timeoutMs: 10000, maxBytes: 4096 });
      if (!commandOk(result)) throw new Error('无法识别远端系统。' + commandProblem(result));
      return result.stdout.trim();
    })().catch((err) => { platforms.delete(conn); throw err; });
    platforms.set(conn, found);
  }
  return platforms.get(conn);
}

const shCommand = (script) => 'sh -c ' + shq(script);

module.exports = { commandOk, commandProblem, serverPlatform, shCommand };
