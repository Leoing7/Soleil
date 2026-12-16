// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, join, posix } = require('node:path');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { McpServer } = require('../src/core/mcp');
const { hostTrustKey } = require('../src/core/mcp-policy');
const { handleV7Rpc } = require('../src/core/engine-v7-rpc');
const { serializeActivity, saveActivity } = require('../src/main/activity-export');
const { mkTmp } = require('./tmp');
const { environment } = require('./ui-motion-fixture');

const HOST = { id: 'fixture', name: '构建机', host: 'build.fixture.invalid' };
const SAMPLE_TIME = 1_750_000_000_000;
const APPROVED = { accept: true, trust: true };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const element = (parent, selector) => {
  const node = parent.querySelector(selector);
  assert.ok(node, selector);
  return node;
};
const button = (parent, label) => {
  const node = parent.querySelectorAll('button').find((item) => item.textContent === label);
  assert.ok(node, label);
  return node;
};
const click = (node) => node.emit('click', { stopPropagation() {} });
const action = (parent, label) => {
  const node = parent.querySelectorAll('button').find((item) => item.getAttribute('aria-label') === label);
  assert.ok(node, label);
  click(node);
};

// Load the renderer modules with the same Node fixture used by the motion tests.
let rendererFixtureCount = 0;
function rendererModules() {
  const nonce = ++rendererFixtureCount;
  const urls = new Map();
  const stubs = {
    'pages/terminal.js': 'export const activeTerminal = () => window.deck.activeTerminal(); export const sendText = (...args) => window.deck.sendText(...args);',
    'pages/notebook.js': 'export const openCommandDraft = (args) => window.deck.openCommandDraft(args);',
  };
  function url(file) {
    if (!urls.has(file)) {
      const source = stubs[file] ?? fs.readFileSync(join(__dirname, '../src/renderer/js', file), 'utf8')
        .replace(/(from |\bimport\()'(\.[^']+)'/g, (_match, prefix, specifier) =>
          prefix + JSON.stringify(url(posix.normalize(posix.join(posix.dirname(file), specifier)))));
      urls.set(file, 'data:text/javascript;base64,' + Buffer.from('// v0.7.0 renderer fixture ' + nonce + '\n' + source).toString('base64'));
    }
    return urls.get(file);
  }
  return (file) => import(url(file));
}

async function rendererFixture(t, overrides = {}) {
  const fixture = environment(t);
  const { doc, view } = fixture;
  const create = doc.createElement;
  const intervals = new Map();
  let nextInterval = 0;
  const globals = {
    HTMLElement: doc.body.constructor,
    setTimeout: view.setTimeout,
    clearTimeout: view.clearTimeout,
    setInterval: (fn, delay) => { intervals.set(++nextInterval, { fn, delay }); return nextInterval; },
    clearInterval: (id) => intervals.delete(id),
  };
  const originals = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  doc.activeElement = doc.body;
  doc.elementFromPoint = () => null;
  doc.createElement = (tag) => {
    const node = create(tag);
    const remove = node.remove.bind(node);
    node.remove = () => {
      if (node.contains(doc.activeElement)) doc.activeElement = doc.body;
      remove();
    };
    Object.defineProperties(node, {
      firstChild: { get: () => node.children[0] ?? null },
      firstElementChild: { get: () => node.children.find((child) => child.nodeType === 1) ?? null },
      lastElementChild: { get: () => node.children.findLast((child) => child.nodeType === 1) ?? null },
    });
    return node;
  };
  const app = create('main');
  const toasts = create('div');
  doc.body.append(app, toasts);
  fixture.identify('toasts', toasts);
  view.innerWidth = 960;
  view.innerHeight = 720;
  view.deck = {
    platform: 'darwin',
    core: async (method) => assert.fail('Unexpected RPC ' + method),
    invoke: async (method) => assert.fail('Unexpected IPC ' + method),
    ...overrides,
  };
  const load = rendererModules();
  const { S, notify } = await load('store.js');
  S.cfg = S.local.cfg = { hosts: [HOST], settings: {} };
  return { ...fixture, app, toasts, intervals, S, notify, load };
}

const gpu = { index: 0, name: 'GPU fixture', util: 30, memUsed: 3, memTotal: 10 };
const sample = {
  t: 1, cpu: { total: 28 }, mem: { used: 4, total: 10 },
  disks: [{ used: 6, size: 10 }, { used: 89, size: 100 }, { used: 1, size: 0 }],
  gpus: [gpu], net: { rx: 1240, tx: 0 },
};
const card = { target: 'local', hostId: HOST.id, status: 'online', s: sample };

test('compact monitor summarizes sampled metrics and flags offline or 90 percent usage', async () => {
  const load = rendererModules();
  const { compactMonitorData } = await load('pages/monitor-compact.js');
  assert.deepEqual(compactMonitorData(card), {
    key: 'local|fixture', high: false, alert: false, cpu: 28, mem: 40, disk: 89,
    gpus: [{ ...gpu, mem: 30 }], rx: 1240, tx: 0,
  });
  for (const patch of [
    { cpu: { total: 90 } }, { mem: { used: 9, total: 10 } }, { disks: [{ used: 90, size: 100 }] },
    { gpus: [{ ...gpu, util: 90 }] }, { gpus: [{ ...gpu, memUsed: 9 }] },
  ]) {
    const data = compactMonitorData({ ...card, s: { ...sample, ...patch } });
    assert.equal(data.high, true);
    assert.equal(data.alert, true);
  }
  const offline = compactMonitorData({ ...card, status: 'offline' });
  assert.equal(offline.alert, true);
  assert.equal(offline.high, false);
  assert.deepEqual([offline.cpu, offline.mem, offline.disk, offline.rx, offline.tx], Array(5).fill(null));
  assert.deepEqual(offline.gpus, []);
  assert.equal(compactMonitorData({ ...card, status: 'connecting', s: undefined }).alert, false);
});

test('compact monitor reuses host and GPU nodes by target and host identity during sampling', async (t) => {
  const f = await rendererFixture(t);
  const { createCompactMonitor } = await f.load('pages/monitor-compact.js');
  const opened = [];
  const compact = createCompactMonitor({
    nameOf: (item) => item.target === 'local' ? HOST.name : '远程构建机',
    targetName: () => '远程核心',
    open: (item) => opened.push(item),
  });
  const remote = { ...card, target: 'relay' };
  f.app.append(compact.element);
  compact.render([card, remote]);
  const [localRow, remoteRow] = compact.element.children;
  const gpuRow = element(localRow, '.mon-mini-gpu');
  localRow.focus();
  const updated = { ...card, s: { ...sample, gpus: [{ ...gpu, util: 95 }] } };
  compact.render([updated, remote]);
  compact.refresh(updated);
  assert.deepEqual(compact.element.children, [localRow, remoteRow]);
  assert.equal(element(localRow, '.mon-mini-gpu'), gpuRow);
  assert.equal(f.doc.activeElement, localRow);
  assert.ok(localRow.classList.contains('mon-compact-alert'));
  assert.match(gpuRow.textContent, /95%/);
  assert.equal(remoteRow.getAttribute('data-target'), 'relay');
  click(remoteRow);
  assert.deepEqual(opened, [remote]);
});

test('process search matches PID, user and command and preserves selection across samples', async (t) => {
  const f = await rendererFixture(t);
  const { filterProcesses, makeSampleView } = await f.load('pages/monitor-samples.js');
  const compiler = { pid: 101, user: 'Alice', cmd: 'python compile.py', cpu: 20, mem: 3, rss: 1000 };
  const server = { pid: 220, user: 'bob', cmd: 'build-server', cpu: 12, mem: 4, rss: 2000 };
  const rows = [compiler, server];
  assert.deepEqual(filterProcesses(rows, ' 01 '), [compiler]);
  assert.deepEqual(filterProcesses(rows, 'bOB'), [server]);
  assert.deepEqual(filterProcesses(rows, 'COMPIL'), [compiler]);
  assert.equal(filterProcesses(rows, ''), rows);

  const monitored = { s: { procs: { cpu: rows } }, procSort: 'cpu' };
  const refresh = makeSampleView('procs', monitored, f.app, { refresh: () => refresh(), inspectDisk() {} });
  refresh();
  const search = element(f.app, '.mon-proc-search');
  search.value = 'AliCE';
  search.focus();
  search.selectionStart = 1;
  search.selectionEnd = 4;
  search.emit('input');
  const row = element(f.app, 'tbody').children[0];
  assert.match(row.textContent, /compile.py/);
  assert.doesNotMatch(element(f.app, 'tbody').textContent, /build-server/);
  monitored.s = { procs: { cpu: [{ ...compiler, cpu: 27 }, server] } };
  refresh();
  assert.equal(element(f.app, '.mon-proc-search'), search);
  assert.equal(element(f.app, 'tbody').children[0], row);
  assert.equal(f.doc.activeElement, search);
  assert.deepEqual([search.selectionStart, search.selectionEnd], [1, 4]);
  assert.match(row.textContent, /27.0%/);
});

test('activity exports the settled filter result and reuses its command on the captured host', async (t) => {
  const requests = [];
  const ipc = [];
  const sent = [];
  const drafts = [];
  const terminal = { target: 'local', sid: 'terminal-fixture', hostId: HOST.id, name: HOST.name };
  const f = await rendererFixture(t, {
    core(method, params) {
      assert.equal(method, 'activity.list');
      const response = deferred();
      requests.push({ params, response });
      return response.promise;
    },
    async invoke(method, payload) { ipc.push([method, payload]); return null; },
    activeTerminal: () => terminal,
    async sendText(target, text) { sent.push([target, text]); return true; },
    openCommandDraft: (draft) => drafts.push(draft),
  });
  const { default: activity } = await f.load('pages/activity.js');
  f.S.page = 'activity';
  activity.mount(f.app);
  activity.show();
  const earlier = { t: SAMPLE_TIME, kind: 'cmd', hostId: HOST.id, host: HOST.name, text: 'echo first' };
  const later = { ...earlier, text: 'echo second' };
  requests[0].response.resolve([earlier]);
  await tick();
  const control = button(f.app, '导出…');
  assert.equal(control.disabled, false);
  const search = element(f.app, 'input');
  search.value = 'first';
  search.emit('input');
  f.advance(250);
  search.value = 'second';
  search.emit('input');
  f.advance(250);
  requests[1].response.resolve([earlier]);
  await tick();
  assert.equal(control.disabled, true);
  requests[2].response.resolve([later]);
  await tick();
  assert.equal(requests[2].params.q, 'second');
  assert.equal(control.disabled, false);
  for (const format of ['csv', 'json']) {
    click(control);
    click(button(f.doc.body, '导出为 ' + format.toUpperCase()));
    await tick();
    assert.deepEqual(ipc.at(-1), ['activity:export', { format, entries: [later] }]);
  }
  const currentRow = element(f.app, '.log-row');
  f.notify('activity', { target: 'local' });
  f.advance(300);
  requests[3].response.resolve([{ ...later }]);
  await tick();
  assert.equal(element(f.app, '.log-row'), currentRow);
  action(currentRow, '复制指令');
  action(currentRow, '发送到活跃终端');
  action(currentRow, '存为笔记本指令');
  await tick();
  assert.deepEqual(ipc.at(-1), ['clip:write', later.text]);
  assert.deepEqual(sent, [[terminal, later.text]]);
  assert.deepEqual(drafts, [{ text: later.text, target: 'local', hostId: HOST.id }]);
});

test('CSV export quotes line breaks and encodes formula-leading fixture text as literal cells', () => {
  const entries = [
    { kind: 'cmd', t: SAMPLE_TIME, text: '=fixture', host: '+host', client: '@client',
      via: ' -machine', secret: 'excluded marker', error: 'fixture "A",\nfixture "B"' },
    { kind: 'transfer', names: ['@first', 'after, comma'], flags: ['excluded'] },
  ];
  const csv = serializeActivity('csv', entries);
  assert.ok(csv.startsWith('\ufeff"t","kind","hostId","host","text",'));
  assert.ok(csv.endsWith('\r\n'));
  for (const value of ['=fixture', '+host', '@client', ' -machine', '@first、after, comma']) {
    assert.ok(csv.includes('"\'' + value + '"'), 'prefix must be exported as literal text');
  }
  assert.ok(csv.includes('"fixture ""A"",\nfixture ""B"""'));
  assert.doesNotMatch(csv, /excluded/);
});

test('JSON export preserves supported field types and filters extra keys and invalid array members', () => {
  const text = '=fixture';
  const data = [
    { kind: 'cmd', t: SAMPLE_TIME, text, approx: true, password: 'omitted fixture marker', sessionId: 'omitted session marker' },
    { kind: 'transfer', names: ['first', 8, 'second'], bytes: 13, pack: false, verify: 'yes', files: Infinity },
    { kind: 'file', op: 'archive', paths: ['report.txt'], error: 'x'.repeat(4097), sudo: true },
  ];
  const content = serializeActivity('json', data);
  assert.ok(content.endsWith('\n'));
  assert.deepEqual(JSON.parse(content), [
    { kind: 'cmd', t: SAMPLE_TIME, text, approx: true },
    { kind: 'transfer', names: ['first', 'second'], bytes: 13, pack: false },
    { kind: 'file', op: 'archive', paths: ['report.txt'], error: 'x'.repeat(4096), sudo: true },
  ]);
});

test('activity serialization accepts empty snapshots and rejects unsupported requests', () => {
  assert.equal(serializeActivity('json', []), '[]\n');
  assert.equal(serializeActivity('csv', []).split('\r\n').length, 2);
  for (const [format, entries] of [
    ['txt', []], ['csv', {}], ['json', Array(1001).fill({ kind: 'cmd' })],
    ['json', [null]], ['csv', [{ kind: 'unknown' }]],
  ]) assert.throws(() => serializeActivity(format, entries), /操作记录/);
});

function saveFixture(directory, reply, continueSession = () => {}) {
  const parent = {};
  const calls = [];
  return {
    parent, calls,
    options: {
      app: { getPath: (key) => { assert.equal(key, 'documents'); return directory; } },
      dialog: { async showSaveDialog(window, options) { calls.push([window, options]); return reply; } },
      parent, continueSession,
    },
  };
}

for (const format of ['csv', 'json']) {
  test('activity save writes ' + format.toUpperCase() + ' to the chosen file after the session check', async () => {
    const dir = mkTmp('v070-activity-save');
    const filePath = join(dir, '操作记录.' + format);
    const entries = [{ t: SAMPLE_TIME, kind: 'cmd', text: 'echo fixture' }];
    const f = saveFixture(dir, { canceled: false, filePath }, () => {
      assert.equal(f.calls.length, 1);
      assert.equal(fs.existsSync(filePath), false);
    });
    assert.deepEqual(await saveActivity(f.options, { format, entries }), { path: filePath, count: 1 });
    assert.equal(fs.readFileSync(filePath, 'utf8'), serializeActivity(format, entries));
    if (process.platform !== 'win32') assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    const [[parent, dialog]] = f.calls;
    assert.equal(parent, f.parent);
    assert.equal(dirname(dialog.defaultPath), dir);
    assert.match(basename(dialog.defaultPath), /^ssh-deck-activity-\d{4}-\d{2}-\d{2}\.(csv|json)$/);
    assert.ok(dialog.defaultPath.endsWith('.' + format));
    assert.deepEqual(dialog.filters, [{ name: format.toUpperCase(), extensions: [format] }]);
    assert.deepEqual(fs.readdirSync(dir), [basename(filePath)]);
  });
}

test('activity save handles cancellation, rejected choices and a session change without writing', async () => {
  const dir = mkTmp('v070-activity-cancel');
  const filePath = join(dir, 'existing.json');
  fs.writeFileSync(filePath, 'original fixture');
  const request = { format: 'json', entries: [] };
  const canceled = saveFixture(dir, { canceled: true, filePath });
  assert.equal(await saveActivity(canceled.options, request), null);
  const changedSession = saveFixture(dir, { canceled: false, filePath }, () => { throw new Error('session changed'); });
  await assert.rejects(saveActivity(changedSession.options, request), /session changed/);
  for (const choice of ['relative.json', join(dir, 'wrong.csv')]) {
    const invalidChoice = saveFixture(dir, { canceled: false, filePath: choice });
    await assert.rejects(saveActivity(invalidChoice.options, request), /路径无效/);
  }
  const invalidFormat = saveFixture(dir, { canceled: true });
  await assert.rejects(saveActivity(invalidFormat.options, { ...request, format: 'txt' }), /导出请求无效/);
  assert.deepEqual(invalidFormat.calls, []);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'original fixture');
  assert.deepEqual(fs.readdirSync(dir), ['existing.json']);
});

async function mcpPost(server, method, params, sessionId) {
  const req = Object.assign(Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })]), {
    method: 'POST', url: '/mcp',
    headers: { host: '127.0.0.1', ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
    socket: { remoteAddress: '127.0.0.1' },
  });
  let headers;
  let body;
  await server._onHttp(req, {
    writeHead(code, reply) { assert.equal(code, 200); headers = reply; },
    end(data) { body = JSON.parse(data); },
  });
  return { headers, result: body.result };
}

function trustFixture(trustMinutes = 10, logDir = undefined) {
  const events = [];
  const prompts = [];
  const decisions = [];
  let stateChanges = 0;
  const engine = {
    version: 'fixture',
    config: { hosts: [{ ...HOST, password: 'withheld fixture field' }], tunnels: [] },
    clients: new Set([{ role: 'gui' }]),
    handle: async (method) => { assert.equal(method, 'state.get'); return {}; },
    emitEvent: (event, entry) => events.push({ event, entry }),
    touchState: () => { stateChanges++; },
    async ask(prompt) { prompts.push(prompt); return decisions.shift()?.promise ?? APPROVED; },
  };
  const mcp = new McpServer(engine, { logDir });
  mcp.configure({ requireKey: false, trustMinutes });
  return {
    mcp, events, prompts, stateChanges: () => stateChanges,
    async initialize() {
      const { headers } = await mcpPost(mcp, 'initialize', { clientInfo: { name: 'Synthetic agent' } });
      const sessionId = headers['Mcp-Session-Id'];
      assert.ok(/^[0-9a-f]{32}$/.test(sessionId), 'transport assigns a session identifier');
      return mcp.sessions.get(sessionId);
    },
    async confirm(session, kind, trustKey, scopeHosts = undefined) {
      const entry = {};
      await mcp._confirm({ session, entry, scopeHosts }, kind, 'Fixture action', [], { trustKey });
      return entry.confirm;
    },
    postpone() {
      const decision = deferred();
      decisions.push(decision);
      return decision;
    },
  };
}

const tagFor = (session) => createHash('sha256').update('mcp-view:' + session.id).digest('hex').slice(0, 12);
const terminalTrust = 'term:local:' + HOST.id;
const fileTrust = 'files:local:' + HOST.id;
const grantFor = (session, key) => tagFor(session) + '|' + key;

test('MCP lists only scoped grant metadata and uses display tags in state, events and audit', async (t) => {
  t.mock.method(Date, 'now', () => SAMPLE_TIME);
  const dir = mkTmp('v070-trust-audit');
  const f = trustFixture(10, dir);
  const peer = await f.initialize();
  const another = await f.initialize();
  assert.notEqual(tagFor(peer), tagFor(another));
  assert.equal(Object.getOwnPropertyDescriptor(peer, 'sessionTag').writable, false);
  assert.equal(await f.confirm(peer, 'term', terminalTrust), 'user');
  assert.equal(await f.confirm(peer, 'term', terminalTrust), 'trusted');
  assert.equal(await f.confirm(another, 'files', hostTrustKey('files', 'relay:fixture', 'remote:host'), [
    { id: 'remote:host', name: '远程构建机', privateKey: 'withheld fixture field' },
  ]), 'user');
  const listed = await handleV7Rpc(f, 'mcp.trusts', {});
  assert.deepEqual(listed, [
    { grantId: grantFor(peer, terminalTrust), sessionTag: tagFor(peer), client: peer.client,
      scope: 'term', scopeLabel: '终端操作', target: 'local', hostId: HOST.id, hostName: HOST.name,
      expiresAt: SAMPLE_TIME + 600_000, untilExit: false },
    { grantId: grantFor(another, hostTrustKey('files', 'relay:fixture', 'remote:host')), sessionTag: tagFor(another), client: another.client,
      scope: 'files', scopeLabel: '文件传输', target: 'relay:fixture', hostId: 'remote:host', hostName: '远程构建机',
      expiresAt: SAMPLE_TIME + 600_000, untilExit: false },
  ]);
  const status = f.mcp.status();
  assert.equal(status.activeTrustCount, 2);
  assert.deepEqual(status.trusts, listed);
  assert.deepEqual(status.sessions.map((item) => item.sessionTag), [tagFor(peer), tagFor(another)]);
  const response = await mcpPost(f.mcp, 'tools/call', { name: 'get_status' }, peer.id);
  assert.equal(response.result.isError, undefined);
  const before = f.stateChanges();
  const result = await handleV7Rpc(f, 'mcp.revokeTrust', { grantId: grantFor(peer, terminalTrust) });
  assert.deepEqual(result, { count: 1, trusts: [listed[1]] });
  assert.ok(f.stateChanges() > before);
  const audit = fs.readFileSync(join(dir, 'mcp-audit.log'), 'utf8');
  const publicData = JSON.stringify({ listed, status, events: f.events, activity: f.mcp.activity(), prompts: f.prompts }) + audit;
  assert.ok(!publicData.includes(peer.id) && !publicData.includes(another.id), 'transport session identifiers stay private');
  assert.doesNotMatch(publicData, /withheld fixture field/);
  const [event] = f.events.filter(({ entry }) => entry.tool === 'revoke_trust');
  assert.equal(event.entry.sessionTag, tagFor(peer));
  assert.equal(event.entry.args.grantId, grantFor(peer, terminalTrust));
  assert.equal(audit.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.tool === 'revoke_trust').length, 1);
});

test('MCP filters expired grants and serializes until-exit grants with a null deadline', async (t) => {
  let now = SAMPLE_TIME;
  t.mock.method(Date, 'now', () => now);
  const timed = trustFixture();
  const first = await timed.initialize();
  await timed.confirm(first, 'change', undefined);
  now += 600_000;
  assert.deepEqual(timed.mcp.listTrusts(), []);
  assert.equal(timed.mcp.status().activeTrustCount, 0);

  const untilExit = trustFixture('exit');
  const another = await untilExit.initialize();
  await untilExit.confirm(another, 'change', undefined);
  now += 9 * 60 * 60_000;
  const [grant] = untilExit.mcp.listTrusts();
  assert.equal(grant.grantId, grantFor(another, 'change'));
  assert.equal(grant.untilExit, true);
  assert.equal(grant.expiresAt, null);
  assert.deepEqual([grant.target, grant.hostId, grant.hostName], [null, null, null]);
});

test('MCP single revoke invalidates earlier same-scope approvals and preserves independent prompts', async () => {
  const f = trustFixture();
  const peer = await f.initialize();
  const another = await f.initialize();
  const delayed = f.postpone();
  const stale = f.confirm(peer, 'term', terminalTrust);
  const independent = f.postpone();
  const pendingFile = f.confirm(peer, 'files', fileTrust);
  await f.confirm(peer, 'term', terminalTrust);
  await f.confirm(another, 'term', terminalTrust);
  assert.equal(f.mcp.revokeTrust({ grantId: grantFor(peer, terminalTrust) }).count, 1);
  delayed.resolve(APPROVED);
  independent.resolve(APPROVED);
  assert.deepEqual(await Promise.all([stale, pendingFile]), ['user', 'user']);
  assert.deepEqual(f.mcp.listTrusts().map((item) => item.grantId), [grantFor(peer, fileTrust), grantFor(another, terminalTrust)]);
  const before = f.prompts.length;
  assert.equal(await f.confirm(peer, 'term', terminalTrust), 'user');
  assert.equal(f.prompts.length, before + 1);
});

test('MCP revoke all drops grants and pending approvals across all sessions', async () => {
  const f = trustFixture('exit');
  const peer = await f.initialize();
  const another = await f.initialize();
  await f.confirm(peer, 'term', terminalTrust);
  await f.confirm(another, 'files', fileTrust);
  const delayed = f.postpone();
  const pending = f.confirm(another, 'change', undefined);
  assert.deepEqual(await handleV7Rpc(f, 'mcp.revokeTrust', { all: true }), { count: 2, trusts: [] });
  delayed.resolve(APPROVED);
  assert.equal(await pending, 'user');
  assert.deepEqual(f.mcp.listTrusts(), []);

  const noGrantYet = f.postpone();
  const newPrompt = f.confirm(peer, 'term', terminalTrust);
  assert.deepEqual(f.mcp.revokeTrust({ all: true }), { count: 0, trusts: [] });
  noGrantYet.resolve(APPROVED);
  assert.equal(await newPrompt, 'user');
  assert.deepEqual(f.mcp.listTrusts(), []);
  assert.deepEqual(f.events.filter(({ entry }) => entry.tool === 'revoke_trust').map(({ entry }) => entry.args.count), [2, 0]);
  assert.equal(f.mcp.sessions.size, 2);
});

test('MCP trust panel keeps row identity, updates the countdown and discards detached timers', async (t) => {
  let now = SAMPLE_TIME;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const f = await rendererFixture(t, {
    async core(method, params) { calls.push([method, params]); return { count: 1, trusts: [] }; },
  });
  f.S.page = 'settings';
  const { createTrustPanel } = await f.load('mcp-trusts.js');
  const panel = createTrustPanel();
  const grant = { grantId: 'display-tag|term:local:fixture', sessionTag: 'display-tag', client: '夹具智能体',
    scopeLabel: '终端操作', target: 'local', hostName: HOST.name, expiresAt: now + 504_000, untilExit: false };
  const status = { enabled: true, trustMinutes: 10, trusts: [grant] };
  f.app.append(panel.element);
  panel.refresh(status);
  const row = element(panel.element, '.trust-row');
  assert.match(row.textContent, /终端操作 · 本机 · 构建机/);
  const [clock] = f.intervals.values();
  assert.equal(clock.delay, 1000);
  assert.equal(element(row, '.trust-time').textContent, '剩 8 分 24 秒');
  now += 1000;
  clock.fn();
  assert.equal(element(panel.element, '.trust-row'), row);
  assert.equal(element(row, '.trust-time').textContent, '剩 8 分 23 秒');
  click(button(row, '撤销'));
  await tick();
  assert.deepEqual(calls, [['mcp.revokeTrust', { grantId: grant.grantId }]]);
  assert.match(panel.element.textContent, /当前无生效中的免确认授权/);
  assert.equal(f.intervals.size, 0);
  panel.refresh({ ...status });
  panel.element.remove();
  const [lastClock] = f.intervals.values();
  lastClock.fn();
  assert.equal(f.intervals.size, 0);
});
