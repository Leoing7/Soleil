// @ts-check
import { coreFor, featuresOf } from '../store.js';

const deck = window.deck;

export const join = (a, b) => (a.endsWith('/') ? a + b : `${a}/${b}`);
export const parent = (p) => { if (p === '/' || !p) return '/'; const i = p.replace(/\/+$/, '').lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
export const baseName = (p) => p.replace(/\/+$/, '').split('/').pop() || '/';
// A name typed for a new or renamed item: one path segment, so 「重命名」 cannot move it elsewhere.
/** @param {string | null} raw @returns {{ name: string } | { error: string }} */
export const entryName = (raw) => {
  const name = String(raw ?? '').trim();
  if (!name) return { error: '名称不能为空' };
  if (name.includes('/') || name.includes('\0')) return { error: '名称不能包含 /' };
  if (name === '.' || name === '..') return { error: '名称不能是 . 或 ..' };
  return { name };
};
export const isDir =(e) => e.type === 'd' || (e.type === 'l' && e.target === 'd');
export const canChmod = (e) => e.type !== 'l';
export const LINK_CHMOD_UNSUPPORTED = '软链接不支持修改权限';
export const call = (tab, method, params) => coreFor(tab.target, method, params);
export const mod = (e) => (deck.platform === 'darwin' ? e.metaKey : e.ctrlKey);
// What a core on a remote machine can do (an older one lacks root mode, packing, checks ...).
export const v4 = (tab) => { const f = featuresOf(tab.target); return !f || f.includes('fs.v4'); };
export const sudoP = (tab) => (tab.sudo ? { sudo: true } : {});
export const OLD_CORE = '该机器上的后台版本较旧，不支持统计文件夹，请先更新';
export const canSize = (tab) => { const f = featuresOf(tab.target); return !f || f.includes('fs.du'); };
