import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  answers, waitFor, whoami, SKIP, writeJson, fakeClaudeExe, git, makeSandbox, spawnNode, cleanup, runPs, runPsPiped, boardPid, prepareSandboxes, running,
} from './upgrade-ps1-sandbox.mjs';

describe('start.ps1 en un repo de prueba', { skip: SKIP, timeout: 1_200_000 }, () => {
  before(prepareSandboxes);

  // Negative control, run once by hand: `git show <commit before this change>:start.ps1`
  // copied over the sandbox's start.ps1 makes this test fail after 180 s (the pipes
  // never close, the old script lets the board inherit the caller's stdout).
  test('start.ps1 con stdio por pipes termina (close) aunque el tablero siga vivo: no hereda los handles del llamador', async () => {
    const ctx = await makeSandbox('pipes');
    try {
      const r = await runPsPiped(ctx, 'start.ps1');
      assert.ok(r.closed, `los pipes siguen abiertos (el tablero heredo el stdout del llamador); salida: ${r.output}`);
      // flaky-ok: measured against runPsPiped's 180 s wait for pipes that never close
      assert.ok(r.closeMs < 150_000, `close tardo ${r.closeMs} ms`);
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /hfs-monitor iniciado \(PID \d+\)/);
      assert.ok(await waitFor(() => answers(ctx.port), 20_000), 'el tablero responde');
      assert.equal((await whoami(ctx.port))?.pid, boardPid(ctx), 'el tablero sigue vivo tras el close y el .pid lo nombra');
    } finally {
      await cleanup(ctx);
    }
  });

  test('el tablero recibe el entorno del llamador', async () => {
    const ctx = await makeSandbox('env');
    try {
      const env = { ...ctx.env, FAKEBOARD_PROBE: 'ciruela-7' };
      const r = await runPsPiped(ctx, 'start.ps1', [], { env });
      assert.ok(r.closed, r.output);
      assert.equal(r.code, 0, r.output);
      const probe = path.join(ctx.repo, 'server', 'data', 'fake-board-env.txt');
      assert.ok(await waitFor(() => fs.existsSync(probe), 20_000), 'el tablero escribio su entorno');
      assert.equal(fs.readFileSync(probe, 'utf8'), 'ciruela-7');
    } finally {
      await cleanup(ctx);
    }
  });

  test('el tablero no hereda las variables de npm ni de una sesion Claude, y si las demas', async () => {
    const ctx = await makeSandbox('envstrip');
    try {
      const env = { ...ctx.env, CLAUDECODE: '1', CLAUDE_CODE_X: '1', ANTHROPIC_X: '1', npm_x: '1', INIT_CWD: ctx.repo, CLAUDECODE_X: '1', INIT_CWD_X: '1', HFSMON_KEEP: 'si', FAKEBOARD_PROBE: 'ordinaria' };
      const r = await runPsPiped(ctx, 'start.ps1', [], { env });
      assert.ok(r.closed, r.output);
      assert.equal(r.code, 0, r.output);
      const dump = path.join(ctx.repo, 'server', 'data', 'fake-board-envnames.txt');
      assert.ok(await waitFor(() => fs.existsSync(dump) && fs.statSync(dump).size > 0, 20_000), 'el tablero volco su entorno');
      const names = fs.readFileSync(dump, 'utf8').split('\n');
      for (const stripped of ['CLAUDECODE', 'CLAUDE_CODE_X', 'ANTHROPIC_X', 'npm_x', 'INIT_CWD']) {
        assert.ok(!names.some((n) => n.toLowerCase() === stripped.toLowerCase()), `${stripped} no debia llegar al tablero`);
      }
      // The patterns are anchored: look-alikes survive.
      for (const kept of ['CLAUDECODE_X', 'INIT_CWD_X']) assert.ok(names.includes(kept), `${kept} debia sobrevivir`);
      assert.ok(names.includes('HFSMON_KEEP'), 'HFSMON_* sigue llegando');
      assert.ok(names.some((n) => /^path$/i.test(n)), 'PATH sigue llegando');
      assert.equal(fs.readFileSync(path.join(ctx.repo, 'server', 'data', 'fake-board-env.txt'), 'utf8'), 'ordinaria');
    } finally {
      await cleanup(ctx);
    }
  });

  test('pid reutilizado: un node vivo mas nuevo que el .pid (mtime 60 s atras) es obsoleto y no se toca', async () => {
    const ctx = await makeSandbox('pidreuse');
    try {
      const stranger = spawnNode(ctx, ['-e', 'setInterval(() => {}, 1000)']);
      const pf = path.join(ctx.repo, '.hfs-monitor.pid');
      fs.writeFileSync(pf, `${stranger.pid}\r\n`);
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(pf, past, past);
      const r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, new RegExp(`Archivo \\.pid obsoleto \\(PID ${stranger.pid} no es el tablero\\); se borra\\.`));
      assert.ok(await waitFor(() => answers(ctx.port), 20_000), 'el tablero arranco');
      assert.notEqual(boardPid(ctx), stranger.pid);
      assert.ok(running(stranger), 'el node ajeno no se toco');
    } finally {
      await cleanup(ctx);
    }
  });

  test('un .pid con un proceso vivo que no es node es obsoleto: se arranca y ese proceso sigue vivo', async () => {
    const ctx = await makeSandbox('stalepid');
    try {
      const stranger = spawn('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 120'], { stdio: 'ignore', windowsHide: true });
      ctx.children.push(stranger);
      assert.ok(running(stranger));
      fs.writeFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), `${stranger.pid}\r\n`);
      const r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, new RegExp(`Archivo \\.pid obsoleto \\(PID ${stranger.pid} no es el tablero\\); se borra\\.`));
      assert.ok(await waitFor(() => answers(ctx.port), 20_000), 'el tablero arranco');
      assert.notEqual(boardPid(ctx), stranger.pid);
      assert.ok(running(stranger), 'el proceso ajeno no se toco');
    } finally {
      await cleanup(ctx);
    }
  });

  test('un .pid con basura es obsoleto y no impide arrancar', async () => {
    const ctx = await makeSandbox('garbagepid');
    try {
      fs.writeFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), 'no soy un pid\r\n');
      const r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /Archivo \.pid obsoleto/);
      assert.ok(await waitFor(() => answers(ctx.port), 20_000));
    } finally {
      await cleanup(ctx);
    }
  });

  test('si npm ci falla, arranca igualmente, avisa y sale con 2', async () => {
    const ctx = await makeSandbox('installfail');
    try {
      fs.rmSync(path.join(ctx.repo, 'server', 'node_modules'), { recursive: true, force: true });
      writeJson(path.join(ctx.tools, 'scenario.json'), { binary: [true], versions: null, fakeClaude: fakeClaudeExe, ciExit: 1 });
      const r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 2, r.output);
      const warn = /AVISO: npm ci del servidor fallo \(codigo 1\)/;
      assert.match(r.output, warn);
      const lines = r.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      assert.match(lines.at(-1), warn, 'el aviso es la ultima linea');
      assert.ok(await waitFor(() => answers(ctx.port), 20_000), 'el tablero responde');
    } finally {
      await cleanup(ctx);
    }
  });

  test('si la compilacion del frontend falla, arranca igualmente, avisa y sale con 2', async () => {
    const ctx = await makeSandbox('buildfail');
    try {
      writeJson(path.join(ctx.tools, 'scenario.json'), { binary: [true], versions: null, fakeClaude: fakeClaudeExe, buildExit: 3 });
      const r = await runPs(ctx, 'start.ps1');
      assert.equal(r.code, 2, r.output);
      const warn = /AVISO: la compilacion del frontend fallo \(codigo 3\)/;
      assert.match(r.output, warn);
      const lines = r.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      assert.match(lines.at(-1), warn, 'el aviso es la ultima linea');
      assert.ok(lines.some((l) => /hfs-monitor iniciado \(PID \d+\)/.test(l)));
      assert.ok(await waitFor(() => answers(ctx.port), 20_000), 'el tablero responde');
      assert.equal((await whoami(ctx.port))?.pid, boardPid(ctx), 'el .pid nombra al tablero que responde');
    } finally {
      await cleanup(ctx);
    }
  });
});
