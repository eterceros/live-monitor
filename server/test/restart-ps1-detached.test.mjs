import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, freePort, waitFor, whoami, SKIP, SWEEP, readPid, makeSandbox, cleanup, startOldBoard, runPiped, running,
} from './restart-ps1-sandbox.mjs';

describe('restart.ps1 killed mid-way, stop.ps1 with a stale pid file (sandbox)', { skip: SKIP }, () => {
  test('stop.ps1 with a reused pid (a live node that started after the pid file) kills nothing', async () => {
    const port = await freePort();
    const ctx = makeSandbox('reuse', port);
    try {
      const old = await startOldBoard(ctx);
      const pidFile = path.join(ctx.repo, '.hfs-monitor.pid');
      // The file claims to have been written 60 s before this node started.
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(pidFile, past, past);
      const r = await runPiped(ctx, 'stop.ps1', SWEEP);
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /Archivo \.pid obsoleto/, r.output);
      assert.ok(!fs.existsSync(pidFile), 'the stale pid file is removed');
      assert.ok(running(old) && await answers(port), 'the node process was not killed');
    } finally {
      await cleanup(ctx);
    }
  });

  test('stop.ps1 with a stale pid file (a live non-node process) kills nothing and removes the file', async () => {
    const port = await freePort();
    const ctx = makeSandbox('stale', port);
    // The test's own short-lived, self-terminating process; it is not node.
    const other = spawn('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 60'], { stdio: 'ignore', windowsHide: true });
    ctx.children.push(other);
    try {
      assert.ok(running(other));
      const pidFile = path.join(ctx.repo, '.hfs-monitor.pid');
      fs.writeFileSync(pidFile, String(other.pid));
      const r = await runPiped(ctx, 'stop.ps1', SWEEP);
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /Archivo \.pid obsoleto/, r.output);
      assert.ok(!fs.existsSync(pidFile), 'the stale pid file is removed');
      assert.ok(running(other), 'the unrelated process was not killed');
    } finally {
      await cleanup(ctx);
    }
  });

  test('a restart whose whole process tree is killed mid-way still finishes (detached worker)', async () => {
    const port = await freePort();
    const ctx = makeSandbox('detach', port);
    try {
      await startOldBoard(ctx);
      const before = await whoami(port);
      assert.ok(before, 'the old board says who it is');
      // root node -> powershell (restart front), like a restart typed inside the board.
      const rootScript = `
        const { spawn } = require('child_process');
        spawn('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',${JSON.stringify(path.join(ctx.repo, 'restart.ps1'))},
          '-Port','${port}','-PortFrom','1','-PortTo','0'], { stdio: 'ignore', windowsHide: true });
        setInterval(() => {}, 1000);`;
      const root = spawn(process.execPath, ['-e', rootScript], { cwd: ctx.repo, env: ctx.env, stdio: 'ignore', windowsHide: true });
      ctx.children.push(root);
      const log = path.join(ctx.repo, 'hfs-monitor.restart.log');
      const result = path.join(ctx.repo, '.hfs-monitor.restart.result');
      // The worker's first line: it is running and about to stop the board.
      assert.ok(await waitFor(() => fs.existsSync(log) && /Reiniciando/.test(fs.readFileSync(log, 'utf8')), 60_000), 'the worker started');
      // Kill the root, the front and whatever hangs from them: the whole tree.
      // flaky-ok: root is this test's own running child
      execFileSync('taskkill', ['/PID', String(root.pid), '/T', '/F'], { stdio: 'ignore' });
      assert.ok(await waitFor(() => fs.existsSync(result), 120_000), 'the worker still wrote its result');
      assert.equal(fs.readFileSync(result, 'utf8').trim(), '0', fs.readFileSync(log, 'utf8'));
      assert.match(fs.readFileSync(log, 'utf8'), /El tablero responde/);
      const after = await whoami(port);
      assert.ok(after && after.boot !== before.boot, 'a new board is up');
      assert.equal(readPid(ctx), after.pid, 'and the pid file names it');
      assert.ok(await answers(port), 'the new board answers');
    } finally {
      await cleanup(ctx);
    }
  });
});
