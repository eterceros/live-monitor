import './isolate.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { createRunner } from '../src/runner/app.js';
import { RunnerMachine } from '../src/runner-client.js';
import { freePort } from './free-port.mjs';

/**
 * `CLAUDE_CODE_ENTRYPOINT` decides whether a session gets the design canvas
 * tools. A runner started from inside a Claude session carries its own: only
 * what the board sends may reach the `claude` it spawns.
 */import { tempDir } from './teardown.mjs';

const ROOT = tempDir('hfsmon-runner-canvas-');
const TOKEN = 'secreto-de-prueba';
const FAKE_CLAUDE = path.join(ROOT, 'fake-claude.mjs');
writeFileSync(FAKE_CLAUDE, "process.stdout.write(JSON.stringify({ entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null }) + '\\n');\n");

const previous = process.env.CLAUDE_CODE_ENTRYPOINT;
let runner;
let m;
before(async () => {
  // What the runner's own process inherited.
  process.env.CLAUDE_CODE_ENTRYPOINT = 'heredado';
  const options = { repoPath: path.join(ROOT, 'repo'), worktreeRoot: path.join(ROOT, 'wt'), token: TOKEN };
  runner = createRunner({ ...options, attachmentsDir: path.join(ROOT, 'attachments'), claudeCommand: process.execPath });
  const port = await freePort();
  await runner.listen(port, '127.0.0.1');
  m = new RunnerMachine('devbox', { ...options, url: `http://127.0.0.1:${port}` });
});
after(async () => {
  if (previous === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
  else process.env.CLAUDE_CODE_ENTRYPOINT = previous;
  await runner.close();
});

/** The entrypoint the remote `claude` saw when the board sent `env`. */
async function entrypointWith(env) {
  const proc = m.spawnClaude({ command: 'x', args: [FAKE_CLAUDE], cwd: ROOT, env, signal: new AbortController().signal });
  let text = '';
  proc.stdout.on('data', (b) => { text += b.toString('utf8'); });
  await new Promise((resolve) => proc.once('exit', resolve));
  return JSON.parse(text).entrypoint;
}

test('the entrypoint the board sends arrives, over the inherited one', async () => {
  assert.equal(await entrypointWith({ CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), 'claude-vscode');
});

test('an inherited entrypoint does not reach a session the board sent none for', async () => {
  assert.equal(await entrypointWith({}), null);
});
