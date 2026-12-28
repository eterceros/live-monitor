import './isolate.mjs';

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { dockerHooks, removeTaskDocker, recordComposeProjects } from '../src/taskdocker.js';
import { taskEnv, taskTmpDir, isTaskWorktree, worktreeId, DOCKER_LABEL } from '../src/taskenv.js';
import { runCleanup, cleanupHooks } from '../src/cleanup.js';
import { store } from '../src/store.js';
import { createLeftovers } from '../src/leftovers.js';

const root = path.resolve('/boards/app-wt');
const machine = {
  name: 'local', kind: 'local', platform: process.platform, path, worktreeRoot: root,
  samePath: (a, b) => path.resolve(a) === path.resolve(b),
};
const wt = path.join(root, 'fix-12-slug');
const task = { issue: 12, project: 'p', createdAt: '2026-01-01T00:00:00Z' };
const NEW = '2026-02-01T00:00:00Z';
const OLD = '2025-01-01T00:00:00Z';

const box = (id, project, dir) => ({
  Id: id, Name: `/${id}`, Config: { Labels: { 'com.docker.compose.project': project, 'com.docker.compose.project.working_dir': dir } },
});
const vol = (Name, project, CreatedAt = NEW) => ({ Name, CreatedAt, Labels: project ? { 'com.docker.compose.project': project } : {} });

/** A docker that only remembers what it was told to remove. */
function fake(t, { containers = [], volumes = [], down = false } = {}) {
  const removed = [];
  const real = dockerHooks.exec;
  t.after(() => { dockerHooks.exec = real; });
  dockerHooks.exec = async (_machine, args) => {
    const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
    if (down) return { ok: false, code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
    const [a, b] = args;
    if (a === 'ps') return ok(containers.map((c) => c.Id).join('\n'));
    if (a === 'inspect') return ok(JSON.stringify(containers.filter((c) => args.includes(c.Id))));
    if (b === 'ls') {
      if (a !== 'volume') return ok();
      const [key, value] = args.at(-1).replace('label=', '').split('=');
      return ok(volumes.filter((v) => v.Labels[key] === value).map((v) => v.Name).join('\n'));
    }
    if (b === 'inspect') return ok(JSON.stringify(volumes.filter((v) => args.includes(v.Name))));
    removed.push(args.join(' '));
    return ok();
  };
  return removed;
}

test('only what is provably the task\'s is removed', async (t) => {
  const removed = fake(t, {
    containers: [
      box('mine', 'app-18080', wt),
      box('nested', 'fix-12-slug', path.join(wt, 'deploy')),
      box('other', 'perf', path.resolve('/home/perf')),
      box('sibling', 'docker', `${wt}-2`),
    ],
    volumes: [
      vol('app-18080_db', 'app-18080'),
      vol('fix-12-slug_db', 'fix-12-slug'),
      vol('fix-12-slug_old', 'fix-12-slug', OLD),
      vol('perf_pgdata', 'perf'),
      vol('docker_db', 'docker'),
      vol('loose', null),
      { Name: 'labelled', CreatedAt: NEW, Labels: { [DOCKER_LABEL]: worktreeId(machine, wt) } },
    ],
  });
  assert.deepEqual(await removeTaskDocker(task, machine, wt, { projects: ['app-18080'] }), []);
  assert.deepEqual(removed.sort(), [
    'rm -f -v mine', 'rm -f -v nested',
    'volume rm app-18080_db', 'volume rm fix-12-slug_db', 'volume rm labelled',
  ]);
});

test('a compose project also used elsewhere keeps its volumes', async (t) => {
  const removed = fake(t, {
    containers: [box('theirs', 'app-18080', path.resolve('/elsewhere'))],
    volumes: [vol('app-18080_db', 'app-18080')],
  });
  await removeTaskDocker(task, machine, wt, { projects: ['app-18080'] });
  assert.deepEqual(removed, []);
});

test('only compose projects named after the task are recorded', async (t) => {
  fake(t, { containers: [box('a', 'app-18080', wt), box('b', 'perf', wt), box('c', 'deploy', path.join(wt, 'deploy'))] });
  const live = { ...task, log: [], stack: { services: { web: { port: 18080 } } } };
  const touch = store.touch;
  t.after(() => { store.touch = touch; });
  store.touch = () => {};
  await recordComposeProjects(live, machine, wt);
  assert.deepEqual(live.composeProjects, { local: ['app-18080'] });
});

test('a docker that is off leaves the cleanup owed, shows it, and a later try finishes it', async (t) => {
  const { touch, addLog } = store;
  t.after(() => Object.assign(store, { touch, addLog }));
  Object.assign(store, { touch: () => {}, addLog: () => {} });
  const view = cleanupHooks.machine;
  t.after(() => { cleanupHooks.machine = view; });
  cleanupHooks.machine = () => ({ machine: { ...machine, fs: { exists: async () => false, rm: async () => {} } }, error: null });
  const owed = { ...task, owedCleanup: [{ machine: 'local', worktree: path.resolve('/nowhere/fix-12-slug'), projects: [], docker: true, at: Date.now() }] };
  fake(t, { down: true });
  await runCleanup(owed, { force: true });
  assert.match(owed.cleanupError, /Cannot connect/);
  assert.equal(owed.owedCleanup.length, 1);
  fake(t);
  await runCleanup(owed, { force: true });
  assert.equal(owed.owedCleanup, undefined);
  assert.equal(owed.cleanupError, undefined);
});

test('each task worktree has its own short temp folder and label', () => {
  const env = taskEnv(machine, wt);
  assert.equal(env.TMPDIR, taskTmpDir(machine, wt));
  assert.notEqual(env.TMPDIR, taskTmpDir(machine, `${wt}-2`));
  assert.ok(taskTmpDir({ ...machine, platform: 'linux', path: path.posix }, '/w/x').length < 30);
  assert.match(env.BOARD_TASK_LABEL, /^com\.hfs-monitor\.worktree=[0-9a-f]{12}$/);
  assert.equal(isTaskWorktree(machine, wt), true);
  assert.equal(isTaskWorktree(machine, path.join(root, '_proyecto')), false);
  assert.equal(isTaskWorktree(machine, path.resolve('/boards/app')), false);
});

test('the leftovers list names the finished task a recorded or labelled volume belongs to', async () => {
  const done = { issue: 12, project: 'p', title: 'T', state: 'done', branch: 'fix/12-slug', composeProjects: { local: ['app-18080'] } };
  const volumes = [vol('app-18080_db', 'app-18080'), { Name: 'labelled', Labels: { [DOCKER_LABEL]: worktreeId(machine, wt) } }, vol('perf_pgdata', 'perf')];
  const exec = async (_file, args) => {
    const out = args[0] === 'volume' ? (args[1] === 'ls' ? volumes.map((v) => v.Name).join('\n') : JSON.stringify(volumes)) : '';
    return { ok: true, code: 0, stdout: out, stderr: '' };
  };
  const api = createLeftovers({
    tasks: () => [done], projects: () => [{ id: 'p' }], machineNames: () => ['local'], busy: () => null,
    holder: () => null, machine: async () => ({ ...machine, repoPath: path.resolve('/boards/app'), exec }),
  });
  const { items } = await api.list();
  assert.deepEqual(items.map((i) => [i.name, i.task?.issue ?? null]), [['app-18080_db', 12], ['labelled', 12], ['perf_pgdata', null]]);
});

test('an image rebuilt from cache counts from when it was tagged', async (t) => {
  const image = (Id, LastTagTime) => ({
    Id, Created: OLD, Metadata: { LastTagTime }, Config: { Labels: { 'com.docker.compose.project': 'app-18080' } },
  });
  const images = [image('rebuilt', NEW), image('stale', OLD)];
  const removed = [];
  const real = dockerHooks.exec;
  t.after(() => { dockerHooks.exec = real; });
  dockerHooks.exec = async (_machine, args) => {
    const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (b === 'ls') return ok(a === 'image' && args.at(-1).endsWith('=app-18080') ? images.map((i) => i.Id).join(String.fromCharCode(10)) : '');
    if (b === 'inspect') return ok(JSON.stringify(images.filter((i) => args.includes(i.Id))));
    if (a === 'image') removed.push(args.join(' '));
    return ok();
  };
  assert.deepEqual(await removeTaskDocker(task, machine, wt, { projects: ['app-18080'] }), []);
  assert.deepEqual(removed, ['image rm rebuilt']);
});

const SEC = '2026-02-01T10:00:00Z';
const run = (Id, Mounts, extra = {}) => ({ Id, Name: `/${Id}`, Created: '2026-02-01T10:00:00.5Z', Config: { Labels: {} }, Mounts, ...extra });
const bind = (Source) => ({ Type: 'bind', Source });
const named = (Name) => ({ Type: 'volume', Name });
const loose = (Name, CreatedAt = SEC) => ({ Name, CreatedAt, Labels: null });

/** Like `fake`, with a plain `volume ls` too. */
function plain(t, { containers, volumes, fail = () => false }) {
  const removed = [];
  const real = dockerHooks.exec;
  const touch = store.touch;
  t.after(() => { dockerHooks.exec = real; store.touch = touch; });
  store.touch = () => {};
  dockerHooks.exec = async (_machine, args) => {
    const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (a === 'ps') return ok(containers.map((c) => c.Id).join('\n'));
    if (a === 'inspect') return ok(JSON.stringify(containers.filter((c) => args.includes(c.Id))));
    if (b === 'ls') return ok(a === 'volume' && !args.includes('--filter') ? volumes.map((v) => v.Name).join('\n') : '');
    if (b === 'inspect') return ok(JSON.stringify(volumes.filter((v) => args.includes(v.Name))));
    if (fail(args)) return { ok: false, code: 1, stdout: '', stderr: 'volume is in use' };
    removed.push(args.join(' '));
    return ok();
  };
  return removed;
}

test('a plain container bind-mounting only this worktree is the task\'s', async (t) => {
  const removed = plain(t, {
    volumes: [],
    containers: [
      run('mine', [bind(path.join(wt, 'src')), bind(path.resolve('/home/cache'))]),
      run('older', [bind(wt)], { Created: OLD }),
      run('sibling', [bind(`${wt}-2`)]),
      run('both', [bind(wt), bind(`${wt}-2`)]),
      run('all', [bind(root)]),
      run('labelled', [bind(wt)], { Config: { Labels: { [DOCKER_LABEL]: 'other' } } }),
      run('composed', [bind(wt)], { Config: { Labels: { 'com.docker.compose.project': 'x', 'com.docker.compose.project.working_dir': path.resolve('/elsewhere') } } }),
    ],
  });
  await removeTaskDocker({ ...task }, machine, wt);
  assert.deepEqual(removed, ['rm -f -v mine']);
});

test('Docker Desktop\'s spelling of a Windows bind source is understood', async (t) => {
  const win = { ...machine, platform: 'win32', path: path.win32 };
  const removed = plain(t, {
    volumes: [],
    containers: [
      run('vm', [bind('/run/desktop/mnt/host/c/w/fix-12-slug')]),
      run('mac', [bind('/host_mnt/c/W/Fix-12-slug/src')]),
      run('no', [bind('/run/desktop/mnt/host/d/w/fix-12-slug')]),
    ],
  });
  await removeTaskDocker({ ...task }, win, 'C:\\w\\fix-12-slug');
  assert.deepEqual(removed, ['rm -f -v vm', 'rm -f -v mac']);
});

test('only a volume born with a task container and used by nobody else is removed', async (t) => {
  const removed = plain(t, {
    containers: [
      run('mine', ['born', 'earlier', 'later', 'shared', 'tagged'].map(named), { Config: { Labels: { [DOCKER_LABEL]: worktreeId(machine, wt) } } }),
      run('theirs', [named('shared')]),
    ],
    volumes: [
      loose('born'), loose('shared'), loose('unmounted'),
      loose('earlier', '2026-02-01T09:59:59Z'), loose('later', '2026-02-01T10:05:00Z'),
      { Name: 'tagged', CreatedAt: SEC, Labels: { 'com.docker.compose.project': 'perf' } },
    ],
  });
  const own = { ...task };
  assert.deepEqual(await removeTaskDocker(own, machine, wt), []);
  assert.deepEqual(removed, ['rm -f -v mine', 'volume rm born']);
  assert.deepEqual(own.dockerVolumes.local, []);
});

test('a recorded volume outlives its container in the record, unless made again', async (t) => {
  const own = { ...task };
  const mine = run('mine', [named('a'), named('b')], { Config: { Labels: { [DOCKER_LABEL]: worktreeId(machine, wt) } } });
  plain(t, { containers: [mine], volumes: [loose('a'), loose('b')] });
  await recordComposeProjects(own, machine, wt);
  assert.deepEqual(own.dockerVolumes.local.map((v) => v.name), ['a', 'b']);

  const volumes = [loose('a'), loose('b', NEW.replace('02-01', '03-01'))];
  const removed = plain(t, { containers: [], volumes, fail: () => true });
  assert.equal((await removeTaskDocker(own, machine, wt)).length, 1);
  assert.deepEqual(own.dockerVolumes.local.map((v) => v.name), ['a']);
  assert.deepEqual(removed, []);
  const later = plain(t, { containers: [], volumes });
  await removeTaskDocker(own, machine, wt);
  assert.deepEqual(later, ['volume rm a']);
});

const ANON = 'com.docker.volume.anonymous';
const anonymous = (Name, CreatedAt = SEC) => ({ Name, CreatedAt, Labels: { [ANON]: '' } });

test('`compose down` leaves the volumes without a name: only those born with a container of this task go', async (t) => {
  const labels = (dir, project) => ({ Config: { Labels: { 'com.docker.compose.project': project, 'com.docker.compose.project.working_dir': dir } } });
  const containers = [
    run('mine', ['born', 'inherited', 'external', 'later', 'inuse', 'named'].map(named), labels(wt, 'fix-12-slug')),
    run('theirs', ['inuse', 'other-task'].map(named), labels(`${wt}-2`, 'fix-12-slug-2')),
    run('owner', [named('of-the-owner')], labels(path.resolve('/home/perf'), 'perf')),
  ];
  const volumes = [
    anonymous('born'), anonymous('inuse'),
    // Mounted by the task, but there before it: `volumes_from`, or `external` by its long name.
    anonymous('inherited', '2026-02-01T09:59:59Z'), anonymous('external', OLD), anonymous('later', '2026-02-01T10:05:00Z'),
    // Of the same second, but of other containers, or of none.
    anonymous('other-task'), anonymous('of-the-owner'), anonymous('nobodys'),
    { Name: 'named', CreatedAt: SEC, Labels: { [ANON]: '', 'com.docker.compose.project': 'perf' } },
  ];
  const own = { ...task };
  const stopped = plain(t, { containers, volumes });
  await recordComposeProjects(own, machine, wt);
  assert.deepEqual(own.dockerVolumes.local.map((v) => v.name), ['born', 'inuse']);
  assert.deepEqual(stopped, [], 'noting them, which is all a stop does, removes nothing');

  // The stop took the task's containers; now its worktree is deleted.
  const removed = plain(t, { containers: containers.slice(1), volumes });
  assert.deepEqual(await removeTaskDocker(own, machine, wt), []);
  assert.deepEqual(removed, ['volume rm born']);
});
