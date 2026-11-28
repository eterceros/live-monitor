import './isolate.mjs';   // first: isolates the data directory
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { DATA_DIR } from './isolate.mjs';

import { config } from '../src/config.js';
import { projectOf, machineOptionsOf, setMachineAuthorised } from '../src/projects.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import { registerRunnerClient } from '../src/machine.js';
import { ensureCheckout, resetCheckouts } from '../src/checkout.js';
import { sweep, machineRow } from '../src/bgclone.js';

/** A board with no `projects.json`: its registry follows `config.json`, and finding a copy must not freeze it. */

const FILE = path.join(DATA_DIR, 'projects.json');
const saved = { machines: config.machines, project: config.project, github: config.github };
after(() => {
  Object.assign(config, saved);
  if (saved.machines === undefined) delete config.machines;
  resetCheckouts();
  registerRunnerClient((name) => { throw new Error(`machines.${name}: runner client not loaded`); });
});

const yes = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });

test('a correct copy found on a board without projects.json counts as permission without creating the file', async () => {
  config.project = { ...config.project, repoPath: '/board/hfs', worktreeRoot: '/board/hfs-wt' };
  config.github = { ...config.github, repo: 'o/hfs', assignee: 'first', reviewer: 'rev' };
  config.machines = { devbox: { kind: 'runner', url: 'http://127.0.0.1:9', token: 't', repoPath: '/x', worktreeRoot: '/y' } };
  const box = {
    kind: 'runner', name: 'devbox', home: '/home/zoe', repoPath: '/x', worktreeRoot: '/y', path: path.posix,
    info: async () => ({ home: '/home/zoe' }),
    fs: { exists: async (p) => p === '/x' || p === '/x/.git' },
    exec: async (file, args) => yes(args.includes('get-url') ? 'https://github.com/o/hfs.git\n' : ''),
  };
  registerRunnerClient(() => box);
  assert.equal(existsSync(FILE), false);
  assert.equal(machineOptionsOf(DEFAULT_PROJECT_ID, 'devbox').authorised, null);

  await sweep();
  assert.equal((await machineRow(DEFAULT_PROJECT_ID, 'devbox')).authorised, true);
  await ensureCheckout('devbox', DEFAULT_PROJECT_ID);
  assert.equal(machineOptionsOf(DEFAULT_PROJECT_ID, 'devbox').authorised, true);
  assert.equal(existsSync(FILE), false, 'nothing was written');
  config.github = { ...config.github, assignee: 'second' };
  assert.equal(projectOf(DEFAULT_PROJECT_ID).assignee, 'second', 'config.json edits still apply');

  // The owner's own choice is written, and wins over what was found.
  setMachineAuthorised(DEFAULT_PROJECT_ID, 'devbox', false);
  assert.equal(JSON.parse(readFileSync(FILE, 'utf8'))[0].machines.devbox.authorised, false);
  await sweep();
  assert.equal((await machineRow(DEFAULT_PROJECT_ID, 'devbox')).authorised, false);
});
