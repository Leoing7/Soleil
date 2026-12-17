'use strict';
const LEVELS = { read: 0, control: 1, full: 2 };
const LEVEL_NAMES = { read: '只读', control: '可以开关隧道', full: '完全管理' };
const OUT_MAX = 32 * 1024;
const LIST_MAX = 500;
const PROXY_TYPES = new Set(['dynamic', 'rdynamic']);
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);

const hostTrustKey = (kind, target, hostId) => JSON.stringify([kind, target, hostId]);

class ToolError extends Error {}

module.exports = { LEVELS, LEVEL_NAMES, OUT_MAX, LIST_MAX, PROXY_TYPES, fmtBytes, hostTrustKey, ToolError };
