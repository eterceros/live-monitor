// «Open on the phone» (`phoneshare.js`), against real sockets: an app that
// listens on 127.0.0.1 only, and the relay on this machine's loopback standing
// in for its network address, so no test opens a port to the network.
import './isolate.mjs';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { freePort, freePortRange } from './free-port.mjs';
import { store } from '../src/store.js';
import { config } from '../src/config.js';
import { socketRefusal, accessGuard } from '../src/access.js';
import {
  phoneAddresses, phoneHooks, phoneState, publicPhoneShare, openPhoneShare, closePhoneShare, sweepPhoneShares, KEY_PATH,
  parseNetworks, checkNetworks, forgetNetworks, MAX_KEYLESS,
} from '../src/phoneshare.js';

const HERE = { address: '127.0.0.1', name: 'test', kind: 'lan' };
// Ports of its own: another test file at the same time would be offered the same ones.
config.stack = { ...config.stack, portRange: await freePortRange(4) };
const { now: realNow, keylessMs } = phoneHooks;
beforeEach(() => {
  for (const t of tasks) closePhoneShare(t);
  Object.assign(phoneHooks, { addresses: () => [HERE], networks: async () => new Map([['test', 'private']]), now: realNow, keylessMs });
  forgetNetworks();
});

const seen = [];
const app = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === '/away') { res.writeHead(302, { location: `http://127.0.0.1:${app.address().port}/there?x=1` }); return res.end(); }
    if (req.url === '/stream') { res.write('first'); return undefined; }          // never ends
    res.setHeader('set-cookie', ['a=1', 'b=2']);
    return res.end(`app:${req.url}`);
  });
});
const wss = new WebSocketServer({ server: app });
wss.on('connection', (ws, req) => { seen.push({ ws: true, headers: req.headers }); ws.on('message', (m) => ws.send(`echo ${m}`)); });
app.listen(0, '127.0.0.1');
await once(app, 'listening');
const appPort = app.address().port;

const tasks = [];
after(() => {
  for (const t of tasks) closePhoneShare(t);
  for (const c of wss.clients) c.terminate();
  app.closeAllConnections();
  app.close();
});

let n = 700;
const service = (port, extra = {}) => ({ label: 'Web', port, host: '127.0.0.1', url: `http://127.0.0.1:${port}`, localUrl: `http://127.0.0.1:${port}`, healthy: true, ...extra });
function running(services = { web: service(appPort) }) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: 'x', closed: false }, 'hfs');
  task.stack = { status: 'running', error: null, host: '127.0.0.1', services };
  tasks.push(task);
  return task;
}
const open = async (task, over = {}) => (await openPhoneShare(task, { service: 'web', address: '127.0.0.1', minutes: 15, ...over })).share;
const at = (share, path = '/', { headers = {}, ...opts } = {}) => fetch(`http://127.0.0.1:${share.port}${path}`, { redirect: 'manual', headers, ...opts });
async function scan(share) {
  const res = await fetch(share.url, { redirect: 'manual' });
  return res.headers.get('set-cookie').split(';')[0];
}
const refused = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  s.on('connect', () => { s.destroy(); resolve(false); });
  s.on('error', () => resolve(true));
});
const raw = (port, text) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  let out = '';
  s.on('data', (d) => { out += d; });
  s.on('close', () => resolve(out));
  s.on('error', () => resolve(out));
});

test('the addresses offered: private IPv4 only, the likeliest first', () => {
  const v4 = (address, mac = '11:22:33:44:55:66', internal = false) => ({ address, family: 'IPv4', internal, mac });
  const list = phoneAddresses({
    'vEthernet (WSL)': [v4('172.20.0.1')],
    'Ethernet 2': [v4('192.168.56.1', '0a:00:27:00:00:0b')],
    Tailscale: [v4('100.101.1.2')],
    'Wi-Fi': [{ address: 'fe80::1', family: 'IPv6', internal: false }, v4('192.168.1.20')],
    Loopback: [v4('127.0.0.1', '00:00:00:00:00:00', true)],
    utun4: [v4('100.90.1.2'), { address: 'fd7a:115c:a1e0::5', family: 'IPv6', internal: false }],
    Hotspot: [v4('100.72.3.4')],
    Public: [v4('8.8.4.4'), v4('172.32.0.1'), v4('100.128.0.1'), v4('169.254.3.4')],
  });
  assert.deepEqual(list.map((a) => [a.address, a.kind]), [
    ['100.101.1.2', 'tailnet'], ['100.90.1.2', 'tailnet'], ['192.168.1.20', 'lan'], ['100.72.3.4', 'lan'], ['172.20.0.1', 'virtual'], ['192.168.56.1', 'virtual'],
  ]);
});

test('off by default, and the card never carries the key', async () => {
  const task = running();
  assert.equal(phoneState(task).share, null);
  assert.equal(publicPhoneShare(task), null);
  const share = await open(task);
  assert.match(share.url, new RegExp(`^http://127\\.0\\.0\\.1:${share.port}${KEY_PATH}[\\w-]{22}$`));
  assert.deepEqual(Object.keys(publicPhoneShare(task)).sort(), ['arrived', 'service', 'until']);
  assert.doesNotMatch(JSON.stringify(task), new RegExp(share.url.split('/').pop()), 'nothing is written with the task');
});

test('without the key nothing reaches the app; with it the page opens as its own', async () => {
  const share = await open(running());
  seen.length = 0;
  assert.equal((await at(share)).status, 403);
  assert.equal((await at(share, `${KEY_PATH}wrong`)).status, 403);
  assert.equal((await at(share, '/', { headers: { cookie: `lm_phone_${share.port}=wrong` } })).status, 403);
  assert.equal(seen.length, 0);

  const first = await fetch(share.url, { redirect: 'manual' });
  assert.equal(first.status, 303);
  assert.equal(first.headers.get('location'), '/');
  assert.match(first.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Max-Age=\d+$/);

  const cookie = await scan(share);
  const page = await at(share, '/a?b=1', { headers: { cookie } });
  assert.equal(await page.text(), 'app:/a?b=1');
  assert.deepEqual(page.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.equal(seen[0].headers.host, `127.0.0.1:${appPort}`, 'a dev server that checks Host accepts it');
  assert.equal(seen[0].headers['x-forwarded-host'], `127.0.0.1:${share.port}`);
});

test('it says when another device opens the code, once; not this machine, nor a wrong key', async () => {
  const task = running();
  const share = await open(task);
  const from = (localAddress, path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: share.port, path, localAddress, agent: false }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  const code = new URL(share.url).pathname;
  const arrived = () => [phoneState(task).share.arrived, publicPhoneShare(task).arrived];
  assert.equal(await from('127.0.0.1', code), 303);
  assert.equal(await from('127.0.0.2', `${KEY_PATH}wrong`), 403);
  assert.equal(await from('127.0.0.2', '/'), 403);
  assert.deepEqual(arrived(), [false, false]);
  assert.equal(await from('127.0.0.2', code), 303);
  assert.equal(await from('127.0.0.2', code), 303);
  assert.deepEqual(arrived(), [true, true]);
  assert.equal(task.log.filter((l) => /another device opened the code/.test(l.line)).length, 1);
  assert.equal((await open(task)).arrived, false, 'a new code waits again');
});

test('the app gets its own cookies, never the board’s nor the key', async () => {
  const share = await open(running());
  const cookie = await scan(share);
  seen.length = 0;
  await at(share, '/', { headers: { cookie: `hfsmon_token=secret; mine=1; ${cookie}; lm_phone_1=x`, 'x-hfsmon-token': 'secret' } });
  assert.equal(seen[0].headers.cookie, 'mine=1');
  assert.doesNotMatch(JSON.stringify(seen[0].headers), /secret/);
});

test('bodies, the app’s redirects and its Origin check survive the relay', async () => {
  const share = await open(running());
  const cookie = await scan(share);
  seen.length = 0;
  const own = `http://127.0.0.1:${share.port}`;
  await at(share, '/save', { method: 'POST', body: 'hello', headers: { cookie, origin: own } });
  assert.deepEqual([seen[0].method, seen[0].body, seen[0].headers.origin], ['POST', 'hello', `http://127.0.0.1:${appPort}`]);
  await at(share, '/save', { method: 'POST', body: 'x', headers: { cookie, origin: 'http://evil.example' } });
  assert.equal(seen[1].headers.origin, 'http://evil.example', 'a foreign Origin is not laundered');
  assert.equal((await at(share, '/away', { headers: { cookie } })).headers.get('location'), '/there?x=1');
});

test('only that app: another Host, an absolute target or CONNECT lead nowhere', async () => {
  const share = await open(running());
  const cookie = await scan(share);
  seen.length = 0;
  const host = `Host: 127.0.0.1:${share.port}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`;
  assert.match(await raw(share.port, `GET / HTTP/1.1\r\nHost: evil.example:${share.port}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 403/);
  assert.match(await raw(share.port, `GET http://127.0.0.1:${config.port}/api/tasks HTTP/1.1\r\n${host}`), /^HTTP\/1\.1 403/);
  assert.equal(await raw(share.port, `CONNECT 127.0.0.1:${config.port} HTTP/1.1\r\n${host}`), '');
  assert.equal(seen.length, 0);
});

test('a WebSocket needs the key and this page’s Origin, and ends with the share', async () => {
  const task = running();
  const share = await open(task);
  const cookie = await scan(share);
  const dial = (headers) => new WebSocket(`ws://127.0.0.1:${share.port}/hmr`, { headers });
  for (const headers of [{}, { cookie, origin: 'http://evil.example' }]) {
    const [err] = await once(dial(headers), 'error');
    assert.match(err.message, /403/);
  }
  const ws = dial({ cookie, origin: `http://127.0.0.1:${share.port}` });
  await once(ws, 'open');
  ws.send('hi');
  assert.equal(String((await once(ws, 'message'))[0]), 'echo hi');
  const closed = once(ws, 'close');
  closePhoneShare(task);
  await closed;
  assert.equal(await refused(share.port), true);
});

test('switching it off cuts a response still going', async () => {
  const task = running();
  const share = await open(task);
  const res = await at(share, '/stream', { headers: { cookie: await scan(share) } });
  const reader = res.body.getReader();
  await reader.read();
  closePhoneShare(task);
  await assert.rejects(reader.read());
  assert.equal(phoneState(task).share, null);
});

test('it expires, also when the timer slept with the laptop', async () => {
  const task = running();
  const share = await open(task);
  const cookie = await scan(share);
  phoneHooks.now = () => realNow() + 15 * 60_000 + 1;
  await assert.rejects(at(share, '/', { headers: { cookie } }));
  assert.equal(publicPhoneShare(task), null);
  assert.ok(task.log.some((l) => /phone access to Web closed \(expired\)/.test(l.line)));
  assert.equal(await refused(share.port), true);
});

test('it ends as soon as the app stops, crashes or is another one', async () => {
  for (const change of [
    (t) => { t.stack.status = 'stopping'; },
    (t) => { t.stack = null; },
    (t) => { Object.assign(t.stack.services.web, { exited: true, exitCode: 1 }); },
    (t) => { t.stack.services = { web: service(appPort + 1) }; },
  ]) {
    const task = running();
    const share = await open(task);
    change(task);
    store.touch(task);
    assert.equal(publicPhoneShare(task), null, String(change));
    assert.equal(await refused(share.port), true);
  }
});

test('it ends when the machine leaves that network', async () => {
  const task = running();
  await open(task);
  phoneHooks.addresses = () => [];
  sweepPhoneShares();
  assert.equal(publicPhoneShare(task), null);
});

test('after a sleep, a share trusted on a private network ends if this one is not', async () => {
  const task = running();
  await open(task);
  phoneHooks.now = () => realNow() + 5 * 60_000;
  await sweepPhoneShares();
  assert.ok(publicPhoneShare(task), 'still private');
  phoneHooks.networks = async () => new Map([['test', 'public']]);
  phoneHooks.now = () => realNow() + 10 * 60_000;
  await sweepPhoneShares();
  assert.equal(publicPhoneShare(task), null);
  assert.ok(task.log.some((l) => /closed \(network_changed\)/.test(l.line)));
});

test('opening again replaces the share: the old code is dead', async () => {
  const task = running();
  const old = await open(task);
  const cookie = await scan(old);
  const next = await open(task);
  assert.notEqual(next.url, old.url);
  if (next.port !== old.port) assert.equal(await refused(old.port), true);
  assert.equal((await at(next, '/', { headers: { cookie } })).status, 403);
});

test('what is refused, each with its code and nothing left open', async () => {
  const code = async (task, over) => openPhoneShare(task, { service: 'web', address: '127.0.0.1', minutes: 15, ...over }).then(() => 'opened', (e) => e.code);
  const task = running();
  assert.equal(await code(task, { minutes: 100000 }), 'bad_minutes');
  assert.equal(await code(task, { address: '0.0.0.0' }), 'address_gone');
  assert.equal(await code(task, { service: 'nope' }), 'no_service');
  assert.equal(await code(task, { service: '__proto__' }), 'no_service');
  assert.equal(await code(running({ web: service(config.port) })), 'board_port');
  assert.equal(await code(running({ web: service(await freePort()) })), 'not_answering');
  task.stack.status = 'starting';
  assert.equal(await code(task), 'not_running');
  assert.equal(publicPhoneShare(task), null);
});

/** What the board answers to a write and to a WebSocket of a page of `origin`: null is served. */
function boardSays(origin, host = `127.0.0.1:${config.port}`) {
  const socket = { remoteAddress: '127.0.0.1' };
  const headers = { host, origin };
  let write = null;
  const req = { method: 'POST', path: '/api/x', query: {}, socket, headers, get: (h) => headers[h] };
  const res = { status: (s) => { write = s; return res; }, json: () => res };
  accessGuard(req, res, () => {});
  return [write, socketRefusal({ url: '/ws', socket, headers })];
}
const REFUSED = [403, 'origin'];
const SERVED = [null, null];

test('a page of the relay cannot write to the board, also once its share is closed', async () => {
  const task = running();
  const share = await open(task);
  const origin = `http://127.0.0.1:${share.port}`;
  assert.deepEqual(boardSays(origin), REFUSED);
  closePhoneShare(task);
  assert.deepEqual(boardSays(origin), REFUSED, 'the page is still loaded on the phone');
});

test('the whole range of app ports is refused, as after a restart; the board’s own page is not', (t) => {
  const before = config.stack;
  t.after(() => { config.stack = before; });
  config.stack = undefined;
  for (const port of [18080, 18200]) assert.deepEqual(boardSays(`http://127.0.0.1:${port}`), REFUSED, `default range, ${port}`);
  for (const port of [18079, 18201]) assert.deepEqual(boardSays(`http://127.0.0.1:${port}`), SERVED, `outside it, ${port}`);
  config.stack = { portRange: { from: 20000, to: 20001 } };
  assert.deepEqual(boardSays('http://127.0.0.1:20001'), REFUSED);
  assert.deepEqual(boardSays('http://127.0.0.1:18080'), SERVED);
  // A board that runs as a task's app, seen from its own page and from another app.
  assert.deepEqual(boardSays('http://localhost:20000', 'localhost:20000'), SERVED);
  assert.deepEqual(boardSays('http://localhost:20001', 'localhost:20000'), REFUSED);
  assert.deepEqual(boardSays('http://127.0.0.1:20000', 'localhost:20000'), REFUSED);
});

const UPGRADE = (share) => `GET /hmr HTTP/1.1\r\nHost: 127.0.0.1:${share.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
/** A client that never closes its own half. */
const stubborn = async (share) => {
  const s = net.connect({ port: share.port, host: '127.0.0.1', allowHalfOpen: true });
  s.on('error', () => {});
  await once(s, 'connect');
  return s;
};
/** Whether the other side is gone for good: writing to a half-open one goes on working. */
async function cut(s) {
  for (let i = 0; i < 40 && !s.destroyed; i += 1) {
    s.write('x');
    await new Promise((r) => { setTimeout(r, 25); });
  }
  return s.destroyed;
}

test('a refused WebSocket is closed whole, and a reset does not end the board', async () => {
  const share = await open(running());
  const s = await stubborn(share);
  let answer = '';
  s.on('data', (d) => { answer += d; });
  s.write(UPGRADE(share));
  await once(s, 'end');
  assert.match(answer, /^HTTP\/1\.1 403/);
  assert.equal(await cut(s), true);
  for (let i = 0; i < 10; i += 1) {
    const r = await stubborn(share);
    r.write(UPGRADE(share));
    r.resetAndDestroy();
  }
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal((await at(share)).status, 403, 'still serving');
});

test('without the key a connection lasts little and a device holds few; with it, neither applies', async (t) => {
  phoneHooks.keylessMs = 400;
  const share = await open(running());
  // The 400 ms pass when the test says so: what ends before that did not end for its time.
  const { setTimeout: later } = globalThis;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cookie = await scan(share);
  const ws = new WebSocket(`ws://127.0.0.1:${share.port}/hmr`, { headers: { cookie } });
  await once(ws, 'open');
  const stream = await at(share, '/stream', { headers: { cookie } });
  const reader = stream.body.getReader();
  await reader.read();

  const idle = await Promise.all(Array.from({ length: MAX_KEYLESS + 5 }, () => stubborn(share)));
  const closed = idle.map((s) => { s.resume(); return once(s, 'end'); });
  const over = () => idle.filter((s) => s.readableEnded).length;
  for (const end = Date.now() + 20_000; over() < 5 && Date.now() < end;) await new Promise((r) => { later(r, 5); });
  t.mock.timers.tick(399);
  assert.equal(await Promise.race([Promise.all(closed), new Promise((r) => { later(r, 50, 'open'); })]), 'open', 'the ones within the limit have their time');
  assert.equal(over(), 5, 'the ones over the limit go at once');
  t.mock.timers.tick(1);
  // Node ends a connection that sends no request too, but after a minute.
  assert.equal(await Promise.race([Promise.all(closed).then(() => 'closed'), new Promise((r) => { later(r, 20_000, 'open'); })]), 'closed', 'and no more');
  assert.equal((await at(share, '/', { headers: { cookie } })).status, 200, 'there is room again');

  // Both are older than the ones that have just run out of time.
  ws.send('hi');
  assert.equal(String((await once(ws, 'message'))[0]), 'echo hi');
  assert.equal(await Promise.race([reader.read().then(() => 'ended', () => 'cut'), new Promise((r) => { later(r, 50, 'going'); })]), 'going');
});

test('a network not known to be private needs a confirmation', async () => {
  const task = running();
  const code = (over) => openPhoneShare(task, { service: 'web', address: '127.0.0.1', minutes: 15, ...over }).then((s) => s.share.network, (e) => e.code);
  const network = () => phoneState(task).addresses[0].network;
  assert.equal(network(), 'checking');
  phoneHooks.networks = async () => new Map([['test', 'public']]);
  await checkNetworks();
  assert.equal(network(), 'public');
  assert.equal(await code(), 'public_network');
  assert.equal(await code({ confirmPublic: 'yes' }), 'public_network');
  assert.equal(phoneState(task).share, null);
  assert.equal(await code({ confirmPublic: true }), 'public');

  // Marked as private in Windows meanwhile: seen a few seconds later.
  phoneHooks.networks = async () => new Map([['test', 'private']]);
  phoneHooks.now = () => realNow() + 6_000;
  assert.equal(await code(), 'private');
  forgetNetworks();
  phoneHooks.networks = async () => new Map();
  assert.equal(await code(), 'public_network', 'unknown');
  assert.equal(await code({ confirmPublic: true }), 'unknown');
  phoneHooks.addresses = () => [{ ...HERE, kind: 'tailnet' }];
  phoneHooks.networks = () => assert.fail('nothing to ask');
  assert.equal(network(), null, 'Tailscale encrypts the way');
  assert.equal(await code(), null);
});

test('who accepts does not wait for Windows', async () => {
  phoneHooks.networks = () => new Promise(() => {});
  const { share } = await openPhoneShare(running(), { service: 'web', address: '127.0.0.1', minutes: 15, confirmPublic: true });
  assert.equal(share.network, 'unknown');
});

test('out of date, «public» is still shown and «private» is not; another network is read again', async () => {
  const task = running();
  const network = () => phoneState(task).addresses[0].network;
  const says = (kind) => { phoneHooks.networks = async () => new Map([['test', kind]]); };
  await checkNetworks();
  assert.equal(network(), 'private');
  phoneHooks.now = () => realNow() + 61_000;
  assert.equal(network(), 'checking');
  says('public');
  await checkNetworks();
  phoneHooks.now = () => realNow() + 200_000;
  assert.equal(network(), 'public');
  says('private');
  await checkNetworks();
  assert.equal(network(), 'private');

  phoneHooks.addresses = () => [HERE, { address: '10.0.0.9', name: 'other', kind: 'lan' }];
  assert.equal(network(), 'checking', 'seconds later, on another network');
  says('public');
  await assert.rejects(open(task), { code: 'public_network' });
});

test('what Windows says of each interface; the worst one counts', () => {
  assert.deepEqual([...parseNetworks('0|Wi-Fi 2\r\n1|Conexión|1\r\n2|Office\r\n0|Twice\r\n1|Twice\r\nnoise\r\n')],
    [['Wi-Fi 2', 'public'], ['Conexión|1', 'private'], ['Office', 'private'], ['Twice', 'public']]);
  assert.equal(parseNetworks('').size, 0);
});
