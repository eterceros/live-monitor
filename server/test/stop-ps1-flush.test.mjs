import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO, alive, freePort, waitFor, SKIP, makeSandbox, startBoard, requests, runStop, cleanup,
  NO_SWEEP,
} from './stop-ps1-sandbox.mjs';

describe('stop.ps1 (sandbox, stub processes on free ports)', { skip: SKIP }, () => {
  test('-BoardPort is the port the flush request goes to, whatever config.json says', async () => {
    const decoy = await freePort();
    const port = await freePort();
    assert.notEqual(port, 7420);
    assert.notEqual(decoy, 7420);
    const ctx = makeSandbox('boardport', { config: { port: decoy } });
    try {
      const board = await startBoard(ctx, port, 200);
      const r = await runStop(ctx, ['-BoardPort', String(port), ...NO_SWEEP]);
      assert.equal(r.code, 0, r.output);
      assert.deepEqual(requests(ctx), ['POST /api/flush'], `the request reached the port that was passed:\n${r.output}`);
      assert.match(r.output, /guardo sus datos/);
      assert.ok(await waitFor(() => !alive(board.pid), 5000), 'and then the board was closed');
    } finally { await cleanup(ctx); }
  });

  test('without -BoardPort the port is config.json\'s, overridden by config.local.json', async () => {
    const decoy = await freePort();
    const port = await freePort();
    const ctx = makeSandbox('localcfg', { config: { port: decoy }, local: { port } });
    try {
      const board = await startBoard(ctx, port, 200);
      const r = await runStop(ctx, NO_SWEEP);
      assert.equal(r.code, 0, r.output);
      assert.deepEqual(requests(ctx), ['POST /api/flush']);
      assert.ok(await waitFor(() => !alive(board.pid), 5000));
    } finally { await cleanup(ctx); }
  });

  test('a board that answers 500 (could not save) is left running, loudly; -IgnoreSaveFailure closes it anyway', async () => {
    const decoy = await freePort();
    const port = await freePort();
    const ctx = makeSandbox('refused', { config: { port: decoy } });
    try {
      const board = await startBoard(ctx, port, 500);
      const r = await runStop(ctx, ['-BoardPort', String(port), ...NO_SWEEP]);
      assert.equal(r.code, 3, r.output);
      assert.match(r.output, /NO PUDO GUARDAR/);
      assert.match(r.output, /disk full/);
      assert.deepEqual(requests(ctx), ['POST /api/flush', 'POST /api/flush'], 'it tried twice');
      assert.ok(alive(board.pid), 'the board is still running');
      assert.ok(fs.existsSync(path.join(ctx.repo, '.hfs-monitor.pid')), 'and its pid file is kept');
      const forced = await runStop(ctx, ['-BoardPort', String(port), '-IgnoreSaveFailure', ...NO_SWEEP]);
      assert.equal(forced.code, 0, forced.output);
      assert.ok(await waitFor(() => !alive(board.pid), 5000), 'closed when told to ignore the failure');
    } finally { await cleanup(ctx); }
  });
});

describe('upgrade.ps1 (content)', () => {
  const src = fs.readFileSync(path.join(REPO, 'upgrade.ps1'), 'utf8');
  test('asks the board to save before it forces it to stop, and does not force a board that answered 500', () => {
    const ask = src.indexOf('Request-BoardFlush)');
    const force = src.indexOf('Stop-Process -Id $BoardPid -Force');
    assert.ok(ask > 0 && force > ask, 'the flush request comes before the forced stop');
    assert.match(src, /-eq 'refused'\) \{[\s\S]{0,400}NOT stopping the board/);
    assert.match(src, /127\.0\.0\.1:\$Port\/api\/flush/, 'it uses the script\'s own resolved port');
    assert.doesNotMatch(src, /[^\x00-\x7f]/, 'ASCII only');
  });
});
