// Path traversal against compress.js: raw request targets, alone, in front of express.static, and with Windows paths.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createRequire } from 'node:module';
import { staticAssets } from '../src/compress.js';
import { tempDir } from './teardown.mjs';

const express = createRequire(new URL('../src/index.js', import.meta.url))('express');
const DOTS = ['..', '%2e%2e', '.%2e', '%2E.', '%252e%252e', '%25252e%25252e', '%c0%ae%c0%ae', '%uff0e%uff0e', '..%00', '..;', '...', '..%20', '..%c2%a0'];
const SEPS = ['/', '%2f', '%2F', '\\', '%5c', '%5C', '%255c', '%252f', '%c0%af', '%c1%9c', '//', '/./', '%5c%2f', '%2f%5c'];
const PRE = ['/', '/assets/', '//', '/assets%5c', '/%5c', '/%2f', '/C:/', '/C%3a/', '/C%3A%5c', '/c%253a%255c', '/%5c%5c%3f%5cC%3a%5c', '/%5c%5clocalhost%5cC$%5c', '/.%5c', '/assets/%2e/', 'http://evil/', '/file%3a//'];
const FILES = ['secret.json', '.hidden.json', 'secret.json%3a%3a$DATA', 'secret.json%00.js', 'secret.json%23.js', 'secret.json%3f.js', 'secret.json%2f', 'secret.json%5c', 'secret.json.', 'secret.json%20', 'secret%2ejson', '%73ecret.json', 'SECRET.JSON'];
const targets = [...new Set(PRE.flatMap((p) => [0, 1, 2, 3].flatMap((n) => DOTS.flatMap((d) => SEPS.flatMap((s) => FILES.map((f) => p + (d + s).repeat(n) + f))))))];

/** Pipelined raw GETs over one socket: no client tidies the path up. */
const raw = (port, urls) => new Promise((resolve, reject) => {
  const out = []; const s = net.connect(port, '127.0.0.1');
  s.on('data', (b) => out.push(b)); s.on('error', reject); s.on('close', () => resolve(Buffer.concat(out).toString('latin1')));
  s.write(Buffer.from(urls.map((u, i) => `GET ${u} HTTP/1.1\r\nHost: x\r\nAccept-Encoding: identity\r\nConnection: ${i === urls.length - 1 ? 'close' : 'keep-alive'}\r\n\r\n`).join('')));
});

for (const withStatic of [false, true]) {
  test(`no target reaches outside the build${withStatic ? ', with express.static behind' : ''}`, async (t) => {
    const base = tempDir('trav-'); const dist = path.join(base, 'dist');
    fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
    for (const d of [base, dist]) fs.writeFileSync(path.join(d, d === base ? 'secret.json' : '.hidden.json'), '"LEAKED"');
    fs.writeFileSync(path.join(dist, 'index.html'), 'fine');
    const app = express(); app.use(staticAssets(dist)); if (withStatic) app.use(express.static(dist));
    app.use((req, res) => res.status(404).send('next')); app.use((e, req, res, _n) => res.status(e.status ?? 500).send('err'));
    const server = http.createServer(app); await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(base, { recursive: true, force: true }); });
    const good = await raw(server.address().port, ['/index.html']); assert.match(good, /fine/);
    let answered = 0;
    for (let i = 0; i < targets.length; i += 100) {
      const part = targets.slice(i, i + 100); const text = await raw(server.address().port, part);
      answered += (text.match(/HTTP\/1\.1 \d{3} /g) ?? []).length;
      if (text.includes('LEAKED')) for (const u of part) assert.ok(!(await raw(server.address().port, [u])).includes('LEAKED'), u);
      assert.ok(!/HTTP\/1\.1 500/.test(text), `500 near ${part[0]}`);
    }
    t.diagnostic(`${targets.length} targets, ${answered} answers`);
    assert.equal(answered, targets.length);
  });
}

test('with Windows path rules, every file touched stays under the build', async () => {
  const src = fs.readFileSync(new URL('../src/compress.js', import.meta.url), 'utf8')
    .replace("import fs from 'node:fs/promises';", 'const fs = { stat: async (f) => { globalThis.__touched.push(f); throw new Error("x"); } };')
    .replace("import path from 'node:path';", "import { win32 as path } from 'node:path';");
  assert.ok(src.includes('win32') && src.includes('__touched'));
  globalThis.__touched = [];
  const mod = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  const mw = mod.staticAssets('C:\\board\\dist');
  const req = { method: 'GET', acceptsEncodings: () => false };
  for (const u of targets) await mw({ ...req, path: u.replace(/^http:\/\/evil/, '') }, {}, () => {});
  await mw({ ...req, path: '/assets/a.js' }, {}, () => {});
  assert.ok(globalThis.__touched.includes('C:\\board\\dist\\assets\\a.js'));
  for (const f of globalThis.__touched) { assert.ok(f.startsWith('C:\\board\\dist\\'), f); assert.ok(!/(^|\\)\.\.?(\\|$)|:.*:/.test(f), f); }
});
