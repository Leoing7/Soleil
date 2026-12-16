'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { McpServer } = require('../src/core/mcp');

const changed = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const initParams = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stage3 fixture' } };

async function until(read, message) {
  for (let i = 0; i < 150; i++) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail(message);
}

async function serve(t) {
  const portHold = net.createServer().listen(0, '127.0.0.1');
  await once(portHold, 'listening');
  const port = portHold.address().port;
  portHold.close();
  await once(portHold, 'close');

  const mcp = new McpServer({ version: 'fixture', touchState() {}, emitEvent() {} });
  t.after(() => mcp.close());
  let options = { enabled: true, port, requireKey: true, key: 'ephemeral-mcp-event-fixture' };
  const configure = (patch = {}) => { options = { ...options, ...patch }; mcp.configure(options); };
  configure();
  await until(() => mcp.listening, 'MCP did not listen on loopback');
  const url = 'http://127.0.0.1:' + port + '/mcp';
  const auth = () => ({ Authorization: 'Bearer ' + options.key });
  const get = (sid, headers = {}) => fetch(url, { headers: { ...auth(), Accept: 'text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}), ...headers } });
  const rpc = async (method, params, sid) => {
    const headers = { ...auth(), 'Content-Type': 'application/json', ...(sid ? { 'Mcp-Session-Id': sid } : {}) };
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return { sid: r.headers.get('mcp-session-id'), body: await r.json() };
  };
  const init = async () => {
    const { sid, body } = await rpc('initialize', initParams);
    assert.equal(body.result.capabilities.tools.listChanged, true);
    return sid;
  };
  const events = async (sid) => {
    const response = await get(sid);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const stream = { messages: [], closed: false };
    const reader = response.body.getReader();
    t.after(() => reader.cancel().catch(() => {}));
    (async () => {
      let buffer = '';
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let split;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          if (frame.startsWith('data: ')) stream.messages.push(JSON.parse(frame.slice(6)));
        }
      }
    })().catch(() => {}).finally(() => { stream.closed = true; });
    return stream;
  };
  return { mcp, configure, url, auth, get, rpc, init, events, key: options.key };
}

test('MCP tools/list and SSE track the effective permissions of both sessions', { timeout: 15000 }, async (t) => {
  const f = await serve(t);
  const sid = await f.init();
  const another = await f.init();
  assert.equal((await f.get(sid, { Authorization: '' })).status, 401);
  assert.equal((await f.get(sid, { Origin: 'https://fixture.invalid' })).status, 403);
  assert.equal((await f.get()).status, 400);
  assert.equal((await f.get(sid, { Accept: 'application/json' })).status, 406);
  assert.equal((await f.get('unknown-fixture')).status, 404);
  await f.rpc('ping', {}, 'unknown-fixture');
  assert.equal((await f.get('unknown-fixture')).status, 404, 'a legacy POST must not authorize an SSE stream');

  const a = await f.events(sid);
  const b = await f.events(another);
  const list = async () => (await f.rpc('tools/list', {}, sid)).body.result.tools;
  const find = (tools, name) => tools.find((tool) => tool.name === name);
  const initial = await list();
  assert.equal(initial.length, 14);
  assert.deepEqual(find(initial, 'create_tunnel').inputSchema.properties.type.enum, ['local', 'remote']);
  assert.equal(find(initial, 'update_tunnel').inputSchema.properties.proxyPass, undefined);
  for (const [name, reason] of [
    ['run_command', /没有允许.*命令/], ['open_terminal', /没有允许.*终端/],
    ['download_file', /没有允许.*文件/], ['list_containers', /没有允许.*容器/],
  ]) {
    assert.ok(!find(initial, name));
    const { result } = (await f.rpc('tools/call', { name, arguments: {} }, sid)).body;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
  }
  const unknown = (await f.rpc('tools/call', { name: 'unregistered_fixture' }, sid)).body;
  assert.equal(unknown.error.code, -32602);

  f.configure({ allowExec: true, allowTerminal: true, allowFiles: true, allowContainers: true, allowProxy: true });
  await until(() => a.messages.length && b.messages.length, 'both MCP sessions should be notified');
  assert.deepEqual(a.messages, [changed]);
  assert.deepEqual(b.messages, [changed]);
  const enabled = await list();
  const invalid = (await f.rpc('tools/call', { name: 'run_command', arguments: { host: 'fixture', command: 'fixture', timeoutSeconds: 0 } }, sid)).body.result;
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /timeoutSeconds.*\nDefault 60\./);
  for (const name of ['run_command', 'terminal_send', 'download_file', 'container_action']) assert.ok(find(enabled, name));
  assert.deepEqual(find(enabled, 'update_tunnel').inputSchema.properties.type.enum, ['local', 'remote', 'dynamic', 'rdynamic']);

  f.configure({ allowProxy: true });
  f.configure({ level: 'read' });
  await until(() => a.messages.length >= 2, 'read permission should send another notification');
  assert.deepEqual(a.messages, [changed, changed]);
  const readonly = await list();
  assert.ok(find(readonly, 'list_files') && find(readonly, 'list_containers'));
  for (const name of ['run_command', 'terminal_send', 'upload_file', 'container_action', 'create_tunnel']) assert.ok(!find(readonly, name));
  const forbidden = (await f.rpc('tools/call', { name: 'run_command' }, sid)).body.result;
  assert.match(forbidden.content[0].text, /权限.*只读/);

  const response = await fetch(f.url, { method: 'DELETE', headers: { ...f.auth(), 'Mcp-Session-Id': sid } });
  assert.equal(response.status, 200);
  await until(() => a.closed, 'DELETE should close that session stream');
  assert.equal(b.closed, false);
  f.configure({ key: 'rotated-synthetic-key' });
  await until(() => b.closed, 'key rotation should close outstanding streams');
  assert.equal((await f.get(another)).status, 404);
});

test('MCP lists guidance for critical parameters within the all-enabled byte limit', { timeout: 15000 }, async (t) => {
  const f = await serve(t);
  const { sid, body } = await f.rpc('initialize', initParams);
  const { instructions } = body.result;
  const { tools: initial } = (await f.rpc('tools/list', {}, sid)).body.result;
  for (const name of ['create_tunnel', 'update_tunnel']) {
    const { type } = initial.find((tool) => tool.name === name).inputSchema.properties;
    assert.match(type.description || '', /\blocal\b.*\bremote\b/, name + '.type describes both forwards');
    assert.doesNotMatch(type.description, /\b(?:dynamic|rdynamic)\b/, name + '.type omits disabled proxies');
  }

  f.configure({ allowExec: true, allowTerminal: true, allowFiles: true, allowContainers: true, allowProxy: true,
    terminalHosts: { local: ['fixture'] } });
  const enabled = (await f.rpc('tools/list', {}, sid)).body.result;
  assert.equal(enabled.tools.length, 29);
  assert.ok(Buffer.byteLength(JSON.stringify(enabled), 'utf8') <= 14907, 'all 29 tools fit in 60% of the baseline payload');

  const tunnel = ['bindHost', 'bindPort', 'type'];
  const expected = {
    create_tunnel: tunnel,
    update_tunnel: tunnel,
    upload_file: ['fromHost', 'localPath', 'remoteDir', 'remotePath'],
    download_file: ['localDir', 'remoteDir', 'remotePath', 'toHost'],
    sync_folder: ['deleteExtra', 'planId'],
  };
  for (const { name, inputSchema: { properties } } of enabled.tools) {
    const described = Object.keys(properties).filter((key) => 'description' in properties[key]).sort();
    assert.deepEqual(described, expected[name] || [], name + ' publishes only the selected parameter descriptions');
    for (const key of described) assert.match(properties[key].description, /\S/, name + '.' + key);
  }
  const properties = (name) => enabled.tools.find((tool) => tool.name === name).inputSchema.properties;
  for (const name of ['create_tunnel', 'update_tunnel']) {
    const { type, bindPort, bindHost } = properties(name);
    assert.match(type.description, /\blocal\b.*\bremote\b.*\bdynamic\b.*\brdynamic\b/);
    assert.match(bindPort.description, /\b0\b.*server/);
    assert.match(bindHost.description, /0\.0\.0\.0.*network/);
  }
  for (const name of ['upload_file', 'download_file']) {
    const { remoteDir, remotePath } = properties(name);
    for (const field of [remoteDir, remotePath]) assert.match(field.description, /relative.*home/);
  }
  assert.match(properties('upload_file').localPath.description, /Absolute.*computer running the MCP server/);
  assert.match(properties('download_file').localDir.description, /Absolute.*computer running the MCP server/);
  assert.match(properties('upload_file').fromHost.description, /[Ss]ource.*host.*destination/);
  assert.match(properties('download_file').toHost.description, /[Dd]estination.*host.*source/);
  assert.match(properties('sync_folder').deleteExtra.description, /both.*preview.*execution/);
  assert.match(properties('sync_folder').planId.description, /preview.*this MCP session/);
  assert.equal(instructions.split('\n').filter((line) => /\bomit machine to use this computer\b/i.test(line)).length, 1);
  assert.match(instructions, /file tools[^\n]*\bsync_folder\b[^\n]*hosts selected by the user/);
  assert.match(instructions, /\bhost_stats\b[^\n]*only on hosts selected by the user/);
});

test('the stdio bridge forwards HTTP list changes and closes its session on stdin EOF', { timeout: 15000 }, async (t) => {
  const f = await serve(t);
  const shim = spawn(process.execPath, [path.join(__dirname, '../src/core/mcp-stdio.js')], {
    env: { ...process.env, SSHDECK_MCP_URL: f.url, SSHDECK_MCP_KEY: f.key },
  });
  t.after(() => { if (shim.exitCode === null) shim.kill(); });
  const exit = once(shim, 'exit');
  let output = '';
  shim.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  shim.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }) + '\n');
  await until(() => [...f.mcp.sessions.values()].some((session) => session.events), 'stdio bridge did not open SSE');
  f.configure({ allowFiles: true });
  const lines = await until(() => output.split('\n').filter(Boolean).length >= 2 && output.split('\n').filter(Boolean), 'stdio bridge did not deliver the SSE notification');
  assert.equal(JSON.parse(lines[0]).id, 1);
  assert.deepEqual(JSON.parse(lines[1]), changed);
  shim.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.equal(f.mcp.sessions.size, 0);
});
