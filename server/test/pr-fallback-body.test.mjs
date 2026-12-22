// #135: the PR phase must open a PR even when the board's own body, the one it
// falls back to, carries accented words from the triage summary. And when it
// does park, the message only asks for what the card can do: «Publish PR»
// edits the title and the body.
//
// `draftPrPhase` runs against the real `createDraftPr` and its publish gate,
// with `gh` faked through `_setGhRunner`; the body session goes through the
// `claudeHooks.query` seam; a resumed run through `pipelineHooks.run`.
import './isolate.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { claudeHooks } = await import('../src/claude.js');
const { keyOf } = await import('../src/keys.js');
const { publishProblems } = await import('../src/language.js');
const github = await import('../src/github.js');
const pipeline = await import('../src/pipeline.js');
const { draftPrPhase, composePrBody, publishPr, prDraft } = pipeline;

const SUITE = { relativeCwd: '.', installCommand: 'npm install', testCommand: 'npm test', env: { CI: '1' } };
const base = (id, extra = {}) => ({
  id, name: id, repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot,
  repo: `eterceros/${id}`, assignee: config.github.assignee, reviewer: null, overrides: { e2e: null, stack: null }, ...extra,
});
const entries = () => [
  { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} },
  base('fb-en'),
  base('fb-es', { language: 'es' }),
  base('fb-sig', { overrides: { e2e: SUITE, stack: null, identity: { prSignature: '🤖 Generado por el tablero, sin revisión' } } }),
];

const runs = [];
const savedRun = pipeline.pipelineHooks.run;
before(() => {
  saveProjects(entries());
  settings.update({ autoStart: false, maxActiveTasks: settings.ceiling });
  pipeline.pipelineHooks.run = async (task, resumeFrom) => { runs.push({ task, resumeFrom }); };
});
after(() => {
  github._setGhRunner();
  pipeline.pipelineHooks.run = savedRun;
});

let n = 13500;
function taskOf(project, fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, project);
  task.worktreePath = `/wt/${n}`;
  task.branch = `fix/${n}-thing`;
  return Object.assign(task, fields);
}
const issueOf = (task) => ({ number: task.issue, title: `Issue ${task.issue}`, body: 'Something is broken.' });

/** `gh` faked: records the body each `pr create` would publish, and answers with a PR. */
function fakeGh() {
  const bodies = [];
  github._setGhRunner(async (_file, args) => {
    if (args[0] === 'pr' && args[1] === 'create') {
      bodies.push(readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'));
      return { ok: true, stdout: 'https://github.com/eterceros/fb/pull/91\n', stderr: '' };
    }
    return { ok: true, stdout: '', stderr: '' };
  });
  return bodies;
}

/** The PR steps with the real `createDraftPr`: only git and the PR lookup are faked. */
const realSteps = () => ({
  pushBranch: async () => {},
  findPrForBranch: async () => null,
  prView: async () => null,
  localBranchSha: async () => 'abc1234',
  remoteBranchSha: async () => 'abc1234',
  commitSubject: async () => 'fix: let the admission and doctor roles log in',
  createDraftPr: github.createDraftPr,
});

// ---------------------------------------------------------------------------
// The fallback body always opens the PR

test('a triage summary with bare accented words reaches gh with those words in backticks', async () => {
  const bodies = fakeGh();
  const task = taskOf('fb-en', { prBody: null, triageSummary: 'The Admisión and Médico roles could not log in' });
  await draftPrPhase(task, issueOf(task), realSteps());
  assert.equal(task.prNumber, 91);
  assert.equal(task.prPark, null);
  assert.equal(bodies.length, 1);
  const [body] = bodies;
  assert.match(body, new RegExp(`^Closes #${task.issue}`));
  assert.match(body, /`Admisión`/);
  assert.match(body, /`Médico`/);
  assert.deepEqual(publishProblems(body, { maxChars: 60_000 }), []);
  assert.ok(task.log.some((l) => /accented words in backticks/.test(l.line)));
});

test('a triage summary written all in Spanish falls back to only the closing line', async () => {
  const bodies = fakeGh();
  const task = taskOf('fb-en', { prBody: null, triageSummary: 'El rol de admisión no puede entrar porque la sesión se pierde y no se guarda' });
  await draftPrPhase(task, issueOf(task), realSteps());
  assert.equal(task.prNumber, 91);
  assert.equal(task.prPark, null);
  assert.doesNotMatch(bodies[0], /admisi|sesi/);
  assert.match(bodies[0], new RegExp(`^Closes #${task.issue}\\b`));
  assert.ok(task.log.some((l) => /only the closing line/.test(l.line)));
});

test('a Spanish project keeps its summary untouched', async () => {
  const bodies = fakeGh();
  const summary = 'El rol de Admisión no podía entrar';
  const task = taskOf('fb-es', { prBody: null, triageSummary: summary });
  await draftPrPhase(task, issueOf(task), realSteps());
  assert.equal(task.prPark, null);
  assert.ok(bodies[0].includes(summary), bodies[0]);
});

test('a written body the gate would refuse falls back instead of stopping the PR', async () => {
  const bodies = fakeGh();
  const task = taskOf('fb-en', { prBody: '## Summary\n\nThe Admisión role works now.', triageSummary: 'login fails' });
  await draftPrPhase(task, issueOf(task), realSteps());
  assert.equal(task.prPark, null);
  assert.match(bodies[0], /login fails/);
  assert.ok(task.log.some((l) => /written PR body would not pass/.test(l.line)));
});

test('a signature the gate would refuse is left out, and the PR still opens', async () => {
  const bodies = fakeGh();
  // Only a project with a test command signs.
  const task = taskOf('fb-sig', { prBody: null, triageSummary: 'login fails' });
  await draftPrPhase(task, issueOf(task), realSteps());
  assert.equal(task.prPark, null);
  assert.doesNotMatch(bodies[0], /Generado/);
  assert.match(bodies[0], /login fails/);
  assert.ok(task.log.some((l) => /signature would not pass/.test(l.line)));
});

// ---------------------------------------------------------------------------
// What the park says, and which part it blames

const stubSteps = (createDraftPr) => ({ ...realSteps(), createDraftPr });

test('a refused title parks as «title» and asks to edit the title', async () => {
  const task = taskOf('fb-en', { prBody: null, triageSummary: 'login fails', prTitle: 'arregla el inicio de sesión' });
  await assert.rejects(
    () => draftPrPhase(task, issueOf(task), stubSteps(async () => { throw new Error('refused'); })),
    /Edit the title on the card and press «Publish PR»/,
  );
  assert.equal(task.prPark.what, 'title');
});

test('anything else gh says parks as «other» with its message, and asks to try again', async () => {
  const task = taskOf('fb-en', { prBody: null, triageSummary: 'login fails' });
  await assert.rejects(
    () => draftPrPhase(task, issueOf(task), stubSteps(async () => { throw new Error('gh pr create failed: HTTP 502'); })),
    /Press «Publish PR» on the card to try again/,
  );
  assert.equal(task.prPark.what, 'other');
  assert.deepEqual(task.prPark.problems, ['gh pr create failed: HTTP 502']);
});

test('a body the gate refuses parks as «body» and asks to edit the PR body', async () => {
  // Reached only if a body slips past the checks before it; forced here by a
  // project whose language changes between the two checks.
  const task = taskOf('fb-es', { prBody: null, triageSummary: 'La sesión de Admisión se pierde' });
  const steps = stubSteps(async () => {
    task.project = 'fb-en';
    throw new Error('No se publica el cuerpo del PR');
  });
  await assert.rejects(() => draftPrPhase(task, issueOf(task), steps), /Edit the PR body on the card and press «Publish PR»/);
  assert.equal(task.prPark.what, 'body');
  assert.ok(task.prPark.problems.some((p) => /acentuadas|español/.test(p)), task.prPark.problems.join('; '));
});

// ---------------------------------------------------------------------------
// The retry names the words

test('composePrBody: the second prompt names the rejected words', async () => {
  const task = taskOf('fb-en');
  const bad = '## Summary\n\nThe Admisión and Médico roles could not log in.\n';
  const prompts = [];
  const original = claudeHooks.query;
  const answers = [bad, bad];
  claudeHooks.query = ({ prompt }) => {
    const sent = [];
    let closed = false;
    (async () => { for await (const m of prompt) sent.push(m); closed = true; })();
    return (async function* stream() {
      await new Promise((r) => { setImmediate(r); });
      prompts.push(String(sent[0]?.message?.content ?? ''));
      const text = answers.shift() ?? '';
      const uuid = sent[0]?.uuid;
      yield { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-4-5' };
      yield { type: 'assistant', user_message_uuid: uuid, session_id: 's1', message: { role: 'assistant', content: [{ type: 'text', text }] } };
      yield { type: 'result', subtype: 'success', result: text, num_turns: 1, total_cost_usd: 0, session_id: 's1', user_message_uuid: uuid, user_message_uuids: [uuid] };
      for (let i = 0; i < 500 && !closed; i += 1) await new Promise((r) => { setTimeout(r, 1); });
    })();
  };
  try {
    const body = await composePrBody(task, issueOf(task));
    assert.equal(body, null);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /`Admisión`/);
    assert.match(prompts[1], /`Médico`/);
  } finally { claudeHooks.query = original; }
});

// ---------------------------------------------------------------------------
// «Publish PR» with a body

const parkedTask = (fields = {}) => taskOf('fb-en', {
  state: 'error',
  phase: 'pr',
  prBody: null,
  triageSummary: 'The Admisión role could not log in',
  prPark: { proposal: 'fix: let the admission role log in', problems: ['refused'], at: new Date().toISOString(), what: 'body' },
  ...fields,
});

test('prDraft gives the title and the publishable body, signature left out', () => {
  const task = parkedTask();
  const draft = prDraft(keyOf(task));
  assert.equal(draft.title, 'fix: let the admission role log in');
  assert.match(draft.body, /`Admisión`/);
  assert.deepEqual(publishProblems(draft.body, { maxChars: 60_000 }), []);
  assert.throws(() => prDraft(keyOf(taskOf('fb-en'))), (e) => e.status === 409);
});

test('publishPr refuses a body the gate would refuse, with its problems, and starts nothing', async () => {
  const task = parkedTask();
  const before = runs.length;
  await assert.rejects(
    () => publishPr(keyOf(task), 'fix: let the admission role log in', 'The Admisión role logs in now.'),
    (e) => e.status === 400 && Array.isArray(e.problems) && e.problems.length > 0 && /PR body/.test(e.message),
  );
  assert.equal(task.prBody, null);
  assert.equal(task.prTitle ?? null, null);
  assert.equal(runs.length, before);
});

test('publishPr keeps a good body as the cycle body and resumes at the PR', async () => {
  const task = parkedTask();
  const result = await publishPr(keyOf(task), 'fix: let the admission role log in', '  ## Summary\n\nThe `Admisión` role logs in now.\n  ');
  assert.deepEqual(result, { title: 'fix: let the admission role log in' });
  assert.match(task.prBody, /^## Summary/);
  assert.match(task.prBody, new RegExp(`Closes #${task.issue}`));
  assert.equal(runs.at(-1).task, task);
  assert.equal(runs.at(-1).resumeFrom, 'pr');
  await new Promise((r) => { setImmediate(r); });
});

test('publishPr without a body leaves prBody alone', async () => {
  const task = parkedTask();
  const result = await publishPr(keyOf(task), 'fix: let the admission role log in');
  assert.deepEqual(result, { title: 'fix: let the admission role log in' });
  assert.equal(task.prBody, null);
  await new Promise((r) => { setImmediate(r); });
});
