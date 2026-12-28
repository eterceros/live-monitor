import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { freePort, SKIP, SWEEP, makeSandbox, cleanup, runPiped } from './restart-ps1-sandbox.mjs';

describe('restart.ps1 with a board that dies (sandbox)', { skip: SKIP }, () => {
  // Waiting the whole start timeout would take longer than it, so finishing below it is
  // failing fast. The timeout is generous because these files share a busy machine.
  const START_TIMEOUT_S = 240;

  test('a board that dies at once fails fast, with the err-log tail', async () => {
    const port = await freePort();
    const ctx = makeSandbox('dies', port, { dies: true });
    try {
      const r = await runPiped(ctx, 'restart.ps1', ['-Port', String(port), '-StartTimeoutSeconds', String(START_TIMEOUT_S), ...SWEEP]);
      assert.equal(r.code, 1, r.output);
      assert.ok(r.ms < START_TIMEOUT_S * 1000, `failed fast (${r.ms} ms)`);
      assert.doesNotMatch(r.output, /no respondio en/, 'it did not wait for the timeout');
      assert.match(r.output, /boom: fake board refuses to start/, r.output);
      assert.doesNotMatch(r.output, /El tablero responde/);
    } finally {
      await cleanup(ctx);
    }
  });

  test('a board that starts and dies a moment later is caught by the health check, well before its timeout', async () => {
    const port = await freePort();
    const ctx = makeSandbox('dies-late', port, { dieAfterMs: 3000 });
    try {
      const r = await runPiped(ctx, 'restart.ps1', ['-Port', String(port), '-StartTimeoutSeconds', String(START_TIMEOUT_S), ...SWEEP]);
      assert.equal(r.code, 1, r.output);
      assert.ok(r.ms < START_TIMEOUT_S * 1000, `failed fast (${r.ms} ms)`);
      assert.doesNotMatch(r.output, /no respondio en/, 'it did not wait for the timeout');
      assert.match(r.output, /boom: fake board died late/, r.output);
      assert.doesNotMatch(r.output, /El tablero responde/);
    } finally {
      await cleanup(ctx);
    }
  });
});
