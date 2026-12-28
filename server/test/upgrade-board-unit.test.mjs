// Upgrading from the board: the systemd unit the runner runs under.
// Set-up and helpers: `upgrade-board-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  git, head, commitIn, FAKE_DIR, SHELL_SKIP, calls, flag, upgrade, CURRENT, LATEST, registryState,
  repos, box, settleBox, call, noJob, scriptDone,
} from './upgrade-board-world.mjs';

test('pre-check: la unidad hfsmon-runner con otro MainPID que el /info falla en runner_check, sin tocar nada', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  const before = head(repos.box);
  const c4 = commitIn(repos.board, { 'server/src/exec.js': '// exec v4\n' }, 'runner code v4');
  git(['push', 'origin', 'main'], repos.board);
  repos.c4 = c4;
  const other = box.pid + 1000;
  writeFileSync(path.join(FAKE_DIR, 'unit-mainpid'), String(other));
  rmSync(path.join(FAKE_DIR, 'calls.log'), { force: true });
  try {
    await upgrade.requestUpgrade({ target: LATEST });
    const job = await scriptDone();
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_check');
    assert.match(job.error, new RegExp(`pid ${other}`));
    assert.match(job.error, new RegExp(`pid ${box.pid}`));
    assert.match(job.error, /systemctl --user restart hfsmon-runner/);
    assert.doesNotMatch(calls(), /--on-active/, 'sin reinicio programado');
    assert.equal(head(repos.box), before, 'el runner no se tocó');
  } finally {
    rmSync(path.join(FAKE_DIR, 'unit-mainpid'), { force: true });
  }
});

// --- the runner's unit name comes from /info -----------------------------

const unitCase = async (name, { reported, existing, rollback = false }, check) => {
  await noJob();
  await settleBox();
  const n = (repos.unitN = (repos.unitN ?? 0) + 1);
  commitIn(repos.board, { 'server/src/runner-client.js': `// unit case ${name} ${n}` }, `runner code unit ${n}`);
  git(['push', 'origin', 'main'], repos.board);
  box.unit = reported;
  writeFileSync(path.join(FAKE_DIR, 'unit-name'), existing);
  if (rollback) flag('norestart', true);
  const saved = upgrade.upgradeHooks.timing.restartTimeoutMs;
  if (rollback) upgrade.upgradeHooks.timing.restartTimeoutMs = 10_000;
  const before = head(repos.box);
  rmSync(path.join(FAKE_DIR, 'calls.log'), { force: true });
  registryState.latest = CURRENT;
  try {
    await call('POST', '/api/upgrade', { target: CURRENT });
    await upgrade.upgradeRun();
    await check(upgrade.getUpgradeJob(), before);
  } finally {
    registryState.latest = LATEST;
    box.unit = undefined;
    rmSync(path.join(FAKE_DIR, 'unit-name'), { force: true });
    flag('norestart', false);
    upgrade.upgradeHooks.timing.restartTimeoutMs = saved;
    await settleBox();
  }
};

test('unit from /info: the pre-check, the restart and the pid wait all use livemon-runner.service', { skip: SHELL_SKIP }, async () => {
  await unitCase('reported', { reported: 'livemon-runner.service', existing: 'livemon-runner' }, async (job) => {
    assert.equal(job.state, 'done', job.error);
    const log = calls();
    assert.match(log, /systemctl --user show livemon-runner\.service -p LoadState/);
    assert.match(log, /--on-active=2s systemctl --user restart livemon-runner\.service/);
    assert.doesNotMatch(log, /restart hfsmon-runner/);
    assert.doesNotMatch(log, /show hfsmon-runner/);
  });
});

test('unit from /info: a unit that does not exist fails runner_check early, schedules no restart, touches nothing', { skip: SHELL_SKIP }, async () => {
  await unitCase('missing', { reported: 'livemon-runner.service', existing: 'something-else' }, async (job, before) => {
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_check');
    assert.match(job.error, /the runner process \(pid \d+\) is not managed by a systemd user unit named livemon-runner\.service: the board cannot restart it; start it under a user unit or restart it by hand/);
    assert.doesNotMatch(job.error, /older version/);
    assert.doesNotMatch(calls(), /--on-active/);
    assert.equal(head(repos.box), before, 'ni un git reset');
  });
});

test('old runner (no unit in /info) whose unit has another name: fails early and says to restart it once by hand', { skip: SHELL_SKIP }, async () => {
  await unitCase('old-other', { reported: undefined, existing: 'livemon-runner' }, async (job, before) => {
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_check');
    assert.match(job.error, /named hfsmon-runner\.service/);
    assert.match(job.error, /older version/);
    assert.match(job.error, /restart it once by hand/);
    assert.doesNotMatch(calls(), /--on-active/);
    assert.equal(head(repos.box), before);
  });
});

test('old runner (no unit in /info) whose unit is hfsmon-runner still upgrades, and an injected unit name is ignored', { skip: SHELL_SKIP }, async () => {
  for (const reported of [undefined, 'x; rm -rf ~']) {
    await unitCase('fallback', { reported, existing: 'hfsmon-runner' }, async (job) => {
      assert.equal(job.state, 'done', job.error);
      assert.match(calls(), /--on-active=2s systemctl --user restart hfsmon-runner\.service/);
      assert.doesNotMatch(calls(), /rm -rf/);
    });
  }
});

test('unit from /info: the rollback restarts the same unit', { skip: SHELL_SKIP }, async () => {
  await unitCase('rollback', { reported: 'livemon-runner.service', existing: 'livemon-runner', rollback: true }, async (job, before) => {
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_restart');
    assert.equal(head(repos.box), before, 'de vuelta en el commit de antes');
    const log = calls();
    assert.match(log, new RegExp(`--unit=hfsmon-upgrade-${job.id}-rollback .*--on-active=2s systemctl --user restart livemon-runner\.service`));
    assert.doesNotMatch(log, /restart hfsmon-runner/);
    assert.match(job.error, /livemon-runner\.service/);
  });
});
