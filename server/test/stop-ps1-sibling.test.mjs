import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { freePort, SKIP, makeSandbox, cleanup, sweepOne, put } from './stop-ps1-sandbox.mjs';

describe('stop.ps1 sweep: ownership is decided at folder boundaries', { skip: SKIP }, () => {
  test('a sibling folder that starts with the root\'s name is not inside it (sbx-evil vs sbx; live-monitor-wt vs live-monitor)', async () => {
    for (const [rootName, sibling] of [['sbx', 'sbx-evil'], ['live-monitor', 'live-monitor-wt'], ['live-monitor', 'live-monitor-otro']]) {
      const ctx = makeSandbox(`b-${sibling}`, { config: { port: await freePort() }, repoName: rootName });
      try {
        const outside = put(path.join(ctx.dir, sibling, 'x'));
        assert.equal(await sweepOne(ctx, outside, path.dirname(outside)), false, `${sibling}\\x survives with root ${rootName}`);
        const inside = put(path.join(ctx.repo, 'sub'));
        assert.equal(await sweepOne(ctx, inside, path.dirname(inside)), true, `${rootName}\\sub is closed`);
      } finally { await cleanup(ctx); }
    }
  });
});
