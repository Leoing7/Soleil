// @ts-check
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { Notebook } = require('../src/shared/notebook');
const { ConfigStore, RAW } = require('../src/shared/configstore');
const portable = require('../src/main/portable');
const { createLanShare } = require('../src/main/lan-share');
const { environment } = require('./ui-motion-fixture');

const passphrase = 'sample export phrase';
const notebookValue = 'sample notebook credential';
const priorValue = 'sample earlier credential';
const hostValue = 'sample host credential';
const proxyValue = 'sample proxy credential';
const exportKeys = ['createdAt', 'hostId', 'id', 'kind', 'machine', 'text', 'title', 'updatedAt', 'user'];
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-v070-notebook-'));
const storeRoot = () => fs.mkdtempSync(path.join(fixtureRoot, 'profile-'));
after(() => {
  const rubbish = path.join(os.tmpdir(), '_rubbish', new Date().toISOString().slice(0, 10));
  fs.mkdirSync(rubbish, { recursive: true });
  fs.renameSync(fixtureRoot, path.join(rubbish, path.basename(fixtureRoot)));
});

function profile(dir = storeRoot(), codec = RAW) {
  fs.mkdirSync(dir, { recursive: true });
  return { dir, store: new ConfigStore(dir, codec), notebook: new Notebook(dir, codec) };
}

function seedConnection(store) {
  store.upsertHost({ id: 'fixture', name: 'Test SSH', host: 'fixture.invalid', username: 'tester', auth: 'password' },
    { password: hostValue });
  store.upsertTunnel({ id: 'fixture-tunnel', hostId: 'fixture', type: 'dynamic', bindPort: 1080,
    proxyUser: 'tester' }, { proxyPass: proxyValue });
}

function seedNotebook(notebook) {
  return {
    secret: notebook.save({ kind: 'secret', title: 'Login note', text: 'Test account', user: 'tester', machine: 'local', hostId: 'fixture' }, notebookValue),
    cmd: notebook.save({ kind: 'cmd', title: 'Status', text: 'echo ready' }),
    note: notebook.save({ kind: 'note', title: 'Example note', text: '# Daily check' }),
  };
}

function exportImport(store, notebook, options = {}) {
  const doc = portable.buildExport(store, { ...options, notebook });
  return portable.parseFile(JSON.stringify(doc));
}

test('portable export separates notebook metadata and opt-in credentials', () => {
  let reads = 0;
  const { store, notebook } = profile(storeRoot(), { ...RAW, open(value) { reads++; return RAW.open(value); } });
  const { secret, cmd, note } = seedNotebook(notebook);
  seedConnection(store);
  assert.ok(portable.SECTIONS.includes('notebook'));
  const plain = exportImport(store, notebook, { sections: ['notebook'] });
  assert.equal(reads, 0);
  assert.equal(plain.format, portable.FORMAT);
  assert.deepEqual(plain.notebook.map(({ id }) => id), [note.id, cmd.id, secret.id]);
  for (const row of plain.notebook) assert.deepEqual(Object.keys(row).sort(), exportKeys);
  assert.deepEqual(plain.notebook.find(({ id }) => id === secret.id), {
    id: secret.id, kind: 'secret', title: 'Login note', text: 'Test account', user: 'tester',
    machine: 'local', hostId: 'fixture', createdAt: secret.createdAt, updatedAt: secret.updatedAt,
  });
  assert.ok(!('secrets' in plain) && !('hosts' in plain));
  assert.ok(!JSON.stringify(plain).includes(notebookValue), 'plain export excludes the fixture credential');
  assert.ok(!Object.hasOwn(exportImport(store, notebook, { sections: ['hosts'] }), 'notebook'));
  const protectedFile = exportImport(store, notebook, { sections: ['hosts', 'notebook'], passphrase });
  assert.equal(protectedFile.secrets.cipher, 'aes-256-gcm');
  assert.equal(protectedFile.secrets.kdf, 'scrypt');
  assert.equal(reads, 2);
  assert.ok(!JSON.stringify(protectedFile).includes(notebookValue) && !JSON.stringify(protectedFile).includes(hostValue),
    'protected JSON contains no fixture credentials in clear text');
  const opened = portable.decryptSecrets(protectedFile.secrets, passphrase);
  const nbKey = 'nb:' + secret.id + ':secret';
  assert.deepEqual(Object.keys(opened).sort(), ['h:fixture:password', nbKey]);
  assert.ok(opened[nbKey] === notebookValue && opened['h:fixture:password'] === hostValue, 'approved sections restore their original credentials');
});

test('notebook imports merge new IDs, update matching IDs, and replace the selected section', () => {
  const origin = profile();
  const { secret, cmd, note } = seedNotebook(origin.notebook);
  const dest = profile();
  seedConnection(dest.store);
  const keep = dest.notebook.save({ kind: 'note', title: 'Keep on device' });
  const doImport = (doc, mode, pw) => portable.applyImport(dest.store, doc, {
    sections: ['notebook'], mode, passphrase: pw, notebook: dest.notebook,
  });
  const full = exportImport(origin.store, origin.notebook, { sections: ['notebook'], passphrase });
  const first = doImport(full, 'merge', passphrase);
  assert.equal(first.notebook, 3);
  assert.equal(first.secrets, 1);
  assert.equal(first.configChanged, false);
  assert.deepEqual(portable.preview(dest.store, full, { notebook: dest.notebook }).notebook, { total: 3, existing: 3 });
  assert.ok(dest.notebook.secret(secret.id) === notebookValue, 'merge seals a newly imported password');
  dest.notebook.save({ ...secret, title: 'Edited locally' }, priorValue);
  const duplicate = doImport(full, 'merge', passphrase);
  assert.equal(duplicate.notebook, 0);
  assert.equal(duplicate.notebookChanged, false);
  assert.equal(dest.notebook.list().find(({ id }) => id === secret.id).title, 'Edited locally');
  assert.ok(dest.notebook.secret(secret.id) === priorValue, 'merge keeps the prior local credential');

  const configBefore = snapshots(dest).fileBytes.slice(0, 2);
  const updated = doImport(full, 'overwrite', passphrase);
  assert.equal(updated.notebook, 3);
  assert.equal(dest.notebook.list().find(({ id }) => id === secret.id).title, secret.title);
  assert.ok(dest.notebook.secret(secret.id) === notebookValue, 'overwrite replaces only the chosen notebook credential');
  assert.ok(dest.notebook.list().some(({ id }) => id === keep.id));

  const plain = exportImport(origin.store, origin.notebook, { sections: ['notebook'] });
  const replaced = portable.applyImport(dest.store, plain, { mode: 'replace', notebook: dest.notebook });
  assert.deepEqual(replaced.removed, ['notebook:' + keep.id]);
  assert.equal(replaced.configChanged, false);
  assert.deepEqual(dest.notebook.list().map(({ id }) => id), [note.id, cmd.id, secret.id]);
  assert.throws(() => dest.notebook.secret(secret.id), /没有保存密码/);
  assert.equal(dest.notebook.list().find(({ id }) => id === secret.id).hasSecret, false);
  assert.deepEqual(snapshots(dest).fileBytes.slice(0, 2), configBefore);
  assert.deepEqual(new Notebook(dest.dir, RAW).list(), dest.notebook.list());
});

test('notebook import validates field bounds and distinguishes an empty section from invalid entries', () => {
  const { store, notebook } = profile();
  const local = notebook.save({ kind: 'note', title: 'Existing' });
  const options = { sections: ['notebook'], mode: 'replace', notebook };
  const layout = { app: 'ssh-deck', format: portable.FORMAT };
  const invalid = portable.applyImport(store, {
    ...layout, notebook: [null, {}, { id: 'broken id', kind: 'note', title: 'Title' }, { id: 'unknown-kind', kind: 'unknown', title: 'Title' }],
  }, options);
  assert.equal(invalid.skipped, 4);
  assert.equal(invalid.notebookChanged, false);
  assert.equal(notebook.list()[0].id, local.id);

  const skippedValue = 'untrusted sample';
  const result = portable.applyImport(store, {
    ...layout,
    notebook: [
      {
        id: 'valid', kind: 'secret', title: 't'.repeat(250), user: 'u'.repeat(250), text: 'x'.repeat(20100),
        machine: 'local', hostId: 'invalid|id', createdAt: 1000, updatedAt: 1, secret: skippedValue, extra: 'discarded',
      },
      { id: 'valid', kind: 'note', title: 'Duplicate ID' },
      { id: 'invalid-note', kind: 'note', title: ' ' },
      { id: 'invalid-command', kind: 'cmd', text: '\n ' },
    ],
  }, options);
  assert.equal(result.notebook, 1);
  assert.equal(result.skipped, 3);
  assert.deepEqual(result.removed, ['notebook:' + local.id]);
  const [entry] = notebook.list();
  assert.equal(entry.title.length, 200);
  assert.equal(entry.user.length, 200);
  assert.equal(entry.text.length, 20000);
  assert.equal(entry.hostId, '');
  assert.equal(entry.createdAt, 1000);
  assert.equal(entry.updatedAt, 1000);
  assert.equal(entry.hasSecret, false);
  assert.ok(!fs.readFileSync(notebook.file, 'utf8').includes(skippedValue), 'credential-shaped metadata is discarded');
  assert.throws(() => portable.applyImport(store, {
    ...layout, notebook: new Array(2001).fill(null),
  }, options), /2000/);
  const cleared = portable.applyImport(store, { ...layout, notebook: [] }, options);
  assert.deepEqual(cleared.removed, ['notebook:valid']);
  assert.deepEqual(new Notebook(store.dir, RAW).list(), []);
});

test('legacy portable configuration imports leave the notebook intact', () => {
  const { store, notebook } = profile();
  const { secret } = seedNotebook(notebook);
  const old = portable.parseFile(JSON.stringify({
    app: 'ssh-deck', version: 1, hosts: [{ id: 'old', host: 'old.invalid' }],
  }));
  const prior = fs.readFileSync(notebook.file);
  assert.equal(portable.preview(store, old, { notebook }).notebook, null);
  const result = portable.applyImport(store, old, { mode: 'replace', notebook });
  assert.equal(result.hosts, 1);
  assert.equal(result.notebookChanged, false);
  assert.equal(store.data.hosts[0].id, 'old');
  assert.ok(notebook.secret(secret.id) === notebookValue, 'legacy input preserves the existing notebook');
  assert.ok(fs.readFileSync(notebook.file).equals(prior));
});

function snapshots({ store, notebook }) {
  const files = [store.file, store.secretsFile, notebook.file].map((file) => {
    try { return fs.readFileSync(file); } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  });
  return {
    fileBytes: files.map((bytes) => bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : undefined),
    config: JSON.stringify(store.data),
    secretKeys: Object.keys(store.secrets),
    book: JSON.stringify(notebook.list()),
    names: fs.readdirSync(store.dir).sort(),
  };
}

test('portable import rolls back config and credentials when the notebook rename fails', (t) => {
  const origin = profile();
  seedConnection(origin.store);
  const { secret } = seedNotebook(origin.notebook);
  const bundle = exportImport(origin.store, origin.notebook, { passphrase });
  const dest = profile();
  dest.store.upsertHost({ id: 'prior', host: 'prior.invalid' }, { password: priorValue });
  dest.notebook.save({ kind: 'secret', title: 'Read-only fixture' }, priorValue);
  const snapshot = snapshots(dest);
  const options = { mode: 'replace', passphrase, notebook: dest.notebook };
  const normalRename = fs.renameSync;
  const renamed = [];
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    renamed.push(to);
    if (to === dest.notebook.file) throw new Error('fixture final rename failure');
    return normalRename(from, to);
  });
  assert.throws(() => portable.applyImport(dest.store, bundle, options), /fixture final rename failure/);
  failure.mock.restore();
  assert.deepEqual(renamed, [dest.store.file, dest.store.secretsFile, dest.notebook.file, dest.store.secretsFile, dest.store.file]);
  assert.deepEqual(snapshots(dest), snapshot);
  assert.deepEqual(snapshots(profile(dest.dir)), snapshot);
  assert.ok(dest.store.getSecret('h:prior:password') === priorValue, 'the old configuration credential survived rollback');
  assert.throws(() => portable.applyImport(dest.store, bundle, { ...options, passphrase: 'sample incorrect phrase' }), /口令错误/);
  assert.deepEqual(snapshots(dest), snapshot);

  const imported = portable.applyImport(dest.store, bundle, options);
  assert.equal(imported.notebook, 3);
  assert.equal(imported.secrets, 3);
  const reopened = profile(dest.dir);
  assert.equal(reopened.store.data.hosts[0].id, 'fixture');
  assert.ok(reopened.notebook.secret(secret.id) === notebookValue, 'a later import commits the notebook credentials');
  assert.ok(reopened.store.getSecret('h:fixture:password') === hostValue, 'a later import commits the host credentials');
});

test('failed three-file import also rolls back publications into a previously empty profile', (t) => {
  const origin = profile();
  seedConnection(origin.store);
  seedNotebook(origin.notebook);
  const data = exportImport(origin.store, origin.notebook, { passphrase });
  const dest = profile();
  const snapshot = snapshots(dest);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === dest.notebook.file) throw new Error('fixture notebook unavailable');
    rename(from, to);
  });
  assert.throws(() => portable.applyImport(dest.store, data, { notebook: dest.notebook, passphrase }), /fixture notebook unavailable/);
  assert.deepEqual(snapshots(dest), snapshot);
});

function lanFixture(t) {
  const { store, notebook } = profile();
  seedConnection(store);
  const { secret, cmd, note } = seedNotebook(notebook);
  const events = [];
  const service = createLanShare({
    store, notebook, allowLoopback: true,
    networkInterfaces: () => ({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }),
    onState: (event) => events.push(event),
    onEnd: (id) => events.push(id),
  });
  t.after(() => service.stop());
  return { service, secret, cmd, note, events, options: { address: '127.0.0.1', tunnelIds: ['fixture-tunnel'] } };
}

function requestPair(endpoint) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port: endpoint.port, path: endpoint.pathname, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.once('error', () => resolve(null));
    });
    req.once('error', () => resolve(null));
    req.setTimeout(3000, () => req.destroy());
  });
}

async function readPair(uri) {
  const parsed = new URL(uri);
  const endpoint = new URL(parsed.searchParams.get('u'));
  assert.ok(parsed.searchParams.get('v') === '1' && endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1',
    'pairing protocol uses the expected loopback address');
  const reply = await requestPair(endpoint);
  assert.equal(reply?.status, 200);
  const env = JSON.parse(reply.body.toString('utf8'));
  assert.deepEqual(Object.keys(env).sort(), ['cipher', 'data', 'iv', 'tag', 'v']);
  assert.equal(env.cipher, 'aes-256-gcm');
  assert.equal(env.v, 1);
  assert.equal(reply.headers['cache-control'], 'no-store');
  const key = Buffer.from(parsed.searchParams.get('k'), 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  let payload;
  try {
    const content = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
    try { payload = JSON.parse(content.toString('utf8')); } finally { content.fill(0); }
  } finally { key.fill(0); }
  return { endpoint, reply, payload, encodedKey: parsed.searchParams.get('k') };
}

test('LAN sharing keeps the established Android wire shape by default and only attaches the notebook with explicit opt-in', async (t) => {
  const fixture = lanFixture(t);
  const { service, options, secret, cmd, note } = fixture;
  const regular = await service.start({ ...options, includePasswords: true, includeNotebook: 'true' });
  const { payload: old } = await readPair(regular.uri);
  assert.deepEqual(Object.keys(old).sort(), ['app', 'exportedAt', 'format', 'from', 'hosts', 'knownHosts', 'secrets', 'tunnels']);
  assert.deepEqual(old.hosts.map(({ id }) => id), ['fixture']);
  assert.deepEqual(old.tunnels.map(({ id, hostId }) => [id, hostId]), [['fixture-tunnel', 'fixture']]);
  assert.deepEqual(Object.keys(old.secrets).sort(), ['h:fixture:password', 't:fixture-tunnel:proxyPass']);
  assert.ok(old.secrets['h:fixture:password'] === hostValue && old.secrets['t:fixture-tunnel:proxyPass'] === proxyValue);

  const attached = await service.start({ ...options, includeNotebook: true });
  const { payload: plain } = await readPair(attached.uri);
  assert.deepEqual(plain.notebook.map(({ id }) => id), [note.id, cmd.id, secret.id]);
  assert.deepEqual(Object.keys(plain.notebook.at(-1)).sort(), exportKeys);
  assert.ok(!('secrets' in plain));
  assert.ok(!JSON.stringify(plain).includes(notebookValue), 'no password was attached');
});

test('LAN sharing authenticates a single encrypted notebook delivery while keeping original host and tunnel fields available', async (t) => {
  const { service, secret, events, options } = lanFixture(t);
  const session = await service.start({ ...options, includeNotebook: true, includePasswords: true });
  assert.equal(service.canCopy(session.id, session.uri), true);
  const { endpoint, reply, payload, encodedKey } = await readPair(session.uri);
  const key = 'nb:' + secret.id + ':secret';
  assert.equal(payload.app, 'ssh-deck');
  assert.equal(payload.format, 2);
  const { hosts, tunnels, knownHosts, secrets } = payload;
  assert.deepEqual(Object.keys(knownHosts), []);
  assert.deepEqual(hosts.map(({ id }) => id), ['fixture']);
  assert.deepEqual(tunnels.map(({ id }) => id), ['fixture-tunnel']);
  assert.ok(secrets[key] === notebookValue, 'the password is attached under the notebook key inside authenticated ciphertext');
  assert.ok(secrets['h:fixture:password'] === hostValue && secrets['t:fixture-tunnel:proxyPass'] === proxyValue,
    'the existing Android credential keys and sections remain readable');
  assert.deepEqual(Object.keys(payload.notebook.find(({ id }) => id === secret.id)).sort(), exportKeys);
  assert.equal(service.status(session.id).state, 'delivered');
  assert.equal(service.canCopy(session.id, session.uri), false);
  assert.ok(await requestPair(endpoint) === null, 'a second pull cannot reuse the pairing link');
  const notifications = JSON.stringify(events);
  for (const value of [notebookValue, hostValue, proxyValue, encodedKey, endpoint.pathname.slice(1)]) {
    assert.ok(!reply.body.includes(value) && !notifications.includes(value), 'wire and status messages are free of plaintext pairing material');
  }
  assert.deepEqual(events.filter((event) => typeof event === 'object').map(({ state }) => state), ['sending', 'delivered']);
});

const rendererDir = path.join(__dirname, '../src/renderer/js');
const moduleURL = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const sourceFor = (file) => fs.readFileSync(path.join(rendererDir, file), 'utf8');
const testUI = moduleURL(`
  export const h = (declaration, ...children) => {
    const [tag, ...classes] = declaration.split('.');
    const node = document.createElement(tag, ...classes);
    node.append(...children);
    return node;
  };
  export const field = (label, child) => Object.assign(h('div.field', child), { label, control: child });
  export const input = (props) => Object.assign(h('input.input'), props);
  export const select = (options, value, props) => Object.assign(h('select.input.' + props.class), { options, value });
  export const modal = (dialog) => { window.fixtureDialog = dialog; };
`);
const paramsModule = () => import(moduleURL(sourceFor('params.js').replace("'./ui.js'", JSON.stringify(testUI))));

function dom(t) {
  const { doc, view } = environment(t);
  const create = doc.createElement;
  doc.createElement = (tag, ...classes) => {
    const element = Object.assign(create(tag, ...classes), { localName: tag, tagName: tag.toUpperCase() });
    Object.defineProperty(element, 'innerHTML', {
      get() { throw new Error('Markdown uses DOM nodes'); },
      set() { throw new Error('Markdown uses DOM nodes'); },
    });
    return element;
  };
  return { doc, view };
}

test('parameter parsing preserves plain placeholders, explicit defaults, and enum choices', async () => {
  const { paramsOf, fill } = await paramsModule();
  assert.deepEqual(paramsOf('echo {{name}} {{env=local}} {{scope|test,preview}} {{output|brief,full=full}} {{name=again}}'),
    [{ name: 'name', def: '' }, { name: 'env', def: 'local' }, { name: 'scope', def: 'test', options: ['test', 'preview'] },
      { name: 'output', def: 'full', options: ['brief', 'full'] }]);
  assert.deepEqual(paramsOf('{{env| test, preview, preview=unknown}} {{legacy|tag=value}}'), [
    { name: 'env', def: 'test', options: ['test', 'preview'] }, { name: 'legacy|tag', def: 'value' },
  ]);
  const values = Object.assign(Object.create({ direction: 'ignored' }), { mode: 'preview' });
  assert.equal(fill('{{mode|test,preview}} {{direction=left}} {{text}}', values), 'preview left ');
});

test('enum chooser previews selected values, remembers submissions, and resets a removed item', async (t) => {
  const { view } = dom(t);
  const stored = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => stored.get(key),
    setItem: (key, value) => stored.set(key, value),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });

  const { askParams } = await paramsModule();
  const text = 'echo {{env|test,preview=preview}} {{host=local}}';
  const promise = askParams(text, { id: 'daily', title: 'Daily check' });
  const dialog = view.fixtureDialog;
  const [env, host, preview] = dialog.body.children.map((field) => field.control);
  assert.equal(dialog.title, 'Daily check');
  assert.equal(env.localName, 'select');
  assert.equal(host.localName, 'input');
  assert.ok(env.classList.contains('input') && env.classList.contains('mono'));
  assert.deepEqual(env.options.map(({ value }) => value), ['test', 'preview']);
  assert.equal(preview.textContent, 'echo preview local');
  env.value = 'test';
  env.emit('change');
  host.value = 'example';
  host.emit('input');
  assert.equal(preview.textContent, 'echo test example');
  dialog.actions.find(({ label }) => label === '执行').onClick();
  assert.equal(await promise, 'echo test example');
  assert.deepEqual(JSON.parse(stored.get('sshdeck.params.daily')), { env: 'test', host: 'example' });

  const same = askParams(text, { id: 'daily' });
  assert.equal(view.fixtureDialog.body.children[0].control.value, 'test');
  assert.equal(view.fixtureDialog.body.children[1].control.value, 'example');
  view.fixtureDialog.onClose();
  assert.equal(await same, null);

  const revised = askParams('echo {{env|preview,stable=stable}}', { id: 'daily' });
  const current = view.fixtureDialog;
  assert.equal(current.body.children[0].control.value, 'stable');
  assert.equal(current.body.children.at(-1).control.textContent, 'echo stable');
  current.onClose();
  assert.equal(await revised, null);
  assert.equal(JSON.parse(stored.get('sshdeck.params.daily')).env, 'test');
});

test('Markdown creates native heading, list, quote and code nodes with explicit copy action', async (t) => {
  dom(t);
  const { renderMarkdown } = await import(moduleURL(sourceFor('markdown-lite.js')));
  const copied = [];
  const result = renderMarkdown([
    '# Heading', '## Smaller', '### Detail', '', '- **Bold**', '* `inline`',
    '', '3. Three', '4. Four', '', '> Quote', '> continued', '', '---',
    '', '```text', 'line one', '<em>plain text</em>', '```',
  ].join('\r\n'), { copy: (value, button) => copied.push([value, button]) });
  assert.deepEqual(result.children.map(({ localName }) => localName), ['h1', 'h2', 'h3', 'ul', 'ol', 'blockquote', 'hr', 'div']);
  assert.equal(result.querySelector('strong').textContent, 'Bold');
  assert.equal(result.querySelector('ul').querySelectorAll('li').length, 2);
  assert.equal(result.querySelector('ol').getAttribute('start'), '3');
  assert.equal(result.querySelector('blockquote').textContent, 'Quote\ncontinued');
  const fence = result.querySelector('.nb-md-code');
  assert.equal(fence.querySelector('pre').textContent, 'line one\n<em>plain text</em>');
  assert.equal(fence.querySelector('em'), null);
  const button = fence.querySelector('button');
  assert.equal(button.getAttribute('aria-label'), '复制代码');
  button.emit('click');
  assert.deepEqual(copied, [['line one\n<em>plain text</em>', button]]);
});

test('Markdown treats angle brackets and rejected link schemes as text and delegates HTTP(S) clicks', async (t) => {
  dom(t);
  const { renderMarkdown } = await import(moduleURL(sourceFor('markdown-lite.js')));
  const opened = [];
  const result = renderMarkdown([
    '<em>ordinary text</em> [disk](file://fixture.invalid/demo) [mail](mailto:example@fixture.invalid)',
    '[data](data:text/plain,sample) [other](javascript:) [relative](//fixture.invalid/demo)',
    '[standard](https://fixture.invalid/demo) [fallback](http://fixture.invalid/next)',
  ].join('\n'), { open: (url) => opened.push(url) });
  assert.equal(result.querySelector('em'), null);
  assert.ok(result.textContent.includes('<em>ordinary text</em>'));
  assert.ok(result.textContent.includes('[data](data:text/plain,sample)'));
  assert.ok(result.textContent.includes('[other](javascript:)'));
  const anchors = result.querySelectorAll('a');
  assert.deepEqual(anchors.map(({ href }) => href), ['https://fixture.invalid/demo', 'http://fixture.invalid/next']);
  assert.equal(anchors[0].rel, 'noopener noreferrer');
  assert.equal(anchors[0].emit('click').defaultPrevented, true);
  assert.equal(anchors[1].emit('auxclick', { button: 1 }).defaultPrevented, true);
  anchors[1].emit('auxclick', { button: 2 });
  assert.deepEqual(opened, ['https://fixture.invalid/demo', 'http://fixture.invalid/next']);
});
