import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, SDK, FILES, SKIP, BOOTSTRAP, writeJson, git, makeSandbox, spawnNode, cleanup, readJob, running, waitFor,
  sdkBinVersion, readRepo, runUpgrade, pushToOrigin, originHead, headOf, marker, prepareSandboxes,
} from './upgrade-ps1-sandbox.mjs';
import { STOP_FILE, STOPPED_FILE } from './ps1-common.mjs';

describe('upgrade.ps1 en un repo de prueba: vuelta atrás', { skip: SKIP, timeout: 1_200_000 }, () => {
  before(prepareSandboxes);

  test('una compilación web rota deshace la actualización y no publica nada', async () => {
    const ctx = await makeSandbox('webbroken');
    try {
      const before = headOf(ctx);
      const remoteBefore = originHead(ctx);
      const file = path.join(ctx.tools, 'scenario.json');
      writeJson(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), buildExit: 1 });
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.failedStep, 'laptop_start');
      assert.equal(job.laptop.rolledBack, true);
      assert.equal(headOf(ctx), before);
      assert.equal(originHead(ctx), remoteBefore);
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--', ...FILES), '');
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });

  test('con core.autocrlf=true, una compilación web rota vuelve de verdad al commit anterior y no dice rolledBack en falso', async () => {
    const ctx = await makeSandbox('autocrlf');
    try {
      // Git for Windows' default: the fast-forward writes CRLF, and the rollback's reset --keep
      // must not take those files for local edits (msi, 2026-12-17).
      git(ctx.repo, ctx.env, 'config', 'core.autocrlf', 'true');
      pushToOrigin(ctx, 'other-code', (dir) => fs.appendFileSync(path.join(dir, 'server', 'src', 'index.js'), '\n// pulled code\n'));
      const before = headOf(ctx);
      const file = path.join(ctx.tools, 'scenario.json');
      writeJson(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), buildExit: 1, buildFailsOnce: true });
      const { res } = await runUpgrade(ctx, { job: { codeOnly: true, target: { sdk: '0.3.272', cli: '2.1.272' } } });
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.failedStep, 'laptop_start');
      assert.equal(job.laptop.rolledBack, true, res.output);
      assert.equal(headOf(ctx), before, res.output);
      // Tracked files only: the rollback must leave none of them looking edited (CRLF). An untracked
      // folder some tool leaves in the repo root says nothing about the rollback.
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--untracked-files=no'), '');
      assert.equal(fs.existsSync(marker(ctx)), false, 'a rollback that worked clears the marker');
    } finally {
      await cleanup(ctx);
    }
  });

  test('si el tablero no responde tras actualizar, vuelve atrás, lo arranca otra vez y falla en laptop_start', async () => {
    const ctx = await makeSandbox('startfail', { boardSilent: true });
    try {
      const { res } = await runUpgrade(ctx, { startWaitSec: 4 });
      const job = readJob(ctx);
      assert.equal(res.code, 1, res.output);
      assert.equal(job.state, 'failed', res.output);
      assert.equal(job.failedStep, 'laptop_start');
      const start = job.steps.find((s) => s.name === 'laptop_start');
      assert.equal(start.state, 'failed');
      assert.match(start.detail, /second start/);
      assert.equal(job.laptop.commit, null, 'the unpublished commit is undone');
      assert.equal(headOf(ctx), originHead(ctx), 'nothing was published');
      assert.equal(job.laptop.pushed, null);
      assert.equal(job.laptop.rolledBack, true);
      const rollback = job.steps.find((s) => s.name === 'laptop_rollback');
      assert.equal(rollback.state, 'ok');
      assert.match(rollback.detail, /undone \(never pushed\)/);
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--', ...FILES), '');
      // Back at the files the upgrade started from, LF endings included.
      assert.equal(JSON.parse(readRepo(ctx, 'server/package.json')).dependencies[SDK], '^0.3.272');
      assert.deepEqual(readRepo(ctx, 'remote/bootstrap.sh'), Buffer.from(BOOTSTRAP, 'utf8'));
      assert.equal(sdkBinVersion(ctx), '2.1.272');
      assert.equal(fs.existsSync(path.join(ctx.repo, '.hfs-monitor.upgrading')), false);
    } finally {
      await cleanup(ctx);
    }
  });

  test('a board that does not answer is stopped only if the pid file still names it', async () => {
    const ctx = await makeSandbox('swappid', { boardSilent: true });
    const data = (name) => path.join(ctx.repo, 'server', 'data', name);
    // The sandbox's start.ps1 ends only once the pid file has been changed, so upgrade.ps1,
    // which waits for it, cannot give up on the board before that.
    fs.appendFileSync(path.join(ctx.repo, 'start.ps1'), [
      '', "[IO.File]::WriteAllText((Join-Path $root 'server\\data\\swap.ready'), '')",
      "while (-not (Test-Path -LiteralPath (Join-Path $root 'server\\data\\swap.done'))) { Start-Sleep -Milliseconds 100 }", '',
    ].join('\r\n'));
    const run = runUpgrade(ctx, { startWaitSec: 4, job: { codeOnly: true, target: { sdk: '0.3.272', cli: '2.1.272' } } });
    run.catch(() => {}); // awaited below; a failure before that must not be masked
    try {
      assert.ok(await waitFor(() => fs.existsSync(data('swap.ready')), 240_000), 'start.ps1 launched the board');
      // As if the board had died and Windows had handed its pid out again: a node that
      // started after the pid file was written.
      const stranger = spawnNode(ctx, ['-e', 'setInterval(() => {}, 1000)']);
      const pidFile = path.join(ctx.repo, '.hfs-monitor.pid');
      fs.writeFileSync(pidFile, `${stranger.pid}\r\n`);
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(pidFile, past, past);
      fs.writeFileSync(data('swap.done'), '');
      const { res } = await run;
      assert.equal(res.code, 1, res.output);
      assert.equal(readJob(ctx).failedStep, 'laptop_start', res.output);
      assert.ok(running(stranger), `the stranger was not killed\n${res.output}`);
      assert.match(res.output, new RegExp(`pid ${stranger.pid} is not the board started here .*left alone`));
    } finally {
      fs.writeFileSync(data('swap.done'), '');
      await run.catch(() => {});
      // Two boards are up, the one left alone and the second start's: cleanup waits for one.
      fs.writeFileSync(path.join(ctx.repo, STOP_FILE), '');
      const stopped = path.join(ctx.repo, STOPPED_FILE);
      await waitFor(() => fs.existsSync(stopped) && fs.readFileSync(stopped, 'utf8').trim().split('\n').length >= 2, 5000);
      await cleanup(ctx);
    }
  });
});
