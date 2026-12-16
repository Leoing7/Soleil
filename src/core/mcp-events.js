'use strict';

const LIST_CHANGED = 'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n';

function send(res, frame) {
  if (!res.destroyed && !res.writableEnded && !res.write(frame)) res.destroy();
}

function closeEvents(session) {
  const res = session.events;
  if (!res) return;
  session.events = null;
  res.end();
}

function openEvents(session, res) {
  closeEvents(session);
  session.events = res;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  const heartbeat = setInterval(() => send(res, ': keep-alive\n\n'), 25000).unref();
  res.on('error', () => res.destroy());
  res.once('close', () => {
    clearInterval(heartbeat);
    if (session.events === res) session.events = null;
  });
  send(res, ': connected\n\n');
}

function notifyListChanged(sessions) {
  for (const session of sessions.values()) if (session.events) send(session.events, LIST_CHANGED);
}

module.exports = { openEvents, closeEvents, notifyListChanged };
