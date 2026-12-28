import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, JOB_ID, SDK, BIN_PKG, FILES, SKIP, BOOTSTRAP, git, makeSandbox, cleanup, readJob,
  stepStates, npmInstalls, sdkBinVersion, readRepo, claudeInstalls, pathCliVersion, runUpgrade,
  prepareSandboxes,
} from './upgrade-ps1-sandbox.mjs';

describe('upgrade.ps1 en un repo de prueba: instalar y verificar', { skip: SKIP, timeout: 1_200_000 }, () => {
  before(prepareSandboxes);

  test('camino feliz: instala, verifica, no toca el claude del PATH, edita bootstrap.sh, hace commit y push, y arranca el tablero', async () => {
    const ctx = await makeSandbox('happy');
    try {
      const headBefore = git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(job.failedStep, null);
      assert.equal(job.error, null);
      assert.equal(job.step, null);
      assert.match(job.endedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      assert.equal(typeof job.scriptPid, 'number');
      assert.deepEqual(job.steps.map((s) => [s.name, s.state]), [
        ['runner_check', 'ok'], ['laptop_launch', 'ok'],
        ['laptop_stop', 'ok'], ['laptop_guard', 'ok'], ['laptop_pull', 'skipped'], ['laptop_install', 'ok'], ['laptop_verify', 'ok'],
        ['laptop_bootstrap', 'ok'], ['laptop_commit', 'ok'], ['laptop_start', 'ok'], ['laptop_push', 'ok'],
      ]);

      const head = git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
      assert.notEqual(head, headBefore);
      assert.deepEqual(job.laptop, { commit: head, pushed: true, pushError: null, rolledBack: false });
      assert.equal(git(ctx.repo, ctx.env, 'log', '-1', '--format=%B'), 'Move to Claude Agent SDK 0.3.273 and CLI 2.1.273');
      assert.deepEqual(git(ctx.repo, ctx.env, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), FILES);
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--', ...FILES), '');
      assert.equal(git(ctx.dir, ctx.env, '--git-dir', ctx.remote, 'rev-parse', 'main'), head);

      // Only the default moved: the ✔, the em dashes and the LF endings are intact.
      assert.deepEqual(readRepo(ctx, 'remote/bootstrap.sh'), Buffer.from(BOOTSTRAP.replace(':-2.1.272', ':-2.1.273'), 'utf8'));
      assert.equal(JSON.parse(readRepo(ctx, 'server/package.json')).dependencies[SDK], '^0.3.273');
      assert.equal(sdkBinVersion(ctx), '2.1.273');
      // The claude on PATH is the restarted board's business, never the script's.
      assert.deepEqual(claudeInstalls(ctx), []);
      assert.equal(pathCliVersion(ctx), '2.1.272');

      assert.equal(fs.existsSync(path.join(ctx.repo, '.hfs-monitor.upgrading')), false);
      assert.ok(job.logTail.length > 0 && job.logTail.length <= 40);
      assert.ok(job.logTail.every((l) => /^\d{4}-\d\d-\d\dT\S+Z /.test(l)));
      assert.ok(fs.existsSync(path.join(ctx.repo, 'server', 'data', 'upgrade', `${JOB_ID}.log`)));
      const hosts = fs.readFileSync(path.join(ctx.repo, 'server', 'data', 'fake-board-hosts.log'), 'utf8');
      assert.match(hosts, /^127\.0\.0\.1 \/api\/upgrade$/m);
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('el binario nativo que falta al primer npm install aparece al segundo', async () => {
    const ctx = await makeSandbox('second', { binary: [false, true] });
    try {
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(stepStates(job).laptop_verify, 'ok');
      assert.match(job.steps.find((s) => s.name === 'laptop_verify').detail, /attempt 2/);
      assert.deepEqual(npmInstalls(ctx), [
        ['install', `${SDK}@0.3.273`, '--prefix', 'server'],
        ['install', '--prefix', 'server'],
      ]);
      assert.equal(sdkBinVersion(ctx), '2.1.273');
      assert.deepEqual(claudeInstalls(ctx), []);
      assert.equal(pathCliVersion(ctx), '2.1.272');
      assert.equal(job.laptop.rolledBack, false);
    } finally {
      await cleanup(ctx);
    }
  });

  test('si el binario nunca aparece, vuelve atrás, falla en laptop_verify y arranca igualmente', async () => {
    const ctx = await makeSandbox('rollback', { binary: [false, false, false, true] });
    try {
      const headBefore = git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
      const pkgBefore = readRepo(ctx, 'server/package.json');
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.state, 'failed', res.output);
      assert.equal(job.failedStep, 'laptop_verify');
      assert.match(job.error, /attempt 3: claude\.exe is missing/);
      assert.equal(job.laptop.rolledBack, true);
      const states = stepStates(job);
      assert.equal(states.laptop_verify, 'failed');
      assert.equal(states.laptop_rollback, 'ok');
      assert.equal(states.laptop_start, 'ok');
      assert.equal(states.laptop_commit, undefined);

      const installs = npmInstalls(ctx);
      assert.equal(installs.length, 4);
      assert.deepEqual(installs[2], ['install', '--no-save', `${BIN_PKG}@0.3.273`, '--prefix', 'server']);
      assert.deepEqual(installs[3], ['install', '--prefix', 'server']);

      assert.equal(git(ctx.repo, ctx.env, 'rev-parse', 'HEAD'), headBefore);
      assert.deepEqual(readRepo(ctx, 'server/package.json'), pkgBefore);
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--', ...FILES), '');
      assert.equal(sdkBinVersion(ctx), '2.1.272');
      assert.equal(fs.readFileSync(path.join(ctx.tools, 'claude.version'), 'utf8').trim(), '2.1.272');
      assert.equal(fs.existsSync(path.join(ctx.repo, '.hfs-monitor.upgrading')), false);
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('un claude.exe con otra versión es un fallo: reintenta, vuelve atrás y falla en laptop_verify', async () => {
    const ctx = await makeSandbox('mismatch', { versions: ['2.1.270', '2.1.270', '2.1.270'] });
    try {
      const headBefore = git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.state, 'failed', res.output);
      assert.equal(job.failedStep, 'laptop_verify');
      assert.match(job.error, /attempt 3: claude\.exe is 2\.1\.270, expected 2\.1\.273/);
      assert.equal(npmInstalls(ctx).length, 4);
      assert.equal(job.laptop.rolledBack, true);
      assert.equal(stepStates(job).laptop_rollback, 'ok');
      assert.equal(stepStates(job).laptop_start, 'ok');
      assert.equal(sdkBinVersion(ctx), '2.1.272');
      assert.equal(git(ctx.repo, ctx.env, 'rev-parse', 'HEAD'), headBefore);
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--', ...FILES), '');
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });
});
