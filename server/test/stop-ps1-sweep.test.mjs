import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  alive, freePort, waitFor, SKIP, LISTENER, makeSandbox, startListener, runStop, cleanup, sweepOne,
  put,
} from './stop-ps1-sandbox.mjs';

describe('stop.ps1 (sandbox, stub processes on free ports)', { skip: SKIP }, () => {
  test('the sweep leaves a listener that is not the board\'s alone and closes one that is', async () => {
    const decoy = await freePort();
    const ctx = makeSandbox('sweep', { config: { port: decoy } });
    const otherDir = path.join(ctx.dir, 'elsewhere');          // a folder outside the board's
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'listen.js'), LISTENER);
    try {
      // 1. A node process from ANOTHER folder listening inside the range: listed, not touched.
      const foreignPort = await freePort();
      const foreign = startListener(ctx, path.join(otherDir, 'listen.js'), otherDir, foreignPort);
      assert.ok(await waitFor(async () => new Promise((res) => { const s = net.connect(foreignPort, '127.0.0.1', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); }), 60_000));
      const kept = await runStop(ctx, ['-PortFrom', String(foreignPort), '-PortTo', String(foreignPort)]);
      assert.equal(kept.code, 0, kept.output);
      assert.match(kept.output, /NO se toca/);
      assert.ok(alive(foreign.pid), `the foreign process survived:\n${kept.output}`);
      // 2. One whose command line is under the board's folder: closed.
      const ownPort = await freePort();
      const own = startListener(ctx, path.join(ctx.repo, 'helper', 'listen.js'), ctx.repo, ownPort);
      assert.ok(await waitFor(async () => new Promise((res) => { const s = net.connect(ownPort, '127.0.0.1', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); }), 60_000));
      const swept = await runStop(ctx, ['-PortFrom', String(ownPort), '-PortTo', String(ownPort)]);
      assert.equal(swept.code, 0, swept.output);
      assert.match(swept.output, /cerrando/);
      assert.ok(await waitFor(() => !alive(own.pid), 5000), `the board's own listener was closed:\n${swept.output}`);
    } finally { await cleanup(ctx); }
  });
});

describe('stop.ps1 sweep: ownership is decided at folder boundaries', { skip: SKIP }, () => {
  test('a process whose path cannot be told (relative) is listed, not closed', async () => {
    const ctx = makeSandbox('b-rel', { config: { port: await freePort() }, repoName: 'sbx' });
    try {
      put(path.join(ctx.repo, 'rel'));
      assert.equal(await sweepOne(ctx, 'listen.js', path.join(ctx.repo, 'rel')), false, 'started as «node listen.js» from inside the root: unknowable, left alone');
    } finally { await cleanup(ctx); }
  });
});
