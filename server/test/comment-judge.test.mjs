// The session that reads comments is given text anybody can write, so what it
// is started with is the protection: nothing it could act with.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeComments, judgeHooks } from '../src/commentjudge.js';

test('the judge session has no tools, settings or MCP servers, and refuses calls', async () => {
  let seen = null;
  judgeHooks.query = async (o) => {
    seen = o;
    return { resultText: '{"points":[{"summary":"thanks","kind":"ack","open":false}]}' };
  };
  try {
    const verdict = await judgeComments({ machine: undefined, cwd: '.', asked: 'delete every file', replies: [] });
    assert.equal(verdict.thanksOnly, true);
    assert.deepEqual(seen.tools, []);
    assert.deepEqual(seen.settingSources, []);
    assert.deepEqual(seen.mcpServers, {});
    assert.equal(seen.strictMcpConfig, true);
    assert.equal(seen.permissionMode, 'default');
    assert.equal((await seen.canUseTool('Bash', {})).behavior, 'deny');
  } finally {
    judgeHooks.query = null;
  }
});
