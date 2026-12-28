// «Rebase + squash»: the message, and one commit out of an unpublished branch.
// Set-up and helpers: `rewrite-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saveProjects, msg, n, projects, world } from './rewrite-world.mjs';

// --- the message ----------------------------------------------------------------

test('message: the issue reference stays and every co-author appears once, in one block at the end', () => {
  const messages = ['feat: a\n\nCloses #7\n\nCo-Authored-By: Ann <ANN@x.com>', 'fix: b\n\nCo-authored-by: ann <ann@x.com>\nCo-Authored-By: Bob <b@x.com>'];
  const m = msg.completeMessage('feat: all\n\nThe work.\n\nCo-Authored-By: Bob <b@x.com>', { messages, issue: 7, coAuthors: [{ name: 'Eve', email: 'e@x.com' }] });
  assert.equal(m, 'feat: all\n\nThe work.\n\nCloses #7\n\nCo-Authored-By: Bob <b@x.com>\nCo-Authored-By: Ann <ANN@x.com>\nCo-Authored-By: Eve <e@x.com>');
  assert.equal(msg.completeMessage(m, { messages, issue: 7 }), m, 'a second pass changes nothing');
  assert.match(msg.completeMessage('feat: x', { messages: ['feat: x #70'], issue: 7 }), /\n\nRefs #7$/, '#70 is not #7');
  assert.match(msg.combineMessages(['feat: a\n\nWhy.', 'fix: b\n\nMore.'], { issue: 7 }), /^feat: a\n\nWhy\.\n\n- fix: b\n {2}More\.\n\nRefs #7$/);
  assert.equal(msg.parseMessage('Here:\n<commit>\nfix: a\n\nbody\n</commit>'), 'fix: a\n\nbody');
  assert.equal(msg.parseMessage('no tags'), null);
});

// --- unpublished ----------------------------------------------------------------

test('unpublished, base not moved: one commit with the same files, both dates now, author the person, nothing pushed', async () => {
  const w = world();
  const before_ = w.head();
  w.git(['commit', '--amend', '--no-edit', '--date=2020-01-01T00:00:00Z']);
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old, demoAt: old, qa: { passedAt: old, ranAtHead: old } });
  const tree = w.git(['rev-parse', 'HEAD^{tree}']);
  const r = await w.run();
  assert.notEqual(old, before_);
  assert.equal(r.head, w.head());
  assert.equal(w.own(), 1);
  assert.equal(w.git(['rev-parse', 'HEAD^']), w.main());
  assert.equal(w.git(['rev-parse', 'HEAD^{tree}']), tree);
  const [author, email, a, c] = w.git(['log', '-1', '--format=%an|%ae|%at|%ct']).split('|');
  assert.deepEqual([author, email], ['Me', 'me@example.com']);
  assert.equal(a, c);
  assert.ok(Math.abs(Date.now() / 1000 - Number(a)) < 60);
  assert.match(w.git(['log', '-1', '--format=%B']), new RegExp(`Refs #${w.task.issue}`));
  assert.deepEqual(w.backups(), [old]);
  assert.equal(w.remote(), null, 'nothing reached origin');
  for (const v of [w.task.fixedAt, w.task.e2ePassedAt, w.task.demoAt, w.task.qa.passedAt, w.task.qa.ranAtHead]) assert.equal(v, r.head);
  assert.equal(w.task.state, 'pr_draft');
  assert.equal(w.git(['rev-parse', '--abbrev-ref', 'HEAD']), w.branch);
});

const rewriteLine = (w) => w.task.log.findLast((l) => /rebase \+ squash/.test(l.line)).line;

test('base not moved: the log claims the tests only when they passed on the last commit', async () => {
  const w = world();
  w.task.e2ePassedAt = w.head();
  await w.run();
  assert.match(rewriteLine(w), /the files are the same; the branch/, 'a project with no tests claims none');

  projects.at(-1).overrides = { ...projects.at(-1).overrides, e2e: { testCommand: 'npm test' } };
  saveProjects(projects);
  await w.run();
  assert.match(rewriteLine(w), /what was tested still holds/);

  const passed = w.task.e2ePassedAt;
  w.write('later.txt', 'never tested\n');
  w.git(['add', 'later.txt']);
  w.git(['commit', '-m', 'feat: later']);
  await w.run();
  const line = rewriteLine(w);
  assert.doesNotMatch(line, /still holds/);
  assert.match(line, /the tests had not passed on the last commit, so they are still needed/);
  assert.equal(w.task.e2ePassedAt, passed, 'the old pass is not moved to the new commit');
  assert.notEqual(w.task.e2ePassedAt, w.head());
});

test('a single commit is renewed too, and the edited message is the one committed, with the reference put back', async () => {
  const w = world({ commits: [`feat: only\n\nCloses #${n + 1}`] });
  const old = w.head();
  await w.run({ message: 'feat: written by me\n\n# not a comment' });
  assert.notEqual(w.head(), old);
  assert.equal(w.own(), 1);
  assert.equal(w.git(['log', '-1', '--format=%B']), `feat: written by me\n\n# not a comment\n\nCloses #${w.task.issue}`);
});

test('base moved: on top of it, tests not claimed any more, and regenerated files left as they were', async () => {
  const w = world();
  w.mainMoves('new.txt', 'from main\n');
  w.write('fixture.txt', 'regenerated\n');
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old, qa: { passedAt: old } });
  await w.run();
  assert.equal(w.own(), 1);
  assert.equal(w.git(['rev-parse', 'HEAD^']), w.main());
  assert.equal(w.read('new.txt'), 'from main\n');
  assert.equal(w.read('fixture.txt'), 'regenerated\n');
  assert.equal(w.task.fixedAt, w.head());
  assert.equal(w.task.e2ePassedAt, null);
  assert.notEqual(w.task.qa.passedAt, w.head());
});

test('a branch that merged its base before keeps the resolution of that merge', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: mine'] });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  try { w.git(['merge', 'origin/main']); } catch { /* conflict */ }
  w.write('shared.txt', 'one\nBOTH\nthree\n');
  w.git(['commit', '-am', 'Merge']);
  w.mainMoves('later.txt', 'later\n');
  await w.run();
  assert.equal(w.own(), 1);
  assert.equal(w.merges(), 0);
  assert.equal(w.read('shared.txt'), 'one\nBOTH\nthree\n');
  assert.equal(w.read('later.txt'), 'later\n');
});

test('a second rewrite keeps the first backup', async () => {
  const w = world();
  const first = w.head();
  await w.run();
  const second = w.head();
  await w.run({ message: 'feat: again' });
  assert.deepEqual(w.backups().sort(), [first, second].sort());
});
