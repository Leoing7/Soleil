'use strict';
// stdio bridge for MCP clients that only launch local commands (Claude Desktop's config file,
// for example): reads JSON-RPC lines on stdin, forwards each to Soleil's HTTP endpoint, and
// writes the answers to stdout. Run with the Soleil executable and ELECTRON_RUN_AS_NODE=1, or
// any Node.js:
//   SSHDECK_MCP_URL=http://127.0.0.1:47913/mcp SSHDECK_MCP_KEY=... node mcp-stdio.js
const http = require('http');
const https = require('https');

const URL_ = new URL(process.env.SSHDECK_MCP_URL || 'http://127.0.0.1:47913/mcp');
const KEY = process.env.SSHDECK_MCP_KEY || '';
const client = URL_.protocol === 'https:' ? https : http;
let sessionId = null;
let eventStream = null;

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const errLog = (m) => process.stderr.write(`[ssh-deck-mcp] ${m}\n`);

function post(body) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(body) };
    if (KEY) headers.Authorization = `Bearer ${KEY}`;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const req = client.request(URL_, { method: 'POST', headers }, (res) => {
      const sid = res.headers['mcp-session-id'];
      if (sid) sessionId = sid;
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function startEvents() {
  if (!sessionId || ended) return;
  if (eventStream) eventStream.destroy();
  const headers = { Accept: 'text/event-stream', 'Mcp-Session-Id': sessionId };
  if (KEY) headers.Authorization = `Bearer ${KEY}`;
  const req = client.get(URL_, { headers }, (res) => {
    if (res.statusCode !== 200 || !/^text\/event-stream\b/i.test(res.headers['content-type'] || '')) { res.resume(); return; }
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', (chunk) => {
      if (eventStream !== req) return;
      buffer += chunk;
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        try { out(JSON.parse(data)); } catch { errLog('忽略无法解析的 MCP 通知'); }
      }
      if (buffer.length > 65536) req.destroy();
    });
    res.on('error', () => {});
  });
  req.on('error', () => {});
  req.on('close', () => { if (eventStream === req) eventStream = null; });
  eventStream = req;
}

async function forward(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  const ids = (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.method && m.id !== undefined && m.id !== null).map((m) => m.id);
  const fail = (message, code = -32000) => { for (const id of ids) out({ jsonrpc: '2.0', id, error: { code, message } }); };
  let r;
  try { r = await post(line); } catch (err) {
    errLog(`连不上 ${URL_.href}：${err.code || err.message}`);
    fail(`Soleil 没有在运行，或者它的 MCP 服务没有开启（Soleil → 设置 → 智能体接入）。${err.code || err.message}`);
    return;
  }
  if (r.status === 202 || !r.data) return;
  let body;
  try { body = JSON.parse(r.data); } catch { fail(`Soleil 返回了无法解析的内容（HTTP ${r.status}）`); return; }
  if (r.status >= 400 && body && body.error && (body.id === null || body.id === undefined)) {
    fail(body.error.message || `HTTP ${r.status}`, body.error.code || -32000);
    return;
  }
  out(body);
  if ([].concat(body).some((item) => item?.result?.capabilities?.tools?.listChanged)) startEvents();
}

let buf = '';
let pending = 0;
let ended = false;
const track = (p) => { pending++; p.finally(() => { pending--; if (ended && !pending) finish(); }); };
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) track(forward(line));
  }
});
process.stdin.on('end', () => {
  ended = true;
  if (!pending) finish();
});

function finish() {
  const events = eventStream;
  eventStream = null;
  if (events) events.destroy();
  if (sessionId) {
    const req = client.request(URL_, { method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId, ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}) } });
    req.on('error', () => {});
    req.on('close', () => process.exit(0));
    req.end();
    setTimeout(() => process.exit(0), 1000);
  } else process.exit(0);
}
