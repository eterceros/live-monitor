// What an unasked change leaves on the branch, read from a real git repository.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { autoEvidence } from '../src/pipeline.js';
import { config } from '../src/config.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import { removeTree, tempDir } from './teardown.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

test('commits, files with their lines and the verification command are read from the worktree', async () => {
  const dir = tempDir('hfsmon-evidence-');
  const saved = config.e2e;
  try {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 't');
    writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'seed');
    const before = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(path.join(dir, 'a.js'), 'one\nthree\nfour\n');
    writeFileSync(path.join(dir, 'b.js'), 'x\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'fix: change a and add b');
    config.e2e = { ...(config.e2e ?? {}), testCommand: 'npm test' };

    const evidence = await autoEvidence({ machine: 'local', project: DEFAULT_PROJECT_ID, worktreePath: dir }, { headBefore: before });
    assert.equal(evidence.commits.length, 1);
    assert.equal(evidence.commits[0].sha, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(evidence.commits[0].subject, 'fix: change a and add b');
    assert.deepEqual(evidence.files.map((f) => [f.path, f.added, f.removed]), [['a.js', 2, 1], ['b.js', 1, 0]]);
    assert.equal(evidence.filesTotal, 2);
    assert.equal(evidence.command, 'npm test');
  } finally {
    config.e2e = saved;
    removeTree(dir);
  }
});

test('with no readable range there is no evidence, and no error', async () => {
  const dir = tempDir('hfsmon-evidence-');
  try {
    assert.equal(await autoEvidence({ machine: 'local', project: DEFAULT_PROJECT_ID, worktreePath: dir }, { headBefore: 'deadbeef' }), null);
  } finally { removeTree(dir); }
});
