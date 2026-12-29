import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, freePort, waitFor, SKIP, SWEEP, makeSandbox, cleanup, startOldBoard, runPiped, workerState, running,
} from './restart-ps1-sandbox.mjs';

describe('restart.ps1 while something else runs (sandbox)', { skip: SKIP }, () => {
  test('a live upgrade lock makes restart exit non-zero at once, with the lock message', async () => {
    const port = await freePort();
    const ctx = makeSandbox('lock', port);
    try {
      // A board holds the port: without the exit-code propagation restart would
      // wait the whole port timeout and blame the port.
      const old = await startOldBoard(ctx);
      // The test process itself is the (live) lock holder.
      fs.writeFileSync(path.join(ctx.repo, '.hfs-monitor.upgrading'),
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      const r = await runPiped(ctx, 'restart.ps1', ['-Port', String(port), '-TimeoutSeconds', '180', ...SWEEP]);
      assert.notEqual(r.code, 0, r.output);
      assert.match(r.output, /se esta actualizando/, r.output);
      // flaky-ok: measured against restart.ps1's own 180 s port wait, set above
      assert.ok(r.ms < 180_000, `exited at once, not after the 180 s port wait (${r.ms} ms)`);
      assert.doesNotMatch(r.output, /sigue ocupado/, 'the port is not blamed');
      assert.ok(running(old) && await answers(port), 'the board was left alone');
    } finally {
      await cleanup(ctx);
    }
  });

  test('a second restart while one runs is refused and leaves the first one intact', async () => {
    const port = await freePort();
    const ctx = makeSandbox('overlap', port, { listenGate: 'listen.gate' });
    const gate = path.join(ctx.repo, 'listen.gate');
    try {
      fs.writeFileSync(gate, '');
      await startOldBoard(ctx);
      // The new board stays silent until the second restart has been refused, so
      // the first one cannot finish before it, however slow PowerShell is.
      fs.rmSync(gate);
      const log = path.join(ctx.repo, 'hfs-monitor.restart.log');
      const first = runPiped(ctx, 'restart.ps1', ['-Port', String(port), '-StartTimeoutSeconds', '180',
        // Below runPiped's limit: a worker that disappears is reported by the script itself.
        '-FollowSeconds', '240', ...SWEEP]);
      first.catch(() => {}); // awaited below; a failure before that must not be masked
      assert.ok(await waitFor(() => fs.existsSync(log) && /Reiniciando/.test(fs.readFileSync(log, 'utf8')), 60_000), 'the first worker started');
      const second = await runPiped(ctx, 'restart.ps1', ['-Port', String(port), ...SWEEP]);
      assert.equal(second.code, 1, second.output);
      assert.match(second.output, /Ya hay un reinicio en curso; este se descarta\./, second.output);
      assert.ok(!fs.existsSync(path.join(ctx.repo, '.hfs-monitor.restart.result')), 'the first restart was still running');
      fs.writeFileSync(gate, '');
      const r = await first;
      assert.equal(r.code, 0, `${r.output}\n${workerState(ctx)}`);
      assert.match(r.output, /El tablero responde/, r.output);
      const text = fs.readFileSync(log, 'utf8');
      assert.match(text, /Reiniciando/);
      assert.match(text, /El tablero responde/);
      assert.ok(await answers(port), 'the board answers');
    } finally {
      await cleanup(ctx);
    }
  });
});
