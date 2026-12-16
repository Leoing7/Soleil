'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { footprints } = require('../shared/footprint');
const { tunnelBatchConfigOptions, expectedTunnelGroup, expectedTunnelRunning, assertTunnelsRunning, assertTunnelsStopped } = require('../shared/config-validators');
const portable = require('./portable');
const noderuntime = require('../shared/noderuntime');
const { PW_PROMPT } = require('../core/activity');
const { safeName } = require('./termlog');
const { knownFolder, documentDestination } = require('./known-folders');
const { createSshExport } = require('./ssh-export');
const { createClipboardImages } = require('./clipboard-image');
const { saveActivity } = require('./activity-export');
const { createRdpLauncher } = require('./rdp-launch');
const { isRdpWrite } = require('../core/remoteapp');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';

// Talk to our own MCP endpoint the way an agent would: initialize, then tools/list.
async function mcpSelfTest(app, store) {
  const m = store.data.settings.mcp;
  if (!m.enabled) return { ok: false, error: 'MCP 服务未启用' };
  const url = `http://127.0.0.1:${m.port}/mcp`;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (m.requireKey) headers.Authorization = `Bearer ${store.mcpKey()}`;
  const t0 = Date.now();
  const post = async (body, sid) => {
    const r = await fetch(url, { method: 'POST', headers: sid ? { ...headers, 'Mcp-Session-Id': sid } : headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    if (!r.ok) throw new Error((j && j.error && (j.error.message || j.error)) || `HTTP ${r.status}`);
    return { j, sid: r.headers.get('mcp-session-id') };
  };
  try {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Soleil 自检', version: app.getVersion() } } });
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, init.sid);
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, init.sid);
    await fetch(url, { method: 'DELETE', headers: { ...headers, 'Mcp-Session-Id': init.sid } }).catch(() => {});
    return { ok: true, ms: Date.now() - t0, protocol: init.j.result.protocolVersion, tools: list.j.result.tools.map((t) => t.name) };
  } catch (err) {
    return { ok: false, error: err.cause ? `${err.message}（${err.cause.code || err.cause.message}）` : err.message };
  }
}

function validLocalTunnelUrl(value) {
  if (typeof value !== 'string') return false;
  const match = /^https?:\/\/(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/.exec(value);
  return !!match && match[0] === value && Number(match[1]) <= 65535;
}

const RUNTIME_BASES = new Set([...Object.values(noderuntime.MIRRORS).map((m) => m.base), noderuntime.UNOFFICIAL]);
const RUNTIME_TARGETS = [
  ...['x64', 'arm64'].flatMap((arch) => [
    { os: 'Windows', arch }, { os: 'Darwin', arch }, { os: 'Linux', arch, libc: { kind: 'musl' } },
  ]),
  ...['x64', 'arm64', 'armv7l', 'ppc64le', 's390x'].flatMap((arch) => [
    { os: 'Linux', arch }, { os: 'Linux', arch, libc: { kind: 'glibc', version: '2.17' } },
  ]),
].map(noderuntime.targetFor);

function runtimeTarget(target) {
  const fields = ['key', 'ext', 'indexKey', 'member', 'exe', 'line', 'windows'];
  const match = target && typeof target === 'object' && !Array.isArray(target)
    && RUNTIME_TARGETS.find((known) => fields.every((field) => target[field] === known[field]));
  if (!match || (target.base !== undefined && !RUNTIME_BASES.has(target.base))) throw new Error('Node.js 安装目标无效');
  return { ...match, ...(target.base === undefined ? {} : { base: target.base }) };
}

function registerIpc({
  app, ipcMain, dialog, shell, clipboard, net, appLock, activeSession = () => () => {},
  core, store, notebook, edits, termLog, pendingPrompts, share,
  getWindow, getState, senderWin, showWindow, createFilesWindow, createAuxWindow, openPdf,
  pushConfig, cfgChanged, applyLoginItem, enterLightMode, quitAll, rememberCopiedSecret, callWithLease, retireLeaseResult, send,
  takeLegacyImport = () => null,
}) {
  const blocked = new Set(['hello', 'config.set', 'core.shutdown']);
  ipcMain.handle('core', async (e, method, params) => {
    if (blocked.has(method) || (method === 'remote.call' && String(params?.method).startsWith('rdp.'))) throw new Error('not allowed');
    const recheck = activeSession();
    if (method === 'keys.rotate' || isRdpWrite(method)) params = { ...params, sessionEpoch: appLock.epoch };
    if (method === 'remote.call' && params?.method === 'keys.rotate') {
      params = { ...params, params: { ...params.params, sessionEpoch: appLock.epoch } };
    }
    const result = await callWithLease(e.sender, method, params);
    try { recheck(); }
    catch (err) { retireLeaseResult?.(e.sender, method, params, result); throw err; }
    return result;
  });
  const rdp = createRdpLauncher({ core, store, dialog, activeSession });
  ipcMain.handle('rdp:clients', () => rdp.clients());
  ipcMain.handle('rdp:launch', (_e, args) => rdp.launch(args));
  ipcMain.handle('rdp:export', (e, args) => rdp.exportFile(senderWin(e), args));
  ipcMain.handle('rdp:prefsGet', (_e, id) => rdp.getPrefs(id));
  ipcMain.handle('rdp:prefsSave', (_e, id, prefs) => rdp.savePrefs(id, prefs));
  ipcMain.handle('app:ready', () => ({ coreUp: core.connected, state: getState() }));
  ipcMain.handle('cfg:get', () => store.forRenderer());
  ipcMain.handle('security:status', () => appLock.view());
  ipcMain.handle('security:save', (_e, patch) => { const state = appLock.configure(patch); cfgChanged(); return state; });
  ipcMain.handle('security:lock', () => appLock.lock());
  ipcMain.handle('cfg:saveHost', async (_e, host, secrets, token) => { const h = store.upsertHost(host, secrets || {}, token); await pushConfig(); cfgChanged(); return h; });
  ipcMain.handle('cfg:batchHosts', async (_e, text, defaults, apply) => {
    const result = store.batchHosts(text, defaults, apply === true);
    if (result.added) { await pushConfig(); cfgChanged(); }
    return result;
  });
  ipcMain.handle('cfg:duplicateHost', async (_e, id, overrides, secrets, copyPasswords) => {
    const host = store.duplicateHost(id, overrides || {}, secrets || {}, copyPasswords === true);
    await pushConfig();
    cfgChanged();
    return host;
  });
  ipcMain.handle('cfg:deleteHost', async (_e, id) => { store.deleteHost(id); await pushConfig(); cfgChanged(); return true; });
  ipcMain.handle('cfg:saveTunnel', async (_e, t, secrets) => { const r = store.upsertTunnel(t, secrets || {}); await pushConfig(); cfgChanged(); return r; });
  ipcMain.handle('cfg:batchTunnels', async (_e, definitions) => {
    const result = store.batchTunnels(definitions);
    try { await pushConfig(); } finally { cfgChanged(); }
    return result;
  });
  ipcMain.handle('cfg:batchUpdateTunnels', async (_e, updates, options) => {
    if (expectedTunnelRunning(options)) {
      const recheck = activeSession();
      const state = await core.call('state.get', {});
      recheck();
      assertTunnelsRunning(Array.isArray(updates) ? updates.map((patch) => patch?.id) : updates, state.tunnels);
    }
    const result = store.batchUpdateTunnels(updates, options);
    try { await pushConfig(tunnelBatchConfigOptions(result, options)); } finally { cfgChanged(); }
    return result;
  });
  ipcMain.handle('cfg:batchDeleteTunnels', async (_e, ids, options) => {
    if (expectedTunnelGroup(options) !== undefined) {
      const recheck = activeSession();
      const state = await core.call('state.get', {});
      recheck();
      assertTunnelsStopped(ids, state.tunnels);
    }
    const result = store.batchDeleteTunnels(ids, options);
    try { await pushConfig(); } finally { cfgChanged(); }
    return result;
  });
  ipcMain.handle('cfg:deleteTunnel', async (_e, id) => { store.deleteTunnel(id); await pushConfig(); cfgChanged(); return true; });
  ipcMain.handle('cfg:reorder', async (_e, kind, ids) => { store.reorder(kind, ids); await pushConfig(); cfgChanged(); return true; });
  ipcMain.handle('cfg:setSettings', async (_e, patch) => {
    patch = patch || {};
    const s = store.setSettings(patch);
    if ('launchAtLogin' in patch) applyLoginItem();
    if (patch.mcp && s.mcp.enabled) store.mcpKey();
    if (patch.mcp || patch.activity) await pushConfig().catch(() => {});
    cfgChanged();
    return s;
  });
  // ---- built-in MCP server ----
  ipcMain.handle('cfg:mcpKey', async (_e, regenerate) => {
    const k = store.mcpKey(!!regenerate);
    if (regenerate) await pushConfig().catch(() => {});
    return k;
  });
  ipcMain.handle('cfg:mcpInfo', () => ({
    exe: process.execPath,
    shim: path.join(__dirname, '..', 'core', 'mcp-stdio.js'),
    claudeDesktopConfig: isMac ? '~/Library/Application Support/Claude/claude_desktop_config.json' : isWin ? '%APPDATA%\\Claude\\claude_desktop_config.json' : '~/.config/Claude/claude_desktop_config.json',
  }));
  ipcMain.handle('cfg:mcpTest', async () => mcpSelfTest(app, store));
  // ---- Node.js runtimes for remote machines (downloaded here, uploaded by the core) ----
  const rtDir = path.join(app.getPath('userData'), 'runtimes');
  const rtFetch = (url) => net.fetch(url, { cache: 'no-store', redirect: 'error' }); // Honors the system proxy.
  const rtMirror = (mirror) => typeof mirror === 'string' && Object.hasOwn(noderuntime.MIRRORS, mirror) ? mirror : 'official';
  ipcMain.handle('rt:info', (_e, input, mirror) => {
    const target = input == null || typeof input?.error === 'string' ? null : runtimeTarget(input);
    return {
      mirrors: Object.entries(noderuntime.MIRRORS).map(([id, m]) => ({ id, label: m.label })),
      base: noderuntime.baseFor(target, rtMirror(mirror)),
      cached: target ? noderuntime.cached(rtDir, target) : null,
    };
  });
  ipcMain.handle('rt:latest', async (_e, input, mirror) => {
    const target = runtimeTarget(input);
    mirror = rtMirror(mirror);
    const base = noderuntime.baseFor(target, mirror);
    try { return { base, ...(await noderuntime.latest(target, { mirror, fetchImpl: rtFetch })) }; } catch (err) { return { base, error: err.message }; }
  });
  ipcMain.handle('rt:prepare', (_e, target, mirror, job) => noderuntime.prepare(runtimeTarget(target), {
    dir: rtDir, mirror: rtMirror(mirror), fetchImpl: rtFetch,
    onProgress: (done, total) => send('rt:progress', { job, done, total }),
  }));
  ipcMain.handle('rt:import', async (_e, input) => {
    const target = runtimeTarget(input);
    const continueSession = activeSession();
    const r = await dialog.showOpenDialog(senderWin(_e), {
      title: '选择 Node.js 安装包',
      properties: ['openFile'],
      filters: [{ name: 'Node.js 安装包', extensions: target.ext === 'zip' ? ['zip'] : ['gz', 'tgz'] }],
    });
    continueSession();
    if (r.canceled || !r.filePaths[0]) return null;
    return noderuntime.importArchive(r.filePaths[0], target, { dir: rtDir });
  });
  ipcMain.handle('cfg:keyNote', (_e, params) => { const notes = store.keyNote(params || {}); cfgChanged(); return notes; });
  ipcMain.handle('cfg:proxyCredential', (_e, id) => store.proxyCredential(id));
  ipcMain.handle('cfg:saveRemote', async (_e, def) => { const r = store.upsertRemote(def || {}); await pushConfig(); cfgChanged(); return r; });
  ipcMain.handle('cfg:deleteRemote', async (_e, id) => { store.deleteRemote(id); await pushConfig(); cfgChanged(); return true; });
  ipcMain.handle('cfg:forgetHostKey', async (_e, id) => { store.forgetKnownHost(id); await pushConfig(); cfgChanged(); return true; });
  for (const name of ['sshHostPreview','sshIncludePreview','sshIncludeApply','sshDismiss','sshUndo','sshEnable','sshForwards','sshRelink']) {
    ipcMain.handle('cfg:'+name, async (_e,...args) => {
      const result = store.op(name,args);
      if (!name.endsWith('Preview')) { await pushConfig(); cfgChanged(); }
      return result;
    });
  }
  const smokeCode = !app.isPackaged && process.env.SSHDECK_SHOTS && process.env.SSHDECK_NO_KEYCHAIN === '1';
  const sshExport = createSshExport({
    getHosts: () => store.data.hosts,
    hasCode: (uri) => smokeCode || !app.getApplicationInfoForProtocol || app.getApplicationInfoForProtocol(uri).then(() => true, () => false),
    openExternal: (uri) => smokeCode ? fs.appendFileSync(path.join(store.dir,'vscode-fixture.log'),uri+'\n') : shell.openExternal(uri),
  });
  ipcMain.handle('cfg:sshExportPreview', (_e, ids) => { if (store.ssh && (!store.ssh.disabled || store.ssh.portable)) throw new Error('请预览并添加 Include'); return sshExport.preview(ids); });
  ipcMain.handle('cfg:sshExportApply', (_e, token) => { if (store.ssh && (!store.ssh.disabled || store.ssh.portable)) throw new Error('请预览并添加 Include'); return sshExport.apply(token); });
  ipcMain.handle('app:openVscode', (_e, id, remotePath) => {
    if (store.ssh?.portable) throw new Error('便携模式的 SSH 配置仅在当前数据目录内生效');
    return sshExport.open(id, remotePath, activeSession());
  });
  ipcMain.handle('cfg:sshConfigPreview', () => store.sshConfigPreview());
  ipcMain.handle('cfg:sshConfigImport', async (_e, sel) => { const r = store.sshConfigImport(sel || {}); await pushConfig(); cfgChanged(); return r; });
  const nbChanged = () => send('nb:changed');
  ipcMain.handle('cfg:export', async (_e, opts = {}) => {
    const continueSession = activeSession();
    const stamp = new Date().toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(getWindow(), {
      ...documentDestination(app, `ssh-deck-${stamp}.sshdeck.json`,
        opts.passphrase ? '导出配置（含加密的密码）' : '导出配置（不含密码）'),
      filters: [{ name: 'Soleil 配置', extensions: ['json'] }],
    });
    continueSession();
    if (r.canceled || !r.filePath) return null;
    const data = portable.buildExport(store, { sections: opts.sections, passphrase: opts.passphrase || undefined, notebook });
    fs.writeFileSync(r.filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
    return { path: r.filePath, secrets: !!data.secrets };
  });
  let pendingImport = null;
  ipcMain.handle('cfg:importOpen', async (e) => {
    pendingImport = null;
    const continueSession = activeSession();
    const r = await dialog.showOpenDialog(getWindow(), { title: '导入配置', properties: ['openFile'], filters: [{ name: 'Soleil 配置', extensions: ['json'] }] });
    continueSession();
    if (r.canceled || !r.filePaths[0]) return null;
    const data = portable.parseFile(fs.readFileSync(r.filePaths[0], 'utf8'));
    pendingImport = { data, sender: e.sender, continueSession };
    return { file: r.filePaths[0], preview: portable.preview(store, data, { notebook }) };
  });
  ipcMain.handle('cfg:importApply', async (e, opts = {}) => {
    if (!pendingImport || pendingImport.sender !== e.sender) throw new Error('请重新选择要导入的文件');
    pendingImport.continueSession();
    const res = portable.applyImport(store, pendingImport.data, { ...opts, notebook });
    pendingImport = null;
    if (res.notebookChanged) nbChanged();
    if (res.configChanged) {
      if (res.settings) applyLoginItem();
      if (store.data.settings.mcp.enabled) store.mcpKey();
      await pushConfig();
      cfgChanged();
    }
    return res;
  });
  ipcMain.handle('dlg:openFiles', async (_e, opts = {}) => {
    const continueSession = activeSession();
    const props = opts.dirs ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'];
    if (opts.single) props.pop();
    if (opts.hidden) props.push('showHiddenFiles');
    const r = await dialog.showOpenDialog(senderWin(_e), { title: opts.title, defaultPath: opts.defaultPath, properties: props });
    continueSession();
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('dlg:openDir', async (_e, opts = {}) => {
    const continueSession = activeSession();
    const r = await dialog.showOpenDialog(senderWin(_e), { title: opts.title, defaultPath: opts.defaultPath, properties: ['openDirectory', 'createDirectory'] });
    continueSession();
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('app:info', () => {
    const home = os.homedir();
    const downloads = knownFolder(app, 'downloads', home);
    const documents = knownFolder(app, 'documents', home);
    return {
      version: app.getVersion(), electron: process.versions.electron, node: process.versions.node, platform: process.platform,
      arch: process.arch, userData: app.getPath('userData'), logDir: core.paths.logDir,
      downloads: downloads.folder, downloadsFallback: downloads.fallback,
      documents: documents.folder, documentsFallback: documents.fallback,
      home, isPackaged: app.isPackaged, core: core.info, legacyImport: takeLegacyImport(),
    };
  });
  let footCache = { at: 0, map: null };
  ipcMain.handle('app:metrics', async () => {
    const list = app.getAppMetrics();
    if (process.platform === 'darwin' && Date.now() - footCache.at > 3000) {
      footCache = { at: Date.now(), map: await footprints(list.map((p) => p.pid)) };
    }
    const foot = footCache.map || {};
    const lastState = getState();
    return {
      processes: list.map((p) => ({ type: p.type, pid: p.pid, mem: foot[p.pid] || (p.memory.privateBytes || p.memory.workingSetSize || 0) * 1024, cpu: p.cpu.percentCPUUsage })),
      core: lastState && lastState.core,
    };
  });
  ipcMain.handle('app:lightMode', () => { setTimeout(enterLightMode, 50); return true; });
  ipcMain.handle('app:quitAll', () => { setTimeout(quitAll, 50); return true; });
  ipcMain.handle('app:openExternal', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });
  ipcMain.handle('app:openLocalTunnel', (_e, url) => {
    if (!validLocalTunnelUrl(url)) throw new Error('只能打开本机回环地址上的 HTTP 或 HTTPS 隧道');
    return shell.openExternal(url);
  });
  ipcMain.handle('share:interfaces', () => share.interfaces());
  ipcMain.handle('share:start', (e, options) => share.start(e.sender, options, activeSession()));
  ipcMain.handle('share:status', (e, id) => share.status(e.sender, id));
  ipcMain.handle('share:stop', (e, id) => share.stop(e.sender, id));
  ipcMain.handle('app:openPath', (_e, p) => shell.openPath(p));
  ipcMain.handle('app:showItem', (_e, p) => shell.showItemInFolder(p));
  ipcMain.handle('app:pendingPrompts', () => [...pendingPrompts.values()]);
  ipcMain.handle('app:openFilesWindow', (e, opts) => { createFilesWindow(opts || {}, senderWin(e)); return true; });
  ipcMain.handle('app:openWindow', (e, kind, opts) => { createAuxWindow(String(kind), opts || {}, senderWin(e)); return true; });
  // ---- local editor for remote files ----
  ipcMain.handle('edit:open', (e, target, hostId, remotePath, opts) => edits.open(target, hostId, remotePath, opts || {}, senderWin(e)));
  ipcMain.handle('edit:list', () => edits.list());
  ipcMain.handle('edit:close', (_e, id) => edits.close(id));
  // ---- previews and exports ----
  ipcMain.handle('preview:pdf', (_e, name, b64) => openPdf(String(name || 'preview.pdf'), String(b64 || '')));
  ipcMain.handle('term:export', async (e, name, text) => {
    const continueSession = activeSession();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    const r = await dialog.showSaveDialog(senderWin(e), {
      ...documentDestination(app, `${safeName(name || 'terminal')}-${stamp}.txt`, '导出终端输出'),
      filters: [{ name: '文本', extensions: ['txt', 'log'] }],
    });
    continueSession();
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, String(text || ''), 'utf8');
    return r.filePath;
  });
  ipcMain.handle('term:logDir', () => termLog.dir());
  ipcMain.handle('app:focusMain', (_e, page) => { showWindow(page); return true; });
  // ---- notebook (commands, passwords, notes) ----
  ipcMain.handle('nb:list', () => notebook.list());
  ipcMain.handle('nb:save', (_e, item, secret) => { const r = notebook.save(item || {}, secret); nbChanged(); return r; });
  ipcMain.handle('nb:delete', (_e, id) => { const r = notebook.delete(id); nbChanged(); return r; });
  ipcMain.handle('nb:reveal', (_e, id) => notebook.secret(id));
  // copied passwords leave the clipboard after 45 s (or when the app quits) unless something else
  // was copied since
  ipcMain.handle('nb:copySecret', (_e, id) => {
    const v = notebook.secret(id);
    clipboard.writeText(v);
    rememberCopiedSecret(v);
    return true;
  });
  // type a stored password into a terminal; it never reaches the page and is never logged. Enter
  // follows only at a password prompt: anywhere else the text would run as a command.
  ipcMain.handle('nb:typeSecret', async (_e, id, target, sid, enter) => {
    const continueSession = activeSession();
    const call = (method, params) => (!target || target === 'local' ? core.call(method, params) : core.call('remote.call', { id: target, method, params }));
    let atPrompt = false;
    if (enter) {
      const pk = await call('term.read', { sid, peek: true }).catch(() => null); // older remote cores cannot tell
      atPrompt = !!pk && PW_PROMPT.test(pk.screen || '');
    }
    continueSession();
    await call('term.write', { sid, data: notebook.secret(id) + (atPrompt ? '\r' : ''), source: 'secret' });
    return { enter: atPrompt };
  });
  ipcMain.handle('clip:write', (e, t, options) => {
    if (options?.shareId !== undefined) return share.copy(e.sender, options.shareId, t);
    clipboard.writeText(String(t));
    return true;
  });
  ipcMain.handle('clip:read', () => clipboard.readText());
  const images = createClipboardImages({
    clipboard, core, activeSession, enabled: () => store.data.settings.terminal.imagePaste !== false,
  });
  ipcMain.handle('clip:readImage', (e) => images.read(e.sender));
  ipcMain.handle('clip:uploadImage', (e, args) => images.upload(e.sender, args));
  ipcMain.handle('activity:export', (e, args) => saveActivity({ app, dialog, parent: senderWin(e), continueSession: activeSession() }, args));
  return () => { pendingImport = null; images.clear(); rdp.clear(); };
}

module.exports = { registerIpc, validLocalTunnelUrl };
