import './isolate.mjs';

// #135: what else could stop the PR phase. A lookup that fails once, a refusal
// of gh that trying again cannot fix, an odd `gh pr create` output, a PR that
// already exists, and what «Publish PR» accepts from the card.
//
// `draftPrPhase` runs with faked steps, or with the real `createDraftPr` and
// `gh` faked through `_setGhRunner`; a resumed run through `pipelineHooks.run`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const { publishProblems } = await import('../src/language.js');
const github = await import('../src/github.js');
const pipeline = await import('../src/pipeline.js');
const { draftPrPhase, publishPr, prDraft, ghCreateCause } = pipeline;

const entry = (id, extra = {}) => ({
  id, name: id, repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot,
  repo: `eterceros/${id}`, assignee: config.github.assignee, reviewer: null, overrides: { e2e: null, stack: null }, ...extra,
});

const runs = [];
const savedRun = pipeline.pipelineHooks.run;
const savedHooks = { ...pipeline.retryHooks };
before(() => {
  saveProjects([entry('hfs', { overrides: {} }), entry('rob-en', { baseBranch: 'develop' }), entry('rob-es', { language: 'es' })]);
  settings.update({ autoStart: false, maxActiveTasks: settings.ceiling });
  pipeline.pipelineHooks.run = async (task, resumeFrom) => { runs.push({ task, resumeFrom }); };
  Object.assign(pipeline.retryHooks, { backoff: [0], pushedRef: 0 });
});
after(() => {
  github._setGhRunner();
  pipeline.pipelineHooks.run = savedRun;
  Object.assign(pipeline.retryHooks, savedHooks);
});

const TITLE = 'fix: let the admission role log in';
let n = 13900;
function taskOf(project, fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, project);
  task.worktreePath = `/wt/${n}`;
  task.branch = `fix/${n}-thing`;
  return Object.assign(task, { prBody: null, triageSummary: 'login fails' }, fields);
}
const parkedTask = (project = 'rob-en', fields = {}) => taskOf(project, {
  state: 'error', phase: 'pr',
  prPark: { proposal: TITLE, problems: ['refused'], at: new Date().toISOString(), what: 'body' },
  ...fields,
});
const issueOf = (task) => ({ number: task.issue, title: `Issue ${task.issue}`, body: '' });
const steps = (over = {}) => ({
  pushBranch: async () => {},
  findPrForBranch: async () => null,
  prView: async () => null,
  localBranchSha: async () => 'abc1234',
  remoteBranchSha: async () => 'abc1234',
  originPushUrl: async () => 'https://github.com/someone/fork.git',
  commitSubject: async () => TITLE,
  createDraftPr: async () => ({ number: 91, url: 'https://github.com/eterceros/rob-en/pull/91' }),
  ...over,
});
const logged = (task, pattern) => task.log.some((l) => pattern.test(l.line));
const settle = () => new Promise((r) => { setImmediate(r); });

// ---------------------------------------------------------------------------
// The lookup of an open PR

test('a lookup of the open PR that fails once with a 502 is asked again, and the PR opens', async () => {
  const task = taskOf('rob-en');
  let asked = 0;
  await draftPrPhase(task, issueOf(task), steps({
    findPrForBranch: async () => {
      asked += 1;
      if (asked === 1) throw new Error('gh pr list --head failed: HTTP 502');
      return null;
    },
  }));
  assert.equal(asked, 2);
  assert.equal(task.prNumber, 91);
  assert.equal(task.prPark, null);
  assert.ok(logged(task, /the lookup of an open PR on the branch failed/));
});

test('adopting an existing PR says that what you wrote on the card was not applied', async () => {
  const findPrForBranch = async () => ({ number: 7, url: 'https://github.com/x/pull/7', state: 'OPEN' });
  const titleOnly = taskOf('rob-en', { prTitle: TITLE });
  await draftPrPhase(titleOnly, issueOf(titleOnly), steps({ findPrForBranch }));
  assert.equal(titleOnly.prNumber, 7);
  assert.ok(logged(titleOnly, /PR #7 already existed, so the title written on the card was not applied: edit it on GitHub/));

  const written = taskOf('rob-en', { prTitle: TITLE, prBody: 'The role logs in now.' });
  await draftPrPhase(written, issueOf(written), steps({ findPrForBranch }));
  assert.ok(logged(written, /PR #7 already existed, so the title and body written on the card were not applied/));

  const untouched = taskOf('rob-en');
  await draftPrPhase(untouched, issueOf(untouched), steps({ findPrForBranch }));
  assert.ok(!logged(untouched, /not applied/));
});

// ---------------------------------------------------------------------------
// The push reached the repository the PR is opened in

/** Runs the phase with GitHub answering `remote` in turn for the pushed branch. */
async function pushedAs(remote) {
  const task = taskOf('rob-en');
  const seen = { asked: 0, created: 0, looked: 0, error: null, task };
  await draftPrPhase(task, issueOf(task), steps({
    remoteBranchSha: async () => { seen.asked += 1; return remote[Math.min(seen.asked, remote.length) - 1]; },
    findPrForBranch: async () => { seen.looked += 1; return null; },
    createDraftPr: async () => { seen.created += 1; return { number: 91, url: 'u' }; },
  })).catch((e) => { seen.error = e; });
  return seen;
}

test('a pushed branch the project repository does not have, or has at another commit, opens no PR and parks nothing', async () => {
  for (const [remote, shown] of [[null, 'missing'], ['def5678', 'def5678']]) {
    const { task, error, asked, looked, created } = await pushedAs([remote]);
    assert.equal(asked, 2, 'asked once more: GitHub may lag behind a push');
    assert.equal(looked + created, 0);
    assert.equal(task.prPark, null, '«Publish PR» cannot fix this');
    for (const part of ['eterceros/rob-en', 'https://github.com/someone/fork.git', 'abc1234', shown, 'origin remote']) {
      assert.ok(error.message.includes(part), `${part}: ${error.message}`);
    }
    assert.equal(/gh may not have access to eterceros\/rob-en/.test(error.message), remote === null);
  }
});

test('an expired gh session met while reading the pushed branch says how to renew it, and parks nothing', async () => {
  const task = taskOf('rob-en');
  await assert.rejects(
    () => draftPrPhase(task, issueOf(task), steps({
      remoteBranchSha: async () => { throw new Error('gh api of branch x failed: HTTP 401: Bad credentials'); },
    })),
    /^Error: gh is not authorized for eterceros\/rob-en: .*HTTP 401: Bad credentials\. Renew the gh login on the board machine.*then retry\.$/,
  );
  assert.equal(task.prPark, null);
});

test('the same commit in both places opens the PR, also when GitHub shows it only the second time', async () => {
  const same = await pushedAs(['abc1234']);
  assert.deepEqual([same.error, same.asked, same.created], [null, 1, 1]);
  const late = await pushedAs([null, 'abc1234']);
  assert.deepEqual([late.error, late.asked, late.created], [null, 2, 1]);
});

test('remoteBranchSha asks the project repository: a sha, null for a 404, and an error for the rest', async () => {
  let answer = { ok: true, stdout: 'abc1234\n', stderr: '' };
  let args = null;
  github._setGhRunner(async (_file, a) => { args = a; return answer; });
  assert.equal(await github.remoteBranchSha('fix/1-a#b', 'rob-en'), 'abc1234');
  assert.deepEqual(args, ['api', 'repos/eterceros/rob-en/git/ref/heads/fix/1-a%23b', '--jq', '.object.sha']);
  answer = { ok: false, stdout: '{"message":"Not Found"}', stderr: 'gh: Not Found (HTTP 404)' };
  assert.equal(await github.remoteBranchSha('fix/1-x', 'rob-en'), null);
  answer = { ok: false, stdout: '', stderr: 'gh: HTTP 502' };
  await assert.rejects(() => github.remoteBranchSha('fix/1-x', 'rob-en'), /HTTP 502/);
});

test('localBranchSha and originPushUrl read the worktree, and no credential leaves the URL', async () => {
  const { localBranchSha, originPushUrl } = await import('../src/worktree.js');
  const machine = (stdout, ok = true) => ({ exec: async (_c, args) => { machine.args = args; return { ok, stdout, stderr: '' }; } });
  assert.equal(await localBranchSha(machine('abc1234\n'), '/wt', 'fix/1-x'), 'abc1234');
  assert.ok(machine.args.includes('refs/heads/fix/1-x'));
  assert.equal(await localBranchSha(machine('', false), '/wt', 'fix/1-x'), null);
  assert.equal(await originPushUrl(machine('https://me:secret@github.com/a/b.git\n'), '/wt'), 'https://github.com/a/b.git');
  assert.equal(await originPushUrl(machine('git@github.com:a/b.git\n'), '/wt'), 'git@github.com:a/b.git');
});

// ---------------------------------------------------------------------------
// The title

test('the quoted title is logged as such and reaches the PR', async () => {
  const task = taskOf('rob-en');
  const seen = [];
  await draftPrPhase(task, { ...issueOf(task), title: 'añade el botón de publicación' }, steps({
    commitSubject: async () => 'fix: let the Médico role log in',
    createDraftPr: async (args) => { seen.push(args.title); return { number: 91, url: 'u' }; },
  }));
  assert.deepEqual(seen, ['fix: let the `Médico` role log in']);
  assert.ok(logged(task, /PR title \(subject of the fix commit, accented words quoted\): /));
});

test('a Spanish project opens its PR with a Spanish commit subject', async () => {
  const task = taskOf('rob-es');
  const seen = [];
  await draftPrPhase(task, issueOf(task), steps({
    commitSubject: async () => 'fix: corrige el inicio de sesión',
    createDraftPr: async (args) => { seen.push(args.title); return { number: 91, url: 'u' }; },
  }));
  assert.deepEqual(seen, ['fix: corrige el inicio de sesión']);
});

test('publishPr accepts a Spanish title only in a Spanish project', async () => {
  const title = 'fix: corrige el inicio de sesión';
  const es = parkedTask('rob-es');
  assert.deepEqual(await publishPr(keyOf(es), title), { title });
  assert.equal(es.prTitle, title);
  await settle();
  await assert.rejects(() => publishPr(keyOf(parkedTask('rob-en')), title), (e) => e.status === 400 && /PR title/.test(e.message));
});

// ---------------------------------------------------------------------------
// What gh refuses and trying again cannot fix

/** Parks a task on what gh answered, and returns it with the error. */
async function refusedWith(stderr) {
  const task = taskOf('rob-en');
  let error = null;
  await draftPrPhase(task, issueOf(task), steps({
    createDraftPr: async () => { throw new Error(`gh pr create failed: ${stderr}`); },
  })).catch((e) => { error = e; });
  assert.ok(error, 'the phase must fail');
  assert.equal(task.prPark.what, 'other');
  assert.equal(task.prPark.problems.length, 2);
  assert.match(task.prPark.problems[1], /^gh pr create failed: /, 'what gh said is kept');
  assert.doesNotMatch(error.message, /to try again/);
  return { task, error, cause: task.prPark.problems[0] };
}

test('a branch with no commits of its own says so', async () => {
  const { task, error, cause } = await refusedWith('pull request create failed: GraphQL: No commits between develop and fix/x (createPullRequest)');
  assert.equal(cause, `${task.branch} has no commits that develop lacks: there is nothing to open a PR for`);
  assert.match(error.message, /commit the work on the branch, or close the task/);
});

test('a missing base branch is named, although GitHub complains about the head and the commits too', async () => {
  const { error, cause } = await refusedWith("pull request create failed: GraphQL: Head sha can't be blank, Base sha can't be blank, No commits between develop and fix/x, Base ref must be a branch (createPullRequest)");
  assert.equal(cause, 'the base branch develop does not exist in eterceros/rob-en');
  assert.match(error.message, /Fix the project's base branch/);
});

test('a head branch GitHub does not have is named, not taken for one without commits', async () => {
  const { task, error, cause } = await refusedWith("pull request create failed: GraphQL: Head sha can't be blank, Base sha can't be blank, No commits between develop and fix/x, Head ref must be a branch (createPullRequest)");
  assert.equal(cause, `the branch ${task.branch} was not found in eterceros/rob-en`);
  assert.match(error.message, /the project's repository \(eterceros\/rob-en\) is the one the origin remote/);
});

test('a repository without draft PRs asks to open it by hand', async () => {
  const { error, cause } = await refusedWith('pull request create failed: GraphQL: Draft pull requests are not supported in this repository. (createPullRequest)');
  assert.equal(cause, 'this repository does not accept draft pull requests');
  assert.match(error.message, /Open the PR by hand from .*the board adopts it/);
});

test('a gh session GitHub does not accept asks to renew it or authorize the SSO', async () => {
  for (const stderr of [
    'HTTP 401: Bad credentials (https://api.github.com/graphql)',
    'To get started with GitHub CLI, please run:  gh auth login',
    'GraphQL: Resource protected by organization SAML enforcement.',
  ]) {
    const { error, cause } = await refusedWith(stderr);
    assert.equal(cause, 'gh is not authorized for eterceros/rob-en');
    assert.match(error.message, /Renew the gh login on the board machine.*SSO, then press «Publish PR»/);
  }
});

test('a branch named after SAML is not an authorization problem', () => {
  const { cause } = ghCreateCause('GraphQL: No commits between main and fix/88-saml-login (createPullRequest)', { branch: 'fix/88-saml-login', base: 'main', repo: 'o/r' });
  assert.match(cause, /has no commits that main lacks/);
});

test('anything else has no known cause', () => {
  assert.equal(ghCreateCause('gh pr create failed: HTTP 502', { branch: 'b', base: 'main', repo: 'o/r' }), null);
  assert.equal(ghCreateCause(undefined), null);
});

// ---------------------------------------------------------------------------
// `gh pr create` itself

const create = () => github.createDraftPr({ branch: 'fix/1-x', title: TITLE, body: 'Closes #1', project: 'rob-en' });

test('createDraftPr finds the URL wherever gh prints it, and gives gh two minutes', async () => {
  let opts = null;
  github._setGhRunner(async (_file, _args, o) => {
    opts = o;
    return { ok: true, stdout: 'Creating draft pull request\nhttps://github.com/eterceros/rob-en/pull/12\nA new release of gh is available\n', stderr: '' };
  });
  assert.deepEqual(await create(), { url: 'https://github.com/eterceros/rob-en/pull/12', number: 12 });
  assert.equal(opts.timeoutMs, 120_000);
});

test('createDraftPr refuses an answer with no PR URL instead of returning NaN', async () => {
  github._setGhRunner(async () => ({ ok: true, stdout: `odd ${'x'.repeat(400)}`, stderr: '' }));
  await assert.rejects(create, (e) => /^gh pr create printed no pull request URL: odd x+$/.test(e.message) && e.message.length < 260);
});

// ---------------------------------------------------------------------------
// The body written on the card

test('publishPr measures the body with the verification note it adds', async () => {
  const task = parkedTask();
  const closes = `Closes #${task.issue}\n\n`;
  const body = closes + 'x'.repeat(60_000 - 10 - closes.length);
  const before = runs.length;
  // On its own the body fits: what goes over is the note this project gets.
  assert.deepEqual(publishProblems(body, { maxChars: 60_000 }), []);
  assert.equal(pipeline.hasNoVerification(task), true);
  const measured = `${body}\n\n${pipeline.noVerificationLine('en')}\n`.length;
  await assert.rejects(
    () => publishPr(keyOf(task), TITLE, body),
    (e) => e.status === 400 && e.message.includes(`supera 60000 caracteres (${measured})`),
  );
  assert.equal(task.prBody, null);
  assert.ok(task.prPark);
  assert.equal(runs.length, before);
});

test('publishPr takes the draft body, unchanged but for its line endings, as not written', async () => {
  const task = parkedTask();
  const { body } = prDraft(keyOf(task));
  await publishPr(keyOf(task), TITLE, body.replace(/\n/g, '\r\n'));
  assert.equal(task.prBody, null);
  assert.ok(!logged(task, /you edited the PR body/));
  await settle();

  const edited = parkedTask();
  await publishPr(keyOf(edited), TITLE, `${prDraft(keyOf(edited)).body}\nOne more line.`);
  assert.match(edited.prBody, /One more line\./);
  assert.ok(logged(edited, /you edited the PR body/));
  await settle();
});
