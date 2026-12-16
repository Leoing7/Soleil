'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The scripted MCP smokes use an isolated profile and keep the fixture credentials in main.
function createMcpSmokeClient(out) {
  const profile = path.join(out, 'profile');
  if (process.env.SSHDECK_USERDATA !== profile || process.env.SSHDECK_NO_KEYCHAIN !== '1') {
    throw new Error('MCP 测试须使用独立配置');
  }
  const config = () => {
    const data = JSON.parse(fs.readFileSync(path.join(profile,'config.json'),'utf8'));
    if (!data.sshStorage) return data;
    const {readGraph,resolve} = require('../shared/ssh-document');
    const home = path.join(profile,'fixture-home'), sshDir = path.join(home,'.ssh');
    const g = readGraph({home,sshDir,root:path.join(sshDir,'config'),managed:path.join(sshDir,'config.d','ssh-deck.conf')});
    return {...data,hosts:data.hosts.map(n=>{
      const {host,port} = resolve(g,n.alias,g.names.get(n.alias.toLowerCase())?.block);
      return {...n,host,port};
    })};
  };
  const { enabled, port, lan, requireKey, confirm } = config().settings.mcp;
  const secret = JSON.parse(fs.readFileSync(path.join(profile, 'secrets.json'), 'utf8'))['mcp:key'];
  if (!enabled || lan || !requireKey || !confirm || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^raw:[A-Za-z0-9+/=]+$/.test(secret || '')) throw new Error('MCP 回环夹具配置无效');
  const key = Buffer.from(secret.slice(4), 'base64').toString('utf8');
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('MCP 回环夹具密钥格式无效');

  const url = 'http://127.0.0.1:' + port + '/mcp';
  let session;
  let nextId = 0;

  async function rpc(method, params, notification = false) {
    const id = notification ? undefined : ++nextId;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + key };
    if (session) headers['Mcp-Session-Id'] = session;
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(20000),
    });
    if (response.status !== (notification ? 202 : 200)) throw new Error('MCP ' + method + ' HTTP ' + response.status);
    if (notification) return null;
    const body = await response.json();
    if (body.id !== id || !body.result) throw new Error('MCP ' + method + ' 响应无效');
    return { result: body.result, sessionId: response.headers.get('Mcp-Session-Id') };
  }

  async function initialize(name) {
    if (session) return;
    const initial = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name } });
    session = initial.sessionId;
    if (!session) throw new Error('MCP 未返回会话');
    await rpc('notifications/initialized', undefined, true);
  }
  return { config, rpc, initialize };
}

function createMcpLockSmoke(out, win, BrowserWindow, sleep) {
  const { config, rpc, initialize } = createMcpSmokeClient(out);
  const names = { deny: 'v6 lock denied fixture', allow: 'v6 lock allowed fixture' };
  const finished = new Set();
  let pending;

  function requireLock() {
    const visible = BrowserWindow.getAllWindows().filter((window) => window.isVisible());
    if (visible.length !== 1 || visible[0].kind !== 'lock') throw new Error('请求期间应仅显示锁屏窗口');
  }

  async function begin(decision) {
    // Lock acknowledgement precedes ready-to-show. Only an empty desktop may settle.
    const deadline = Date.now() + 5000;
    while (!BrowserWindow.getAllWindows().some(w => w.isVisible()) && Date.now() < deadline) await sleep(25);
    requireLock();
    if (pending || finished.has(decision)) throw new Error('MCP 夹具重复发出请求');
    await initialize('V6 lock smoke');
    const hostsBefore = JSON.stringify(config().hosts);
    const request = { decision, settled: false, hostsBefore };
    pending = request;
    request.reply = rpc('tools/call', { name: 'create_host', arguments: {
      name: names[decision], host: '127.0.0.1', port: 1, username: 'smoke',
    } }).then(
      (result) => { request.settled = true; return result; },
      (error) => { request.settled = true; return { error }; },
    );
    await rpc('ping');
    await sleep(400);
    requireLock();
    const visiblePrompt = await win.webContents.executeJavaScript("Boolean(document.querySelector('.mcp-ask'))");
    if (request.settled || visiblePrompt || JSON.stringify(config().hosts) !== hostsBefore) {
      throw new Error('锁定期间请求提前返回、显示了确认或修改了主机');
    }
    return 'V6 MCP 锁定期间请求待决，回环服务仍响应且界面和主机列表未变';
  }

  async function finish(decision) {
    if (pending?.decision !== decision) throw new Error('MCP 夹具没有对应请求');
    const { hostsBefore, reply } = pending;
    const { error, result } = await reply;
    if (error) throw error;
    const text = result.content?.[0]?.text || '';
    const hosts = config().hosts;
    if (decision === 'deny') {
      if (!result.isError || !/拒绝/.test(text) || JSON.stringify(hosts) !== hostsBefore) {
        throw new Error('拒绝后应收到错误结果且主机列表不变');
      }
    } else {
      const created = !result.isError && JSON.parse(text).created;
      const saved = hosts.find((host) => host.id === created?.id);
      if (!created || created.name !== names.allow || created.address !== 'smoke@127.0.0.1:1' ||
          !saved || saved.name !== names.allow || saved.host !== '127.0.0.1' || saved.port !== 1 ||
          JSON.stringify(hosts.filter((host) => host.id !== saved.id)) !== hostsBefore) {
        throw new Error('允许后应只保存指定回环主机，并返回该主机');
      }
    }
    pending = null;
    finished.add(decision);
    return decision === 'deny' ? 'V6 MCP 已拒绝，客户端收到拒绝且未写入'
      : 'V6 MCP 已允许，客户端收到结果且只写入指定回环主机';
  }

  return {
    run({ phase, decision }) {
      if (!Object.hasOwn(names, decision)) throw new Error('MCP 夹具决定无效');
      if (phase === 'begin') return begin(decision);
      if (phase === 'finish') return finish(decision);
      throw new Error('MCP 夹具阶段无效');
    },
    complete: () => finished.size === 2 && !pending,
  };
}

function createMcpTrustSmoke(out) {
  const { rpc, initialize } = createMcpSmokeClient(out);
  let response;
  return async (step) => {
    if (step === 'begin' && !response) {
      await initialize('离屏巡检助手');
      response = rpc('tools/call', { name: 'create_host', arguments: {
        name: '回环验收主机', host: '127.0.0.1', port: 1, username: 'smoke',
      } }).catch((error) => ({ error }));
      return;
    }
    if (step !== 'finish' || !response) throw new Error('MCP 验收步骤无效');
    const { result, error } = await response;
    if (error || result?.isError || !result?.content?.length) throw new Error('MCP 验收请求未获批准');
  };
}

async function forceHover(web, selector) {
  const debug = web.debugger;
  debug.attach('1.3');
  try {
    await debug.sendCommand('DOM.enable');
    await debug.sendCommand('CSS.enable');
    const { root } = await debug.sendCommand('DOM.getDocument');
    const { nodeId } = await debug.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error('悬停目标未找到');
    await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
  } catch (error) { debug.detach(); throw error; }
  return () => debug.detach();
}

// Scripted UI capture for testing: SSHDECK_SHOTS=/path/steps.json
// steps: [{ nav, js, wait, shot: 'name' }, { quit: true }] run in that order; js is a function body
// (its return value goes to shots.log). PNGs land next to the JSON.
async function runShots(file, { win, auxWins, BrowserWindow, dialog, send, createAuxWindow, quitAll }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const steps = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = path.dirname(file);
  if (process.env.SSHDECK_SHOTS_FILE) {
    // file dialogs answer by themselves during scripted runs
    const f = process.env.SSHDECK_SHOTS_FILE;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: f });
  }
  const log = (line) => fs.appendFileSync(path.join(out, 'shots.log'), `${line}\n`);
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') log(`console.${e.level}: ${e.message}`); });
  await sleep(1500);
  const needsMcp = steps[0]?.wave6McpLockFixture === true;
  const wave7 = steps[0]?.v070Fixture === true;
  const strict = steps[0]?.sshConfigFixture === true || needsMcp || wave7 || steps[0]?.remoteappFixture === true;
  let mcpLock;
  let mcpTrust;
  for (const s of steps) {
    if ((s.platform === 'win32' && process.platform !== 'win32') ||
        (s.platform === 'posix' && process.platform === 'win32')) continue;
    let releaseHover;
    try {
      if (s.mcpLock) {
        if (!needsMcp) throw new Error('缺少 MCP 锁屏夹具');
        mcpLock ||= createMcpLockSmoke(out, win, BrowserWindow, sleep);
        log(await mcpLock.run(s.mcpLock));
      }
      if (s.mcpTrust) {
        if (!wave7) throw new Error('缺少 MCP 授权验收夹具');
        mcpTrust ||= createMcpTrustSmoke(out);
        await mcpTrust(s.mcpTrust);
      }
      if (s.nav) { send('nav', s.nav); await sleep(600); }
      if (s.filesWin || s.auxWin) {
        const kind = s.auxWin ? s.auxWin.kind : 'files';
        const fw = createAuxWindow(kind, s.auxWin || s.filesWin, win);
        fw.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') log(`${kind} console.${e.level}: ${e.message}`); });
        await sleep(s.auxWait || 1500);
      }
      if (s.visibleWindows) {
        const visible = BrowserWindow.getAllWindows().filter((w) => w.isVisible()).map((w) => w.kind || 'main').sort();
        if (JSON.stringify(visible) !== JSON.stringify([...s.visibleWindows].sort())) {
          throw new Error('REGRESSION V5 A 窗口可见性：' + visible.join(','));
        }
        log('V5 A visible windows ' + visible.join(','));
      }
      // settings: '<section>' opens the settings window on that section and runs the step there
      if (s.settings) {
        const sw = createAuxWindow('settings', { section: s.settings }, win);
        if (!sw.smokeLogged) { sw.smokeLogged = true; sw.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') log(`settings console.${e.level}: ${e.message}`); }); }
        await sleep(s.auxWait || 1200);
      }
      const inside = s.in || (s.settings ? 'settings' : null);
      const windows = inside === 'lock' ? BrowserWindow.getAllWindows() : auxWins;
      const tw = inside ? [...windows].filter((w) => w.kind === inside && !w.isDestroyed()).pop() : win;
      if (!tw || tw.isDestroyed()) throw new Error('window not open');
      if (s.size) tw.setContentSize(...s.size);
      if (s.zoomFactor) tw.webContents.setZoomFactor(s.zoomFactor);
      if (wave7 && s.hover) releaseHover = await forceHover(tw.webContents, s.hover);
      if (s.js) {
        const code = `(async () => { try { ${s.js}\n } catch (e) { return 'JS ERROR: ' + e.message; } })()`; // js = function body; `return x` logs x
        const r = await tw.webContents.executeJavaScript(code);
        if (strict && typeof r === 'string' && r.startsWith('JS ERROR:')) throw new Error(r);
        if (r !== undefined && r !== true) log(typeof r === 'string' ? r : JSON.stringify(r));
      }
      if (s.wait) await sleep(s.wait);
      if (s.shot) {
        await sleep(s.delay || 500);
        const img = await tw.webContents.capturePage(undefined, { stayHidden: process.env.SSHDECK_SHOTS_OFFSCREEN === '1' });
        if (img.isEmpty()) throw new Error('截图为空');
        fs.writeFileSync(path.join(out, `${s.shot}.png`), img.toPNG());
      }
      if (s.quit) {
        if (needsMcp && !mcpLock?.complete()) log('REGRESSION V6 MCP 确认与拒绝夹具未完成');
        await quitAll();
        return;
      }
    } catch (err) {
      log(`${strict ? 'REGRESSION ' : ''}step ${JSON.stringify(s).slice(0, 80)} failed: ${err.message}`);
    } finally { releaseHover?.(); }
  }
}

module.exports = { runShots };
