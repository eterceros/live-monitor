import express from 'express';
import { ROOT } from './config.js';
import { store } from './store.js';
import { openSides } from './stack-side.js';
import { listProjects } from './projects.js';
import { machineFor, ensureHome } from './machine.js';
import { holderMachines, getHolderByKey, holderKey } from './projectchats.js';
import { gitBusyReason, movingReason, gitMutex } from './pipeline.js';
import { removePlace } from './move.js';
import { snapshot, classifyHolders } from './holders.js';
import { removeWorktree, dirSize, RO } from './worktree.js';
import { DOCKER_LABEL, worktreeId, composeName } from './taskenv.js';

/**
 * What no live task owns: git worktrees nobody claims, finished tasks that kept
 * theirs, stopped containers / unused volumes and images, and processes left
 * inside those worktrees.
 *
 * Nothing here deletes by itself. `remove` takes one item, scans again and acts
 * only if the item is still there and still unowned: what the browser saw may
 * be minutes old. A locked worktree is refused; anything that could lose data
 * (`risks`) needs `force: true`.
 */

const PROJECT_CHAT_DIR = '_proyecto';

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** `a` is `b` or inside it, with that machine's path rules. */
function within(machine, a, b) {
  if (!a || !b) return false;
  const rel = machine.path.relative(machine.path.resolve(b), machine.path.resolve(a));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${machine.path.sep}`) && !machine.path.isAbsolute(rel));
}

export { composeName };

export function parseWorktreeList(text) {
  return String(text ?? '').split(/\r?\n\r?\n/).map((block) => {
    const fields = block.split(/\r?\n/).filter(Boolean);
    const value = (name) => {
      const f = fields.find((l) => l === name || l.startsWith(`${name} `));
      return f === undefined ? null : f.slice(name.length + 1);
    };
    return {
      path: value('worktree'),
      branch: value('branch')?.replace('refs/heads/', '') ?? null,
      detached: value('detached') !== null,
      bare: value('bare') !== null,
      locked: value('locked'),
      prunable: value('prunable') !== null,
    };
  }).filter((w) => w.path);
}

// POSIX: pid, cwd and command of every process under "$1", the scan's own ancestors left out.
const POSIX_SCAN = `own=" "; p=$$
while [ "$p" -gt 1 ] 2>/dev/null; do own="$own$p "; p=$(awk '/^PPid:/{print $2}' /proc/$p/status 2>/dev/null); done
for d in /proc/[0-9]*; do pid=\${d#/proc/}; case "$own" in *" $pid "*) continue;; esac
c=$(readlink "$d/cwd" 2>/dev/null) || continue
case "$c/" in "$1"/*) printf '%s\\t%s\\n' "$pid" "$(tr '\\0\\n\\t' '   ' < "$d/cmdline" 2>/dev/null | cut -c1-160)";; esac
done`;

async function defaultFindProcesses(machine, dir) {
  // Here, the same reading a deletion uses: the person's own terminal or editor is not offered.
  if (machine.kind === 'local') return classifyHolders(await snapshot(dir)).end.map(({ pid, what }) => ({ pid, what }));
  if (machine.platform === 'win32') return [];
  const r = await machine.exec('bash', ['-c', POSIX_SCAN, 'scan', dir], { timeoutMs: 30_000 });
  return String(r.stdout ?? '').split('\n').filter(Boolean).map((line) => {
    const [pid, what = ''] = line.split('\t');
    return { pid: Number(pid), what: what.trim() };
  }).filter((h) => h.pid > 0);
}

const defaults = {
  tasks: () => store.all(),
  sides: () => openSides(),
  projects: () => listProjects(),
  machineNames: (projectId) => holderMachines(projectId),
  async machine(name, projectId) {
    await ensureHome(name);
    return machineFor(name, projectId);
  },
  holder: (projectId, name) => getHolderByKey(holderKey(projectId, name)),
  busy: (task) => gitBusyReason(task) ?? movingReason(task),
  lock: (path, fn) => gitMutex.runExclusive(path, fn),
  removePlace,
  removeWorktree,
  findProcesses: defaultFindProcesses,
  boardRoot: ROOT,
};

export function createLeftovers(overrides = {}) {
  const deps = { ...defaults, ...overrides };
  let last = new Map();          // id -> item, for the size requests
  const removing = new Set();

  /** Every (project, machine) pair, and one view per machine for what is not per project. */
  async function places(errors) {
    const out = [];
    for (const project of deps.projects()) {
      for (const name of deps.machineNames(project.id)) {
        try {
          out.push({ project, name, machine: await deps.machine(name, project.id) });
        } catch (e) {
          errors.push({ machine: name, project: project.id, message: e.message });
        }
      }
    }
    return out;
  }

  /** The folders tasks and project chats hold on a machine; `live` ones are not leftovers. */
  function claimsOn(name, pairs) {
    const claims = [];
    for (const task of deps.tasks()) {
      const live = task.state !== 'done' || Boolean(deps.busy(task));
      const add = (path) => { if (path) claims.push({ path, task, live }); };
      if ((task.machine ?? 'local') === name) add(task.worktreePath);
      add(task.places?.[name]?.worktreePath);
      if (task.moving?.from === name) add(task.moving.sourceWt);
      // Where an unfinished task's worktree goes, recorded or not yet.
      if (live && task.branch) {
        const pair = pairs.find((p) => p.name === name && p.project.id === task.project);
        if (pair) add(pair.machine.path.join(pair.machine.worktreeRoot, task.branch.replaceAll('/', '-')));
      }
    }
    // The second copy of an app, while its before/after comparison runs.
    for (const side of deps.sides()) if ((side.machine ?? 'local') === name) claims.push({ path: side.worktreePath, live: true });
    for (const { project, name: n, machine } of pairs) {
      if (n !== name) continue;
      claims.push({ path: machine.path.join(machine.worktreeRoot, PROJECT_CHAT_DIR), live: true });
      const held = deps.holder(project.id, name)?.worktreePath;
      if (held) claims.push({ path: held, live: true });
    }
    return claims;
  }

  const taskRef = (task) => ({ project: task.project, issue: task.issue, title: task.title });

  async function worktreeState(machine, path) {
    const status = await machine.exec('git', [RO, 'status', '--porcelain'], { cwd: path, timeoutMs: 60_000 });
    // A status that cannot be read is not a clean tree.
    return status.ok ? status.stdout.split(/\r?\n/).filter(Boolean).length : null;
  }

  async function scanWorktrees(pairs, errors) {
    const items = [];
    const seen = new Set();
    for (const { project, name, machine } of pairs) {
      try {
        const r = await machine.exec('git', [RO, 'worktree', 'list', '--porcelain'], { cwd: machine.repoPath, timeoutMs: 60_000 });
        if (!r.ok) {
          errors.push({ machine: name, project: project.id, message: `git worktree list: ${String(r.stderr).trim()}` });
          continue;
        }
        const listed = parseWorktreeList(r.stdout);
        const claims = claimsOn(name, pairs);
        const roots = [machine.worktreeRoot, machine.path.join(machine.repoPath, '.claude', 'worktrees')];
        // The first entry is the main checkout.
        for (const wt of listed.slice(1)) {
          const path = machine.path.resolve(wt.path);
          const key = `${name}|${machine.platform === 'win32' ? path.toLowerCase() : path}`;
          if (wt.bare || seen.has(key)) continue;
          if (!roots.some((root) => within(machine, path, root) && !machine.samePath(path, root))) continue;
          // Never a registered checkout or root, nor the code this board runs from.
          if (pairs.some((p) => p.name === name && (within(machine, p.machine.repoPath, path) || within(machine, p.machine.worktreeRoot, path)))) continue;
          if (name === 'local' && within(machine, deps.boardRoot, path)) continue;

          const exact = claims.filter((c) => machine.samePath(c.path, path));
          // A worktree made inside a live task's worktree (a subagent's) is that task's.
          if (claims.some((c) => c.live && within(machine, path, c.path))) continue;
          if (wt.branch && deps.tasks().some((t) => t.project === project.id && t.branch === wt.branch && t.state !== 'done')) continue;
          seen.add(key);

          const task = exact.find((c) => c.task)?.task ?? null;
          const exists = await machine.fs.exists(path);
          const changes = exists ? await worktreeState(machine, path) : 0;
          const risks = [];
          if (changes !== 0) risks.push('dirty');
          if (exists && wt.detached) {
            const refs = await machine.exec('git', [RO, 'for-each-ref', '--count=1', '--contains', 'HEAD'], { cwd: path });
            if (!refs.ok || !refs.stdout.trim()) risks.push('unreachable_commits');
          }
          if (listed.some((o) => o !== wt && !machine.samePath(o.path, path) && within(machine, o.path, path))) risks.push('nested_worktrees');
          items.push({
            id: `${task ? 'finished' : 'worktree'}|${name}|${project.id}|${path}`,
            kind: task ? 'finished' : 'worktree',
            machine: name,
            project: project.id,
            task: task ? taskRef(task) : null,
            name: wt.branch ?? machine.path.basename(path),
            path,
            locked: wt.locked !== null,
            lockReason: wt.locked || null,
            missing: !exists,
            changes,
            risks,
            processes: 0,
            size: null,
          });
        }
      } catch (e) {
        errors.push({ machine: name, project: project.id, message: e.message });
      }
    }
    return items;
  }

  /** Processes standing in a leftover worktree. One look per root first: most hold nobody. */
  async function scanProcesses(pairs, worktrees, errors) {
    const items = [];
    const roots = new Map();
    const look = async (machine, dir) => deps.findProcesses(machine, dir);
    for (const wt of worktrees) {
      if (wt.missing) continue;
      const { machine } = pairs.find((p) => p.name === wt.machine && p.project.id === wt.project);
      try {
        const parent = machine.path.dirname(wt.path);
        const key = `${wt.machine}|${parent}`;
        if (!roots.has(key)) roots.set(key, await look(machine, parent));
        if (!roots.get(key).length) continue;
        const found = await look(machine, wt.path);
        wt.processes = found.length;
        if (found.length) wt.risks.push('processes');
        for (const p of found) {
          items.push({
            id: `process|${wt.machine}|${wt.project}|${p.pid}|${p.what}`,
            kind: 'process', machine: wt.machine, project: wt.project, task: wt.task,
            name: p.what, pid: p.pid, path: wt.path, risks: [], size: null,
          });
        }
      } catch (e) {
        errors.push({ machine: wt.machine, project: wt.project, message: e.message });
      }
    }
    return items;
  }

  async function docker(machine, args, timeoutMs = 30_000) {
    const r = await machine.exec('docker', args, { timeoutMs });
    if (!r.ok) throw Object.assign(new Error(String(r.stderr).trim().split('\n')[0] || `docker exited with ${r.code}`), { exit: r.code });
    return r.stdout;
  }
  const idsOf = async (machine, args) => (await docker(machine, args)).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const inspect = async (machine, args, ids) => (ids.length ? JSON.parse(await docker(machine, [...args, ...ids])) : []);

  /**
   * The tasks a docker object is proven to belong to, by what deleting a
   * worktree goes by (`taskdocker.js`): the worktree's label, or a compose
   * project recorded while the task's containers existed.
   */
  function proven(machine, name, labels, pairs) {
    const label = labels?.[DOCKER_LABEL];
    const compose = labels?.['com.docker.compose.project'];
    const dir = labels?.['com.docker.compose.project.working_dir'];
    return deps.tasks().filter((task) => {
      if (!label) return !dir && Boolean(compose) && Boolean(task.composeProjects?.[name]?.includes(compose));
      const pair = pairs.find((p) => p.name === name && p.project.id === task.project);
      const paths = [
        (task.machine ?? 'local') === name ? task.worktreePath : null,
        task.places?.[name]?.worktreePath,
        // Still known once the worktree is deleted.
        pair && task.branch ? pair.machine.path.join(pair.machine.worktreeRoot, task.branch.replaceAll('/', '-')) : null,
      ];
      return paths.some((p) => p && worktreeId(machine, p) === label);
    });
  }

  /** Who a docker object belongs to, from its labels: `{ live, project, task, by }`. */
  function attribute(machine, name, labels, pairs, claims) {
    const owners = proven(machine, name, labels, pairs);
    if (owners.length) {
      if (owners.some((t) => t.state !== 'done' || deps.busy(t))) return { live: true };
      return { project: owners[0].project, task: taskRef(owners[0]), by: labels?.[DOCKER_LABEL] ? 'label' : 'record' };
    }
    const dir = labels?.['com.docker.compose.project.working_dir'];
    const compose = labels?.['com.docker.compose.project'];
    const label = labels?.[DOCKER_LABEL];
    if (label && claims.some((c) => c.live && worktreeId(machine, c.path) === label)) return { live: true };
    const here = pairs.filter((p) => p.name === name);
    const matches = (path) => (dir ? within(machine, dir, path) : Boolean(compose) && composeName(machine.path.basename(path)) === compose);
    const held = claims.filter((c) => matches(c.path));
    if (held.some((c) => c.live)) return { live: true };
    const by = dir ? 'folder' : 'name';
    const task = held.find((c) => c.task)?.task;
    if (task) return { project: task.project, task: taskRef(task), by };
    const owner = here.find((p) => matches(p.machine.repoPath) || (dir && within(machine, dir, p.machine.worktreeRoot)));
    return owner ? { project: owner.project.id, task: null, by } : { project: null, task: null, by: null };
  }

  async function scanDocker(pairs, errors) {
    const items = [];
    const machines = new Map();
    for (const p of pairs) if (!machines.has(p.name)) machines.set(p.name, p.machine);
    for (const [name, machine] of machines) {
      try {
        const claims = claimsOn(name, pairs);
        const all = await inspect(machine, ['inspect', '--type', 'container'], await idsOf(machine, ['ps', '-aq', '--no-trunc']));
        const add = (type, ref, label, labels, extra = {}) => {
          const owner = attribute(machine, name, labels, pairs, claims);
          if (owner.live) return;
          const risks = [];
          if (type === 'volume') risks.push('volume_data');
          if (!owner.project) risks.push('unattributed');
          items.push({
            id: `${type}|${name}|${ref}`, kind: type, machine: name, ref, name: label,
            project: owner.project, task: owner.task, attributedBy: owner.by, risks, size: null, ...extra,
          });
        };
        for (const c of all) {
          if (!['exited', 'created', 'dead'].includes(c.State?.Status)) continue;
          add('container', c.Id, String(c.Name).replace(/^\//, ''), c.Config?.Labels, { detail: c.Config?.Image });
        }
        const volumes = await idsOf(machine, ['volume', 'ls', '-q', '--filter', 'dangling=true']);
        for (const v of await inspect(machine, ['volume', 'inspect'], volumes)) add('volume', v.Name, v.Name, v.Labels);
        const used = new Set(all.map((c) => c.Image));
        const images = [...new Set(await idsOf(machine, ['image', 'ls', '-q', '--no-trunc']))].filter((id) => !used.has(id));
        for (const i of await inspect(machine, ['image', 'inspect'], images)) {
          add('image', i.Id, i.RepoTags?.[0] ?? i.Id.replace('sha256:', '').slice(0, 12), i.Config?.Labels, { size: i.Size ?? null });
        }
      } catch (e) {
        // No docker on this machine is not an error worth showing.
        if (e.exit !== -1) errors.push({ machine: name, docker: true, message: e.message });
      }
    }
    return items;
  }

  async function scan({ docker: withDocker = true, worktrees: withWorktrees = true } = {}) {
    const errors = [];
    const pairs = await places(errors);
    const worktrees = withWorktrees ? await scanWorktrees(pairs, errors) : [];
    const processes = await scanProcesses(pairs, worktrees, errors);
    const containers = withDocker ? await scanDocker(pairs, errors) : [];
    return { items: [...worktrees, ...processes, ...containers], errors, pairs };
  }

  async function list() {
    const { items, errors } = await scan();
    last = new Map(items.map((i) => [i.id, i]));
    return { items, errors };
  }

  /** Bytes of one listed item, asked one at a time so the list never waits for a disk walk. */
  async function size(id) {
    const item = last.get(id);
    if (!item) throw fail(404, 'gone', 'This item is not in the last inventory');
    if (item.size !== null) return item.size;
    const project = item.project ?? deps.projects().find((p) => deps.machineNames(p.id).includes(item.machine))?.id;
    const machine = await deps.machine(item.machine, project);
    if (item.kind === 'worktree' || item.kind === 'finished') return dirSize(machine, item.path);
    if (item.kind !== 'volume') return null;
    try {
      const df = JSON.parse(await docker(machine, ['system', 'df', '-v', '--format', '{{json .}}'], 20_000));
      return parseSize(df.Volumes?.find((v) => v.Name === item.ref)?.Size);
    } catch {
      return null;
    }
  }

  async function removeNow(id, force) {
    const kind = String(id).split('|')[0];
    const isDocker = ['container', 'volume', 'image'].includes(kind);
    const { items, pairs } = await scan({ docker: isDocker, worktrees: !isDocker });
    const item = items.find((i) => i.id === id);
    if (!item) throw fail(409, 'gone', 'It is no longer a leftover (it is gone, or something owns it now): reload the list');
    if (item.locked) throw fail(409, 'locked', `The worktree is locked${item.lockReason ? ` (${item.lockReason})` : ''}: unlock it by hand first`);
    if (item.risks.includes('nested_worktrees')) throw fail(409, 'nested', 'Other worktrees live inside this one: delete them first');
    if (item.risks.length && force !== true) throw Object.assign(fail(409, 'needs_force', 'Deleting this can lose data: confirm it explicitly'), { risks: item.risks });

    if (isDocker) {
      const machine = pairs.find((p) => p.name === item.machine).machine;
      // Without -f: docker refuses what came into use meanwhile.
      const args = { container: ['rm'], volume: ['volume', 'rm'], image: ['image', 'rm'] }[kind];
      await docker(machine, [...args, item.ref], 120_000);
      return;
    }
    const { machine } = pairs.find((p) => p.name === item.machine && p.project.id === item.project);
    if (kind === 'process') {
      await machine.daemon.kill(item.pid);
      return;
    }
    if (kind === 'finished') {
      const task = deps.tasks().find((t) => t.project === item.task.project && t.issue === item.task.issue);
      const recorded = task && ((task.machine ?? 'local') === item.machine ? task.worktreePath : task.places?.[item.machine]?.worktreePath);
      if (!recorded || !machine.samePath(recorded, item.path)) throw fail(409, 'gone', 'The task no longer holds this worktree');
      await deps.removePlace(task, item.machine);
      return;
    }
    await deps.lock(item.path, async () => {
      // Asked again with no await after it: a task may have taken the folder during the scan.
      if (claimsOn(item.machine, pairs).some((c) => within(machine, item.path, c.path))) throw fail(409, 'gone', 'A task owns this worktree now');
      await deps.removeWorktree(machine, item.path, { onLine: (l) => console.log(`[leftovers] ${l}`) });
    });
  }

  async function remove(id, { force = false } = {}) {
    if (removing.has(id)) throw fail(409, 'busy', 'It is already being deleted');
    removing.add(id);
    try {
      await removeNow(id, force);
      last.delete(id);
    } finally {
      removing.delete(id);
    }
  }

  return { list, size, remove };
}

/** `1.2GB` as docker prints it, in bytes; null when it is not a size. */
export function parseSize(text) {
  const m = /^([\d.]+)\s*([kMGT]?)B/i.exec(String(text ?? ''));
  return m ? Math.round(Number(m[1]) * 1000 ** ['', 'k', 'm', 'g', 't'].indexOf(m[2].toLowerCase())) : null;
}

export function leftoversRouter(api = createLeftovers()) {
  const router = express.Router();
  const route = (fn) => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      res.status(e.status ?? 400).json({ error: e.message, code: e.code ?? null, risks: e.risks ?? null });
    }
  };
  router.get('/api/leftovers', route(() => api.list()));
  router.post('/api/leftovers/size', route(async (req) => ({ size: await api.size(String(req.body?.id ?? '')) })));
  router.post('/api/leftovers/delete', route(async (req) => {
    await api.remove(String(req.body?.id ?? ''), { force: req.body?.force === true });
    return { ok: true };
  }));
  return router;
}
