'use strict';
// Keep a fake sshd + echo server running for manual / screenshot testing.
// Prints JSON { sshPort, echoPort, hostKey } on the first line. --exec-real: run commands for real
// in a temp home; --no-sftp: no working SFTP subsystem.
const net = require('net');
const { startFakeSshd } = require('./fake-sshd');

// a normal stop (kill / Ctrl-C) exits cleanly, so the temp home is removed
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => process.exit(0));
(async () => {
  const sshd = await startFakeSshd({ execReal: process.argv.includes('--exec-real'), sftp: process.argv.includes('--no-sftp') ? 'exit1' : true });
  const echo = net.createServer((c) => c.pipe(c));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  console.log(JSON.stringify({ sshPort: sshd.port, echoPort: echo.address().port, hostKey: sshd.hostKey, home: sshd.sftpRoot && require('path').join(sshd.sftpRoot, sshd.home) }));
})();
