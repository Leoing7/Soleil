'use strict';
const fs = require('node:fs');
const { sshDir } = require('../shared/ssh-locations');
const path = require('node:path');
const crypto = require('node:crypto');
const { snapshot, writable, prepareDir, publish, contained } = require('../shared/ssh-files');

const defaults = () => ['known_hosts','known_hosts2'].map(f => path.join(sshDir(),f));
const namesFor = (h,p) => p === 22 ? [h,`[${h}]:22`] : [`[${h}]:${p}`];
function hostMatches(field,names) {
  if (field.startsWith('|1|')) {
    const [, , salt, digest] = field.split('|');
    return !!salt && !!digest && names.some(n => crypto.createHmac('sha1',Buffer.from(salt,'base64')).update(n).digest('base64') === digest);
  }
  let hit = false;
  for (let pat of field.split(',')) {
    const neg = pat.startsWith('!'); if (neg) pat = pat.slice(1);
    const re = new RegExp('^'+pat.replace(/[.+^${}()|\\[\]]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.')+'$','i');
    if (names.some(n => re.test(n))) { if (neg) return false; hit = true; }
  }
  return hit;
}
function keyTypeOf(blob) {
  try { return blob.subarray(4,4+blob.readUInt32BE(0)).toString('latin1'); } catch { return 'unknown'; }
}
function fingerprint(blob) { return 'SHA256:'+crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/,''); }

function record(raw) {
  const parts = raw.trim().split(/\s+/);
  let marker;
  if (parts[0].startsWith('@')) marker = parts.shift();
  if (parts.length < 3 || parts[0].startsWith('#')) return;
  return { field:parts[0],type:parts[1],key:parts[2],marker };
}
function guard(file,base) {
  if (base && !contained(base,file)) throw new Error('便携主机密钥文件指向数据目录之外');
}
function read(file,base) {
  guard(file,base);
  try { if (!fs.statSync(file).isFile()) return ''; return fs.readFileSync(file,'utf8'); } catch (err) { if (err.code === 'ENOENT') return ''; throw err; }
}

function check(host, port, type, key, files = defaults(), base) {
  const names = namesFor(host,port);
  let match, mismatch;
  for (const file of files) for (const raw of read(file,base).split(/\r?\n/)) {
    const r = record(raw);
    if (!r || !hostMatches(r.field,names)) continue;
    if (r.marker === '@revoked' && r.key === key) return {status:'revoked',file};
    if (r.marker) continue;
    if (r.key === key) match = file;
    else if (type === r.type) mismatch = file;
  }
  return match ? {status:'match',file:match} : mismatch ? {status:'mismatch',file:mismatch} : {status:'unknown'};
}

function safePath(file) {
  const parent = path.dirname(file);
  prepareDir(parent);
  const checkStat = st => {
    if (st.isSymbolicLink() || process.platform !== 'win32' && (st.uid !== process.getuid() || st.mode & 0o022)) throw new Error('known_hosts 权限或所有者不安全：'+file);
  };
  checkStat(fs.lstatSync(parent));
  try { checkStat(fs.lstatSync(file)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}
function append(h,type,key) {
  const {files,hashed} = h.sshTrust, port = h.port || 22;
  if (!files.length) return;
  const result = check(h.host,port,type,key,files,h.sshTrust.portableRoot);
  if (result.status === 'match') return;
  if (result.status !== 'unknown') throw new Error('known_hosts 密钥已变更或被吊销，请重新检查');
  const file = files[0]; guard(file,h.sshTrust.portableRoot); safePath(file);
  let field = namesFor(h.host,port)[0];
  // eslint-disable-next-line no-control-regex -- Reject control characters in SSH syntax.
  if (/[\s,!?*|#\x00-\x1f]/.test(field) || !/^[\w@.-]+$/.test(type) || !/^[A-Za-z0-9+/]+=*$/.test(key)) throw new Error('known_hosts 字段无效');
  if (hashed) {
    const salt = crypto.randomBytes(20);
    field = '|1|'+salt.toString('base64')+'|'+crypto.createHmac('sha1',salt).update(field).digest('base64');
  }
  const before = snapshot(file); writable(before);
  const flags = fs.constants.O_APPEND | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0) | (before.exists ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL);
  const fd = fs.openSync(file,flags,0o600);
  try {
    const current = fs.fstatSync(fd), named = fs.lstatSync(file);
    if (!current.isFile() || named.isSymbolicLink() || current.ino !== named.ino || current.dev !== named.dev ||
        current.size !== before.bytes.length || before.exists && snapshot(file).version !== before.version) throw new Error('known_hosts 已改变，请重试');
    const newline = before.bytes.length && before.bytes.at(-1) !== 10 ? '\n' : '';
    fs.writeFileSync(fd,newline+field+' '+type+' '+key+'\n'); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
function forget(h, legacy = false) {
  const names = namesFor(h.host,h.port || 22), changes = [];
  for (const file of h.sshTrust.files) {
    guard(file,h.sshTrust.portableRoot);
    const before = snapshot(file);
    if (!before.exists) continue;
    const lines = before.bytes.toString('latin1').match(/[^\n]*\n|[^\n]+$/g) || [];
    const keep = lines.filter(raw => {
      const r = record(Buffer.from(raw,'latin1').toString('utf8'));
      if (!r || !hostMatches(r.field,names)) return true;
      if (r.marker || !r.field.startsWith('|1|') && !names.some(n => n.toLowerCase() === r.field.toLowerCase())) {
        throw new Error('该记录可能关联多台主机，请检查文件并使用 ssh-keygen -R '+names[0]);
      }
      return false;
    });
    if (keep.length < lines.length) { safePath(file); changes.push({before,bytes:Buffer.from(keep.join(''),'latin1'),backup:true}); }
  }
  if (!changes.length && !legacy) throw new Error('找不到可确定的记录，请检查信任文件并使用 ssh-keygen -R '+names[0]);
  publish(changes);
}

function list(hosts, exportKeys = false) {
  const lines = new Map(), out = {};
  for (const h of hosts) {
    if (!h.sshTrust) continue;
    for (const file of h.sshTrust.files) {
      if (!lines.has(file)) {
        try { lines.set(file,read(file,h.sshTrust.portableRoot).split(/\r?\n/).map(record).filter(Boolean)); }
        catch { lines.set(file,[]); } // Connection verification still reports unreadable trust files.
      }
      for (const r of lines.get(file)) if (!r.marker && hostMatches(r.field,namesFor(h.host,h.port))) {
        if (exportKeys && check(h.host,h.port,r.type,r.key,h.sshTrust.files,h.sshTrust.portableRoot).status !== 'match') continue;
        out[h.host+':'+h.port] = {type:r.type,fingerprint:fingerprint(Buffer.from(r.key,'base64')),
          ...(exportKeys ? {key:r.key} : {file})}; break;
      }
    }
  }
  return out;
}

function exportPins(hosts, legacy = {}) {
  const pins = { ...legacy };
  for (const h of hosts) {
    const id = h.host+':'+(h.port || 22), pin = pins[id];
    if (!h.sshTrust || !pin?.key) continue;
    const result = check(h.host,h.port || 22,pin.type,pin.key,h.sshTrust.files,h.sshTrust.portableRoot);
    if (result.status === 'revoked' || result.status === 'mismatch') delete pins[id];
  }
  return { ...pins, ...list(hosts,true) };
}

module.exports = { check, append, forget, list, exportPins, keyTypeOf, fingerprint };
