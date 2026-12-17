'use strict';
// Export/import round trip without Electron: a stub stands in for safeStorage.
const Module = require('module');
const fs = require('fs');
const path = require('path');
const origLoad = Module._load;
let keychain = false; // whether the stub "keychain" seals (E + text)
Module._load = function (req, ...rest) {
  if (req === 'electron') {
    return { safeStorage: { isEncryptionAvailable: () => keychain, encryptString: (s) => Buffer.from(`E${s}`), decryptString: (b) => b.toString().slice(1) } };
  }
  return origLoad.call(this, req, ...rest);
};
const { Store: DesktopStore } = require('../src/main/store');
// Each simulated computer owns an independent OpenSSH configuration.
class Store extends DesktopStore {
  constructor(dir) { super(dir,{home:path.join(dir,'machine-home')}); }
}
const portable = require('../src/main/portable');
const { ConfigStore, RAW } = require('../src/shared/configstore');
const { Notebook } = require('../src/shared/notebook');
const sshconfig = require('../src/shared/sshconfig');

let passed = 0; let failed = 0;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const { mkTmp: tmp } = require('./tmp');

const a = new Store(tmp('a'));
a.upsertHost({ id: 'h1', name: 'arch', host: '10.0.0.1', username: 'leo', auth: 'key', keyPath: path.join(a.ssh.home, '.ssh', 'id_ed25519') }, { password: 'pw-1' });
a.upsertHost({ id: 'h2', name: 'gpu', host: '10.0.0.2', username: 'u', jumpHostId: 'h1' }, { password: 'pw-2' });
a.upsertTunnel({ id: 't1', hostId: 'h1', type: 'local', bindPort: 8888, destHost: 'localhost', destPort: 8888, autoStart: true });
a.upsertTunnel({ id: 't2', hostId: 'h2', type: 'dynamic', bindPort: 1080, proxyUser: 'me' }, { proxyPass: 'px' });
a.addKnownHost('10.0.0.1:22', { type: 'ssh-ed25519', key: 'AAAA' });
a.setSettings({ loginMode: 'tray', terminal: { fontSize: 15 }, downloadDir: a.ssh.home });

console.log('export');
const plain = portable.buildExport(a, {});
ok(!plain.secrets && plain.hosts.length === 2 && plain.tunnels.length === 2 && plain.settings.loginMode === 'tray', 'plain export has everything but passwords');
ok(plain.hosts[0].keyPath === '~/.ssh/id_ed25519' && plain.settings.downloadDir === '~', 'home paths written as ~');
ok(!JSON.stringify(plain).includes('pw-1'), 'no password text in plain export');
const enc = portable.buildExport(a, { passphrase: 'correct horse' });
ok(enc.secrets && !JSON.stringify(enc).includes('pw-1'), 'passwords exported encrypted only');
const part = portable.buildExport(a, { sections: ['hosts'], passphrase: 'correct horse' });
ok(!part.tunnels && !part.settings && Object.keys(portable.decryptSecrets(part.secrets, 'correct horse')).every((k) => k.startsWith('h:')), 'section choice limits content and secrets');

console.log('import');
const b = new Store(tmp('b'));
const file = portable.parseFile(JSON.stringify(enc));
const pv = portable.preview(b, file);
ok(pv.hosts.total === 2 && pv.hosts.existing === 0 && pv.secrets, 'preview counts', JSON.stringify(pv));
let threw = '';
try { portable.applyImport(b, file, { passphrase: 'wrong' }); } catch (e) { threw = e.message; }
ok(/口令错误/.test(threw) && b.data.hosts.length === 0, 'wrong passphrase rejected before any change', threw);
let r = portable.applyImport(b, file, { passphrase: 'correct horse' });
ok(r.hosts === 2 && r.tunnels === 2 && r.secrets === 3 && r.settings, 'import all', JSON.stringify(r));
ok(b.getSecret('h:h2:password') === 'pw-2' && b.getSecret('t:t2:proxyPass') === 'px', 'passwords restored');
ok(b.data.settings.loginMode === 'tray' && b.data.settings.terminal.fontSize === 15 && b.data.settings.terminal.scrollback === 5000, 'settings merged with defaults');
ok(b.data.hosts[0].keyPath === path.join(b.ssh.home,'.ssh','id_ed25519') && fs.readFileSync(b.ssh.managed,'utf8').includes('IdentityFile ~/.ssh/id_ed25519'), 'portable key path resolves in the receiving home');

console.log('appearance settings');
const appearance = new Store(tmp('appearance'));
appearance.setSettings({ ui: { theme: 'dark' } });
appearance.setSettings({ ui: { sidebarCollapsed: true } });
const keptTheme = appearance.data.settings.ui.theme === 'dark';
appearance.setSettings({ ui: { theme: 'light' } });
ok(keptTheme && appearance.data.settings.ui.theme === 'light' && appearance.data.settings.ui.sidebarCollapsed,
  'partial UI patches preserve the other field');
appearance.setSettings({ ui: { lite: true } });
ok(appearance.data.settings.ui.lite === true && appearance.data.settings.ui.theme === 'light' && appearance.data.settings.ui.sidebarCollapsed,
  'lite UI is saved without touching theme or sidebar');
appearance.setSettings({ ui: { lite: 'yes' } });
ok(appearance.data.settings.ui.lite === false, 'lite UI accepts only true');
appearance.setSettings({ ui: { lite: true } });
appearance.setSettings({ terminal: { palette: 'nord' } });
appearance.setSettings({ terminal: { palette: 'unknown' } });
ok(appearance.data.settings.terminal.palette === 'default', 'unrecognized terminal palette falls back to default');
appearance.setSettings({ terminal: { palette: 'catppuccin' } });
const exportedAppearance = portable.buildExport(appearance, { sections: ['settings'] });
const importedAppearance = new Store(tmp('imported-appearance'));
portable.applyImport(importedAppearance, portable.parseFile(JSON.stringify(exportedAppearance)), { sections: ['settings'] });
const reopened = new Store(importedAppearance.dir);
ok(reopened.data.settings.ui.sidebarCollapsed === true && reopened.data.settings.ui.theme === 'light' && reopened.data.settings.ui.lite === true &&
  reopened.data.settings.terminal.palette === 'catppuccin', 'sidebar and terminal palette survive export, import and reopen');

console.log('modes');
b.upsertHost({ id: 'h1', name: 'renamed', host: '10.0.0.9' });
b.upsertHost({ id: 'h3', name: 'local only', host: '10.0.0.3' });
r = portable.applyImport(b, file, { sections: ['hosts'], mode: 'merge' });
ok(r.hosts === 0 && b.data.hosts.find((x) => x.id === 'h1').name === 'renamed', 'merge keeps existing');
r = portable.applyImport(b, file, { sections: ['hosts'], mode: 'overwrite' });
ok(r.hosts === 2 && b.data.hosts.find((x) => x.id === 'h1').name === 'arch' && b.data.hosts.some((x) => x.id === 'h3'), 'overwrite replaces same id, keeps others');
b.upsertTunnel({ id: 't9', hostId: 'h3', type: 'local', bindPort: 9000, destHost: 'x', destPort: 1 });
r = portable.applyImport(b, file, { sections: ['hosts', 'tunnels'], mode: 'replace' });
ok(!b.data.hosts.some((x) => x.id === 'h3') && !b.data.tunnels.some((x) => x.id === 't9') && b.data.tunnels.length === 2, 'replace removes extra hosts and their tunnels');
b.setSecret('h:h3:password', 'gone');
b.pruneSecrets();
ok(!b.hasSecret('h:h3:password') && b.hasSecret('h:h2:password'), 'passwords of removed hosts are pruned');

console.log('robustness');
const bad = { app: 'ssh-deck', format: 2, hosts: [{ id: 'z', host: 'h', jumpHostId: 'missing', evil: 1 }], tunnels: [{ id: 'q', hostId: 'nope', type: 'local' }, { id: 'w', hostId: 'z', type: 'bogus' }] };
const c = new Store(tmp('c'));
r = portable.applyImport(c, portable.parseFile(JSON.stringify(bad)), {});
ok(c.data.hosts[0].evil === undefined && c.data.hosts[0].jumpHostId === undefined && r.skipped === 2 && c.data.tunnels.length === 0, 'unknown fields, dangling jump hosts and invalid tunnels dropped', JSON.stringify(r));
for (const [txt, re] of [['nope', /JSON/], ['{"app":"x"}', /不是 Soleil/], ['{"app":"ssh-deck","format":99}', /更新版本/]]) {
  let m = ''; try { portable.parseFile(txt); } catch (e) { m = e.message; }
  ok(re.test(m), `rejects ${txt.slice(0, 20)}`, m);
}
const legacy = { app: 'ssh-deck', version: 1, hosts: [{ id: 'l1', host: 'old' }], tunnels: [], knownHosts: {} };
const d = new Store(tmp('d'));
r = portable.applyImport(d, portable.parseFile(JSON.stringify(legacy)), {});
ok(r.hosts === 1, 'reads the old (v1) export format');

console.log('agent access (MCP) stays local');
const e = new Store(tmp('e'));
e.setSettings({ mcp: { enabled: true, lan: true, confirm: false } });
e.mcpKey();
const exp = portable.buildExport(e, {});
ok(exp.settings && exp.settings.mcp === undefined && !JSON.stringify(exp).includes('mcp:key'), 'export leaves out MCP settings and key');
const f = new Store(tmp('f'));
portable.applyImport(f, portable.parseFile(JSON.stringify({ ...exp, settings: { ...exp.settings, mcp: { enabled: true, lan: true, requireKey: false, allowContainers: true } } })), { mode: 'replace' });
ok(f.data.settings.mcp.enabled === false && f.data.settings.mcp.lan === false && f.data.settings.mcp.confirm === true && f.data.settings.mcp.allowContainers === false, 'import never switches MCP on or loosens it');
e.setSettings({ mcp: { allowContainers: 1 } });
ok(e.data.settings.mcp.allowContainers === true && e.data.settings.mcp.enabled === true, 'the containers switch for agents is kept (as true / false)');
const keyBefore = e.mcpKey();
portable.applyImport(e, portable.parseFile(JSON.stringify(exp)), { mode: 'replace' });
ok(e.mcpKey() === keyBefore, 'replace import keeps the MCP key');

console.log('passwords the core wrote in light mode');
const gdir = tmp('g');
const sealedElsewhere = `enc:${Buffer.from('Ekept').toString('base64')}`;
fs.writeFileSync(path.join(gdir, 'secrets.json'), JSON.stringify({ 'h:h1:password': `raw:${Buffer.from('from-core').toString('base64')}`, 'h:h2:password': sealedElsewhere }));
keychain = true;
const g = new Store(gdir);
const onDisk = JSON.parse(fs.readFileSync(path.join(gdir, 'secrets.json'), 'utf8'));
ok(onDisk['h:h1:password'].startsWith('enc:') && onDisk['h:h2:password'] === sealedElsewhere && g.getSecret('h:h1:password') === 'from-core' && g.getSecret('h:h2:password') === 'kept',
  'sealed with the keychain when the GUI loads them', JSON.stringify(onDisk));
keychain = false;

console.log('switch-user passwords');
keychain = true;
const s = new Store(tmp('su'));
s.upsertHost({ id: 'hs', name: 'box', host: '10.0.0.5', username: 'tester', suAuto: 1 }, { password: 'login-pw', su: { root: 'root-pw', leo: 'leo-pw' } });
const sv = s.forRenderer().hosts[0];
const sc = s.forCore().hosts[0];
ok(sv.suAuto === true && sv.suUsers.sort().join() === 'leo,root' && !JSON.stringify(s.forRenderer()).includes('root-pw') && sc.suPasswords.root === 'root-pw' && sc.suPasswords.leo === 'leo-pw',
  'saved sealed; the window sees only the users, the core the passwords', JSON.stringify({ sv, su: sc.suPasswords }));
ok(!fs.readFileSync(path.join(s.dir, 'secrets.json'), 'utf8').includes('root-pw'), 'switch-user passwords sealed on disk');
s.upsertHost({ ...s.data.hosts[0], suAuto: false }, { su: { leo: null } });
ok(s.data.hosts[0].suAuto === undefined && s.suUsers('hs').join() === 'root', 'option off and one user removed', JSON.stringify({ h: s.data.hosts[0], users: s.suUsers('hs') }));
let suErr = '';
try { s.upsertHost(s.data.hosts[0], { su: { 'a:b': 'x' } }); } catch (err) { suErr = err.message; }
ok(/用户名不对/.test(suErr), 'a user name that cannot be a key refused', suErr);
const sx = portable.buildExport(s, { passphrase: 'pp' });
const s2 = new Store(tmp('su2'));
portable.applyImport(s2, portable.parseFile(JSON.stringify(sx)), { passphrase: 'pp' });
ok(s2.forCore().hosts[0].suPasswords.root === 'root-pw' && !JSON.stringify(sx).includes('root-pw'), 'exported encrypted and restored with the host');
s.deleteHost('hs');
ok(!Object.keys(s.secrets).length, 'deleting the host deletes its switch-user passwords', JSON.stringify(Object.keys(s.secrets)));
keychain = false;

console.log('storage write failures');
const store = new ConfigStore(tmp('rollback'));
const ha = store.upsertHost({ id: 'a', host: 'fixture-a' }, { password: 'fixture-old' });
const hb = store.upsertHost({ id: 'b', host: 'fixture-b', jumpHostId: ha.id });
const tunnel = store.upsertTunnel({ id: 't', hostId: ha.id, type: 'dynamic', bindPort: 1080 }, { proxyPass: 'fixture-proxy' });
const remote = store.upsertRemote({ id: 'r', hostId: ha.id, platform: 'posix', home: '/fixture' });
store.addKnownHost('fixture-a', { type: 'fixture', key: 'old' });
store.setSecret('h:gone:password', 'fixture-orphan');

const disk = (file) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
const snapshot = (st) => JSON.stringify([st.data, st.secrets, disk(st.file), disk(st.secretsFile)]);
function failsRename(file, change) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === file) throw Object.assign(new Error('fixture write failure'), { code: 'EACCES' });
    return rename(from, to);
  };
  try { change(); return false; }
  catch (err) { return err.code === 'EACCES'; }
  finally { fs.renameSync = rename; }
}
function unchangedAfterFailure(st, file, change) {
  const old = snapshot(st);
  return failsRename(file, change) && snapshot(st) === old;
}
const oldUi = JSON.stringify(store.data.settings.ui);
const settingsOK = unchangedAfterFailure(store, store.file, () => store.setSettings({ ui: { sidebarCollapsed: true } }));
store.setSettings({ terminal: { fontSize: 16 } });
ok(settingsOK && JSON.stringify(new ConfigStore(store.dir).data.settings.ui) === oldUi, 'failed UI patch is not persisted by a later save');

const hostOK = unchangedAfterFailure(store, store.file, () => store.upsertHost({ ...ha, name: 'unexpected' }));
const beforeCycle = snapshot(store);
let cycle = false;
try { store.upsertHost({ ...ha, jumpHostId: hb.id }); } catch (err) { cycle = /跳板机/.test(err.message); }
ok(hostOK && cycle && snapshot(store) === beforeCycle, 'host write and jump-host validation do not mutate the live configuration');
ok([
  () => store.upsertHost({ ...ha, name: 'unexpected' }, { password: 'fixture-new', su: { root: 'fixture-su' } }),
  () => store.deleteHost(ha.id),
  () => store.upsertTunnel({ ...tunnel, name: 'unexpected' }, { proxyPass: 'fixture-new' }),
  () => store.deleteTunnel(tunnel.id),
].every((change) => unchangedAfterFailure(store, store.secretsFile, change)),
'second-file failure restores the original config and keeps staged credentials and cascade changes private');

const fresh = new ConfigStore(tmp('rollback-first'));
ok(unchangedAfterFailure(fresh, fresh.secretsFile, () => fresh.upsertHost({ host: 'fixture-new' }, { password: 'fixture-only' })),
  'failed first compound save leaves both files absent');
ok([
  () => store.upsertRemote({ ...remote, home: '/unexpected' }),
  () => store.deleteRemote(remote.id),
  () => store.reorder('hosts', [hb.id, ha.id]),
  () => store.addKnownHost('fixture-b', { key: 'absent' }),
  () => store.forgetKnownHost('fixture-a'),
].every((change) => unchangedAfterFailure(store, store.file, change)), 'remote, order and known-host writes are published only after saving');

ok([
  () => store.setSecret('h:a:password', 'fixture-new'),
  () => store.setSecret('h:a:password', null),
  () => store.pruneSecrets(),
  () => { delete store.secrets['h:a:password']; store.saveSecrets(); },
].every((change) => unchangedAfterFailure(store, store.secretsFile, change)), 'secret changes, pruning and direct saves roll back on write failure');

const sealed = new ConfigStore(store.dir, { seal: (s) => 'fixture:' + s, open: () => undefined });
ok(unchangedAfterFailure(sealed, sealed.secretsFile, () => sealed.resealRaw()), 'failed reseal leaves existing raw credentials intact');

const coreView = store.forCore();
const rendererView = store.forRenderer();
coreView.knownHosts['fixture-a'].key = 'unexpected';
rendererView.remotes[0].home = '/unexpected';
rendererView.settings.ui.sidebarCollapsed = true;
ok(store.data.knownHosts['fixture-a'].key === 'old' && store.data.remotes[0].home === '/fixture' && !store.data.settings.ui.sidebarCollapsed,
  'core and renderer snapshots cannot mutate live config');

ok(unchangedAfterFailure(store, store.file, () => portable.applyImport(store, { format: portable.FORMAT, data: {
  hosts: [{ id: hb.id, host: 'fixture-b' }], settings: { ui: { sidebarCollapsed: true } },
} }, { mode: 'replace', sections: ['hosts', 'settings'] })), 'portable import direct save restores nested configuration on failure');

const parse = sshconfig.parse;
sshconfig.parse = () => ({
  hosts: [{ alias: 'jump', host: 'fixture-jump' }, { alias: 'destination', host: 'fixture-dest', jump: 'jump' }],
  tunnels: [{ alias: 'destination', type: 'dynamic', bindPort: 1081 }],
});
try {
  const selection = { aliases: ['destination', 'jump'], tunnels: [0] };
  const noPartial = unchangedAfterFailure(store, store.file, () => store.sshConfigImport(selection));
  const result = store.sshConfigImport(selection);
  const destination = store.data.hosts.find((h) => h.name === 'destination');
  const jump = store.data.hosts.find((h) => h.name === 'jump');
  ok(noPartial && result.hosts === 2 && result.tunnels === 1 && destination.jumpHostId === jump.id &&
    store.data.tunnels.some((t) => t.hostId === destination.id), 'SSH import validates and persists hosts, jumps and tunnels as one configuration');
} finally { sshconfig.parse = parse; }

const structuredCloneFn = globalThis.structuredClone;
try {
  delete globalThis.structuredClone;
  const compatible = new ConfigStore(tmp('rollback-node16'));
  compatible.upsertHost({ host: 'fixture' });
  ok(compatible.forCore().hosts.length === 1 && compatible.forRenderer().hosts.length === 1,
    'configuration snapshots work without a global structuredClone (Node 16)');
} finally {
  if (structuredCloneFn) globalThis.structuredClone = structuredCloneFn;
}

const book = new Notebook(tmp('rollback-notebook'), RAW);
const note = book.save({ kind: 'note', title: 'original' });
const oldBook = JSON.stringify(book.list());
const oldBookDisk = disk(book.file);
const bookOK = (change) => failsRename(book.file, change) && JSON.stringify(book.list()) === oldBook && disk(book.file) === oldBookDisk;
ok(bookOK(() => book.save({ ...note, title: 'unexpected' })) && bookOK(() => book.save({ kind: 'note', title: 'new' })) &&
  bookOK(() => book.delete(note.id)), 'notebook update, insert and delete do not leak into memory on failed writes');


console.log('portable import as one transaction');
let rejectSeal = false;
const importing = new ConfigStore(tmp('portable-transaction'), {
  ...RAW,
  seal: (value) => {
    if (rejectSeal && value === 'replacement-proxy') throw new Error('fixture seal failure');
    return RAW.seal(value);
  },
});
importing.upsertHost({ id: 'old', host: 'fixture-old' }, { password: 'fixture-original' });
importing.upsertTunnel({ id: 'old-tunnel', hostId: 'old', type: 'dynamic', bindPort: 1090 }, { proxyPass: 'fixture-proxy-old' });
importing.upsertRemote({ id: 'old-remote', hostId: 'old' });
importing.addKnownHost('fixture-old:22', { key: 'fixture-original-key' });
importing.setSecret('local:preference', 'fixture-keep');
const imported = {
  app: 'ssh-deck', format: portable.FORMAT,
  hosts: [{ id: 'new', host: 'fixture-new', jumpHostId: 'old' }],
  tunnels: [{ id: 'new-tunnel', hostId: 'new', type: 'dynamic', bindPort: 1091 }],
  remotes: [{ id: 'new-remote', hostId: 'new', name: 'fixture relay', platform: 'posix' }],
  knownHosts: { 'fixture-new:22': { type: 'ssh-ed25519', key: 'fixture-new-key', fingerprint: 'SHA256:fixture' } },
  settings: { ui: { theme: 'dark', sidebarCollapsed: true } },
  secrets: portable.encryptSecrets({
    'h:new:password': 'replacement-login', 't:new-tunnel:proxyPass': 'replacement-proxy',
    'h:unselected:password': 'fixture-skip',
  }, 'fixture-passphrase'),
};
const replaceAll = { mode: 'replace', passphrase: 'fixture-passphrase' };
const originalImport = snapshot(importing);
let invalidRules = false;
try {
  portable.applyImport(importing, { ...imported, settings: { terminal: { rules: [{ text: '[', regex: true }] } } }, replaceAll);
} catch (err) { invalidRules = /正则表达式/.test(err.message); }
const intactAfterValidation = snapshot(importing) === originalImport;
importing.setSettings({ terminal: { fontSize: 18 } });
const reopenedAfterValidation = new ConfigStore(importing.dir);
ok(invalidRules && intactAfterValidation && reopenedAfterValidation.data.hosts.map((h) => h.id).join() === 'old' &&
  reopenedAfterValidation.data.tunnels.map((item) => item.id).join() === 'old-tunnel',
'validation aborts before changing memory or either file and cannot leak into a later settings save');

ok(unchangedAfterFailure(importing, importing.file, () => portable.applyImport(importing, imported, replaceAll)),
  'config rename failure leaves the entire import unchanged');
ok(unchangedAfterFailure(importing, importing.secretsFile, () => portable.applyImport(importing, imported, replaceAll)),
  'secret rename failure rolls back the imported config and secrets');
ok(unchangedAfterFailure(importing, importing.secretsFile, () => portable.applyImport(importing, imported, { mode: 'replace' })),
  'prune-only secret rename failure also rolls back configuration');

const beforeSeal = snapshot(importing);
let sealFailed = false;
rejectSeal = true;
try { portable.applyImport(importing, imported, replaceAll); }
catch (err) { sealFailed = /fixture seal failure/.test(err.message); }
finally { rejectSeal = false; }
ok(sealFailed && snapshot(importing) === beforeSeal, 'encoding every imported secret precedes both writes');

const applied = portable.applyImport(importing, imported, replaceAll);
const finalImport = new ConfigStore(importing.dir);
ok(applied.hosts === 1 && applied.tunnels === 1 && applied.remotes === 1 && applied.knownHosts === 1 &&
  applied.settings && applied.secrets === 2 && applied.skipped === 0 &&
  applied.removed.join() === 'hosts:old,tunnels:old-tunnel,remotes:old-remote' &&
  finalImport.data.hosts[0].id === 'new' && !finalImport.data.hosts[0].jumpHostId &&
  finalImport.data.settings.ui.sidebarCollapsed && finalImport.data.knownHosts['fixture-new:22'].key === 'fixture-new-key' &&
  finalImport.getSecret('h:new:password') === 'replacement-login' &&
  finalImport.getSecret('t:new-tunnel:proxyPass') === 'replacement-proxy' &&
  finalImport.getSecret('local:preference') === 'fixture-keep' &&
  !finalImport.hasSecret('h:old:password') && !finalImport.hasSecret('t:old-tunnel:proxyPass') &&
  !finalImport.hasSecret('h:unselected:password'), 'successful replace preserves result fields and commits imports and pruning together');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
