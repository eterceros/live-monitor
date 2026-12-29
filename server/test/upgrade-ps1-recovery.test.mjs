import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, gone, waitFor, SKIP, writeJson, makeSandbox, spawnNode, cleanup, runPs, readRepo,
  headOf, marker, prepareSandboxes,
} from './upgrade-ps1-sandbox.mjs';

describe('start.ps1 tras una actualización cortada', { skip: SKIP, timeout: 1_200_000 }, () => {
  before(prepareSandboxes);

  test('si upgrade.ps1 muere con el tablero ya arrancado por su start.ps1, la marca se quita sola', async () => {
    const ctx = await makeSandbox('marker-start');
    try {
      const doomed = spawnNode(ctx, ['-e', 'setTimeout(() => {}, 60000)']);
      const now = new Date().toISOString();
      writeJson(path.join(ctx.repo, '.hfs-monitor.update-incomplete'), { jobId: 'u-x', startedAt: now, headBefore: headOf(ctx), dirtied: false, childPid: 0, childStartedAt: null, phase: 'start' });
      writeJson(path.join(ctx.repo, '.hfs-monitor.upgrading'), { pid: doomed.pid, startedAt: now });
      const r = await runPs(ctx, 'start.ps1', ['-Force', '-NoRepair']);
      assert.equal(r.code, 0, r.output);
      assert.ok(await answers(ctx.port));
      assert.equal(fs.existsSync(marker(ctx)), false, 'a clean start in phase start proves the update complete');
    } finally {
      await cleanup(ctx);
    }
  });

  test('una marca en otra fase la sigue siendo de upgrade.ps1: start.ps1 -NoRepair no la quita', async () => {
    const ctx = await makeSandbox('marker-rollback');
    try {
      const now = new Date().toISOString();
      writeJson(path.join(ctx.repo, '.hfs-monitor.update-incomplete'), { jobId: 'u-x', startedAt: now, headBefore: headOf(ctx), dirtied: false, childPid: 0, childStartedAt: null, phase: 'rollback' });
      const r = await runPs(ctx, 'start.ps1', ['-Force', '-NoRepair']);
      assert.equal(r.code, 0, r.output);
      assert.equal(fs.existsSync(marker(ctx)), true);
    } finally {
      await cleanup(ctx);
    }
  });

  test('start.ps1 repara una actualización cortada antes de arrancar y quita la marca', async () => {
    const ctx = await makeSandbox('repair');
    try {
      const pkg = readRepo(ctx, 'server/package.json');
      fs.writeFileSync(path.join(ctx.repo, 'server', 'package.json'), '{"half":true}\n');
      writeJson(marker(ctx), { jobId: 'cut', dirtied: true, childPid: 0 });
      const res = await runPs(ctx, 'start.ps1');
      assert.equal(res.code, 0, res.output);
      assert.deepEqual(readRepo(ctx, 'server/package.json').toString().replaceAll('\r', ''), pkg.toString());
      const calls = fs.readFileSync(path.join(ctx.tools, 'npm-calls.log'), 'utf8');
      assert.match(calls, /"ci","--prefix"/);
      assert.equal(fs.existsSync(marker(ctx)), false);
      assert.match(res.output, new RegExp(`localhost:${ctx.port}`));
    } finally {
      await cleanup(ctx);
    }
  });

  test('si upgrade.ps1 muere a mitad, el vigilante arranca el tablero', async () => {
    const ctx = await makeSandbox('watch');
    try {
      const doomed = spawnNode(ctx, ['-e', 'setTimeout(() => {}, 60000)']);
      writeJson(path.join(ctx.repo, '.hfs-monitor.upgrading'), { pid: doomed.pid, startedAt: new Date().toISOString() });
      writeJson(marker(ctx), { jobId: 'cut', dirtied: false, childPid: 0 });
      const launched = await runPs(ctx, 'start.ps1', ['-Watch', String(doomed.pid), '-Detach']);
      assert.equal(launched.code, 0, launched.output);
      doomed.kill();
      assert.ok(await waitFor(() => answers(ctx.port), 90_000), 'the watcher started the board');
      assert.ok(await waitFor(() => !fs.existsSync(marker(ctx)), 30_000));
    } finally {
      await cleanup(ctx);
    }
  });

  test('el vigilante espera al start.ps1 que el script muerto dejó en marcha', async () => {
    const ctx = await makeSandbox('watch-start');
    try {
      const doomed = spawnNode(ctx, ['-e', 'setTimeout(() => {}, 60000)']);
      const starter = spawnNode(ctx, ['-e', 'setTimeout(() => {}, 120000)']);
      const now = new Date().toISOString();
      writeJson(path.join(ctx.repo, '.hfs-monitor.upgrading'), { pid: doomed.pid, startedAt: now, startPid: starter.pid, startStartedAt: now });
      const launched = await runPs(ctx, 'start.ps1', ['-Watch', String(doomed.pid), '-Detach']);
      assert.equal(launched.code, 0, launched.output);
      doomed.kill();
      // flaky-ok: proves that nothing happens, there is no condition to wait for
      await new Promise((r) => setTimeout(r, 15_000));
      assert.equal(await answers(ctx.port), false, 'nothing starts while the other start.ps1 runs');
      starter.kill();
      assert.ok(await waitFor(() => answers(ctx.port), 90_000), 'then the watcher starts the board');
    } finally {
      await cleanup(ctx);
    }
  });

  test('.hfs-monitor.upgrading con su pid vivo bloquea start.ps1 y stop.ps1; -Force pasa; un lock huérfano se borra', async () => {
    const ctx = await makeSandbox('lock');
    try {
      const lockFile = path.join(ctx.repo, '.hfs-monitor.upgrading');
      const holder = spawnNode(ctx, ['-e', 'setInterval(() => {}, 1000)']);
      fs.writeFileSync(lockFile, JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString() }));
      const sweep = ['-PortFrom', '1', '-PortTo', '0'];

      let r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 1, r.output);
      assert.match(r.output, new RegExp(`El tablero se esta actualizando \\(pid ${holder.pid}\\); espera o usa -Force`));
      assert.equal(await answers(ctx.port), false);

      r = await runPs(ctx, 'stop.ps1', sweep);
      assert.equal(r.code, 1, r.output);
      assert.ok(fs.existsSync(lockFile));

      r = await runPs(ctx, 'start.ps1', ['-Force']);
      assert.equal(r.code, 0, r.output);
      assert.ok(await waitFor(() => answers(ctx.port), 20_000), 'the board started with -Force');

      r = await runPs(ctx, 'stop.ps1', ['-Force', ...sweep]);
      assert.equal(r.code, 0, r.output);
      assert.ok(await waitFor(async () => !(await answers(ctx.port)), 10_000), 'stop.ps1 -Force stopped the board');
      assert.ok(fs.existsSync(lockFile), '-Force leaves the lock alone');

      holder.kill();
      assert.ok(await waitFor(() => gone(holder), 5000));
      r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 0, r.output);
      assert.equal(fs.existsSync(lockFile), false);
      assert.ok(await waitFor(() => answers(ctx.port), 20_000));
    } finally {
      await cleanup(ctx);
    }
  });
});
