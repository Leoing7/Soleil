'use strict';

const crypto = require('node:crypto');
const { shq } = require('./rexec');
const { commandOk, serverPlatform, shCommand } = require('./admin-host');

const LIMIT = 1024 * 1024;
const unsupported = '此主机不支持 crontab 定时任务';
const changed = '远端 crontab 已变化，请重新读取后再确认';

function readField(stdout, key) {
  const prefix = key + ' ';
  return stdout.split(/\r?\n/).find((line) => line.startsWith(prefix))?.slice(prefix.length);
}

function bytesField(output, key) {
  const value = readField(output, key);
  if (value === undefined || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('远端 crontab 读取结果不完整');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || bytes.length > LIMIT) throw new Error('远端 crontab 读取结果不完整');
  return bytes;
}

const COMMON = `
export LC_ALL=C
if ! command -v crontab >/dev/null; then echo SSHDECK_CRON_UNSUPPORTED; exit 0; fi
umask 077
work="$(mktemp -d "\${TMPDIR:-/tmp}/sshdeck-cron.XXXXXX")" || exit 10
cleanup() {
  for name in live live.err expected next recheck recheck.err prefix; do
    [ ! -e "$work/$name" ] || unlink "$work/$name"
  done
  rmdir "$work"
}
trap 'cleanup' 0
trap 'exit 10' HUP INT TERM
encode() {
  encoded="$(base64 < "$1")" || return 1
  printf %s "$encoded" | tr -d '\\r\\n'
}
read_table() {
  table_file="$work/$1"
  table_exists=1
  if cron -l > "$table_file" 2> "$table_file.err"; then
    [ "$(wc -c < "$table_file")" -le 1048576 ] || return 11
    return 0
  else
    table_rc=$?
  fi
  if [ "$table_rc" -eq 1 ] && grep -Eiq '^(crontab: )?no crontab for [^[:space:]]+[[:space:]]*$' "$table_file.err"; then
    : > "$table_file"
    table_exists=0
    return 0
  fi
  return 12
}
take() {
  if read_table "$1"; then return 0; else return $?; fi
}
clock() {
  now="$(date +%s)" && offset="$(date +%z)" || return 13
  printf 'NOW %s\\nOFFSET %s\\n' "$now" "$offset"
}
`;

const READ = `
take live || exit $?
printf 'PRESENT %s\\n' "$table_exists"
b="$(encode "$work/live")" || exit 12
printf 'TABLE %s\\n' "$b"
clock || exit $?
echo SSHDECK_CRON_READ_OK
`;

const INSTALL = `
IFS= read -r received || exit 14
# sudo may leave the password line on stdin when a command uses NOPASSWD.
if [ "$received" != "$marker" ]; then IFS= read -r received || exit 14; fi
[ "$received" = "$marker" ] || exit 14
IFS= read -r expected_exists && IFS= read -r before_b64 && IFS= read -r next_b64 || exit 14
printf %s "$before_b64" | base64 -d > "$work/expected" || exit 14
printf %s "$next_b64" | base64 -d > "$work/next" || exit 14

same_old() {
  [ "$table_exists" = "$expected_exists" ] && cmp -s "$table_file" "$work/expected"
}
take live || exit $?
same_old || exit 15

case "$HOME" in /*) ;; *) exit 16 ;; esac
dir="$HOME/.sshdeck-backup"
[ ! -L "$dir" ] && mkdir -p "$dir" || exit 16
stamp="$(date -u +%Y%m%dT%H%M%SZ)" || exit 16
backup="$dir/crontab-$stamp-$marker"
(set -C; cat "$work/expected" > "$backup") || exit 16
cmp -s "$backup" "$work/expected" || exit 16
location="$(printf %s "$backup" | base64 | tr -d '\\r\\n')"
printf 'BACKUP %s\\n' "$location"

take live || exit $?
same_old || exit 15

restore() {
  take recheck || return 1
  same_old && return 0
  [ "$table_exists" = 1 ] || return 1
  size="$(wc -c < "$table_file")" || return 1
  size=$((size + 0))
  if [ "$size" -eq 0 ]; then
    : > "$work/prefix"
  else
    head -c "$size" "$work/next" > "$work/prefix" || return 1
  fi
  cmp -s "$table_file" "$work/prefix" || return 1
  take live && [ "$table_exists" = 1 ] && cmp -s "$table_file" "$work/recheck" || return 1
  if [ "$expected_exists" = 1 ]; then
    cron - < "$work/expected" >/dev/null 2>&1 || return 1
  else
    cron -r >/dev/null 2>&1 || return 1
  fi
  take recheck && same_old
}

trap 'exit 18' HUP INT TERM
if cron - < "$work/next" >/dev/null 2>&1; then
  # A successful installation followed by another version indicates an external change.
  take live && [ "$table_exists" = 1 ] && cmp -s "$work/live" "$work/next" || exit 18
  echo SSHDECK_CRON_WRITE_OK
else
  restore && exit 17
  exit 18
fi
`;

function rootCommand(body) {
  // Use root's HOME for root's backups. The ordinary sudo helper keeps stdin available too.
  const encoded = Buffer.from(body).toString('base64');
  return "sh -c 'exec sudo -H -k -S -p \"\" sh -c \"$(printf %s \"$1\" | base64 -d)\"' sh " + encoded;
}

async function run(conn, engine, hostId, scope, script, fields = null) {
  const root = scope === 'root';
  const body = (root ? 'cron() { crontab -u root "$@"; }\n' : 'cron() { crontab "$@"; }\n') + COMMON + script;
  const payload = fields ? Buffer.from(fields.join('\n') + '\n') : null;
  let command = shCommand(body);
  let input = payload;
  if (root) {
    const { pw } = await engine.files._sudo(conn, hostId, '以 root 身份管理定时任务');
    command = rootCommand(body);
    if (pw) input = Buffer.concat([Buffer.from(pw + '\n'), payload || Buffer.alloc(0)]);
  }
  return conn.exec(command, { input, timeoutMs: fields ? 60000 : 20000, maxBytes: 2 * LIMIT + 65536 });
}

function reason(result, backup) {
  if (result.code === 11) return '远端 crontab 超过 1 MiB';
  if (result.code === 12) return '无法读取远端 crontab。请检查读取权限';
  if (result.code === 15) return changed;
  if (result.code === 16) return '无法验证远端 crontab 备份，写入未执行';
  if (result.code === 17) return '远端 crontab 写入失败，原有内容已恢复';
  if (result.code === 18 || result.timedOut || result.signal || result.code == null) {
    return '无法核验远端 crontab 当前状态，请重新读取' + (backup ? '。备份：' + backup : '');
  }
  return '远端 crontab 操作未成功完成' + (backup ? '。备份：' + backup : '');
}

function offsetOf(text) {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(text || '');
  return m && +m[2] <= 23 && +m[3] <= 59 ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : null;
}

async function readRemote(conn, engine, hostId, scope) {
  if (!['Linux', 'Darwin'].includes(await serverPlatform(conn))) return null;
  const result = await run(conn, engine, hostId, scope, READ);
  if (commandOk(result) && result.stdout.trim() === 'SSHDECK_CRON_UNSUPPORTED') return null;
  if (!commandOk(result) || !result.stdout.split(/\r?\n/).includes('SSHDECK_CRON_READ_OK')) throw new Error(reason(result));
  const at = readField(result.stdout, 'NOW');
  const now = Number(at) * 1000;
  const offsetMinutes = offsetOf(readField(result.stdout, 'OFFSET'));
  const present = readField(result.stdout, 'PRESENT');
  if (!/^\d+$/.test(at || '') || !Number.isSafeInteger(now) || now > 8640000000000000 || offsetMinutes === null || !['0', '1'].includes(present)) throw new Error('无法读取主机时钟或 crontab 状态');
  return { bytes: bytesField(result.stdout, 'TABLE'), present: present === '1', now, offsetMinutes };
}

async function writeRemote(conn, engine, hostId, scope, snapshot, next) {
  if (next.length > LIMIT) throw new Error('远端 crontab 超过 1 MiB');
  const marker = crypto.randomBytes(12).toString('hex');
  const script = 'marker=' + shq(marker) + '\n' + INSTALL;
  const result = await run(conn, engine, hostId, scope, script, [marker, snapshot.present ? '1' : '0', snapshot.bytes.toString('base64'), next.toString('base64')]);
  const raw = readField(result.stdout, 'BACKUP');
  const backup = raw ? Buffer.from(raw, 'base64').toString('utf8') : null;
  if (!backup || !commandOk(result) || !result.stdout.split(/\r?\n/).includes('SSHDECK_CRON_WRITE_OK')) {
    throw new Error(reason(result, backup));
  }
  return backup;
}

module.exports = { readRemote, writeRemote, unsupported, changed };
