// A retry after a failed verification that commits nothing: the reason says the
// verification failed, not that the branch is the same as its base.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/store.js';
import { config } from '../src/config.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import * as pipeline from '../src/pipeline.js';

let n = 9700;
function taskOf() {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, DEFAULT_PROJECT_ID);
  return Object.assign(task, { branch: `fix/${n}`, worktreePath: '/nonexistent/hfsmon-test/wt' });
}
const readIssue = async (number) => ({ number, title: 'x', body: 'y', labels: [] });
const machine = {
  name: 'local',
  path: { join: (...p) => p.join('/') },
  shell: async () => ({ ok: false, code: 1, stdout: 'line one\nexpected 1, got 2', stderr: '' }),
};

for (const [label, answer, how] of [
  ['ended well', { ok: true }, /it ended without a new commit/],
  ['ended with an error', { ok: false, error: 'boom' }, /the session ended with an error \(boom\)/],
]) {
  test(`a retry that ${label} and committed nothing says verification failed`, async () => {
    const saved = { e2e: config.e2e, run: pipeline.fixHooks.runClaude };
    config.e2e = { testCommand: 'npm run verify' };
    pipeline.fixHooks.runClaude = async () => ({ resultText: '', sessionId: 's', toolCounts: {}, ...answer });
    try {
      await assert.rejects(() => pipeline.PIPELINE_STEPS.testPhase(taskOf(), { machine, readIssue }), (e) => {
        assert.match(e.message.split('\n')[0], /^Verification failed \(`npm run verify`\) and the retry changed nothing/);
        assert.match(e.message, how);
        assert.match(e.message, /expected 1, got 2/);
        assert.doesNotMatch(e.message, /same as origin/);
        return true;
      });
    } finally {
      config.e2e = saved.e2e;
      pipeline.fixHooks.runClaude = saved.run;
    }
  });
}
