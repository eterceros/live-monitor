import './isolate.mjs';
// Heartbeat, tick and broadcast dedupe over real sockets. The silent and slow
// peers are raw TCP clients: a `ws` client always answers pings. The intervals
// pass when a test says so (`t.mock.timers`), so a slow machine changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';

import { startHeartbeat, startTick, createDedupe } from '../src/wsguard.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
// Only for what never happens: compressing 32 MB takes a minute on a machine that keeps freezing.
const until = async (what, ok) => {
  for (const end = Date.now() + 300_000; !ok(); await sleep(5)) assert.ok(Date.now() < end, `never happened: ${what}`);
};
const clock = (t) => { t.mock.timers.enable({ apis: ['setInterval'] }); return t.mock.timers; };

async function serve(t, options = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...options });
  await once(wss, 'listening');
  t.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  return { wss, port: wss.address().port };
}

/** A peer that completes the handshake and never answers a ping. */
async function rawPeer(t, wss, port, { deflate = false } = {}) {
  const connected = once(wss, 'connection');
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  socket.write(['GET / HTTP/1.1', 'Host: x', 'Upgrade: websocket', 'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13',
    ...(deflate ? ['Sec-WebSocket-Extensions: permessage-deflate'] : []), '', ''].join('\r\n'));
  const [client] = await connected;
  // `terminate()` shows here at once; the `close` event comes later.
  return { socket, client, isCut: () => client.readyState !== WebSocket.OPEN };
}

test('heartbeat: a client that answers stays, and stop() ends the pings', async (t) => {
  const { wss, port } = await serve(t);
  const connected = once(wss, 'connection');
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  let pings = 0;
  ws.on('ping', () => { pings += 1; });
  const [[client]] = await Promise.all([connected, once(ws, 'open')]);
  const time = clock(t);
  const stop = startHeartbeat(wss, { intervalMs: 40 });
  t.after(stop);
  for (let i = 1; i <= 10; i += 1) {
    const pong = once(client, 'pong');
    time.tick(40);
    await pong;
    assert.equal(pings, i);
  }
  assert.equal(ws.readyState, WebSocket.OPEN);
  stop();
  time.tick(80); // no more: a heartbeat still alive would cut the client at 120
  // Sent after any ping there was, so it arrives after it.
  const last = once(ws, 'message');
  client.send('last');
  await last;
  assert.equal(pings, 10);
});

test('heartbeat: an idle silent client goes after two missed pongs, not one', async (t) => {
  const { wss, port } = await serve(t);
  const peer = await rawPeer(t, wss, port);
  peer.socket.resume();
  const time = clock(t);
  t.after(startHeartbeat(wss, { intervalMs: 200 }));
  // Ping at 200, first miss at 400, second at 600.
  time.tick(400);
  assert.equal(peer.isCut(), false, 'one missed pong is not enough');
  const closed = once(peer.client, 'close');
  time.tick(200);
  assert.equal(peer.isCut(), true);
  await closed;
});

/**
 * 32 MB to a client that reads about 64 KB per 5 ms at most, with broadcasts piling up behind.
 * `visible`: each interval passes once this side has seen the socket move, and not after a
 * number of bytes read: how many it takes to see it depends on the buffers of the kernel.
 */
async function slowDownload(t, { deflate, blind = false, visible = false, ...heartbeat }) {
  const { wss, port } = await serve(t, { perMessageDeflate: deflate ? { threshold: 1024 } : false });
  const peer = await rawPeer(t, wss, port, { deflate });
  if (blind) Object.defineProperty(peer.client._socket._handle, 'writeQueueSize', { get: () => 0 });
  peer.client.send(randomBytes(24 * 1024 * 1024).toString('base64'));
  let got = 0;
  peer.socket.on('data', (b) => { got += b.length; peer.socket.pause(); setTimeout(() => peer.socket.resume(), 5); });
  const time = clock(t);
  t.after(startHeartbeat(wss, { intervalMs: 150, ...heartbeat }));
  const sent = () => ({
    writes: peer.client._socket._bytesDispatched, left: peer.client._socket._handle.writeQueueSize, waiting: peer.client.bufferedAmount,
  });
  let last;
  // They make `bufferedAmount` grow, not shrink.
  const broadcasts = () => { for (let i = 0; i < 7; i += 1) peer.client.send('x'.repeat(500)); };
  const interval = () => {
    time.tick(150);
    assert.equal(peer.isCut(), false, `cut after ${got} bytes`);
    last = sent();
  };
  // Not a byte is out while it is compressed, however many intervals that takes.
  for (let i = 0; i < (deflate ? 4 : 1); i += 1) { broadcasts(); interval(); }
  // Two intervals without movement would cut it where only movement counts.
  let passed = 0;
  for (; passed < 5; passed += 1) {
    if (visible) {
      if (!last.waiting) break;   // a kernel with large buffers took what was left: no more to see here
      broadcasts();
      // Nothing still being compressed, which would save it too.
      await until('movement in the socket', () => peer.client.bufferedAmount === peer.client._socket.writableLength
        && (sent().writes > last.writes || sent().left < last.left));
    } else {
      await until('2 MB more', () => got >= (passed + 1) * 2 * 1024 * 1024);
      broadcasts();
    }
    interval();
  }
  assert.ok(passed >= 2, `only ${passed} intervals with the data on its way`);
  assert.ok(got < 24 * 1024 * 1024, 'the download was still going on');
}

// The guarantee, on every system: what is owed buys the time. `blind` is Windows,
// where `writeQueueSize` stays at 0 while the client downloads.
for (const deflate of [false, true]) for (const blind of [false, true]) {
  test(`heartbeat: a slow download of one large message is never cut (${deflate ? 'compressed' : 'plain'}${blind ? ', progress not visible' : ''})`,
    (t) => slowDownload(t, { deflate, blind }));
}

// Huge minBytesPerSecond: only the movement of the socket can save it.
for (const deflate of [false, true]) {
  test(`heartbeat: where the system shows progress, that alone keeps a download (${deflate ? 'compressed' : 'plain'})`,
    { skip: process.platform === 'win32' && 'writeQueueSize is always 0 on Windows' },
    (t) => slowDownload(t, { deflate, visible: true, minBytesPerSecond: 1e12 }));
}

test('heartbeat: broadcasts with accents to a client that vanished are not progress', async (t) => {
  const { wss, port } = await serve(t, { perMessageDeflate: false });
  const peer = await rawPeer(t, wss, port);
  peer.socket.pause();
  peer.client.send('x'.repeat(24 * 1024 * 1024)); // fills the kernel: the rest queues here
  const time = clock(t);
  t.after(startHeartbeat(wss, { intervalMs: 80, minBytesPerSecond: 1e12 }));
  // Were they progress, it would never be cut.
  await until('the cut', () => {
    if (!peer.isCut()) peer.client.send('ñandú — '.repeat(100));
    time.tick(80);
    return peer.isCut();
  });
});

test('heartbeat: a client that stops reading halfway is terminated', async (t) => {
  const { wss, port } = await serve(t, { perMessageDeflate: false });
  const peer = await rawPeer(t, wss, port);
  peer.socket.pause();
  peer.client.send('x'.repeat(24 * 1024 * 1024));
  const time = clock(t);
  t.after(startHeartbeat(wss, { intervalMs: 80, minBytesPerSecond: 1e12 }));
  await until('the cut', () => { time.tick(80); return peer.isCut(); });
});

test('heartbeat: data already handed to the kernel buys time in proportion', async (t) => {
  const { wss, port } = await serve(t, { perMessageDeflate: false });
  const peer = await rawPeer(t, wss, port);
  peer.socket.resume();
  peer.client.send('x'.repeat(10_000)); // 1 s at 10 KB/s: ten intervals
  await until('the kernel took it all', () => peer.client.bufferedAmount === 0);
  const time = clock(t);
  t.after(startHeartbeat(wss, { intervalMs: 100, minBytesPerSecond: 10_000 }));
  time.tick(1000);
  assert.equal(peer.isCut(), false);
  time.tick(700);
  assert.equal(peer.isCut(), true);
});

test('heartbeat: a snapshot of 400 kB at 1 kB/s fits by default, and a dead client still goes', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  // Nothing here sees it move: either the kernel holds all of it and node calls
  // the write complete, or (`pending`) node still counts it whole.
  const cutAfter = (bytesWritten, { pending = false } = {}) => {
    let cut = false;
    const held = pending ? bytesWritten : 0;
    const client = {
      readyState: WebSocket.OPEN,
      bufferedAmount: held,
      _socket: { bytesWritten, writableLength: held, _bytesDispatched: bytesWritten, _handle: { writeQueueSize: 0 } },
      on() {}, ping() {}, terminate() { cut = true; },
    };
    const stop = startHeartbeat({ clients: new Set([client]) });
    let s = 0;
    while (!cut && s < 86_400) { t.mock.timers.tick(30_000); s += 30; }
    stop();
    return s;
  };
  assert.equal(cutAfter(200), 90, 'idle: two missed pongs');
  for (const pending of [false, true]) {
    const slow = cutAfter(400_000, { pending });
    assert.ok(slow > 600 && slow < 1000, `cut after ${slow} s (pending: ${pending})`);
  }
  assert.equal(cutAfter(1e9), 30 * 60 + 30, 'half an hour at most');
});

test('tick: every open client receives it until stop()', async (t) => {
  const { wss, port } = await serve(t);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const got = [];
  ws.on('message', (b) => got.push(JSON.parse(String(b))));
  await once(ws, 'open');
  const time = clock(t);
  const stop = startTick(wss, { intervalMs: 30 });
  t.after(stop);
  time.tick(60);
  stop();
  time.tick(300);
  for (const client of wss.clients) client.send('"last"');
  await until('the last message', () => got.includes('last'));
  assert.deepEqual(got, [{ type: 'tick' }, { type: 'tick' }, 'last']);
});

test('dedupe: only a real change counts, per key, until cleared', () => {
  const d = createDedupe();
  const task = { issue: 1, state: 'running', updatedAt: 'a', seq: 1, chats: [{ id: 'c', busy: false }] };
  assert.equal(d.changed('p#1', task), true);
  assert.equal(d.changed('p#1', { ...task, updatedAt: 'b', seq: 2 }), false);
  assert.equal(d.changed('q#1', task), true, 'another project is another task');
  assert.equal(d.changed('p#1', { ...task, chats: [{ id: 'c', busy: true }] }), true);
  assert.equal(d.changed('p#1', task), true, 'going back is a change too');
  assert.equal(task.updatedAt, 'a', 'the task is not touched');
  const timed = { ...task, timing: { wallMs: 10, workMs: 5 } };
  assert.equal(d.changed('p#1', timed), true);
  assert.equal(d.changed('p#1', { ...timed, timing: { wallMs: 99, workMs: 5 } }), false, 'the clock alone is no news');
  assert.equal(d.changed('p#1', { ...timed, timing: { wallMs: 99, workMs: 6 } }), true, 'work done is');
  assert.equal(timed.timing.wallMs, 10);
  d.clear();
  assert.equal(d.changed('p#1', task), true);
});
