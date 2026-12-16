// @ts-check
'use strict';

function rdpText(value, label, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()) ||
      Array.from(value).some((ch) => ch < ' ' || ch === '\x7f' || ch === '\u2028' || ch === '\u2029')) {
    throw new Error(`${label}无效`);
  }
  return value;
}

const validPort = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;
const validAlias = (alias) => typeof alias === 'string' && alias.length >= 1 && alias.length <= 64 &&
  !/[^A-Za-z0-9._-]/.test(alias) && alias !== '.' && alias !== '..';

function windowsPath(value, exe = true) {
  rdpText(value, 'Windows 路径', 512, true);
  if (!/^[A-Z]:\\/i.test(value)) throw new Error('请输入 Windows 盘符开头的绝对路径');
  const parts = value.slice(3).split('\\');
  if (!exe && parts.at(-1) === '') parts.pop();
  if (parts.some((part) => !part || /[<>|"?:*/]/.test(part) || /[ .]$/.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part)) ||
      (exe && !/\.exe$/i.test(value))) throw new Error('Windows 路径无效');
  return value;
}

function appFields(app) {
  return {
    name: rdpText(app?.name, '应用名称', 256, true),
    path: windowsPath(app?.path),
    args: rdpText(app?.args === undefined ? '' : app.args, '启动参数', 1024),
    workingDir: app?.workingDir === undefined || app.workingDir === '' ? '' : windowsPath(app.workingDir, false),
  };
}

module.exports = { rdpText, validPort, validAlias, windowsPath, appFields };
