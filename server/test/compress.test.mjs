import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { staticAssets, sendJson, wsDeflate } from '../src/compress.js';
import { tempDir } from './teardown.mjs';

const require = createRequire(new URL('../src/index.js', import.meta.url));
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const JS = 'export const hello = "hola ñ";\n'.repeat(400);
const HTML = '<!doctype html><title>board</title>\n'.repeat(50);
const BIG = { tasks: Array.from({ length: 200 }, (_, i) => ({ issue: i, title: 'tarea ñ' })) };

async function board(t) {
  const base = tempDir('compress-');
  const dist = path.join(base, 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(base, 'secret.json'), '{"token":"x"}');
  fs.writeFileSync(path.join(dist, '.hidden.json'), '{"a":1}');
  fs.writeFileSync(path.join(dist, 'index.html'), HTML);
  fs.writeFileSync(path.join(dist, 'assets', 'index-abc.js'), JS);
  fs.writeFileSync(path.join(dist, 'assets', 'empty.js'), '');
  fs.writeFileSync(path.join(dist, 'assets', 'font.woff2'), 'wOF2');
  const app = express();
  app.get('/api/big', (req, res) => sendJson(req, res, BIG));
  app.get('/api/small', (req, res) => sendJson(req, res, { ok: true }));
  app.use(staticAssets(dist));
  app.use((req, res) => res.status(404).send('next'));
  const server = http.createServer(app);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(base, { recursive: true, force: true }); });
  // Raw http: fetch would decode the body and tidy the path up.
  const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: server.address().port, path: url, headers, method }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject).end();
  });
  return { dist, get, server };
}

const BROWSER = { 'accept-encoding': 'gzip, deflate, br, zstd' };

/** The clock a minute on: what the build wrote is finished by then (ctime cannot be set back). */
const aMinuteLater = (t) => t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });

test('only the page itself says that no other origin may frame it, also when it is not sent again', async (t) => {
  const { get } = await board(t);
  for (const url of ['/', '/index.html', '/?token=x']) {
    const r = await get(url, BROWSER);
    assert.equal(r.headers['content-security-policy'], "frame-ancestors 'self'", url);
    const again = await get(url, { ...BROWSER, 'if-none-match': r.headers.etag });
    assert.deepEqual([again.status, again.headers['content-security-policy']], [304, "frame-ancestors 'self'"]);
  }
  assert.equal((await get('/assets/index-abc.js', BROWSER)).headers['content-security-policy'], undefined);
});

test('an asset travels as brotli to a browser, immutable, with its type', async (t) => {
  const { get } = await board(t);
  aMinuteLater(t);
  const r = await get('/assets/index-abc.js', BROWSER);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-encoding'], 'br');
  assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.match(r.headers['cache-control'], /max-age=31536000, immutable/);
  assert.match(r.headers.vary, /Accept-Encoding/i);
  assert.equal(Number(r.headers['content-length']), r.body.length);
  assert.ok(r.body.length < JS.length / 10);
  assert.equal(zlib.brotliDecompressSync(r.body).toString(), JS);
});

test('Accept-Encoding decides, q=0 included', async (t) => {
  const { get } = await board(t);
  const url = '/assets/index-abc.js';
  const gz = await get(url, { 'accept-encoding': 'br;q=0, gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(gz.body).toString(), JS);
  for (const headers of [{}, { 'accept-encoding': 'br;q=0, gzip;q=0' }, { 'accept-encoding': 'identity' }, { 'accept-encoding': '*;q=0' }]) {
    const r = await get(url, headers);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.match(r.headers.vary, /Accept-Encoding/i);
    assert.equal(r.body.toString(), JS);
  }
});

test('the page is revalidated and answers 304 per encoding', async (t) => {
  const { get } = await board(t);
  for (const url of ['/', '/index.html', '/?token=abc']) {
    const r = await get(url, BROWSER);
    assert.equal(r.headers['cache-control'], 'no-cache');
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(zlib.brotliDecompressSync(r.body).toString(), HTML);
    const again = await get(url, { ...BROWSER, 'if-none-match': r.headers.etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, r.headers.etag);
    const other = await get(url, { 'accept-encoding': 'gzip', 'if-none-match': r.headers.etag });
    assert.equal(other.status, 200);
  }
});

test('HEAD gives the headers and no body; other methods pass', async (t) => {
  const { get } = await board(t);
  const r = await get('/', BROWSER, 'HEAD');
  assert.equal(r.status, 200);
  assert.ok(Number(r.headers['content-length']) > 0);
  assert.equal(r.body.length, 0);
  assert.equal((await get('/', BROWSER, 'POST')).status, 404);
});

test('a rebuild under a running server is served', async (t) => {
  const { get, dist } = await board(t);
  const before = await get('/', BROWSER);
  const file = path.join(dist, 'index.html');
  fs.writeFileSync(file, HTML.replaceAll('board', 'BOARD'));   // same size: only the mtime tells
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  const after = await get('/', { ...BROWSER, 'if-none-match': before.headers.etag });
  assert.equal(after.status, 200);
  assert.match(zlib.brotliDecompressSync(after.body).toString(), /BOARD/);
});

test('simultaneous first requests all get the whole file', async (t) => {
  const { get } = await board(t);
  const all = await Promise.all(Array.from({ length: 10 }, () => get('/assets/index-abc.js', BROWSER)));
  for (const r of all) assert.equal(zlib.brotliDecompressSync(r.body).toString(), JS);
});

test('only a finished, non-empty asset is kept for a year', async (t) => {
  const { get, dist } = await board(t);
  const url = '/assets/index-abc.js';
  const cc = async (u) => (await get(u, BROWSER)).headers['cache-control'];
  // A build paused halfway looks exactly like this: whole, quiet, but recent.
  const fresh = await get(url, BROWSER);
  assert.equal(fresh.headers['cache-control'], 'no-cache');
  assert.equal(await cc('/assets/font.woff2'), 'no-cache');
  // A copy that already restored the old mtime is still recent.
  fs.utimesSync(path.join(dist, 'assets', 'index-abc.js'), new Date(0), new Date(0));
  assert.equal(await cc(url), 'no-cache');
  aMinuteLater(t);
  assert.match(await cc(url), /immutable/);
  assert.match(await cc('/assets/font.woff2'), /immutable/);
  const empty = await get('/assets/empty.js', BROWSER);
  assert.equal(empty.status, 200);
  assert.equal(empty.headers['cache-control'], 'no-cache');
  assert.equal(empty.headers['content-length'], '0');
  assert.equal(empty.headers['content-encoding'], undefined);
});

test('a 304 tells the browser that the file is now good for a year', async (t) => {
  const { get } = await board(t);
  const first = await get('/assets/index-abc.js', BROWSER);
  aMinuteLater(t);
  const again = await get('/assets/index-abc.js', { ...BROWSER, 'if-none-match': first.headers.etag });
  assert.equal(again.status, 304);
  assert.match(again.headers['cache-control'], /immutable/);
});

test('a file that changes while it is read is sent as read, with its true length, and not kept', async (t) => {
  const { get, dist } = await board(t);
  aMinuteLater(t);
  const file = path.join(dist, 'assets', 'growing.js');
  for (const before of ['', JS]) {
    fs.writeFileSync(file, before);
    // The build writes between the first look at the file and the reading.
    const readFile = t.mock.method(fs.promises, 'readFile', async (...args) => {
      readFile.mock.restore();
      fs.appendFileSync(file, JS);
      return fs.promises.readFile(...args);
    });
    const r = await get('/assets/growing.js', BROWSER);
    assert.equal(r.status, 200);
    assert.equal(r.headers['cache-control'], 'no-cache');
    assert.equal(r.headers.etag, undefined);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(Number(r.headers['content-length']), r.body.length);
    assert.equal(r.body.toString(), before + JS);
    const after = await get('/assets/growing.js', BROWSER);
    assert.equal(zlib.brotliDecompressSync(after.body).toString(), before + JS);
  }
});

test('a font goes out as it is, with its type', async (t) => {
  const { get } = await board(t);
  const r = await get('/assets/font.woff2', BROWSER);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'font/woff2');
  assert.equal(r.headers['content-encoding'], undefined);
  assert.equal(r.body.toString(), 'wOF2');
});

test('anything else goes to next(), and nothing outside the build is reachable', async (t) => {
  const { get } = await board(t);
  for (const url of [
    '/assets/missing.js', '/assets', '/assets/', '/.hidden.json',
    '/../secret.json', '/%2e%2e/secret.json', '/..%2fsecret.json', '/..%5csecret.json', '/assets/..%5c..%5csecret.json',
    '//secret.json', '/C:/secret.json', '/index.html%00.js', '/%zz.js',
  ]) {
    const r = await get(url, BROWSER);
    assert.equal(r.status, 404, url);
    assert.equal(r.body.toString(), 'next', url);
    assert.equal(r.headers['cache-control'], undefined, url);
  }
});

test('sendJson gzips a large answer and never lets it be stored', async (t) => {
  const { get } = await board(t);
  const gz = await get('/api/big', BROWSER);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gz.body)), BIG);
  const plain = await get('/api/big', { 'accept-encoding': 'gzip;q=0' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(plain.body), BIG);
  const small = await get('/api/small', BROWSER);
  assert.equal(small.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(small.body), { ok: true });
  for (const r of [gz, plain, small]) {
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(r.headers.vary, /Accept-Encoding/i);
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
  }
});

test('ws accepts wsDeflate and a large message crosses compressed, in order', async (t) => {
  const { server } = await board(t);
  const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: wsDeflate });
  t.after(() => wss.close());
  const big = JSON.stringify(BIG).repeat(5);
  wss.on('connection', (s) => { s.send(big); s.send('small'); });
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  t.after(() => client.terminate());
  const got = [];
  await new Promise((resolve, reject) => {
    client.on('error', reject);
    client.on('message', (d) => { got.push(d.toString()); if (got.length === 2) resolve(); });
  });
  assert.match(client.extensions, /permessage-deflate/);
  assert.deepEqual(got, [big, 'small']);
  assert.ok(client._socket.bytesRead < big.length / 5);
});
