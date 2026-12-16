// @ts-check
'use strict';

// A reverse tunnel asked to listen on every address: sshd only does that with GatewayPorts on, and
// otherwise binds loopback without saying so. After the forward is set up, see where the server
// really listens; when it is loopback only, switch GatewayPorts to clientspecified (as root,
// through sudo: the login password first, asked for only when that is not it), reload sshd and
// let the tunnel come back on a new connection. "clientspecified" leaves every other user's
// tunnels on loopback unless they ask otherwise, unlike "yes".

const { isIP } = require('node:net');
const { shq, shScript } = require('./rexec');
const { detect, sudoCmd } = require('./shellfs');

const ALL = new Set(['0.0.0.0', '::', '*']);
const wantsExternal = (def) => (def.type === 'remote' || def.type === 'rdynamic') && ALL.has(def.bindHost);

const LOCAL_ONLY = '仅服务器本机可访问';
const WHY = '开启服务器 sshd 的 GatewayPorts，允许外部访问反向隧道';

// The addresses listening on a TCP port, and who is asking (for sshd -T's Match blocks).
const scopeScript = (port) => `p=${Number(port)}; PATH=$PATH:/usr/sbin:/sbin
echo "WHO $(id -un 2>/dev/null) \${SSH_CLIENT%% *}"
if command -v ss >/dev/null 2>&1; then
  ss -ltn 2>/dev/null | awk -v s=":$p" '{ a = $4; n = length(a) - length(s); if (n > 0 && substr(a, n + 1) == s) print "ADDR " substr(a, 1, n) }'
else
  out=$(netstat -an 2>/dev/null | awk -v p="$p" '/LISTEN/ { a = $4; n = length(a) - length(p); c = substr(a, n, 1); if (n > 1 && substr(a, n + 1) == p && (c == ":" || c == ".")) print "ADDR " substr(a, 1, n - 1) }')
  # netstat can leave out sockets it may not show; lsof sees this user's own, which the forward is
  [ -n "$out" ] || out=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | awk 'NR > 1 { a = $9; sub(/:[0-9]+$/, "", a); print "ADDR " a }')
  [ -n "$out" ] && echo "$out"
fi`;

const loopback = (addr) => {
  const a = addr.replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  return a === 'localhost' || a === '::1' || /^127\./.test(a) || /^::ffff:127\./.test(a);
};

/** @returns {{ scope: 'local' | 'external' | null, user: string, addr: string }} */
function parseScope(output) {
  const addrs = [];
  let user = '';
  let addr = '';
  for (const line of String(output).split(/\r?\n/)) {
    const who = line.match(/^WHO (\S*) ?(\S*)/);
    if (who) { user = /^[\w.@-]{1,64}$/.test(who[1]) ? who[1] : ''; addr = isIP(who[2]) ? who[2] : ''; }
    const m = line.match(/^ADDR (\S+)/);
    if (m) addrs.push(m[1]);
  }
  return { scope: !addrs.length ? null : addrs.every(loopback) ? 'local' : 'external', user, addr };
}

async function listenScope(conn, port) {
  try {
    const r = await conn.exec(shScript(scopeScript(port)), { timeoutMs: 20000, maxBytes: 65536 });
    return parseScope(r.stdout);
  } catch { return { scope: null, user: '', addr: '' }; }
}

/**
 * Root script: switch GatewayPorts to clientspecified where it takes effect, check the result with
 * sshd -t / sshd -T, roll back when it does not hold, and reload sshd. Prints one line: ALREADY,
 * OK <file>, RELOAD <file> (written, sshd not reloaded) or ERR <reason>.
 */
function enableScript({ user = '', addr = '', conf = '/etc/ssh/sshd_config', dir = '/etc/ssh/sshd_config.d', sshd = '', reload = true } = {}) {
  const match = user && addr ? `-C ${shq(`user=${user},host=${addr},addr=${addr}`)}` : '';
  return `PATH=/usr/sbin:/usr/bin:/sbin:/bin:$PATH
CONF=${shq(conf)}; DIR=${shq(dir)}; DROP="$DIR/00-ssh-deck-gatewayports.conf"
SSHD=${sshd ? shq(sshd) : '$(command -v sshd)'}
[ -n "$SSHD" ] && [ -x "$SSHD" ] || { echo "ERR nosshd"; exit 0; }
[ -f "$CONF" ] || { echo "ERR noconf"; exit 0; }
eff() { v=$("$SSHD" -T ${match} 2>/dev/null | awk 'tolower($1) == "gatewayports" { print tolower($2) }')
  [ -n "$v" ] || v=$("$SSHD" -T 2>/dev/null | awk 'tolower($1) == "gatewayports" { print tolower($2) }'); echo "$v"; }
ok() { case "$(eff)" in yes|clientspecified) return 0 ;; esac; return 1; }
if ok; then echo ALREADY; exit 0; fi
NOTE='# Added by Soleil: lets reverse tunnels listen on addresses other than loopback'
LINE='GatewayPorts clientspecified'
where=
included() { awk -v d="$DIR" 'tolower($1) == "include" { for (i = 2; i <= NF; i++) { x = $i; gsub(/"/, "", x)
  if (x == d "/*.conf" || x == d "/*" || x == "sshd_config.d/*.conf" || x == "sshd_config.d/*") f = 1 } } END { exit !f }' "$CONF"; }
if [ -d "$DIR" ] && included; then
  if printf '%s\\n%s\\n' "$NOTE" "$LINE" > "$DROP" && chmod 644 "$DROP" && "$SSHD" -t 2>/dev/null && ok; then where=$DROP
  else rm -f "$DROP"; fi
fi
if [ -z "$where" ]; then
  # Before everything else in the main file: sshd keeps the first value it reads.
  BAK="$CONF.ssh-deck-$(date +%Y%m%d%H%M%S).bak"
  cp -p "$CONF" "$BAK" || { echo "ERR backup"; exit 0; }
  { printf '%s\\n%s\\n' "$NOTE" "$LINE"; cat "$BAK"; } > "$CONF" || { cat "$BAK" > "$CONF"; echo "ERR write"; exit 0; }
  if ! "$SSHD" -t 2>/dev/null; then cat "$BAK" > "$CONF"; echo "ERR invalid"; exit 0; fi
  if ! ok; then cat "$BAK" > "$CONF"; echo "ERR override"; exit 0; fi
  where=$CONF
fi
${reload ? '' : 'echo "OK $where"; exit 0\n'}# macOS: launchd starts sshd for each connection, which reads the file then.
[ "$(uname -s)" = Darwin ] && { echo "OK $where"; exit 0; }
if command -v systemctl >/dev/null 2>&1; then
  for u in ssh sshd; do systemctl is-active --quiet "$u" 2>/dev/null && systemctl reload "$u" 2>/dev/null && { echo "OK $where"; exit 0; }; done
fi
for f in /run/sshd.pid /var/run/sshd.pid; do [ -s "$f" ] && kill -HUP "$(cat "$f")" 2>/dev/null && { echo "OK $where"; exit 0; }; done
for u in ssh sshd; do service "$u" reload >/dev/null 2>&1 && { echo "OK $where"; exit 0; }; done
echo "RELOAD $where"`;
}

const REASON = {
  nosshd: '服务器上找不到 sshd',
  noconf: '找不到 /etc/ssh/sshd_config',
  backup: '无法备份 sshd_config',
  write: '无法写入 sshd_config',
  invalid: '修改后 sshd 配置校验失败，已还原',
  override: 'sshd_config 中的 Match 段覆盖了该设置，已还原',
};

/**
 * Make a reverse forward that should listen on every address do so.
 * @returns {Promise<{ status: 'ok' | 'fixed' | 'local', note?: string }>}
 *   ok: nothing to do (or cannot tell); fixed: GatewayPorts is on now, set the forward up again on a
 *   new connection; local: still loopback only, with the reason.
 */
async function ensureExternal({ engine, conn, hostId, port, interactive }) {
  const seen = await listenScope(conn, port);
  if (seen.scope !== 'local') return { status: 'ok' };
  if (await detect(conn).catch(() => null) === 'windows') {
    return { status: 'local', note: `${LOCAL_ONLY}：Windows 服务器需在 sshd_config 中设置 GatewayPorts clientspecified 并重启 sshd` };
  }
  let out;
  try {
    const { pw } = await engine.files._sudo(conn, hostId, WHY, { ask: interactive !== false });
    const r = await conn.exec(sudoCmd(enableScript(seen)), { timeoutMs: 60000, maxBytes: 65536, input: pw ? Buffer.from(`${pw}\n`) : null });
    out = String(r.stdout).trim().split(/\r?\n/).pop() || '';
  } catch (err) {
    return { status: 'local', note: `${LOCAL_ONLY}：未能开启 GatewayPorts（${err.message}）` };
  }
  if (/^(ALREADY|OK)\b/.test(out)) return { status: 'fixed' };
  if (/^RELOAD /.test(out)) return { status: 'local', note: `${LOCAL_ONLY}：已写入 GatewayPorts，重启服务器 sshd 后生效` };
  const reason = REASON[(out.match(/^ERR (\w+)/) || [])[1]] || '服务器未返回结果';
  return { status: 'local', note: `${LOCAL_ONLY}：未能开启 GatewayPorts（${reason}）` };
}

module.exports = { wantsExternal, ensureExternal, listenScope, parseScope, enableScript, scopeScript, LOCAL_ONLY };
