'use strict';
// The GUI's configuration store: secrets sealed with Electron safeStorage
// (macOS Keychain / Windows DPAPI). Falls back to the plain codec where that is unavailable.
const { safeStorage } = require('electron');
const { ConfigStore, RAW, newId, DEFAULT_SETTINGS } = require('../shared/configstore');

const SAFE = {
  name: 'safeStorage',
  seal: (v) => (safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(v).toString('base64') : RAW.seal(v)),
  open: (v) => (v.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(v.slice(4), 'base64')) : RAW.open(v)),
};

// SSHDECK_NO_KEYCHAIN=1 (automated UI tests): never touch the keychain, whose access prompt would
// block the main process on a newly signed build.
class Store extends ConfigStore {
  constructor(dir, options = {}) {
    super(dir, process.env.SSHDECK_NO_KEYCHAIN === '1' ? RAW : SAFE, { sshPrimary:true, ...options });
    try { this.resealRaw(); } catch { /* keychain refused: they stay raw until the next start */ }
  }
}

function notebookCodec(isPackaged) {
  if (!isPackaged && process.env.SSHDECK_NO_KEYCHAIN === '1') return RAW;
  return {
    open: SAFE.open,
    seal(value) {
      if (!safeStorage.isEncryptionAvailable() ||
          (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')) {
        throw new Error('系统密码保护不可用');
      }
      return 'enc:' + safeStorage.encryptString(value).toString('base64');
    },
  };
}

module.exports = { Store, newId, DEFAULT_SETTINGS, notebookCodec };
