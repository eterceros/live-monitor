import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchRetry } from '../src/gitfetch.js';

test('a fetch that lost the race for the ref is tried once more; other failures are not', async () => {
  for (const [stderr, times] of [["error: cannot lock ref 'refs/remotes/origin/main'", 2], ['fatal: could not resolve host', 1]]) {
    let n = 0;
    await fetchRetry(async () => { n += 1; return { ok: false, stderr }; }, 0);
    assert.equal(n, times, stderr);
  }
});
