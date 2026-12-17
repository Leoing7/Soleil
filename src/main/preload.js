'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CHANNELS = new Set([
  'core', 'cfg:get', 'cfg:saveHost', 'cfg:deleteHost', 'cfg:saveTunnel', 'cfg:deleteTunnel', 'cfg:reorder',
  'cfg:batchUpdateTunnels', 'cfg:batchDeleteTunnels',
  'cfg:batchTunnels', 'cfg:setSettings', 'cfg:forgetHostKey', 'cfg:sshConfigPreview', 'cfg:sshConfigImport', 'cfg:export', 'cfg:importOpen', 'cfg:importApply', 'cfg:proxyCredential', 'cfg:saveRemote', 'cfg:deleteRemote',
  'rdp:clients', 'rdp:launch', 'rdp:export', 'rdp:prefsGet', 'rdp:prefsSave',
  'dev:list', 'dev:save', 'dev:delete', 'dev:forgetPassword', 'dev:connect', 'dev:focus', 'dev:disconnect', 'dev:reach', 'dev:wake', 'dev:export', 'dev:import',
  'security:status', 'security:save', 'security:lock',
  'app:openLocalTunnel', 'share:interfaces', 'share:start', 'share:stop', 'share:status',
  'cfg:sshHostPreview','cfg:sshIncludePreview','cfg:sshIncludeApply','cfg:sshDismiss','cfg:sshUndo','cfg:sshEnable','cfg:sshForwards','cfg:sshRelink',
  'cfg:keyNote', 'cfg:batchHosts', 'cfg:duplicateHost', 'cfg:sshExportPreview', 'cfg:sshExportApply', 'app:openVscode',
  'cfg:mcpKey', 'cfg:mcpInfo', 'cfg:mcpTest', 'rt:info', 'rt:latest', 'rt:prepare', 'rt:import',
  'dlg:openFiles', 'dlg:openDir', 'dlg:message', 'app:info', 'app:metrics', 'app:lightMode', 'app:quitAll',
  'app:openExternal', 'app:openPath', 'app:showItem', 'app:pendingPrompts', 'clip:write', 'clip:read', 'clip:readImage', 'clip:uploadImage', 'activity:export', 'app:ready',
  'app:openFilesWindow', 'app:openWindow', 'app:focusMain', 'edit:open', 'edit:list', 'edit:close', 'preview:pdf', 'term:export', 'term:logDir', 'nb:list', 'nb:save', 'nb:delete', 'nb:reveal', 'nb:copySecret', 'nb:typeSecret',
]);
const EVENTS = new Set(['core:event', 'core:status', 'cfg:changed', 'term:data', 'nav', 'rt:progress', 'nb:changed', 'share:ended', 'dev:changed', 'dev:sessions']);

contextBridge.exposeInMainWorld('deck', {
  platform: process.platform,
  invoke: (ch, ...args) => {
    if (!CHANNELS.has(ch)) return Promise.reject(new Error(`channel ${ch} not allowed`));
    return ipcRenderer.invoke(ch, ...args);
  },
  core: (method, params) => ipcRenderer.invoke('core', method, params || {}),
  share: {
    interfaces: () => ipcRenderer.invoke('share:interfaces'),
    start: (options) => ipcRenderer.invoke('share:start', options),
    stop: (id) => ipcRenderer.invoke('share:stop', id),
    status: (id) => ipcRenderer.invoke('share:status', id),
  },
  on: (ch, fn) => {
    if (!EVENTS.has(ch)) throw new Error(`event ${ch} not allowed`);
    const h = (_e, ...a) => fn(...a);
    ipcRenderer.on(ch, h);
    return () => ipcRenderer.removeListener(ch, h);
  },
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
});
