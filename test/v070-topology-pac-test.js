// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const { join, posix } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { validatePacRule, matchPacRule, evaluatePac, buildPacScript } = require('../src/core/pac');
const { handleV7Rpc } = require('../src/core/engine-v7-rpc');
const { Tunnel } = require('../src/core/tunnels');
const { ConfigStore } = require('../src/shared/configstore');
const { environment } = require('./ui-motion-fixture');
const { mkTmp } = require('./tmp');

test('PAC accepts and normalizes only DNS names, wildcard names and bounded IPv4 ranges', () => {
  for (const [value, normalized] of [
    ['Lab.TEST', 'lab.test'], ['*.A-b.Lab.TEST', '*.a-b.lab.test'], ['LOCALHOST', 'localhost'],
    ['a'.repeat(63) + '.test', 'a'.repeat(63) + '.test'], ['192.0.2.19', '192.0.2.19'],
    ['192.0.2.0/24', '192.0.2.0/24'], ['0.0.0.0/0', '0.0.0.0/0'], ['255.255.255.255/32', '255.255.255.255/32'],
  ]) assert.equal(validatePacRule(value), normalized);
  // These are isolated invalid characters and malformed data, with no executable input.
  for (const value of [
    '', 'a..test', '-lab.test', 'lab-.test', 'lab.*.test', 'lab_test', 'a'.repeat(64) + '.test',
    '192.0.2.256', '192.0.02.1', '192.0.2.0/33', '192.0.2.0/024', '[::1]',
    'lab test', 'lab\ntest', 'lab\ttest', "'", '"', ';', '(', ')', '[', ']', '{', '}', 12,
  ]) {
    assert.throws(() => validatePacRule(value), /PAC 规则/);
    if (value !== '') assert.throws(() => buildPacScript('mixed', '127.0.0.1:1080', { pacMode: 'include', pacRules: [value] }), /PAC 规则/);
  }
  assert.throws(() => buildPacScript('mixed', '127.0.0.1:1080', { pacRules: Array(201).fill('lab.test') }), /200 条/);
  assert.throws(() => buildPacScript('mixed', '127.0.0.1:1080', { pacMode: 'other' }), /模式无效/);
  assert.throws(() => buildPacScript('mixed', '127.0.0.1:65536'), /地址无效/);
  assert.throws(() => buildPacScript('mixed', 'lab.test/path:1080'), /地址无效/);
});

test('PAC wildcard matching respects DNS boundaries and CIDR compares literal IPv4 addresses', () => {
  for (const [host, rule, expected] of [
    ['dev.lab.test', '*.lab.test', true], ['a.dev.LAB.test.', '*.lab.test', true], ['lab.test', '*.lab.test', false],
    ['refer-lab.test', '*.lab.test', false], ['dev.lab.test.example', '*.lab.test', false],
    ['https://LAB.test:9443/docs', 'lab.test', true], ['www.lab.test', 'lab.test', false],
    ['192.0.2.19', '192.0.2.19', true], ['192.0.2.18', '192.0.2.19', false],
    ['192.0.2.127', '192.0.2.4/25', true], ['192.0.2.128', '192.0.2.4/25', false],
    ['203.0.113.255', '0.0.0.0/0', true], ['2001:db8::1', '0.0.0.0/0', false],
    ['203.0.113.19', '203.0.113.19/32', true], ['203.0.113.18', '203.0.113.19/32', false],
    ['host.test', '0.0.0.0/0', false],
  ]) assert.equal(matchPacRule(host, rule), expected, host + ' ' + rule);
});

const RULES = ['*.LAB.TEST', '192.0.2.0/25', 'localhost', '*.local', '127.0.0.0/8', 'printer', '192.0.2.4'];
const cases = [
  ['https://git.LAB.test:9443/docs', 'git.LAB.test', '*.lab.test', false],
  ['lab.test', 'lab.test', null, false],
  ['document.lab.test.example', 'document.lab.test.example', null, false],
  ['192.0.2.4', '192.0.2.4', '192.0.2.0/25', false],
  ['192.0.2.128', '192.0.2.128', null, false],
  ['https://[2001:db8::1]/', '[2001:db8::1]', null, false],
  ['localhost', 'localhost', 'localhost', true],
  ['192.0.2.130', '192.0.2.130', null, false],
  ['127.0.0.9', '127.0.0.9', '127.0.0.0/8', true],
  ['files.local', 'files.local', '*.local', true],
  ['printer', 'printer', 'printer', true],
  ['intranet', 'intranet', null, true],
  ['http://[::1]/', '[::1]', null, true],
];

function compilePac(source, builtins = {}) {
  const context = vm.createContext({ ...builtins }, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(source, context, { timeout: 1000 });
  return (url, host) => {
    Object.assign(context, { url, host });
    return vm.runInContext('FindProxyForURL(url, host)', context, { timeout: 1000 });
  };
}

const address = (value) => value.split('.').reduce((number, part) => (number << 8) | Number(part), 0);

for (const pacMode of ['global', 'include', 'exclude']) {
  test(`PAC ${pacMode} decisions match generated scripts with and without browser helpers`, () => {
    const script = buildPacScript('mixed', '127.0.0.1:1080', { pacMode, pacRules: RULES });
    const standalone = compilePac(script);
    const calls = { domains: 0, networks: 0 };
    const browser = compilePac(script, {
      dnsDomainIs(host, suffix) { calls.domains++; return host.endsWith(suffix); },
      isInNet(host, net, mask) {
        calls.networks++;
        assert.match(host, /^\d+(\.\d+){3}$/);
        return (address(host) & address(mask)) === (address(net) & address(mask));
      },
    });
    for (const [input, host, matched, local] of cases) {
      const expectRule = pacMode === 'global' || (pacMode === 'exclude' && local) ? null : matched;
      const proxy = pacMode === 'include' ? !!matched : !local && (pacMode === 'global' || !matched);
      const decision = proxy ? 'PROXY' : 'DIRECT';
      const route = proxy ? 'SOCKS5 127.0.0.1:1080; SOCKS 127.0.0.1:1080; PROXY 127.0.0.1:1080' : 'DIRECT';
      const verdict = evaluatePac(input, pacMode, RULES);
      assert.equal(verdict.decision, decision, input);
      assert.equal(verdict.matchedRule, expectRule, input);
      assert.ok(verdict.reason);
      assert.equal(standalone(input, host), route, input);
      assert.equal(browser(input, host), route, input);
    }
    if (pacMode === 'global') assert.deepEqual(calls, { domains: 0, networks: 0 });
    else assert.ok(calls.domains > 0 && calls.networks > 0, 'generated scripts use browser PAC helpers');
  });
}

test('PAC produces protocol-specific routes and accepts bracketed IPv6 proxy addresses', () => {
  const authority = '[::1]:1080';
  assert.equal(compilePac(buildPacScript('http', authority))('', 'lab.test'), 'PROXY ' + authority);
  assert.equal(compilePac(buildPacScript('socks5', authority))('', 'lab.test'), 'SOCKS5 ' + authority + '; SOCKS ' + authority);
});

test('PAC preview RPC distinguishes rule errors, input errors and actionable decisions', async () => {
  const preview = (params) => handleV7Rpc({}, 'pac.evaluate', params);
  const pac = { pacMode: 'include', pacRules: [' *.LAB.TEST ', '*.lab.test', ''] };
  assert.deepEqual(await preview(pac), { ruleError: '', inputError: '', result: null });
  assert.deepEqual(await preview({ ...pac, input: 'https://git.lab.test/render' }), {
    ruleError: '', inputError: '', result: evaluatePac('git.lab.test', 'include', RULES),
  });
  const invalidRule = await preview({ ...pac, pacRules: ['lab.test', 'lab test'], input: 'lab.test' });
  assert.match(invalidRule.ruleError, /第 2 条/);
  assert.equal(invalidRule.inputError, '');
  assert.equal(invalidRule.result, null);
  const invalidInput = await preview({ ...pac, input: 'lab.test:8080' });
  assert.equal(invalidInput.ruleError, '');
  assert.match(invalidInput.inputError, /完整 URL 或有效的主机名/);
  assert.equal(invalidInput.result, null);
});

test('dynamic tunnel stores normalized PAC rules and invalid saves leave disk and memory unchanged', () => {
  const store = new ConfigStore(mkTmp('v070-pac-config'));
  const host = store.upsertHost({ host: '127.0.0.1' });
  const saved = store.upsertTunnel({
    type: 'dynamic', hostId: host.id, bindPort: 1080, pacMode: 'include',
    pacRules: [' *.LAB.TEST ', '*.lab.test', '192.0.2.0/24', ''],
  });
  assert.equal(saved.pacMode, 'include');
  assert.deepEqual(saved.pacRules, ['*.lab.test', '192.0.2.0/24']);
  assert.deepEqual(store.forCore().tunnels[0].pacRules, saved.pacRules);
  assert.deepEqual(new ConfigStore(store.dir).forRenderer().tunnels[0].pacRules, saved.pacRules);
  const before = readFileSync(store.file);
  assert.throws(() => store.upsertTunnel({ ...saved, pacRules: ['192.0.2.0/33'] }), /PAC 规则/);
  assert.deepEqual(store.data.tunnels[0], saved);
  assert.deepEqual(readFileSync(store.file), before);
  const local = store.upsertTunnel({ ...saved, type: 'local', destHost: '127.0.0.1', destPort: 80 });
  assert.equal(Object.hasOwn(local, 'pacRules'), false);
  assert.equal(Object.hasOwn(local, 'pacMode'), false);
});

function requestPac(port, pathname, method = 'GET', authority = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, path: pathname, method, headers: { Host: authority }, agent: false,
    }, (response) => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.setTimeout(3000, () => request.destroy(new Error('fixture PAC request timed out')));
    request.once('error', reject);
    request.end();
  });
}

test('a running loopback tunnel serves both PAC URLs and applies rule edits without rebinding', async (t) => {
  const conn = Object.assign(new EventEmitter(), {
    state: 'ready', unref() {}, dial() { assert.fail('fetching PAC must not contact an upstream host'); },
  });
  const options = {
    id: 'pac', type: 'dynamic', hostId: 'fixture', bindHost: '127.0.0.1', bindPort: 0, proxyMode: 'socks5',
    pacMode: 'include', pacRules: ['*.lab.test'],
  };
  const tunnel = new Tunnel({ pool: { async acquire() { return conn; } }, touchState() {} }, options);
  t.after(async () => {
    const closed = tunnel.server?.listening ? once(tunnel.server, 'close') : null;
    tunnel.stop();
    await closed;
  });
  await tunnel.start({ noRetry: true });
  assert.equal(tunnel.status, 'running', tunnel.error);
  const listener = tunnel.server;
  const port = listener.address().port;
  const root = await requestPac(port, '/proxy.pac');
  const alias = await requestPac(port, '/pac');
  assert.equal(root.status, 200);
  assert.equal(root.headers['content-type'], 'application/x-ns-proxy-autoconfig');
  assert.equal(root.headers['cache-control'], 'no-store');
  assert.equal(alias.body, root.body);
  const route = `SOCKS5 127.0.0.1:${port}; SOCKS 127.0.0.1:${port}`;
  const before = compilePac(root.body);
  assert.equal(before('', 'git.lab.test'), route);
  assert.equal(before('', 'outside.test'), 'DIRECT');

  tunnel.configure({ ...options, pacMode: 'exclude', pacRules: ['*.lab.test', '192.0.2.0/24'] }, false);
  assert.equal(tunnel.server, listener);
  assert.equal(tunnel.status, 'running');
  const updated = await requestPac(port, '/pac');
  const after = compilePac(updated.body);
  assert.equal(after('', 'git.lab.test'), 'DIRECT');
  assert.equal(after('', '192.0.2.9'), 'DIRECT');
  assert.equal(after('', 'outside.test'), route);
  assert.equal(after('', 'localhost'), 'DIRECT');

  const head = await requestPac(port, '/proxy.pac', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(Buffer.byteLength(updated.body)));
  assert.equal(head.body, '');
  const malformed = await requestPac(port, '/proxy.pac', 'GET', 'localhost:65536');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body, '');
});

const rendererDir = join(__dirname, '..', 'src', 'renderer', 'js');

function rendererModules() {
  const urls = new Map();
  function url(file) {
    if (!urls.has(file)) {
      const source = file === 'pages/host-diagnostics.js'
        ? 'export function diagnoseHost() {}'
        : readFileSync(join(rendererDir, file), 'utf8').replace(/from '(\.[^']+)'/g, (_match, specifier) =>
          'from ' + JSON.stringify(url(posix.normalize(posix.join(posix.dirname(file), specifier)))));
      urls.set(file, 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    }
    return urls.get(file);
  }
  return url;
}

function topologyFixture() {
  const hosts = [
    { id: 'relay-a', host: 'relay-a.test', name: '<联络站>', env: 'prod' },
    { id: 'relay-b', host: 'relay-b.test', jumpHostId: 'relay-a' },
    { id: 'exit', host: 'exit.test', jumpHostId: 'relay-b', env: 'staging' },
    { id: 'backup', host: 'backup.test', jumpHostId: 'relay-a' },
  ];
  const tunnels = [
    { id: 'legacy', hostId: 'exit', name: 'Legacy', type: 'local', bindPort: 1080 },
    { id: 'explicit', hostId: 'exit', name: 'Explicit', type: 'remote', bindPort: 0, viaHostIds: ['relay-a', 'relay-b'] },
    { id: 'direct', hostId: 'backup', name: 'Direct', type: 'dynamic', bindPort: 1081, direct: true },
  ];
  const states = new Map([
    ['legacy', { status: 'running', since: 1, stats: { up: 100, down: 100 } }],
    ['explicit', { status: 'running', remotePort: 4080 }],
    ['direct', { status: 'error' }],
  ]);
  return { target: 'local', name: '本机', hosts, tunnels, states };
}

test('topology aggregates configured and explicit jump chains and distinguishes forced direct links', async (t) => {
  const f = environment(t);
  Object.assign(f.view, { deck: {} });
  const { buildTunnelTopology } = await import(rendererModules()('pages/tunnel-topology.js'));
  const options = topologyFixture();
  const model = buildTunnelTopology({ ...options, rates: new Map([['legacy', 4096]]) });
  const parts = (column) => model.nodes.filter((node) => node.column === column);
  assert.deepEqual([0, 1, 2, 3].map((column) => parts(column).length), [1, 2, 2, 3]);
  const origin = parts(0)[0];
  const [a, b] = parts(1);
  const [exit, backup] = parts(2);
  const [legacy, explicit, direct] = parts(3);
  const edge = (from, to) => model.edges.find((item) => item.from === from.id && item.to === to.id);
  assert.equal(model.edges.length, 7);
  assert.equal(a.label, '<联络站>');
  assert.equal(a.environment, 'prod');
  assert.equal(exit.badge, '测试');
  for (const node of [a, b, exit]) assert.equal(node.running, 2);
  assert.equal(backup.running, 0);
  for (const link of [edge(origin, a), edge(a, b), edge(b, exit)]) {
    assert.deepEqual([...link.tunnelIds], ['legacy', 'explicit']);
    assert.equal(link.status, 'running');
    assert.equal(link.flowing, true);
  }
  assert.equal(edge(exit, legacy).flowing, true);
  assert.equal(edge(exit, explicit).flowing, false);
  assert.equal(explicit.description, '远端 4080');
  assert.equal(legacy.description, '本机 1080');
  assert.equal(edge(origin, backup).status, 'error');
  assert.match(edge(origin, backup).line, / H /);
  assert.equal(edge(backup, direct).flowing, false);
  assert.equal(edge(a, backup), undefined);

  const filtered = buildTunnelTopology({ ...options, throughHostId: 'relay-b' });
  assert.deepEqual(filtered.nodes.filter((node) => node.tunnelId).map((node) => node.tunnelId), ['legacy', 'explicit']);
  const offline = buildTunnelTopology({ ...options, online: false, rates: new Map([['legacy', 4096]]) });
  assert.equal(offline.nodes[0].status, 'error');
  assert.equal(offline.nodes.find((node) => node.tunnelId === 'legacy').status, 'reconnecting');
  assert.ok(offline.edges.every((link) => !link.flowing));
});

test('topology keeps the running route until a deferred definition becomes active', async (t) => {
  const f = environment(t);
  Object.assign(f.view, { deck: {} });
  const { buildTunnelTopology } = await import(rendererModules()('pages/tunnel-topology.js'));
  const options = topologyFixture();
  options.tunnels = [{ id: 'legacy', hostId: 'backup', type: 'local', bindPort: 1080, direct: true }];
  options.states = new Map([['legacy', {
    status: 'running', appliedRoute: { hostId: 'exit', viaHostIds: ['relay-b'], direct: false },
  }]]);
  const route = (model) => model.nodes.filter((node) => node.hostId).map((node) => node.hostId);
  assert.deepEqual(route(buildTunnelTopology(options)), ['relay-b', 'exit']);
  options.states.get('legacy').status = 'stopped';
  assert.deepEqual(route(buildTunnelTopology(options)), ['backup']);
});

test('topology fits a readable viewport and preserves manual zoom across resizes and views', async (t) => {
  const f = environment(t);
  Object.assign(f.view, { deck: {} });
  const { mountTunnelTopology, buildTunnelTopology } = await import(rendererModules()('pages/tunnel-topology.js'));
  const options = topologyFixture();
  const { width, height } = buildTunnelTopology(options);
  const topology = mountTunnelTopology({ onToggle() {}, onLocate() {}, onFilter() {} });
  f.doc.body.append(topology.el);
  topology.el.classList.remove('hidden');
  const scroll = topology.el.querySelector('.tunnel-network-scroll');
  const canvas = topology.el.querySelector('.tunnel-network-map');
  const zoom = topology.el.querySelectorAll('button').find((button) => button.textContent === '紧凑显示');
  const assertSize = (w, h, compact) => {
    assert.equal(Number(canvas.getAttribute('width')), w);
    assert.equal(Number(canvas.getAttribute('height')), h);
    assert.equal(zoom.getAttribute('aria-pressed'), String(compact));
    assert.equal(zoom.textContent, compact ? '原始尺寸' : '紧凑显示');
  };

  const viewport = width - 70;
  scroll.clientWidth = viewport;
  topology.update(options);
  assertSize(viewport, Math.ceil(height * (viewport / width)), true);
  const observer = f.observers.find((item) => item.targets.has(scroll));
  const endpoint = canvas.querySelector('.tunnel-network-node');
  assert.ok(observer);

  scroll.clientWidth = Math.floor(width * 0.7);
  observer.callback([], observer);
  assertSize(width, height, false);
  scroll.clientWidth = viewport;
  observer.callback([], observer);
  assertSize(viewport, Math.ceil(height * (viewport / width)), true);

  zoom.emit('click');
  assertSize(width, height, false);
  topology.update(options);
  assertSize(width, height, false);
  zoom.emit('click');
  const assertCompact = () => assertSize(Math.ceil(width * 0.8), Math.ceil(height * 0.8), true);
  assertCompact();

  scroll.clientWidth = width + 100;
  observer.callback([], observer);
  topology.hide();
  assert.equal(observer.targets.has(scroll), false);
  topology.el.classList.remove('hidden');
  topology.update(options);
  assertCompact();
  assert.equal(canvas.querySelector('.tunnel-network-node'), endpoint);
});

test('keyed SVG updates retain hover and focus and reroute focus when a node is removed', async (t) => {
  const f = environment(t);
  Object.assign(f.view, { deck: {}, innerWidth: 1180, innerHeight: 760 });
  Object.assign(f.doc, { elementFromPoint: () => null });
  const { mountTunnelTopology } = await import(rendererModules()('pages/tunnel-topology.js'));
  const options = topologyFixture();
  const operations = [];
  const topology = mountTunnelTopology({
    onToggle: (...args) => operations.push(['toggle', ...args]),
    onLocate: (...args) => operations.push(['locate', ...args]),
    onFilter() { topology.update(options); },
  });
  f.doc.body.append(topology.el);
  topology.el.classList.remove('hidden');
  assert.equal(topology.update(options), true);
  const canvas = topology.el.querySelector('.tunnel-network-map');
  const nodes = () => canvas.querySelectorAll('.tunnel-network-node');
  const wires = () => canvas.querySelectorAll('.tunnel-network-wire');
  const endpoint = (id) => nodes().find((node) => node.getAttribute('data-tunnel-id') === id);
  const [primary, unrelated] = [endpoint('legacy'), endpoint('direct')];
  const relay = nodes().find((node) => node.getAttribute('data-host-id') === 'relay-a');
  assert.match(relay.getAttribute('aria-label'), /^<联络站>/);
  assert.match(relay.querySelector('title').textContent, /^<联络站>/);
  primary.focus();
  primary.emit('focus');
  primary.emit('pointerenter');
  assert.equal(unrelated.classList.contains('is-dimmed'), true);
  assert.equal(relay.classList.contains('is-related'), true);
  const oldNodes = nodes();
  const oldWires = wires();
  options.states.get('legacy').stats.up += 2048;
  topology.update(options);
  assert.equal(topology.el.querySelector('.tunnel-network-map'), canvas);
  assert.ok(nodes().every((node, index) => node === oldNodes[index]));
  assert.ok(wires().every((node, index) => node === oldWires[index]));
  assert.equal(f.doc.activeElement, primary);
  assert.equal(unrelated.classList.contains('is-dimmed'), true);
  const rate = primary.querySelector('.tunnel-network-rate').textContent;
  assert.match(rate, /^[1-9].*\/s$/);

  assert.equal(primary.emit('keydown', { key: 'Enter' }).defaultPrevented, true);
  const menu = f.doc.body.querySelector('.menu');
  assert.equal(primary.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(menu.children.map((node) => node.textContent), ['停止隧道', '在列表中查看']);
  menu.children[1].emit('click');
  assert.deepEqual(operations, [['locate', 'legacy', 'local']]);
  assert.equal(f.doc.activeElement, primary);
  primary.emit('click');
  f.doc.body.querySelector('.menu').children[0].emit('click');
  assert.deepEqual(operations.at(-1), ['toggle', 'legacy', 'local', false]);

  relay.emit('click');
  const filter = f.doc.body.querySelector('.menu').children.find((node) => node.textContent.includes('筛选'));
  filter.emit('click');
  assert.equal(endpoint('direct'), undefined);
  assert.equal(endpoint('legacy'), primary);
  const clear = topology.el.querySelectorAll('button').find((node) => node.getAttribute('aria-label')?.startsWith('清除'));
  clear.emit('click');
  assert.ok(endpoint('direct'));
  assert.equal(endpoint('legacy'), primary);

  primary.focus();
  options.tunnels = options.tunnels.filter((tunnel) => tunnel.id !== 'legacy');
  topology.update(options);
  assert.equal(endpoint('legacy'), undefined);
  assert.equal(f.doc.activeElement, topology.el.querySelector('.tunnel-network-scroll'));
  topology.hide();
});
