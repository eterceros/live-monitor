import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  alive, answers, freePort, waitFor, SKIP, SWEEP, readPid, makeSandbox, cleanup, startOldBoard,
  runPiped,
} from './restart-ps1-sandbox.mjs';

describe('restart.ps1 brings the board back (sandbox)', { skip: SKIP }, () => {
  test('restarts a running board: old pid gone, new one answers, pipes close, exit 0', async () => {
    const port = await freePort();
    const ctx = makeSandbox('ok', port);
    try {
      const old = await startOldBoard(ctx);
      const oldPid = old.pid;
      const r = await runPiped(ctx, 'restart.ps1', ['-Port', String(port), ...SWEEP]);
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /El tablero responde en http:\/\/localhost:\d+ \(PID \d+\)/, r.output);
      const newPid = readPid(ctx);
      assert.ok(newPid > 0 && newPid !== oldPid, 'a new pid is in the pid file');
      assert.ok(alive(newPid), 'the new board is alive');
      assert.ok(await waitFor(async () => !alive(oldPid), 5000), 'the old board is gone');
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
