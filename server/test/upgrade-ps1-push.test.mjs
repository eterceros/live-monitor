import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, gone, waitFor, FILES, SKIP, git, makeSandbox, cleanup, readJob, stepStates, runUpgrade,
  pushToOrigin, commitLocally, originHead, headOf, marker, prepareSandboxes,
} from './upgrade-ps1-sandbox.mjs';

describe('upgrade.ps1 en un repo de prueba: integrar y publicar', { skip: SKIP, timeout: 1_200_000 }, () => {
  before(prepareSandboxes);

  test('con commits locales, origin/main se integra antes de instalar y el push lo lleva', async () => {
    const ctx = await makeSandbox('pushdiverged');
    try {
      commitLocally(ctx);
      pushToOrigin(ctx, 'other-a', (dir) => fs.writeFileSync(path.join(dir, 'other.txt'), 'x'));
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(stepStates(job).laptop_pull, 'ok');
      assert.equal(job.laptop.pushed, true);
      assert.equal(originHead(ctx), headOf(ctx));
      assert.ok(fs.existsSync(path.join(ctx.repo, 'other.txt')), 'the other commit is in the checkout');
      assert.equal(git(ctx.repo, ctx.env, 'log', '-1', '--format=%P', 'HEAD~1').split(' ').length, 2, 'the bump sits on a merge');
      assert.equal(fs.existsSync(marker(ctx)), false);
    } finally {
      await cleanup(ctx);
    }
  });

  test('origin/main avanza durante la actualización: se integra aparte y el checkout no cambia bajo el tablero', async () => {
    const ctx = await makeSandbox('pushmoved');
    try {
      const other = path.join(ctx.dir, 'other-late');
      pushToOrigin(ctx, 'other-late', (dir) => fs.writeFileSync(path.join(dir, 'first.txt'), '1'));
      git(ctx.repo, ctx.env, 'pull', '-q', '--ff-only', 'origin', 'main');
      fs.writeFileSync(path.join(other, 'late.txt'), 'late');
      git(other, ctx.env, 'add', '-A');
      git(other, ctx.env, 'commit', '-q', '-m', 'late work');
      const posix = other.replaceAll('\\', '/');
      fs.writeFileSync(path.join(ctx.repo, '.git', 'hooks', 'post-commit'), `#!/bin/sh\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE\ngit -C '${posix}' push -q origin main\n`);
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(job.laptop.pushed, true, res.output);
      assert.equal(headOf(ctx), job.laptop.commit, 'the checkout stays on what was installed');
      assert.notEqual(originHead(ctx), job.laptop.commit);
      assert.equal(fs.existsSync(path.join(ctx.repo, 'late.txt')), false);
    } finally {
      await cleanup(ctx);
    }
  });

  test('un merge que choca: aviso claro, nada a medias y el job termina en done', async () => {
    const ctx = await makeSandbox('pushconflict');
    try {
      fs.writeFileSync(path.join(ctx.repo, 'clash.txt'), 'mine');
      git(ctx.repo, ctx.env, 'add', 'clash.txt');
      git(ctx.repo, ctx.env, 'commit', '-q', '-m', 'local work');
      pushToOrigin(ctx, 'other-b', (dir) => fs.writeFileSync(path.join(dir, 'clash.txt'), 'theirs'));
      const remoteBefore = originHead(ctx);
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(stepStates(job).laptop_push, 'warn');
      assert.equal(job.laptop.pushed, false);
      assert.match(job.laptop.pushError, /merging it did not apply cleanly/);
      assert.equal(originHead(ctx), remoteBefore);
      assert.equal(job.laptop.commit, headOf(ctx));
      assert.equal(git(ctx.repo, ctx.env, 'status', '--porcelain', '--', ...FILES), '');
    } finally {
      await cleanup(ctx);
    }
  });

  test('un push rechazado por un hook lo dice así', async () => {
    const ctx = await makeSandbox('pushhook');
    try {
      fs.writeFileSync(path.join(ctx.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n');
      const { res } = await runUpgrade(ctx);
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.match(job.laptop.pushError, /a hook or a permission/);
    } finally {
      await cleanup(ctx);
    }
  });

  test('un push que se cuelga se corta: aviso, y el job termina en done', async () => {
    const ctx = await makeSandbox('pushhang', { pushHang: true });
    try {
      const remoteBefore = git(ctx.dir, ctx.env, '--git-dir', ctx.remote, 'rev-parse', 'main');
      // A board that never exits by itself: laptop_stop has to Stop-Process it.
      const { res, board } = await runUpgrade(ctx, { exitAfterMs: 0, extra: ['-PushTimeoutMs', '3000', '-BoardWaitMs', '1500'] });
      const job = readJob(ctx);
      assert.equal(res.code, 0, res.output);
      assert.equal(job.state, 'done', res.output);
      assert.equal(stepStates(job).laptop_push, 'warn');
      assert.equal(job.laptop.pushed, false);
      assert.match(job.laptop.pushError, /timed out/);
      assert.equal(job.laptop.commit, git(ctx.repo, ctx.env, 'rev-parse', 'HEAD'));
      assert.equal(git(ctx.dir, ctx.env, '--git-dir', ctx.remote, 'rev-parse', 'main'), remoteBefore);
      assert.ok(await waitFor(() => gone(board), 5000), 'the old board was stopped');
      assert.ok(await answers(ctx.port));
    } finally {
      await cleanup(ctx);
    }
  });
});
