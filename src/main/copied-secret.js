'use strict';
// A notebook password put on the clipboard is wiped after 45 s (or on lock / quit) if it is
// still what the clipboard holds.
const { clipboard } = require('electron');

let copiedSecret = null;

function clearCopiedSecret() {
  if (copiedSecret === null) return;
  try { if (clipboard.readText() === copiedSecret) clipboard.writeText(''); } catch {}
  copiedSecret = null;
}

function rememberCopiedSecret(value) {
  copiedSecret = value;
  setTimeout(clearCopiedSecret, 45000).unref();
}

module.exports = { rememberCopiedSecret, clearCopiedSecret };
