'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('ssh2');
const { ConfigStore } = require('../src/shared/configstore');
const { readGraph, resolve, INCLUDE } = require('../src/shared/ssh-document');
const { snapshot, publish, backupPath } = require('../src/shared/ssh-files');
const { validAlias, stanza } = require('../src/shared/ssh-edit');
const known = require('../src/core/knownhosts');
const { Engine } = require('../src/core/engine');
const { Pool } = require('../src/core/pool');

function fixture(text = '', legacy) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'ssh-primary-')), sshDir = path.join(home,'.ssh'), dir = path.join(home,'data');
  fs.mkdirSync(sshDir,{mode:0o700}); fs.mkdirSync(dir);
  const root = path.join(sshDir,'config'), managed = path.join(sshDir,'config.d','ssh-deck.conf');
  fs.writeFileSync(root,text,{mode:0o600});
  if (legacy) fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(legacy));
  const store = (options = {}) => new ConfigStore(dir,undefined,{sshPrimary:true,home,...options});
  return {home,sshDir,dir,root,managed,store};
}
const text = file => fs.readFileSync(file,'utf8');
const byAlias = (store,alias) => store.data.hosts.find(h=>h.alias===alias);
const refresh = store => { store.data = store.ssh.load(store.data); };
const fixed = text(path.join(__dirname,'fixtures','ssh-config','config'));

function dumpSshConfig(file, alias, env) {
  return spawnSync('ssh', ['-G', '-F', file, alias], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10000,
  });
}

test('fixed Host patterns, first values, token expansion, ordered identities and real ssh -G', t => {
  const f = fixture(fixed), s = f.store();
  assert.deepEqual(s.data.hosts.map(h=>h.alias),['alpha','beta']);
  const h = byAlias(s,'alpha');
  assert.deepEqual([h.host,h.port,h.username,h.keepalive,h.compress,h.jump],['alpha.internal',2222,'operator',34,true,'']);
  assert.deepEqual(h.identityFiles,['keys/first key','keys/second'].map(v=>path.join(f.home,v)));
  assert.equal(byAlias(s,'beta').keepalive,0); assert.equal(h.sshSource.line,2);
  const env = {...process.env,HOME:f.home,USERPROFILE:f.home}; delete env.SSH_AUTH_SOCK;
  const run = dumpSshConfig(f.root,'alpha',env);
  if (run.error?.code==='ENOENT') { t.diagnostic('OpenSSH not installed'); return; }
  assert.equal(run.status,0,run.stderr);
  const fields = Object.fromEntries(run.stdout.trim().split(/\r?\n/).map(l=>[l.split(' ')[0],l.slice(l.indexOf(' ')+1)]));
  assert.deepEqual([fields.hostname,+fields.port,fields.user,+fields.serveraliveinterval,fields.compression],[h.host,h.port,h.username,h.keepalive,'yes']);
  assert.deepEqual(run.stdout.split(/\r?\n/).filter(l=>l.startsWith('identityfile ')).map(l=>l.slice(13)),['keys/first key','~/keys/second']);
});

test('ordinary client defaults allow manual and managed hosts, sensitive options remain visible', () => {
  const f = fixture(fixed), s = f.store();
  const managed = s.upsertHost({alias:'client-defaults',host:'localhost'});
  for (const h of [byAlias(s,'alpha'),byAlias(s,managed.alias)]) {
    assert.deepEqual(h.sshSource.unsupported,[]);
    assert.equal(h.keepaliveCountMax,4);
    assert.equal(h.readyTimeout,undefined);
  }
  fs.appendFileSync(f.root,'Host critical\n  KnownHostsCommand /example\n  HostKeyAlias pinned\n  CanonicalizeHostname always\n  ControlMaster auto\n');
  refresh(s);
  assert.deepEqual(byAlias(s,'critical').sshSource.unsupported,['KnownHostsCommand','HostKeyAlias','CanonicalizeHostname','ControlMaster']);
});
test('ConnectTimeout leaves the ssh2 authentication timeout at its default', async t => {
  const f = fixture('Host timed\n  HostName 127.0.0.1\n  ConnectTimeout 5\nHost plain\n  HostName 127.0.0.1\n');
  const s = f.store();
  const pool = new Pool({touchState() {}});
  const connect = t.mock.method(Client.prototype, 'connect', () => { throw new Error('fixture stops before connecting'); });
  for (const alias of ['timed', 'plain']) {
    await assert.rejects(pool.probe(byAlias(s, alias)), /fixture stops before connecting/);
  }
  assert.deepEqual(connect.mock.calls.map(call => call.arguments[0].readyTimeout), [20000, 20000]);
});

function backupId(n) { return (1700000000000 + n) + '-01234567-89ab-4def-8123-456789abcdef'; }
function saveFile(file, contents, n) {
  publish([{before: snapshot(file), bytes: Buffer.from(contents), backup: true}], backupId(n));
}

test('the sixth save retains five backups for that file and preserves migration snapshots', () => {
  const f = fixture();
  f.store();
  const migration = path.join(f.dir, 'ssh-migration', 'managed.before');
  const snapshots = fs.readdirSync(path.dirname(migration)).map(name => {
    const file = path.join(path.dirname(migration), name);
    return [file, fs.readFileSync(file)];
  });
  const ignored = [
    path.join(path.dirname(f.managed), '.ssh-deck.conf.sshdeck-manual.bak'),
    backupPath(path.join(path.dirname(f.managed), 'other'), backupId(0)),
    backupPath(f.managed, backupId(0)) + '.rollback',
    ...Array.from({length: 6}, (_, n) => backupPath(migration, backupId(n))),
  ];
  for (const file of ignored) fs.writeFileSync(file, 'keep');
  const sameNameDirectory = backupPath(f.managed, backupId(0));
  fs.mkdirSync(sameNameDirectory);
  for (let n = 1; n <= 6; n++) saveFile(f.managed, 'configuration ' + n, n);

  assert.equal(text(f.managed), 'configuration 6');
  assert.equal(fs.existsSync(backupPath(f.managed, backupId(1))), false);
  for (let n = 2; n <= 6; n++) assert.equal(text(backupPath(f.managed, backupId(n))), 'configuration ' + (n - 1));
  for (const file of ignored) assert.equal(text(file), 'keep');
  for (const [file, bytes] of snapshots) assert.deepEqual(fs.readFileSync(file), bytes);
  assert.ok(fs.statSync(sameNameDirectory).isDirectory());
  saveFile(migration, 'fixture snapshot', 7);
  for (const file of ignored.filter(file => path.dirname(file) === path.dirname(migration))) assert.equal(text(file), 'keep');
});

test('backup pruning runs only after verified publication and tolerates deletion failure', t => {
  const {dir} = fixture();
  // Match the canonical paths the pruner passes to unlinkSync.
  const target = path.join(fs.realpathSync(dir), 'config');
  fs.writeFileSync(target, 'current');
  const oldest = backupPath(target, backupId(0));
  for (let n = 0; n < 5; n++) fs.writeFileSync(backupPath(target, backupId(n)), 'old backup');

  const rename = fs.renameSync;
  const broken = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) throw new Error('fixture publish fails');
    return rename(from, to);
  });
  assert.throws(() => saveFile(target, 'failed', 5), /fixture publish fails/);
  assert.equal(text(oldest), 'old backup');
  broken.mock.restore();

  const unlink = fs.unlinkSync;
  const prune = t.mock.method(fs, 'unlinkSync', file => {
    if (file === oldest) throw new Error('fixture cannot unlink oldest backup');
    return unlink(file);
  });
  saveFile(target, 'published', 6);
  assert.equal(text(target), 'published');
  assert.equal(text(oldest), 'old backup');
  assert.ok(prune.mock.calls.some(call => call.arguments[0] === oldest));
});

test('publishes new files on a volume without hard links and preserves competing files', () => {
  const f=fixture(), file=path.join(f.dir,'new.conf'), raced=path.join(f.dir,'race.conf'), link=fs.linkSync;
  fs.linkSync=(src,dst) => {
    if (dst === raced) fs.writeFileSync(dst,'written elsewhere');
    throw Object.assign(new Error('Volume does not support hard links'),{code:'ENOTSUP'});
  };
  try {
    const s=f.store({portable:true});
    s.upsertHost({alias:'usb',host:'localhost'});
    assert.match(text(s.ssh.managed),/Host usb/);
    publish([{before:snapshot(file),bytes:Buffer.from('complete')}]);
    assert.equal(text(file),'complete');
    assert.throws(()=>publish([{before:snapshot(raced),bytes:Buffer.from('new')}]),/重新预览/);
    assert.equal(text(raced),'written elsewhere');
  } finally { fs.linkSync=link; }
});
test('nested Include glob, paths relative to SSH directory, scoped Include, none, unsupported directives and cyclic symlinks', () => {
  const f=fixture('Include conf.d/*.conf\nHost dest\n  Include inside\nHost blocked\n  ProxyCommand required\n  CertificateFile cert\n');
  fs.mkdirSync(path.join(f.sshDir,'conf.d'));
  fs.writeFileSync(path.join(f.sshDir,'inside'),'Host dest\n HostName %h.dev\n User user-%h\n IdentityFile "keys/%n-%h-%p-%r-%%"\n ProxyJump owner@%h:4422\n');
  fs.writeFileSync(path.join(f.sshDir,'conf.d','a.conf'),'Host k\n IdentityFile none\n IdentityAgent none\nInclude root-link\n');
  if(process.platform!=='win32') fs.symlinkSync(f.root,path.join(f.sshDir,'root-link'));
  const s=f.store(), d=byAlias(s,'dest');
  assert.equal(d.username,'user-dest.dev');assert.equal(d.keyPath,path.join(f.home,'keys','dest-dest.dev-22-user-dest.dev-%'));
  assert.equal(d.jump,'owner@dest.dev:4422');assert.equal(byAlias(s,'k').identityFiles.length,0);
  assert.deepEqual(byAlias(s,'blocked').sshSource.unsupported,['ProxyCommand','CertificateFile']);
  assert.equal(s.forCore().sshRoutes.find(h=>h.id===d.jumpHostId).port,4422);
  assert.equal(s.forRenderer().hosts.some(h=>h.id===d.jumpHostId),false);
});

test('migration preserves IDs, sealed values, old aliases and links, top-level Include requires consent, exact undo and opt-in', () => {
  const old='# header\r\nHost used\r\n  Port 1234\r\n# >>> Soleil 生成，请勿手改 >>>\r\n\r\n# ssh-deck-host a\r\nHost previous\r\n  Port 2112\r\n\r\nHost *\r\n# <<< Soleil <<<\r\n';
  const legacy={hosts:[{id:'a',name:'Alpha',host:'alpha',auth:'password'},{id:'b',name:'used',host:'beta',jumpHostId:'a',auth:'key',keyPath:'~/keys/id'}],
    tunnels:[{id:'t',hostId:'a',type:'local'}],remotes:[{id:'r',hostId:'b'}]};
  const f=fixture(old,legacy), legacyStore=new ConfigStore(f.dir);
  legacyStore.setSecret('h:a:password','fixture-secret');
  const s=f.store(), a=byAlias(s,'previous'), b=s.data.hosts.find(h=>h.id==='b');
  assert.equal(a.id,'a');assert.equal(b.jumpHostId,'a');assert.match(b.alias,/used-sshdeck/);
  assert.equal(s.forCore().hosts.find(h=>h.id==='a').password,'fixture-secret');
  assert.equal(text(f.root),old);
  assert.match(text(f.managed),/IdentitiesOnly yes/);assert.match(text(f.managed),/PreferredAuthentications password,keyboard-interactive/);
  assert.doesNotMatch(text(f.managed),/fixture-secret|LocalForward|Host \*/);
  const notes=JSON.parse(text(s.file)).hosts;
  assert.ok(notes.every(n=>!Object.hasOwn(n,'host')&&!Object.hasOwn(n,'jumpHostId')));
  const p=s.op('sshIncludePreview');assert.match(p.diff,/^- # >>> Soleil/m);s.op('sshIncludeApply',[p.token]);
  assert.ok(text(f.root).startsWith('# header\r\n'+INCLUDE+'\r\nHost used'));assert.ok(!text(f.root).includes('>>>'));
  assert.deepEqual(s.data.remotes,legacy.remotes);assert.equal(s.data.tunnels[0].hostId,'a');
  s.op('sshUndo');assert.equal(text(f.root),old);assert.equal(text(s.file),JSON.stringify(legacy));assert.equal(fs.existsSync(f.managed),false);
  assert.equal(f.store().forRenderer().sshConfig.enabled,false);
  s.op('sshEnable');assert.equal(byAlias(s,'previous').id,'a');
});

test('covered global Include glob, conditional Include, symlink copy and stale previews', () => {
  const f=fixture('# header\nInclude config.d/*\nHost *\n ProxyJump bad\n'), s=f.store();
  const h=s.op('saveHost',[{alias:'new',name:'new',host:'clean'}]);
  assert.equal(h.jump,'');assert.equal(s.op('sshIncludePreview').diff,'');
  assert.equal(s.forRenderer().sshConfig.covered,true);
  assert.match(text(f.managed),/ProxyJump none/);
  const a=fixture('Host conditional\n Include config.d/*\n'), t=a.store();
  const p=t.op('sshIncludePreview');assert.ok(p.diff.startsWith('+ Include'));fs.appendFileSync(a.root,'# concurrent\n');
  assert.throws(()=>t.op('sshIncludeApply',[p.token]),/重新/);
  if (process.platform !== 'win32') {
    const target=a.root+'.original';fs.renameSync(a.root,target);fs.symlinkSync(target,a.root);refresh(t);
    const q=t.op('sshIncludePreview');assert.equal(q.target,fs.realpathSync(target));
    assert.throws(()=>t.op('sshIncludeApply',[q.token]),/符号链接/);assert.ok(fs.lstatSync(a.root).isSymbolicLink());
  }
});

test('handwritten diff preserves CRLF, comments, separator spelling and neighboring blocks, requires exact confirmed draft', () => {
  const raw='# 文档\r\nHost hand\r\n\tHoStNaMe=old  # address\r\n\tUser test\r\n\tCompression yes\r\n\r\nHost next\r\n  Port 2222\r\n';
  const f=fixture(raw),s=f.store(),h=byAlias(s,'hand'),update={...h,host:'new',username:undefined,keepalive:17};
  assert.throws(()=>s.upsertHost(update),/确认/);
  const p=s.op('sshHostPreview',[update]);assert.equal(p.confirm,true);
  assert.throws(()=>s.upsertHost({...update,host:'other'},{},p.token),/确认/);
  s.op('saveHost',[update,{},p.token]);
  assert.equal(text(f.root),raw.replace('=old','=new').replace('\tUser test\r\n','').replace('Host next','\tServerAliveInterval 17\r\nHost next'));
  assert.ok(fs.readdirSync(f.sshDir).some(n=>n.endsWith('.bak')));
});
test('cannot edit shared, Match, inherited, or symlinked blocks; annotations may still change', () => {
  const f=fixture('Host multi twin\n HostName shared\nHost hasmatch\n Port 22\nMatch exec "never executed"\n User other\nHost owned\n HostName ok\nHost *\n Port 2200\n');
  const s=f.store();
  for(const [alias,field,value] of [['multi','host','changed'],['hasmatch','port',24],['owned','port',22]]) {
    const h=byAlias(s,alias);assert.throws(()=>s.op('sshHostPreview',[{...h,[field]:value}]),/编辑器/);
    assert.equal(s.upsertHost({...h,notes:'metadata'}).notes,'metadata');
  }
});
test('alias validation, collisions, managed ProxyJump rewrites and hand-reference warnings', () => {
  const f=fixture('Host manual\n  ProxyJump A\n'),s=f.store();
  for (const bad of ['','bad name','a*b','foo?','!yes','#','"test','x\ny','-oProxyCommand=x']) assert.throws(()=>validAlias(bad));
  const a=s.upsertHost({alias:'A',host:'one'}),b=s.upsertHost({alias:'B',host:'two',jumpHostId:a.id});
  assert.throws(()=>s.upsertHost({alias:'MANUAL',host:'three'}),/已存在/);
  const change={...byAlias(s,'A'),alias:'renamed'},p=s.op('sshHostPreview',[change]);
  assert.deepEqual(p.warnings,[f.root+':2']); assert.throws(()=>s.upsertHost(change),/确认/);
  s.upsertHost(change,{},p.token);
  assert.match(text(f.managed),/ProxyJump renamed/);assert.match(text(f.root),/ProxyJump A/);
  assert.equal(byAlias(s,'B').jumpHostId,a.id);assert.equal(b.id,byAlias(s,'B').id);
  const replacement=text(f.managed).replace('Host renamed','Host outside');fs.writeFileSync(f.managed,replacement);
  refresh(s);assert.equal(byAlias(s,'outside').id,a.id);
});
test('atomic transaction rolls back managed file and metadata if last output fails; detects stale snapshots', () => {
  const f=fixture(),s=f.store(),before=text(f.managed),notes=text(s.file),rename=fs.renameSync;
  fs.renameSync=(src,dst)=>{ if(dst===s.file && src.endsWith('.tmp')) throw new Error('staged failure'); return rename(src,dst); };
  try { assert.throws(()=>s.upsertHost({host:'a',alias:'unique'},{password:'fixture'}),/staged failure/); } finally { fs.renameSync=rename; }
  assert.equal(text(f.managed),before);assert.equal(text(s.file),notes);
  const snap=snapshot(f.root);fs.appendFileSync(f.root,'# newer\n');
  assert.throws(()=>publish([{before:snap,bytes:Buffer.from('old')}]),/重新/);
  assert.match(text(f.root),/newer/);
});
test('watch atomic saves, orphan secrets and dependents survive restart, relink restores identity', async t => {
  const f=fixture('Host hand\n HostName 127.0.0.1\n'),s=f.store(),h=byAlias(s,'hand');t.after(()=>s.ssh.close());
  s.upsertHost({...h,notes:'kept'},{password:'fixture'});s.upsertRemote({name:'remote',hostId:h.id});
  s.upsertTunnel({name:'local',type:'local',hostId:h.id,bindPort:2345,destHost:'localhost',destPort:9});
  const changed=new Promise((resolve,reject)=>{ const timeout=setTimeout(()=>reject(new Error('watch timeout')),4000);
    s.watchSsh(err=>{clearTimeout(timeout);if(err)reject(err);else resolve();}); });
  fs.writeFileSync(f.root+'.new','Host elsewhere\n HostName 127.0.0.1\n');fs.renameSync(f.root+'.new',f.root);await changed;
  const s2=f.store();assert.equal(byAlias(s2,'hand').sshSource.kind,'missing');assert.ok(!s2.forCore().hosts.some(x=>x.id===h.id));
  s2.op('sshRelink',[{id:h.id,alias:'elsewhere'}]);assert.equal(byAlias(s2,'elsewhere').notes,'kept');
  assert.equal(s2.data.tunnels[0].hostId,h.id);assert.equal(s2.data.remotes[0].hostId,h.id);assert.equal(s2.getSecret('h:'+h.id+':password'),'fixture');
});
test('hash, custom known_hosts, nonstandard ports, revocation precedence, forget and back up exact records', () => {
  const f=fixture('Host kh\n HostName example\n Port 2222\n HashKnownHosts yes\n UserKnownHostsFile known-fixture\n'),h=byAlias(f.store(),'kh');
  const file=path.join(f.home,'known-fixture'),key=Buffer.from('fixture').toString('base64');
  known.append(h,'ssh-ed25519',key);assert.match(text(file),/^\|1\|/);
  assert.equal(known.check('example',2222,'ssh-ed25519',key,h.sshTrust.files).status,'match');
  fs.appendFileSync(file,'@revoked [example]:2222 ssh-ed25519 '+key+'\n');
  assert.equal(known.check('example',2222,'ssh-ed25519',key,h.sshTrust.files).status,'revoked');
  assert.deepEqual(known.exportPins([h],{'example:2222':{type:'ssh-ed25519',key}}),{});
  assert.throws(()=>known.forget(h),/ssh-keygen -R/);
  const unrelated = Buffer.from([35,32,255,13,10]);fs.writeFileSync(file,unrelated);
  h.sshTrust.hashed=false;known.append(h,'ssh-ed25519',key);assert.ok(text(file).includes('[example]:2222 ssh-ed25519'));
  known.forget(h);assert.deepEqual(fs.readFileSync(file),unrelated);assert.throws(()=>known.forget(h),/ssh-keygen -R/);assert.ok(fs.readdirSync(f.home).some(n=>n.endsWith('.bak')));
});
test('portable storage and legacy Android/default JSON stay isolated', () => {
  const f=fixture('Host private-machine\n HostName unreachable\n'),s=f.store({portable:true});
  assert.equal(s.data.hosts.length,0);const h=s.upsertHost({host:'test',alias:'portable'});
  assert.ok(s.ssh.managed.startsWith(f.dir+path.sep));assert.ok(h.sshTrust.files.every(v=>v.startsWith(f.dir)));
  assert.equal(text(f.root),'Host private-machine\n HostName unreachable\n');assert.ok(!fs.existsSync(f.managed));
  const old=new ConfigStore(path.join(f.home,'android'));old.upsertHost({host:'json-host'});
  assert.ok(text(old.file).includes('json-host'));assert.equal(old.forRenderer().sshConfig,undefined);
});
test('persistent remote configuration RPC owns its SSH files, clients explicitly confirm Include', () => {
  const f=fixture('Host remote-entry\n  Port 2221\n'),s=f.store();
  const engine=Object.create(Engine.prototype);engine.store=s;engine.applyStore=()=>{};
  let cfg=engine._cfgCall('get',[]);assert.equal(cfg.hosts[0].port,2221);
  engine._cfgCall('saveHost',[{alias:'rpc',host:'localhost'}]);assert.match(text(f.managed),/Host rpc/);
  const p=engine._cfgCall('sshIncludePreview',[]);assert.ok(!text(f.root).includes(INCLUDE));
  engine._cfgCall('sshIncludeApply',[p.token]);cfg=engine._cfgCall('get',[]);assert.equal(cfg.sshConfig.covered,true);
});
test('Windows owner/DACL match root config and Win32-OpenSSH reads generated file', {skip:process.platform!=='win32'}, () => {
  for (const restrict of [false, true]) {
    const f = fixture(), env = {...process.env,HOME:f.home,USERPROFILE:f.home,A:f.root,B:f.managed,C:path.dirname(f.managed)};
    delete env.SSH_AUTH_SOCK;
    const ps = script => {
      const res = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop';"+script],
        {env,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000});
      assert.equal(res.status,0,res.stderr);
    };
    if (restrict) ps(`
      $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = Get-Acl -LiteralPath $env:A
      $acl.SetOwner($user)
      $acl.SetAccessRuleProtection($true,$false)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','Allow'))
      Set-Acl -LiteralPath $env:A -AclObject $acl`);
    const s = f.store(), host = s.upsertHost({alias:'winfixture',host:'localhost',port:2321});
    s.upsertHost({...host,port:2322});
    ps(`
      $list = foreach ($path in @($env:A,$env:B,$env:C)) {
        $acl = Get-Acl -LiteralPath $path
        $sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
        # The auto-inherited marker records how the ACL was applied. Compare all actual ACE bytes.
        $bytes = New-Object byte[] $sd.DiscretionaryAcl.BinaryLength
        $sd.DiscretionaryAcl.GetBinaryForm($bytes,0)
        "$($sd.Owner.Value)|$($acl.AreAccessRulesProtected)|$([Convert]::ToBase64String($bytes))"
      }
      if (@($list | Select-Object -Unique).Count -ne 1) { throw 'Different owner, ACL protection or access entries' }`);
    const res = dumpSshConfig(f.managed,'winfixture',env);
    assert.equal(res.status,0,res.stderr);assert.match(res.stdout,/port 2322/);
  }
});
test('a fresh profile without an SSH config can create and read its managed host', () => {
  const f = fixture();
  fs.renameSync(f.root, path.join(f.home,'unused-config'));
  const s = f.store();
  s.upsertHost({alias:'first-host',host:'localhost',port:2411});
  assert.equal(fs.existsSync(f.root),false);
  assert.equal(byAlias(f.store(),'first-host').port,2411);
  const env = {...process.env,HOME:f.home,USERPROFILE:f.home};
  delete env.SSH_AUTH_SOCK;
  const ssh = dumpSshConfig(f.managed,'first-host',env);
  if (ssh.error?.code !== 'ENOENT') {
    assert.equal(ssh.status,0,ssh.stderr);
    assert.match(ssh.stdout,/^port 2411\r?$/m);
  }
});
test('serialized stanzas reject value injection and omit automatic authentication list', () => {
  assert.throws(()=>stanza({alias:'safe',host:'one\nHost other'}));
  assert.doesNotMatch(stanza({alias:'safe',host:'host',auth:'auto'}),/PreferredAuthentications/);
  const f=fixture('Host a\n  IdentityFile "C:\\Program Files\\keys\\a"\n');
  const g=readGraph(f);assert.equal(resolve(g,'a',g.names.get('a').block).keyPath,'C:\\Program Files\\keys\\a');
});

test('legacy trust is backfilled on a real loopback handshake; changed and revoked file entries take precedence', async t => {
  const {startFakeSshd} = require('./fake-sshd');
  const f=fixture('Host *\n StrictHostKeyChecking yes\n ControlMaster auto\n'), server=await startFakeSshd({tmpDir:f.dir});
  t.after(()=>server.close());
  const s=f.store(),host=s.upsertHost({alias:'loopback',host:'127.0.0.1',port:server.port,username:'tester',auth:'password'},{password:'secret'});
  const core=new Engine({cfgDir:f.dir,logDir:f.dir,build:'isolated',version:'test'});t.after(()=>core.shutdown());
  core.setConfig(s.forCore(),{startTunnels:false});
  await assert.rejects(core.pool.probe(core.host(host.id),{},async()=>true),/StrictHostKeyChecking/);
  s.addKnownHost('127.0.0.1:'+server.port,server.hostKey);
  core.setConfig(s.forCore(),{startTunnels:false});
  await core.pool.probe(core.host(host.id),{},async()=>true);
  const file=host.sshTrust.files[0];assert.match(text(file),/^\[127\.0\.0\.1\]:/);
  const expected=text(file);
  fs.writeFileSync(file,expected.replace(server.hostKey.key,Buffer.from('other fixture key').toString('base64')));
  await assert.rejects(core.pool.probe(core.host(host.id),{},async()=>true),/不一致/);
  fs.writeFileSync(file,'@revoked '+expected);
  await assert.rejects(core.pool.probe(core.host(host.id),{},async()=>true),/吊销/);
});
test('invalid UTF-8 in comments survives Include and confirmed hand edits byte for byte', () => {
  const f=fixture(),header=Buffer.from([35,32,255,13,10]);
  fs.writeFileSync(f.root,Buffer.concat([header,Buffer.from('Host byte-fixture\r\n User old\r\n')]));
  const s=f.store(),h=byAlias(s,'byte-fixture'),edit={...h,username:'new'};
  const p=s.op('sshHostPreview',[edit]);s.upsertHost(edit,{},p.token);
  s.op('sshIncludeApply',[s.op('sshIncludePreview').token]);
  assert.deepEqual(fs.readFileSync(f.root),Buffer.concat([header,Buffer.from(INCLUDE+'\r\nHost byte-fixture\r\n User new\r\n')]));
});

test('undo removes the accepted Include, restores the old export and preserves later edits', () => {
  const legacy={hosts:[{id:'a',name:'managed',host:'localhost'}]};
  const original='# header\nHost manual\n User old\n# >>> Soleil 生成，请勿手改 >>>\n# ssh-deck-host a\nHost managed\n Port 2222\n# <<< Soleil <<<\n';
  const f=fixture(original,legacy),s=f.store();
  s.op('sshIncludeApply',[s.op('sshIncludePreview').token]);
  const h=byAlias(s,'manual'), next={...h,username:'new'};
  const preview=s.op('sshHostPreview',[next]);s.upsertHost(next,{},preview.token);
  fs.appendFileSync(f.root,'# another editor\n');refresh(s);
  s.op('sshUndo');
  assert.ok(!text(f.root).includes(INCLUDE));assert.match(text(f.root),/User new\n/);
  assert.match(text(f.root),/# another editor\n/);assert.match(text(f.root),/# ssh-deck-host a\nHost managed\n/);
});

test('jump routes resolve out-of-order aliases and preserve restrictions on unlisted hops', () => {
  const f=fixture('Host dest\n ProxyJump operator@via:2201\nHost via\n ProxyJump gateway\nHost gateway\n HostName gateway.test\nHost raw\n ProxyJump unlisted.test\nHost *.test\n ProxyCommand required-helper\n');
  const s=f.store(), routes=s.forCore().sshRoutes, dest=byAlias(s,'dest'), via=routes.find(h=>h.id===dest.jumpHostId);
  assert.equal(via.username,'operator');assert.equal(via.port,2201);assert.equal(via.jumpHostId,byAlias(s,'gateway').id);
  const raw=routes.find(h=>h.id===byAlias(s,'raw').jumpHostId);assert.deepEqual(raw.sshSource.unsupported,['ProxyCommand']);
});

test('portable symlinks cannot redirect config or known_hosts to the host profile', {skip:process.platform==='win32'}, () => {
  const f=fixture(),s=f.store({portable:true}),h=s.upsertHost({alias:'travel',host:'travel'});
  const file=h.sshTrust.files[0], outside=path.join(f.sshDir,'outside');
  fs.writeFileSync(outside,'# untouched\n');fs.symlinkSync(outside,file);
  assert.throws(()=>known.check('travel',22,'ssh-ed25519','dGVzdA==',h.sshTrust.files,h.sshTrust.portableRoot),/数据目录之外/);
  assert.throws(()=>known.append(h,'ssh-ed25519','dGVzdA=='),/数据目录之外/);
  assert.throws(()=>known.forget(h),/数据目录之外/);assert.equal(text(outside),'# untouched\n');
  assert.throws(()=>s.sshConfigPreview(),/SSH 配置/);
  fs.symlinkSync(f.root,s.ssh.root);assert.throws(()=>f.store({portable:true}),/数据目录之外/);
});

test('watch installation reconciles a rename between the initial read and subscription', async t => {
  const f=fixture('Host old\n HostName old.example\n'),s=f.store();t.after(()=>s.ssh.close());
  fs.writeFileSync(f.root+'.replacement','Host current\n HostName current.example\n');
  fs.renameSync(f.root+'.replacement',f.root);
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('initial watch reconciliation timed out')),8000);
    s.watchSsh(err=>{clearTimeout(timeout);if(err) reject(err);else resolve();});
  });
  assert.equal(byAlias(s,'old').sshSource.kind,'missing');
  assert.equal(byAlias(s,'current').host,'current.example');
});

test('portable key listing, generated files, default paths and exported identity stay in the data directory', async (t) => {
  const f = fixture('Host untouched\n');
  const prev = { ...process.env };
  t.after(() => {
    for (const name of ['PORTABLE_EXECUTABLE_DIR', 'SSHDECK_CFGDIR']) {
      if (prev[name] === undefined) delete process.env[name]; else process.env[name] = prev[name];
    }
  });
  process.env.PORTABLE_EXECUTABLE_DIR = f.home;
  process.env.SSHDECK_CFGDIR = f.dir;
  const { expandHome } = require('../src/core/pool');
  const keys = require('../src/core/keys');
  const { buildExport } = require('../src/main/portable');
  const store = f.store();
  const dir = path.join(f.dir, 'ssh');
  assert.equal(keys.list().dir, dir);
  assert.equal(expandHome('~/.ssh/work'), path.join(dir, 'work'));
  const generated = keys.generate({ name: 'work', comment: 'test' });
  assert.equal(generated.path, path.join(dir, 'work'));
  const h = store.upsertHost({ alias: 'portable', host: 'test', auth: 'key', keyPath: '~/.ssh/work' });
  assert.equal(h.keyPath, generated.path);
  assert.equal(buildExport(store, { sections: ['hosts'] }).hosts[0].keyPath, '~/.ssh/work');
  // Pairing reads the exported home-relative path. Public-key matching
  // must still find a standalone .pub file when the private key is absent.
  t.mock.method(os, 'homedir', () => f.home);
  const { readPairPrivateKey } = require('../src/main/lan-share');
  const { publicFiles, parseAuthorized } = require('../src/core/authorized-keys');
  const material = await readPairPrivateKey('~/.ssh/work');
  assert.ok(material.trimEnd() === text(generated.path).trimEnd());
  fs.renameSync(generated.path, path.join(f.dir, 'moved'));
  const fingerprint = parseAuthorized(Buffer.from(generated.publicKey))[0].fingerprint;
  assert.deepEqual(await publicFiles(null, null), [fingerprint]);
  assert.deepEqual(fs.readdirSync(f.sshDir), ['config']);
  assert.equal(text(f.root), 'Host untouched\n');
});
test('Windows saves next to inherited-only files start no PowerShell and keep the same DACL', {skip:process.platform!=='win32'}, () => {
  const cp = require('node:child_process'), original = cp.execFileSync, starts = [];
  const f = fixture('Host other\n  HostName example.invalid\n'), s = f.store();
  const host = s.upsertHost({alias:'first',host:'localhost',port:2601});
  s.upsertTunnel({name:'web',hostId:host.id,type:'local',bindPort:18601,destHost:'127.0.0.1',destPort:80});
  cp.execFileSync = (cmd,...rest) => { starts.push(path.basename(String(cmd)).toLowerCase()); return original.call(cp,cmd,...rest); };
  try {
    s.upsertHost({...byAlias(s,'first'),notes:'edited'});
    const tunnel = s.data.tunnels.find(t=>t.name==='web');
    s.upsertTunnel({...tunnel,destPort:8080});
  } finally { cp.execFileSync = original; }
  assert.equal(starts.filter(name=>name==='powershell.exe').length,0,starts.join(','));
  assert.equal(byAlias(f.store(),'first').notes,'edited');
  assert.equal(f.store().data.tunnels.find(t=>t.name==='web').destPort,8080);
  // The saved file carries exactly what a new file in its folder inherits.
  const fresh = path.join(f.dir,'fresh.txt');fs.writeFileSync(fresh,'');
  const env = {...process.env,A:path.join(f.dir,'config.json'),B:fresh};
  const res = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; $a=(Get-Acl -LiteralPath $env:A).GetSecurityDescriptorSddlForm('Access'); $b=(Get-Acl -LiteralPath $env:B).GetSecurityDescriptorSddlForm('Access'); if ($a -cne $b) { throw \"$a <> $b\" }"],
  {env,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000});
  assert.equal(res.status,0,res.stderr);
});
test('Windows saves start PowerShell once for all their backup and staging files', {skip:process.platform!=='win32'}, () => {
  const cp = require('node:child_process'), original = cp.execFileSync, starts = [];
  const f = fixture('Host other\n  HostName example.invalid\n'), s = f.store();
  const count = run => {
    starts.length = 0;
    cp.execFileSync = (cmd,...rest) => { starts.push(path.basename(String(cmd)).toLowerCase()); return original.call(cp,cmd,...rest); };
    try { run(); } finally { cp.execFileSync = original; }
    return starts.filter(name=>name==='powershell.exe').length;
  };
  // The first save also creates config.d; it joins the same run.
  assert.equal(count(() => s.upsertHost({alias:'first',host:'localhost',port:2501})),1);
  assert.equal(fs.statSync(path.dirname(f.managed)).isDirectory(),true);
  assert.equal(count(() => s.upsertHost({...byAlias(s,'first'),port:2502})),1);
  assert.equal(byAlias(f.store(),'first').port,2502);
  const env = {...process.env,HOME:f.home,USERPROFILE:f.home};delete env.SSH_AUTH_SOCK;
  const ssh = dumpSshConfig(f.managed,'first',env);
  if (ssh.error?.code !== 'ENOENT') { assert.equal(ssh.status,0,ssh.stderr); assert.match(ssh.stdout,/^port 2502\r?$/m); }
});
