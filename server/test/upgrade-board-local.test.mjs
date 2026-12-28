// Upgrading from the board: a local board that shares the runner's checkout.
// Set-up and helpers: `upgrade-board-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  git, head, commitIn, SHELL_SKIP, fakeClaude, upgrade, LATEST, CLI_LATEST, pathCliCalls, repos,
  box, RESTART_MARKER, settleBox, noJob, n, jobWith,
} from './upgrade-board-world.mjs';

// --- a local board sharing the box's checkout --------------------------------

/** A fake local board on loopback, reached by the real `curl` through the runner. */
async function localBoard(answer) {
  const { createServer } = await import('node:http');
  const posts = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.method === 'POST') posts.push({ url: req.url, body: body ? JSON.parse(body) : null });
      const [status, value] = answer(req);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  box.board = { pid: 1, port: server.address().port, unit: 'live-monitor-board.service', root: repos.box };
  return { posts, close: () => { box.board = null; return new Promise((r) => server.close(r)); } };
}

/** origin/main one commit ahead of the box, and a `done` job waiting for its runners. */
async function aheadOfBox() {
  await noJob();
  await settleBox();
  git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.board);
  git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
  const before = head(repos.box);
  box.runningCommit = before;
  const after = commitIn(repos.board, { 'README.md': `# shared ${n}\n` }, 'new code');
  git(['push', 'origin', 'main'], repos.board);
  fakeClaude(CLI_LATEST);
  const job = {
    postLaptop: 'pending', mode: 'windows',
    runners: { box: { commitBefore: before, commitAfter: null, cliBefore: CLI_LATEST, cliAfter: null } },
  };
  return { before, after, job };
}

test('a local board on the runner\'s checkout does the update itself', { skip: SHELL_SKIP }, async () => {
  const { before, after, job: over } = await aheadOfBox();
  const fake = await localBoard((req) => {
    if (req.method === 'POST') {
      // What the board's script does: move the checkout, schedule the runner.
      git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
      writeFileSync(RESTART_MARKER(), '');
      return [202, { job: { id: 'u-local', state: 'done', runnerRestart: { status: 'scheduled' } } }];
    }
    return [200, { idle: { reasons: [] } }];
  });
  try {
    await jobWith('done', over);
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    assert.deepEqual(fake.posts, [{ url: '/api/upgrade', body: { target: LATEST } }]);
    assert.match(job.steps.find((x) => x.name === 'runner_code').detail, /done by the local board/);
    assert.equal(job.steps.find((x) => x.name === 'runner_restart').state, 'ok');
    assert.equal(job.runners.box.commitAfter, after);
    assert.notEqual(before, after);
    assert.doesNotMatch(readFileSync(upgrade.logFile(job.id), 'utf8'), /git pull --ff-only|--unit=\S+-restart/, 'neither pulled nor restarted by msi');
  } finally {
    await fake.close();
  }
});

test('the local board\'s restart found the runner busy: a warning, not a failed job', { skip: SHELL_SKIP }, async () => {
  const { job: over } = await aheadOfBox();
  // The restart never comes, so the job waits this out in full.
  const { timing } = upgrade.upgradeHooks;
  const saved = timing.restartTimeoutMs;
  timing.restartTimeoutMs = 10_000;
  const fake = await localBoard((req) => {
    if (req.method === 'POST') {
      // Scheduled, but its last look keeps the runner: no restart ever happens.
      git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
      return [202, { job: { id: 'u-local', state: 'done', runnerRestart: { status: 'scheduled' } } }];
    }
    return [200, { idle: { reasons: [] } }];
  });
  try {
    await jobWith('done', over);
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    const step = job.steps.find((x) => x.name === 'runner_restart');
    assert.equal(step.state, 'warn');
    assert.match(step.detail, /restarts it once it is free/);
  } finally {
    timing.restartTimeoutMs = saved;
    await fake.close();
  }
});

test('the local board left the runner restart pending (busy): msi does not restart it either', { skip: SHELL_SKIP }, async () => {
  const { job: over } = await aheadOfBox();
  const fake = await localBoard((req) => {
    if (req.method === 'POST') {
      git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
      return [202, { job: { id: 'u-local', state: 'done', runnerRestart: { status: 'pending' } } }];
    }
    return [200, { idle: { reasons: [] } }];
  });
  try {
    await jobWith('done', over);
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    const step = job.steps.find((x) => x.name === 'runner_restart');
    assert.equal(step.state, 'warn');
    assert.match(step.detail, /restarts it once it is free/);
    assert.doesNotMatch(readFileSync(upgrade.logFile(job.id), 'utf8'), /--unit=\S+-restart/, 'no restart scheduled from msi');
  } finally {
    await fake.close();
  }
});

test('a local board that refuses, or runs without board.json, keeps its folder untouched', { skip: SHELL_SKIP }, async () => {
  const { before, job: over } = await aheadOfBox();
  const fake = await localBoard((req) => (req.method === 'POST' ? [409, { error: 'tracked files are modified' }] : [200, { idle: { reasons: [] } }]));
  try {
    await jobWith('done', over);
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    const step = job.steps.find((x) => x.name === 'runner_code');
    assert.equal(step.state, 'warn');
    assert.match(step.detail, /tracked files are modified/);
    assert.equal(head(repos.box), before);
  } finally {
    await fake.close();
  }
});

test('a busy local board holds a waiting job, and «now» is passed on to it', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  const fake = await localBoard(() => [200, { idle: { reasons: [{ text: 'a chat is running' }] } }]);
  try {
    box.runningCommit = head(repos.box);
    const state = await upgrade.upgradeState({ fresh: true });
    assert.deepEqual(state.idle.reasons.map((r) => r.text), ['box board: a chat is running']);
    await jobWith('waiting', { runners: { box: {} } });
    await upgrade.evaluateWaiting();
    assert.equal(upgrade.getUpgradeJob().state, 'waiting');
    upgrade.cancelUpgrade();
  } finally {
    await fake.close();
    await upgrade.checkUpgrade({ fresh: true });
  }
});

test('un runner que falla no se salta el claude del PATH; el trabajo termina en failed', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  pathCliCalls.length = 0;
  const readme = path.join(repos.box, 'README.md');
  const clean = readFileSync(readme, 'utf8');
  writeFileSync(readme, `${clean}dirty\n`);
  try {
    await jobWith('done', {
      postLaptop: 'pending', mode: 'windows', runners: { box: { commitBefore: head(repos.box), commitAfter: null, cliBefore: CLI_LATEST, cliAfter: null } },
    });
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_check');
    assert.equal(job.steps.find((x) => x.name === 'laptop_cli')?.state, 'ok');
    assert.equal(pathCliCalls.length, 1);
  } finally {
    writeFileSync(readme, clean);
  }
});
