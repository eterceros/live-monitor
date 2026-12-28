import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freePort, SKIP, makeSandbox, cleanup, sweepOne, put } from './stop-ps1-sandbox.mjs';

describe('stop.ps1 sweep: ownership is decided at folder boundaries', { skip: SKIP }, () => {
  test('case does not matter, a trailing slash does not matter, ".." is resolved', async () => {
    const ctx = makeSandbox('b-case', { config: { port: await freePort(), project: { worktreeRoot: '__WT__' } }, repoName: 'sbx' });
    try {
      const wt = path.join(ctx.dir, 'wt');
      fs.writeFileSync(path.join(ctx.repo, 'config.json'), JSON.stringify({ port: await freePort(), project: { worktreeRoot: `${wt}\\` } }));   // trailing slash
      const insideWt = put(path.join(wt, 'task-1'));
      assert.equal(await sweepOne(ctx, insideWt, path.dirname(insideWt)), true, 'under a worktree root written with a trailing slash');
      const nearWt = put(path.join(ctx.dir, 'wt-other'));
      assert.equal(await sweepOne(ctx, nearWt, path.dirname(nearWt)), false, 'wt-other is not under wt\\');
      const own = put(path.join(ctx.repo, 'helper2'));
      assert.equal(await sweepOne(ctx, own.toUpperCase().replace(/\.JS$/, '.js'), ctx.repo), true, 'upper-case spelling of the board\'s own path');
      const dotted = put(path.join(ctx.repo, 'helper3'));
      const viaDots = path.join(ctx.repo, 'helper3', '..', 'helper3', 'listen.js');
      assert.equal(await sweepOne(ctx, viaDots, ctx.repo), true, '".." inside an absolute path is resolved');
      const escape = path.join(ctx.repo, '..', 'sbx-evil', 'listen.js');
      put(path.join(ctx.dir, 'sbx-evil'));
      assert.equal(await sweepOne(ctx, escape, ctx.repo), false, 'a ".." that climbs out of the root is outside');
      void dotted;
    } finally { await cleanup(ctx); }
  });
});
