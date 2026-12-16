// @ts-check
'use strict';
const crypto = require('node:crypto');
const { shq } = require('./rexec');

const operand = (file) => file.startsWith('/') ? file : './' + file;
const stageName = (action) => '.sshdeck-' + action + '-' + crypto.randomBytes(12).toString('hex');
// ln tries exactly one name inside the destination directory. Passing the directory as the
// second operand remains safe if another process creates a file, link or directory at that name.
function stagedPosix(dir, name, stage, write) {
  return `unset CDPATH
cd -P ${shq(operand(dir))} || exit 1
out=${shq('./' + name)}
conflict() { [ ! -e "$1" ] && [ ! -L "$1" ] || { echo SSHDECK_EXISTS; exit 1; }; }
conflict "$out"
umask 077
stage=${shq('./' + stage)}
parent=$(pwd -P) || exit 1
mkdir "$stage" || exit 1
(
  cd -P "$stage" || exit 1
  expected="\${parent%/}/\${stage#./}"
  [ -O . ] && [ "$(pwd -P)" = "$expected" ] || exit 1
  trap 'unlink "$out" 2>/dev/null || :' EXIT
  trap 'exit 1' HUP INT TERM
  set -C
  ${write} || exit 1
  [ "$(pwd -P)" = "$expected" ] || exit 1
  ln -P -- "$out" .. || { conflict "../$out"; exit 1; }
)
status=$?
rmdir "$stage" 2>/dev/null || :
exit "$status"
`;
}

module.exports = { operand, stageName, stagedPosix };
