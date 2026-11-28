import './isolate.mjs';   // first: isolates the data directory
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { config } from '../src/config.js';
import { saveProjects } from '../src/projects.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import { registerRunnerClient } from '../src/machine.js';
import { forgetRunnerHealth } from '../src/runner-client.js';
import { ensureCheckout, checkoutStatus, checkoutsBusy, checkoutHooks, resetCheckouts } from '../src/checkout.js';
import { startPrepare } from '../src/prepare.js';
import { sweep, retryClone, resetBgClone } from '../src/bgclone.js';

/**
 * Putting a project on a runner is opt-in, and what is already there is never
 * repeated. The import route has the same check in `bgclone-routes.test.mjs`.
 */

const saved = config.machines;
after(() => {
  resetBgClone();
  if (saved === undefined) delete config.machines; else config.machines = saved;
  registerRunnerClient((name) => { throw new Error(`machines.${name}: runner client not loaded`); });
});

const who = { assignee: 'a', reviewer: 'r' };
const entry = (id, extra = {}) => ({
  id, name: id, ...who, repo: `o/${id}`, repoPath: `/board/${id}`, worktreeRoot: `/board/${id}-wt`, ...extra,
});
/** A project on a convention path, one with a path written in the config, and the default one. */
const IDS = ['ehr', 'srv', DEFAULT_PROJECT_ID];
const register = (machines) => saveProjects(IDS.map((id) => entry(id, machines ? { machines } : {})));

const yes = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });

/** A runner as a plain object; `dirs` maps a checkout path to its origin. */
function fakeBox({ dirs = {}, files = [] } = {}) {
  const box = {
    kind: 'runner', name: 'devbox', home: '/home/zoe', repoPath: '/x', worktreeRoot: '/y',
    path: path.posix, calls: [], shells: [], dirs: new Map(Object.entries(dirs)), files: new Set(files),
    info: async () => ({ home: '/home/zoe' }),
    fs: {
      exists: async (p) => box.files.has(p) || box.dirs.has(p) || (p.endsWith('/.git') && box.dirs.has(p.slice(0, -5))),
      mkdir: async () => {},
      rm: async (p) => { box.dirs.delete(p); box.files.delete(p); },
    },
    shell: async (command) => { box.shells.push(command); return yes(); },
    exec: async (file, args) => {
      box.calls.push([file, ...args]);
      if (file === 'gh' && args[0] === 'api') return yes('true\n');
      if (file === 'gh') { box.dirs.set(args[3], `https://github.com/${args[2]}.git`); return yes(); }
      if (file === 'mv') {
        const [, , from, to] = args;
        box.dirs.set(to, box.dirs.get(from));
        box.dirs.delete(from);
        return yes();
      }
      if (args.includes('get-url')) return yes(`${box.dirs.get(args[1])}\n`);
      return yes();
    },
  };
  return box;
}

function useBox(box) {
  config.machines = {
    devbox: {
      kind: 'runner', url: 'http://127.0.0.1:9', token: 't', repoPath: '/x', worktreeRoot: '/y',
      projects: { srv: { repoPath: '/srv/srv', worktreeRoot: '/srv/srv-wt' } },
    },
  };
  registerRunnerClient(() => box);
  return box;
}

const idle = async () => {
  for (let i = 0; i < 600 && checkoutsBusy().length; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(checkoutsBusy().length, 0);
};
const clones = (box) => box.calls.filter((c) => c[0] === 'gh' && c[1] === 'repo');

/** The code each entry point reports: thrown, or left on the job. */
async function codeOf(run, project) {
  try {
    await run();
  } catch (e) {
    return e.code ?? e.message;
  }
  await idle();
  return checkoutStatus('devbox', project).code ?? checkoutStatus('devbox', project).status;
}

beforeEach(() => {
  resetBgClone();
  resetCheckouts();
  forgetRunnerHealth();
  register();
  checkoutHooks.holdsNewWork = () => false;
});

test('with nothing authorised the background sweep clones nothing', async () => {
  const box = useBox(fakeBox());
  assert.deepEqual(await sweep(), []);
  await idle();
  assert.deepEqual(clones(box), []);
});

for (const [name, run] of [
  ['retryClone', (project) => retryClone('devbox', project)],
  ['startPrepare', (project) => startPrepare('devbox', project)],
  ['ensureCheckout, as chats and tasks call it', (project) => ensureCheckout('devbox', project)],
]) {
  for (const [kind, project] of [['a convention path', 'ehr'], ['an explicit path', 'srv'], ['the default project', DEFAULT_PROJECT_ID]]) {
    test(`with nothing authorised ${name} does not clone onto ${kind}`, async () => {
      const box = useBox(fakeBox());
      assert.equal(await codeOf(() => run(project), project), 'not_authorised');
      await idle();
      assert.deepEqual(clones(box), []);
    });
  }
}

for (const [name, run] of [
  ['the background sweep', () => sweep()],
  ['retryClone', () => retryClone('devbox', 'ehr')],
  ['startPrepare', () => startPrepare('devbox', 'ehr')],
  ['ensureCheckout', () => ensureCheckout('devbox', 'ehr')],
]) {
  test(`a runner with node_modules is never reinstalled by ${name}`, async () => {
    register({ devbox: { authorised: true, install: 'yes' } });
    const dir = '/home/zoe/src/ehr';
    const box = useBox(fakeBox({
      dirs: { [dir]: 'https://github.com/o/ehr.git' }, files: [`${dir}/package-lock.json`, `${dir}/node_modules`],
    }));
    await run();
    await idle();
    assert.deepEqual(box.shells, []);
    assert.deepEqual(clones(box), []);
    assert.notEqual(checkoutStatus('devbox', 'ehr').status, 'failed', checkoutStatus('devbox', 'ehr').error);
  });
}
