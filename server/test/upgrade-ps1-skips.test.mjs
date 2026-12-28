import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, delay, SDK, SKIP, BOOTSTRAP, git, makeSandbox, spawnNode, cleanup, readJob, stepStates,
  npmInstalls, readRepo, claudeInstalls, runUpgrade, pushToOrigin, prepareSandboxes,
} from './upgrade-ps1-sandbox.mjs';

describe('upgrade.ps1 en un repo de prueba: pasos que se omiten o abortan', { skip: SKIP, timeout: 1_200_000 }, () => {
  before(prepareSandboxes);

  test('codeOnly: avanza a origin/main sin instalar el SDK ni hacer commit', async () => {
    const ctx = await makeSandbox('code-only');
    try {
      pushToOrigin(ctx, 'other-code', (dir) => fs.writeFileSync(path.join(dir, 'NEWCODE.md'), 'new\n'));
      const target = git(ctx.dir, ctx.env, '--git-dir', ctx.remote, 'rev-parse', 'main');
      const { res } = await runUpgrade(ctx, { job: { codeOnly: true, target: { sdk: '0.3.272', cli: '2.1.272' } } });
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      const states = stepStates(job);
      assert.equal(states.laptop_pull, 'ok');
      assert.equal(states.laptop_commit, undefined);
      assert.equal(states.laptop_bootstrap, undefined);
      assert.deepEqual(npmInstalls(ctx), []);
      assert.equal(git(ctx.repo, ctx.env, 'rev-parse', 'HEAD'), target);
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('laptop_guard aborta si un node corre desde server\\node_modules, sin tocar nada, y rearranca el tablero', async () => {
    const ctx = await makeSandbox('guard');
    try {
      const holdDir = path.join(ctx.repo, 'server', 'node_modules', 'fake-dev');
      fs.mkdirSync(holdDir, { recursive: true });
      fs.writeFileSync(path.join(holdDir, 'hold.js'), 'setInterval(() => {}, 1000);\n');
      const holder = spawnNode(ctx, [path.join(holdDir, 'hold.js')]);
      await delay(300);
      const headBefore = git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
      const pkgBefore = readRepo(ctx, 'server/package.json');

      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.state, 'failed', res.output);
      assert.equal(job.failedStep, 'laptop_guard');
      assert.match(job.error, new RegExp(`node\\.exe pid ${holder.pid}`));
      assert.equal(job.laptop.rolledBack, false);
      assert.equal(stepStates(job).laptop_start, 'ok');
      assert.equal(stepStates(job).laptop_install, undefined);
      assert.deepEqual(npmInstalls(ctx), []);
      assert.equal(git(ctx.repo, ctx.env, 'rev-parse', 'HEAD'), headBefore);
      assert.deepEqual(readRepo(ctx, 'server/package.json'), pkgBefore);
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('si upgrade.json no es este job en laptop, no cambia nada y solo arranca el tablero', async () => {
    const ctx = await makeSandbox('handover');
    try {
      const { res } = await runUpgrade(ctx, { job: { state: 'done' } });
      assert.equal(res.code, 1, res.output);
      assert.equal(readJob(ctx).state, 'done');
      assert.equal(readJob(ctx).steps.length, 2);
      assert.equal(fs.existsSync(path.join(ctx.tools, 'npm-calls.log'))
        ? npmInstalls(ctx).length : 0, 0);
      assert.equal(fs.existsSync(path.join(ctx.repo, '.hfs-monitor.upgrading')), false);
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('con la misma versión (force) no hay nada que commitear: laptop_commit skipped y el job termina en done', async () => {
    const ctx = await makeSandbox('same');
    try {
      const headBefore = git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
      const { res } = await runUpgrade(ctx, { job: { target: { sdk: '0.3.272', cli: '2.1.272' }, force: true } });
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(job.failedStep, null);
      const states = stepStates(job);
      assert.equal(states.laptop_install, 'ok');
      assert.equal(states.laptop_verify, 'ok');
      assert.deepEqual(claudeInstalls(ctx), []);
      assert.equal(states.laptop_bootstrap, 'skipped');
      assert.equal(states.laptop_commit, 'skipped');
      assert.equal(states.laptop_push, 'ok');
      assert.equal(states.laptop_start, 'ok');
      assert.deepEqual(job.laptop, { commit: null, pushed: true, pushError: null, rolledBack: false });
      assert.equal(git(ctx.repo, ctx.env, 'rev-parse', 'HEAD'), headBefore);
      assert.deepEqual(readRepo(ctx, 'remote/bootstrap.sh'), Buffer.from(BOOTSTRAP, 'utf8'));
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('laptop_guard aborta si bootstrap.sh tiene cambios sin commitear, y el cambio sobrevive', async () => {
    const ctx = await makeSandbox('dirty');
    try {
      const edited = BOOTSTRAP + '# a local edit\n';
      fs.writeFileSync(path.join(ctx.repo, 'remote', 'bootstrap.sh'), edited);
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.state, 'failed', res.output);
      assert.equal(job.failedStep, 'laptop_guard');
      assert.match(job.error, /uncommitted changes/);
      assert.deepEqual(npmInstalls(ctx), []);
      assert.equal(job.laptop.rolledBack, false);
      assert.deepEqual(readRepo(ctx, 'remote/bootstrap.sh'), Buffer.from(edited, 'utf8'));
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });
});
