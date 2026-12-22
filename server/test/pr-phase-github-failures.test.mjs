import './isolate.mjs';

// #135: what GitHub or the network can answer to the PR phase, and whether the
// next healthy attempt still ends with exactly one PR. `gh` is faked through
// `_setGhRunner`, the lookup and the push through `draftPrPhase`'s steps.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const github = await import('../src/github.js');
const pipeline = await import('../src/pipeline.js');
const { draftPrPhase } = pipeline;

const entry = (id, extra = {}) => ({
  id, name: id, repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot,
  repo: `eterceros/${id}`, assignee: config.github.assignee, reviewer: null, overrides: { e2e: null, stack: null }, ...extra,
});

const savedBackoff = pipeline.retryHooks.backoff;
before(() => {
  saveProjects([entry('hfs', { overrides: {} }), entry('net')]);
  settings.update({ autoStart: false, maxActiveTasks: settings.ceiling });
  pipeline.retryHooks.backoff = [0];
});
after(() => {
  github._setGhRunner();
  pipeline.retryHooks.backoff = savedBackoff;
});

const TITLE = 'fix: let the admission role log in';
const URL91 = 'https://github.com/eterceros/net/pull/91';
let n = 13100;
function newTask() {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'net');
  task.worktreePath = `/wt/${n}`;
  task.branch = `fix/${n}-thing`;
  return Object.assign(task, { prBody: null, triageSummary: 'login fails' });
}
const run = (task, steps) => draftPrPhase(task, { number: task.issue, title: `Issue ${task.issue}`, body: '' }, steps);
const steps = (over = {}) => ({
  pushBranch: async () => {},
  findPrForBranch: async () => null,
  prView: async () => null,
  localBranchSha: async () => 'abc1234',
  remoteBranchSha: async () => 'abc1234',
  commitSubject: async () => TITLE,
  createDraftPr: github.createDraftPr,
  ...over,
});

/** A `gh` that answers `pr create` with `answer`, counting the calls. */
function fakeGh(answer) {
  const calls = [];
  github._setGhRunner(async (_file, args) => {
    calls.push(args);
    return answer(calls.length);
  });
  return calls;
}
const created = { ok: true, stdout: `${URL91}\n`, stderr: '' };
const failed = (stderr) => ({ ok: false, code: 1, stdout: '', stderr });

/** `retries`: whether the lookup is asked again by itself. */
const FAILURES = [
  { name: '401 Bad credentials', stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)', retries: false },
  { name: 'no session', stderr: 'To get started with GitHub CLI, please run:  gh auth login', retries: false },
  { name: 'SAML', stderr: 'GraphQL: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization. (repository)', retries: false },
  { name: 'primary rate limit', stderr: 'GraphQL: API rate limit exceeded for user ID 123.', retries: false },
  { name: 'secondary rate limit', stderr: 'HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.', retries: false },
  { name: 'TLS handshake timeout', stderr: 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout', retries: true },
  { name: 'error connecting', stderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com', retries: true },
  { name: 'unexpected EOF', stderr: 'Post "https://api.github.com/graphql": unexpected EOF', retries: true },
  { name: 'rate limit, user id containing 504', stderr: 'GraphQL: API rate limit exceeded for user ID 99150412.', retries: false },
  { name: 'missing scopes', stderr: 'GraphQL: Your token has not been granted the required scopes to execute this query.', retries: false },
];

for (const f of FAILURES) {
  test(`lookup fails (${f.name}): error without park, gh text kept, the next healthy attempt opens the PR`, async (t) => {
    const task = newTask();
    const calls = fakeGh(() => created);
    let asked = 0;
    await assert.rejects(
      () => run(task, steps({
        findPrForBranch: async () => { asked += 1; throw new Error(`gh pr list --head ${task.branch} failed: ${f.stderr}`); },
      })),
      (e) => e.message.includes(f.stderr),
    );
    t.diagnostic(`lookup calls: ${asked}`);
    assert.equal(asked, f.retries ? 1 + (config.retry?.max ?? 3) : 1);
    assert.equal(task.prPark, null);
    assert.ok(!task.prNumber);
    assert.equal(calls.length, 0, 'nothing is created when the lookup cannot answer');

    await run(task, steps());
    assert.equal(task.prNumber, 91);
    assert.equal(calls.length, 1);
  });

  test(`create fails (${f.name}): asked once, parked as other with gh text, the next healthy attempt opens the PR`, async () => {
    const task = newTask();
    let calls = fakeGh(() => failed(f.stderr));
    await assert.rejects(() => run(task, steps()));
    // Creating is not idempotent: never repeated on its own, whatever the text.
    assert.equal(calls.length, 1);
    assert.equal(task.prPark.what, 'other');
    assert.ok(task.prPark.problems.at(-1).includes(f.stderr));
    assert.ok(!task.prNumber);

    calls = fakeGh(() => created);
    await run(task, steps());
    assert.equal(task.prNumber, 91);
    assert.equal(task.prPark, null);
    assert.equal(calls.length, 1);
  });
}

test('the branch name in the lookup error does not decide whether it is asked again', async () => {
  for (const [stderr, expected] of [['HTTP 422: Validation Failed', 1], ['HTTP 502: Bad Gateway', 1 + (config.retry?.max ?? 3)]]) {
    const task = newTask();
    task.branch = 'fix/1504-network';
    let asked = 0;
    await assert.rejects(() => run(task, steps({
      findPrForBranch: async () => { asked += 1; throw new Error(`gh pr list --head ${task.branch} failed: ${stderr}`); },
    })));
    assert.equal(asked, expected, stderr);
  }
});

test('the create succeeds but the answer is lost: parked, then the open PR is adopted and not created twice', async () => {
  const task = newTask();
  let onGitHub = null;
  const calls = fakeGh(() => {
    onGitHub = { number: 91, url: URL91, state: 'DRAFT' };
    return failed('Post "https://api.github.com/graphql": unexpected EOF');
  });
  const world = steps({ findPrForBranch: async () => onGitHub });
  await assert.rejects(() => run(task, world));
  assert.equal(task.prPark.what, 'other');
  assert.ok(!task.prNumber);

  await run(task, world);
  assert.equal(task.prNumber, 91);
  assert.equal(task.prUrl, URL91);
  assert.equal(task.prPark, null);
  assert.equal(calls.length, 1);
});

test('a repository without draft PRs: open it by hand, and the board adopts it without a second create', async () => {
  const task = newTask();
  const calls = fakeGh(() => failed('pull request create failed: GraphQL: Draft pull requests are not supported in this repository. (createPullRequest)'));
  await assert.rejects(() => run(task, steps()), /Open the PR by hand/);
  assert.equal(task.prPark.what, 'other');

  await run(task, steps({ findPrForBranch: async () => ({ number: 91, url: URL91, state: 'OPEN' }) }));
  assert.equal(task.prNumber, 91);
  assert.equal(task.prPark, null);
  assert.equal(calls.length, 1);
});
