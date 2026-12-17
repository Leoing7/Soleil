'use strict';
// Preserve non-UTF-8 bytes in hand-written comments when editing neighboring lines.
const { TextDecoder } = require('node:util');
const decoder = new TextDecoder('utf-8',{fatal:true});
const isUtf8 = require('node:buffer').isUtf8 || (bytes => {
  try { decoder.decode(bytes); return true; } catch { return false; }
});

function decode(bytes) {
  if (isUtf8(bytes)) return bytes.toString('utf8');
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const first = bytes[i];
    if (first < 128) { out += String.fromCharCode(first); i++; continue; }
    const width = first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    const sequence = bytes.subarray(i,i+width);
    if (sequence.length === width && isUtf8(sequence)) { out += sequence.toString(); i += width; }
    else { out += String.fromCharCode(0xdc00+first); i++; }
  }
  return out;
}

function encode(text) {
  const chunks = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const value = text.charCodeAt(i);
    if (value >= 0xd800 && value <= 0xdbff) { i++; continue; }
    if (value < 0xdc80 || value > 0xdcff) continue;
    chunks.push(Buffer.from(text.slice(start,i)),Buffer.from([value-0xdc00]));
    start = i+1;
  }
  if (!chunks.length) return Buffer.from(text);
  chunks.push(Buffer.from(text.slice(start)));
  return Buffer.concat(chunks);
}
module.exports = {decode,encode};
