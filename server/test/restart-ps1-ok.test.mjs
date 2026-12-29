import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answers, freePort, gone, waitFor, whoami, SKIP, SWEEP, readPid, makeSandbox, cleanup,
  startOldBoard, runPiped,
} from './restart-ps1-sandbox.mjs';

describe('restart.ps1 brings the board back (sandbox)', { skip: SKIP }, () => {
  test('restarts a running board: old one gone, new one answers, pipes close, exit 0', async () => {
    const port = await freePort();
    const ctx = makeSandbox('ok', port);
    try {
      const old = await startOldBoard(ctx);
      const before = await whoami(port);
      assert.ok(before, 'the old board says who it is');
      const r = await runPiped(ctx, 'restart.ps1', ['-Port', String(port), ...SWEEP]);
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /El tablero responde en http:\/\/localhost:\d+ \(PID \d+\)/, r.output);
      const after = await whoami(port);
      assert.ok(after, 'the new board answers');
      assert.notEqual(after.boot, before.boot, 'another process answers now');
      assert.equal(readPid(ctx), after.pid, 'the pid file names the board that answers');
      assert.ok(await waitFor(() => gone(old), 5000), 'the old board is gone');
      assert.ok(await answers(port), 'the new board answers');
    } finally {
      await cleanup(ctx);
    }
  });

  test('start.ps1 exit 2 (failed web build) is passed through after the board answers; -Port is read from config.json', async () => {
    const port = await freePort();
    const ctx = makeSandbox('exit2', port, {}, 1);
    try {
      await startOldBoard(ctx);
      // No -Port: resolved from the sandbox's config.json.
      const r = await runPiped(ctx, 'restart.ps1', [...SWEEP]);
      assert.equal(r.code, 2, r.output);
      assert.ok(r.output.includes(`El tablero responde en http://localhost:${port} (PID`), r.output);
      assert.ok(await answers(port), 'the board answers');
    } finally {
      await cleanup(ctx);
    }
  });
});
