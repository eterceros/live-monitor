// Overlapped steps of `runPipeline` (#6): the dependency install runs while the
// triage session works, and the demo steps are written while the PR body is
// composed and the PR is opened.
//
// The real body runs with fake steps that log `<name>:start` / `<name>:end`, and
// what is asserted is the order the events happened in. No step lasts a time: one
// that has to outlive another is held until the other's event is in the log, so
// two steps that wait for each other end only if they overlap.
//
// Contract this file pins (see the plan of #6):
// - the install runs as `prepareDependencies(task, undefined, 'during_triage')`,
//   started after `bringMain` and awaited on every way out of the triage and
//   before `enter('fixing')`; a failed early install is retried once as
//   `'pre_fix'` before `dependencyError`;
// - the demo runs as a `demo_steps` step span (`meta.overlap: true`) launched
//   before `compose_pr_body`; phases stay contiguous, the demo phase exists
//   only if the demo outlives the PR; `task.phase = null` when both are done;
// - `task.demoAt = HEAD` marks a finished demo and gates it on resume;
// - `config.pipeline.overlapInstall` / `overlapDemo` (default on, `false` = off).
import './isolate.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const metrics = await import('../src/metrics.js');
const pipeline = await import('../src/pipeline.js');

before(() => {
  settings.update({ autoStart: false, browserQa: true, maxActiveTasks: 1 });
  saveProjects([
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} },
  ]);
});
after(() => {
  delete config.pipeline;
});

const HEAD = '5835cde9aa11bb22cc33';
const turn = () => new Promise((r) => { setImmediate(r); });
const issueOf = () => ({ number: 1, title: 'Something is broken', labels: [], body: '' });

let n = 14000;
function taskOf(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  return Object.assign(task, {
    branch: `fix/${n}-x`, worktreePath: `C:/wt/${n}`, complexity: 'simple', machine: 'local', ...fields,
  });
}

/** A task parked at the PR: the fix, tests and QA are paid for on HEAD. */
const atPr = (fields = {}) => taskOf({ phase: 'pr', fixedAt: HEAD, e2ePassedAt: HEAD, qa: { ui: false }, ...fields });

/** Only a product that never does what a step waits for gets here; it is not part of any ordering. */
const NEVER_MS = 20_000;
/** For `hold`: until nothing else moves, i.e. a run that does not wait for this step has gone on. */
const QUIET = Symbol('quiet');

/**
 * Fake steps that log what happened. Each takes one turn of the event loop, or
 * until what `hold` lists for it: events of the log, in turn, and `QUIET`.
 * `over` replaces whole steps. Every step logs `<name>:start`/`:end`, the
 * install as `deps.<when>:start`/`:end`.
 */
function rig(hold = {}, over = {}) {
  const ev = [];
  const missing = [];
  const quiet = async () => {
    for (let seen = ev.length, still = 0; still < 20; still += 1) {
      await turn();
      if (ev.length !== seen) { seen = ev.length; still = -1; }
    }
  };
  const happened = async (e, who) => {
    for (const end = Date.now() + NEVER_MS; !ev.includes(e); await turn()) {
      // Lets go, so the run ends; `run` reports it.
      if (missing.length || Date.now() > end) { missing.push(new Error(`«${who}» waited for «${e}», which never happened: ${ev.join(' ')}`)); return; }
    }
  };
  const mark = (e) => { ev.push(e); steps.onMark?.(); };
  /** One step: starts, waits for `until`, does `fn` and ends, also when `fn` throws. */
  const act = async (name, until = [], fn = undefined) => {
    mark(`${name}:start`);
    try {
      await turn();
      for (const u of [until].flat()) await (u === QUIET ? quiet() : happened(u, name));
      return await fn?.();
    } finally {
      mark(`${name}:end`);
    }
  };
  const step = (name, fn) => (...args) => act(name, hold[name], () => fn?.(...args));
  const whens = [];
  const steps = {
    ev,
    act,
    whens,
    missing,
    onMark: null,
    getIssue: async () => issueOf(),
    classifyIssue: async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] }),
    isProjectWorktree: async () => true,
    ensureWorktree: async () => {},
    bringMain: step('bringMain', () => ({ merged: false, behind: 0, conflicts: [], blocked: null })),
    headCommit: async () => HEAD,
    hasCommits: async () => false,
    continuationContext: async () => '',
    triagePhase: step('triage'),
    // Opens the same step span the real `prepareDependencies` does, so a test can
    // tell whether the run left it open when it gave up.
    prepareDependencies: async (task, machine, when) => {
      whens.push(when);
      return metrics.span(task, { kind: 'step', name: 'prepare_dependencies', when }, step(`deps.${when}`, () => ({ ok: true })));
    },
    fixPhase: step('fix'),
    testPhase: async () => {},
    browserQaPhase: async () => {},
    gapsPhase: async () => {},
    composePrBody: step('compose'),
    draftPrPhase: step('draft', (task) => { task.prNumber = 99; task.prUrl = 'https://github.com/x/pull/99'; }),
    generateDemoSteps: step('demo', (task) => { task.demoSteps = ['step 1']; }),
    ...over,
  };
  return steps;
}

/** The body, with `steps`; a step that waited in vain is the error, whatever the run made of it. */
async function run(task, from, steps) {
  try {
    return await pipeline.runPipeline(task, from, steps);
  } finally {
    if (steps.missing.length) throw steps.missing[0];
  }
}

/** The install outlives the triage, long enough for a run that does not wait for it to go on. */
const SLOW_INSTALL = { 'deps.during_triage': ['triage:end', QUIET] };
/** A triage that ends (or throws, in `fn`) with the install already going. */
const shortTriage = (steps, fn) => steps.act('triage', 'deps.during_triage:start', fn);

const idx = (steps, e) => {
  const i = steps.ev.indexOf(e);
  assert.ok(i >= 0, `${e} never happened: ${steps.ev.join(' ')}`);
  return i;
};
/** `a` happened, and before `b` did. */
const before_ = (steps, a, b) => assert.ok(idx(steps, a) < idx(steps, b), `${a} should come before ${b}: ${steps.ev.join(' ')}`);

const spansOf = (task, kind) => task.timings.filter((s) => s.kind === kind);
const names = (list) => list.map((s) => s.name);

/** Run `fn` with the overlap flags set, and restore the config. */
async function withFlags(flags, fn) {
  config.pipeline = flags;
  try {
    return await fn();
  } finally {
    delete config.pipeline;
  }
}

/** Runs `fn` making sure no rejection is left unhandled. */
async function noStrayRejections(fn) {
  const stray = [];
  const watcher = (e) => stray.push(e);
  process.on('unhandledRejection', watcher);
  try {
    const value = await fn();
    for (let i = 0; i < 50; i += 1) await turn();   // more than any step still held needs to end
    assert.deepEqual(stray.map((e) => e?.message ?? String(e)), [], 'no unhandled rejection');
    return value;
  } finally {
    process.off('unhandledRejection', watcher);
  }
}

// ---------------------------------------------------------------------------
// Install during the triage

test('the install starts after bringMain, runs during the triage and ends before the fix', async () => {
  const task = taskOf();
  const steps = rig({ triage: 'deps.during_triage:start', 'deps.during_triage': 'triage:start' });
  await run(task, 'assigned', steps);

  before_(steps, 'bringMain:end', 'deps.during_triage:start');
  before_(steps, 'triage:start', 'deps.during_triage:end');
  before_(steps, 'deps.during_triage:start', 'triage:end');
  before_(steps, 'deps.during_triage:end', 'fix:start');
  before_(steps, 'triage:end', 'fix:start');
  // The install already done and green is not repeated before the fix.
  assert.equal(steps.whens.includes('pre_fix'), false, steps.whens.join(','));
  assert.equal(steps.whens[0], 'during_triage');
});

test('a slow install holds the fix back: it never starts before the install ends', async () => {
  const task = taskOf();
  const steps = rig(SLOW_INSTALL);
  await run(task, 'assigned', steps);
  before_(steps, 'triage:end', 'deps.during_triage:end');
  before_(steps, 'deps.during_triage:end', 'fix:start');
});

test('a run resumed at «fixing» skips the triage and keeps the sequential pre-fix install', async () => {
  const task = taskOf({ phase: 'fixing' });
  const steps = rig();
  await run(task, 'fixing', steps);
  assert.equal(steps.ev.includes('triage:start'), false);
  assert.equal(steps.whens[0], 'pre_fix', steps.whens.join(','));
  before_(steps, 'deps.pre_fix:end', 'fix:start');
});

test('an early install that fails is retried once before the fix, as «pre_fix»', async () => {
  const task = taskOf();
  const steps = rig({}, {});
  // First call fails (the one during the triage), the retry is green.
  steps.prepareDependencies = async (t, m, when) => {
    steps.whens.push(when);
    return steps.whens.length === 1 ? { ok: false, stage: 'install', tail: 'ENETUNREACH' } : { ok: true };
  };
  await run(task, 'assigned', steps);
  assert.deepEqual(steps.whens, ['during_triage', 'pre_fix', 'post_fix']);
  assert.ok(steps.ev.includes('fix:start'));
});

test('an install that fails twice stops the run before the fix, as it does today', async () => {
  const task = taskOf();
  const steps = rig();
  steps.prepareDependencies = async (t, m, when) => { steps.whens.push(when); return { ok: false, stage: 'install', tail: 'boom' }; };
  await assert.rejects(run(task, 'assigned', steps), /dependencies/i);
  assert.equal(steps.ev.includes('fix:start'), false);
  assert.deepEqual(steps.whens, ['during_triage', 'pre_fix']);
});

test('a triage that fails waits for the install in flight and rethrows its own error', async () => {
  const task = taskOf();
  const boom = new Error('triage exploded');
  const steps = rig(SLOW_INSTALL, { triagePhase: () => shortTriage(steps, () => { throw boom; }) });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'assigned', steps), (e) => e === boom);
    // Not orphaned: the install ended before the run gave up.
    assert.ok(steps.ev.includes('deps.during_triage:end'), steps.ev.join(' '));
  });
  assert.equal(steps.ev.includes('fix:start'), false);
});

test('a triage that fails while the install also fails leaves no unhandled rejection', async () => {
  const task = taskOf();
  const boom = new Error('triage exploded');
  const steps = rig({}, {
    triagePhase: () => shortTriage(steps, () => { throw boom; }),
    prepareDependencies: (t, m, when) => {
      steps.whens.push(when);
      return steps.act(`deps.${when}`, ['triage:end', QUIET], () => { throw new Error('install exploded'); });
    },
  });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'assigned', steps), (e) => e === boom);
  });
  assert.ok(steps.ev.includes('deps.during_triage:start'), steps.ev.join(' '));
});

test('the quota in the triage parks on «triage» after the install in flight ends', async () => {
  const task = taskOf();
  const steps = rig(SLOW_INSTALL, { triagePhase: () => shortTriage(steps, () => { throw new pipeline.QuotaExhausted('triage'); }) });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'assigned', steps), (e) => e instanceof pipeline.QuotaExhausted && e.resumeFrom === 'triage');
    assert.ok(steps.ev.includes('deps.during_triage:end'), steps.ev.join(' '));
  });
});

test('a task turned manual during the triage pauses only after the install in flight ends', async () => {
  const task = taskOf();
  const steps = rig(SLOW_INSTALL, {
    triagePhase: (t) => shortTriage(steps, () => { t.mode = 'manual'; }),
  });
  await noStrayRejections(async () => {
    await run(task, 'assigned', steps);
    assert.ok(steps.ev.includes('deps.during_triage:end'), steps.ev.join(' '));
  });
  assert.equal(steps.ev.includes('fix:start'), false);
  assert.equal(spansOf(task, 'phase').at(-1).outcome, 'paused');
});

test('a manual task pauses before the triage without starting any install', async () => {
  const task = taskOf({ mode: 'manual' });
  const steps = rig();
  await run(task, 'assigned', steps);
  assert.deepEqual(steps.whens, []);
});

test('with overlapInstall off the install runs after the triage, as before', async () => {
  const task = taskOf();
  const steps = rig();
  await withFlags({ overlapInstall: false }, () => run(task, 'assigned', steps));
  assert.equal(steps.whens[0], 'pre_fix', steps.whens.join(','));
  before_(steps, 'triage:end', 'deps.pre_fix:start');
  before_(steps, 'deps.pre_fix:end', 'fix:start');
});

const logLines = (task, phase) => task.log.filter((l) => l.phase === phase).map((l) => l.line);

test('a run whose fix is already done does not start an install next to the triage', async () => {
  // Resumed past the fix with no complexity on record: the triage runs, but the
  // fix is not ahead, so there is nothing for an early install to prepare.
  const task = taskOf({ phase: 'testing', complexity: null, fixedAt: HEAD, e2ePassedAt: HEAD, qa: { ui: false } });
  const steps = rig();
  await run(task, 'testing', steps);
  assert.ok(steps.ev.includes('triage:start'), steps.ev.join(' '));
  assert.deepEqual(steps.whens, [], steps.whens.join(','));
});

test('an early install that throws, with the triage fine, is retried as «pre_fix» and leaves no stray rejection', async () => {
  const task = taskOf();
  const steps = rig();
  steps.prepareDependencies = async (t, m, when) => {
    steps.whens.push(when);
    if (when === 'during_triage') {
      await turn();
      throw new Error('install exploded');
    }
    return { ok: true };
  };
  await noStrayRejections(() => run(task, 'assigned', steps));
  assert.deepEqual(steps.whens, ['during_triage', 'pre_fix', 'post_fix']);
  assert.ok(steps.ev.includes('fix:start'), steps.ev.join(' '));
  // And the run says it retried, which is what the line is for.
  assert.ok(logLines(task, 'deps').some((l) => /retried before the fix/.test(l)), logLines(task, 'deps').join(' | '));
});

test('a green early install is not announced as retried', async () => {
  const task = taskOf();
  await run(task, 'assigned', rig());
  assert.equal(logLines(task, 'deps').some((l) => /retried before the fix/.test(l)), false);
});

test('a triage that ends first says it is waiting for the install, and the card says so while it waits', async () => {
  const task = taskOf();
  const boom = new Error('triage exploded');
  let during;
  const steps = rig(SLOW_INSTALL, { triagePhase: () => shortTriage(steps, () => { throw boom; }) });
  const plain = steps.prepareDependencies;
  steps.prepareDependencies = async (t, m, when) => {
    const done = await plain(t, m, when);
    during = t.waitingOn;
    return done;
  };
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'assigned', steps), (e) => e === boom);
  });
  assert.equal(during, 'install', 'while the run waits, the task says what for');
  assert.equal(task.waitingOn, null, 'and the note is gone when the wait ends');
  assert.ok(logLines(task, 'deps').some((l) => /triage finished with the install still running/.test(l)), logLines(task, 'deps').join(' | '));
});

test('a triage that ends after the install leaves no waiting note at all', async () => {
  const task = taskOf();
  let during = 'unset';
  const steps = rig({}, { triagePhase: (t) => steps.act('triage', ['deps.during_triage:end', QUIET], () => { during = t.waitingOn; }) });
  await run(task, 'assigned', steps);
  assert.equal(during ?? null, null);
  assert.equal(task.waitingOn ?? null, null);
  assert.equal(logLines(task, 'deps').some((l) => /triage finished with the install still running/.test(l)), false);
});

test('a new task is born with waitingOn null, not undefined', () => {
  assert.equal(taskOf().waitingOn, null);
});

test('the waiting note is persisted when it is set and again when it is cleared', async () => {
  const task = taskOf();
  const seen = [];
  const touch = store.touch;
  store.touch = function patched(t, ...rest) {
    if (t === task) seen.push(t.waitingOn ?? null);
    return touch.call(this, t, ...rest);
  };
  try {
    const steps = rig(SLOW_INSTALL, { triagePhase: () => shortTriage(steps, () => { throw new Error('triage exploded'); }) });
    await noStrayRejections(async () => {
      await assert.rejects(run(task, 'assigned', steps), /triage exploded/);
    });
  } finally {
    store.touch = touch;
  }
  const on = seen.indexOf('install');
  assert.ok(on >= 0, `no touch carried the note: ${JSON.stringify(seen)}`);
  assert.ok(seen.slice(on + 1).includes(null), `no touch after the note was cleared: ${JSON.stringify(seen)}`);
  assert.equal(task.waitingOn, null);
});

test('a log that throws while the wait is announced neither skips the wait nor leaves the note set', async () => {
  const task = taskOf();
  const addLog = store.addLog;
  store.addLog = function patched(t, phase, line, ...rest) {
    if (t === task && /triage finished with the install still running/.test(String(line))) throw new Error('disk full');
    return addLog.call(this, t, phase, line, ...rest);
  };
  const steps = rig(SLOW_INSTALL, { triagePhase: () => shortTriage(steps, () => { throw new Error('triage exploded'); }) });
  try {
    await noStrayRejections(async () => {
      // The error of the triage is the one that surfaces, not the one of the log.
      await assert.rejects(run(task, 'assigned', steps), /triage exploded/);
    });
  } finally {
    store.addLog = addLog;
  }
  assert.ok(steps.ev.includes('deps.during_triage:end'), `the install was not awaited: ${steps.ev.join(' ')}`);
  assert.equal(task.waitingOn ?? null, null);
});

test('a project that disappears before the triage stops the run before any triage session starts', async () => {
  const task = taskOf();
  const entry = { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} };
  const steps = rig();
  const bring = steps.bringMain;
  // The project is unregistered right after the last step that runs before the triage.
  steps.bringMain = async (...args) => {
    const out = await bring(...args);
    saveProjects([{ ...entry, id: 'elsewhere', name: 'elsewhere' }]);
    return out;
  };
  try {
    await noStrayRejections(async () => {
      await assert.rejects(run(task, 'assigned', steps), /no project is registered/);
    });
  } finally {
    saveProjects([entry]);
  }
  assert.equal(steps.ev.includes('triage:start'), false, 'no triage session was left running with no owner');
  assert.deepEqual(steps.whens, []);
});

test('a HEAD read that fails at the start of the PR step is recorded against «pr», not the phase before', async () => {
  const task = taskOf({ phase: 'testing', fixedAt: HEAD, e2ePassedAt: HEAD, qa: { ui: false } });
  const steps = rig();
  let reads = 0;
  // The first read is the tests gate; the second is the demo's, before the PR.
  steps.headCommit = async () => {
    reads += 1;
    if (reads >= 2) throw new Error('websocket closed');
    return HEAD;
  };
  await assert.rejects(run(task, 'testing', steps), /websocket closed/);
  assert.equal(reads, 2, 'it failed on the PR step\'s read');
  assert.equal(task.phase, 'pr', 'Retry resumes at the PR, not at a QA or a fix already paid for');
});

// ---------------------------------------------------------------------------
// Demo next to the PR

test('the demo is written while the PR body is composed and the PR opened', async () => {
  const task = atPr();
  // The demo lasts until the PR is open: a run that awaited it first would never get there.
  const steps = rig({ demo: 'draft:end' });
  await run(task, 'pr', steps);

  before_(steps, 'demo:start', 'compose:end');
  before_(steps, 'demo:start', 'draft:end');
  before_(steps, 'compose:end', 'draft:start');
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.phase, null);
  assert.equal(task.prNumber, 99);
  assert.equal(task.demoAt, HEAD);
});

test('while only the demo is left the card says «demo», and the run ends with no phase', async () => {
  const task = atPr();
  let seen = null;
  const steps = rig({ demo: ['draft:end', QUIET] });
  const demo = steps.generateDemoSteps;
  steps.generateDemoSteps = async (t, i) => {
    const r = await demo(t, i);
    seen = { phase: t.phase, state: t.state };
    return r;
  };
  await run(task, 'pr', steps);
  assert.deepEqual(seen, { phase: 'demo', state: 'pr_draft' });
  assert.equal(task.phase, null);
});

test('with overlapDemo off the demo starts after the PR is open, in a phase of its own', async () => {
  const task = atPr();
  const steps = rig();
  await withFlags({ overlapDemo: false }, () => run(task, 'pr', steps));
  before_(steps, 'draft:end', 'demo:start');
  assert.deepEqual(names(spansOf(task, 'phase')), ['pr', 'demo']);
});

test('a demo that fails in its own way never stops the PR', async () => {
  const task = atPr();
  const steps = rig({ draft: 'demo:end' }, {
    generateDemoSteps: () => steps.act('demo', [], () => { throw new Error('no data to demo'); }),
  });
  await run(task, 'pr', steps);
  before_(steps, 'demo:start', 'draft:end');
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.phase, null);
  assert.equal(task.prNumber, 99);
  assert.notEqual(task.demoAt, HEAD, 'a demo that failed is not a demo that is done');
  assert.ok(JSON.stringify(task.log).includes('no data to demo'), 'the failure is logged');
});

test('a PR that fails keeps the demo that finished and rethrows its own error', async () => {
  const task = atPr();
  const boom = new Error('push rejected');
  const steps = rig({ demo: ['draft:end', QUIET] }, { draftPrPhase: () => steps.act('draft', [], () => { throw boom; }) });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'pr', steps), (e) => e === boom);
    // Not left running with no owner: it ended before the run gave up.
    assert.ok(steps.ev.includes('demo:end'), steps.ev.join(' '));
  });
  assert.deepEqual(task.demoSteps, ['step 1']);
  assert.equal(task.demoAt, HEAD);
  assert.equal(task.phase, 'pr', 'a retry resumes at the PR');
});

test('the quota in the PR parks on «pr» after the demo ends, and the demo is kept', async () => {
  const task = atPr();
  const steps = rig({ demo: ['draft:end', QUIET] }, { draftPrPhase: () => steps.act('draft', [], () => { throw new pipeline.QuotaExhausted('pr'); }) });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'pr', steps), (e) => e instanceof pipeline.QuotaExhausted && e.resumeFrom === 'pr');
    // Not left running with no owner: it ended before the run gave up.
    assert.ok(steps.ev.includes('demo:end'), steps.ev.join(' '));
  });
  assert.equal(task.demoAt, HEAD);
  assert.equal(task.phase, 'pr');
});

test('the quota in the demo does not interrupt the PR; it parks on «demo» once the PR is open', async () => {
  const task = atPr();
  const steps = rig({ draft: 'demo:end' }, {
    generateDemoSteps: () => steps.act('demo', [], () => { throw new pipeline.QuotaExhausted('demo'); }),
  });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'pr', steps), (e) => e instanceof pipeline.QuotaExhausted && e.resumeFrom === 'demo');
  });
  before_(steps, 'demo:start', 'draft:end');
  assert.ok(steps.ev.includes('draft:end'), 'the PR was opened');
  assert.equal(task.prNumber, 99, 'the result of the PR step is not lost');
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.phase, 'demo');
  assert.notEqual(task.demoAt, HEAD);
});

test('the quota in both steps parks on «pr»', async () => {
  const task = atPr();
  const steps = rig({}, {
    draftPrPhase: () => steps.act('draft', 'demo:end', () => { throw new pipeline.QuotaExhausted('pr'); }),
    generateDemoSteps: () => steps.act('demo', [], () => { throw new pipeline.QuotaExhausted('demo'); }),
  });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'pr', steps), (e) => e instanceof pipeline.QuotaExhausted && e.resumeFrom === 'pr');
  });
  assert.ok(steps.ev.includes('demo:start'));
});

test('a quota in the PR body stops before the draft and still lets the demo finish', async () => {
  const task = atPr();
  const steps = rig({ demo: ['compose:end', QUIET] }, { composePrBody: () => steps.act('compose', [], () => { throw new pipeline.QuotaExhausted('pr'); }) });
  await noStrayRejections(async () => {
    await assert.rejects(run(task, 'pr', steps), (e) => e instanceof pipeline.QuotaExhausted && e.resumeFrom === 'pr');
    // Not left running with no owner: it ended before the run gave up.
    assert.ok(steps.ev.includes('demo:end'), steps.ev.join(' '));
  });
  assert.equal(steps.ev.includes('draft:start'), false);
});

test('a task with the demo off does not start one', async () => {
  const task = atPr({ demo: 'off' });
  const steps = rig();
  await run(task, 'pr', steps);
  assert.equal(steps.ev.includes('demo:start'), false);
  assert.equal(task.phase, null);
});

// ---------------------------------------------------------------------------
// Resume

test('resumed at «pr» with the demo already done on this commit, the demo is not repeated', async () => {
  const task = atPr({ prBody: 'Closes #1', demoAt: HEAD });
  const steps = rig();
  await run(task, 'pr', steps);
  assert.equal(steps.ev.includes('demo:start'), false, steps.ev.join(' '));
  assert.ok(steps.ev.includes('draft:end'));
  assert.equal(task.phase, null);
});

test('resumed at «pr» with a demo from an older commit, the demo runs again', async () => {
  const task = atPr({ prBody: 'Closes #1', demoAt: 'deadbeef00' });
  const steps = rig();
  await run(task, 'pr', steps);
  assert.ok(steps.ev.includes('demo:end'), steps.ev.join(' '));
  assert.equal(task.demoAt, HEAD);
});

test('resumed at «demo» after a quota, only the demo runs', async () => {
  const task = atPr({ phase: 'demo', prNumber: 99, prUrl: 'https://github.com/x/pull/99', state: 'pr_draft' });
  const steps = rig();
  await run(task, 'demo', steps);
  assert.deepEqual(steps.ev, ['demo:start', 'demo:end']);
  assert.equal(task.demoAt, HEAD);
  assert.equal(task.phase, null);
});

// ---------------------------------------------------------------------------
// Span accounting

test('an overlapped run keeps the phases contiguous and runMs free of double counting', async (t) => {
  const task = taskOf();
  const steps = rig({ demo: ['draft:end', QUIET] });
  // The clock only moves when a step starts or ends, so what adds up does it to the millisecond.
  const { now } = metrics.metricsHooks;
  t.after(() => { metrics.metricsHooks.now = now; });
  const t0 = Date.now();
  let clock = t0;
  metrics.metricsHooks.now = () => clock;
  steps.onMark = () => { clock += 100; };
  await run(task, 'assigned', steps);

  const phases = spansOf(task, 'phase');
  assert.deepEqual(names(phases), ['assigned', 'worktree', 'triage', 'fixing', 'testing', 'pr', 'demo']);
  assert.ok(phases.every((s) => s.endedAt && s.outcome === 'ok'), JSON.stringify(phases));
  for (let i = 1; i < phases.length; i += 1) assert.equal(phases[i].startedAt, phases[i - 1].endedAt, `${phases[i].name} starts where the one before ended`);
  const sum = phases.reduce((acc, s) => acc + s.ms, 0);
  assert.equal(sum, clock - t0, 'the phases add up to the run');

  const summary = metrics.summarize(task);
  assert.equal(summary.runMs, sum);
  assert.ok(summary.wallMs >= summary.runMs, `wallMs ${summary.wallMs} < runMs ${summary.runMs}`);
  assert.ok(summary.runMs >= summary.activeMs, `runMs ${summary.runMs} < activeMs ${summary.activeMs}`);

  const steps_ = spansOf(task, 'step');
  const demo = steps_.find((s) => s.name === 'demo_steps');
  assert.ok(demo, names(steps_).join(','));
  assert.equal(demo.meta.overlap, true);
  assert.equal(steps.whens[0], 'during_triage', steps.whens.join(','));
  // The rig opens the span the real step does: the early one is recorded, closed and green.
  const early = steps_.find((s) => s.name === 'prepare_dependencies' && s.meta.when === 'during_triage');
  assert.ok(early && early.endedAt && early.outcome === 'ok', JSON.stringify(steps_));
});

test('a demo that ends before the PR leaves no demo phase, but its step span is recorded', async () => {
  const task = atPr();
  const steps = rig({ compose: ['demo:end', QUIET] });
  await run(task, 'pr', steps);
  const phases = spansOf(task, 'phase');
  assert.deepEqual(names(phases), ['pr']);
  assert.ok(phases.every((s) => s.endedAt && s.outcome === 'ok'));
  const demo = spansOf(task, 'step').find((s) => s.name === 'demo_steps');
  assert.ok(demo && demo.endedAt && demo.outcome === 'ok', JSON.stringify(spansOf(task, 'step')));
  const summary = metrics.summarize(task);
  assert.equal(summary.runMs, phases.reduce((acc, s) => acc + s.ms, 0));
  assert.ok(summary.wallMs >= summary.runMs && summary.runMs >= summary.activeMs);
});

test('an error with the install in flight leaves no span open', async () => {
  const task = taskOf();
  const boom = new Error('triage exploded');
  const steps = rig(SLOW_INSTALL, { triagePhase: () => shortTriage(steps, () => { throw boom; }) });
  await assert.rejects(run(task, 'assigned', steps), (e) => e === boom);
  // The install outlives the triage: it is on record, and it is
  // closed by the time the run gives up because the run waited for it.
  assert.ok(task.timings.some((s) => s.name === 'prepare_dependencies'), 'the install span exists');
  assert.ok(task.timings.every((s) => s.endedAt), JSON.stringify(task.timings.filter((s) => !s.endedAt)));
  const summary = metrics.summarize(task);
  assert.ok(summary.wallMs >= summary.runMs && summary.runMs >= summary.activeMs);
});
