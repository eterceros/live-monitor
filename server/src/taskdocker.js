import { store } from './store.js';
import { DOCKER_LABEL, worktreeId, composeName } from './taskenv.js';

/**
 * The docker resources of one task's worktree. The rule is proof, never a
 * guess:
 *
 * - a container is the task's when compose says it was started from a folder
 *   inside the worktree, or it carries the worktree's label;
 * - a volume, network or image is the task's when it carries the label, or
 *   belongs to a compose project whose name is the task's own (it holds the
 *   worktree's folder name or a port the board gave the task), that no other
 *   folder or task uses, and was created after the task. Compose leaves no
 *   folder on those, hence the extra conditions. A fixed name (`perf`) never
 *   qualifies.
 */

const COMPOSE_PROJECT = 'com.docker.compose.project';
const WORKING_DIR = 'com.docker.compose.project.working_dir';

/** Test seam. Under `node --test` the real docker is never called. */
export const dockerHooks = {
  exec: (machine, args, opts) => (process.env.NODE_TEST_CONTEXT
    ? Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'docker is off in tests' })
    : machine.exec('docker', args, opts)),
};

async function docker(machine, args, timeoutMs = 30_000) {
  const r = await dockerHooks.exec(machine, args, { timeoutMs });
  // `code -1`: there is no docker to run on that machine.
  if (!r.ok) throw Object.assign(new Error(String(r.stderr).trim().split('\n')[0] || `docker exited with ${r.code}`), { exit: r.code });
  return r.stdout;
}
const ids = async (machine, args) => [...new Set((await docker(machine, args)).split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
const inspect = async (machine, args, list) => (list.length ? JSON.parse(await docker(machine, [...args, ...list])) : []);
const containers = async (machine) => inspect(machine, ['inspect', '--type', 'container'], await ids(machine, ['ps', '-aq', '--no-trunc']));

/**
 * An image rebuilt from cache keeps the date of its first build: when it was
 * tagged is when this build made it.
 */
const imageDate = (o) => (Date.parse(o.Metadata?.LastTagTime) > Date.parse(o.Created) ? o.Metadata.LastTagTime : o.Created);

const folderName = (machine, wt) => composeName(machine.path.basename(wt));

function within(machine, dir, root) {
  const rel = machine.path.relative(machine.path.resolve(root), machine.path.resolve(dir));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${machine.path.sep}`) && !machine.path.isAbsolute(rel));
}

function ownsContainer(machine, wt, c) {
  const labels = c.Config?.Labels ?? {};
  return labels[DOCKER_LABEL] === worktreeId(machine, wt)
    || Boolean(labels[WORKING_DIR]) && within(machine, labels[WORKING_DIR], wt);
}

const isTaskName = (name, folder, ports) => [folder, ...ports.map(String)].filter(Boolean)
  .some((token) => new RegExp(`(^|[^a-z0-9])${token}($|[^a-z0-9])`).test(name));

/**
 * Notes the compose projects the task's containers belong to, while there are
 * containers to prove it: after a `down` only the volumes are left, and those
 * name no folder. Never throws.
 */
export async function recordComposeProjects(task, machine, wt = task.worktreePath) {
  if (!wt) return;
  try {
    const folder = folderName(machine, wt);
    const ports = Object.values(task.stack?.services ?? {}).map((s) => s.port).filter(Boolean);
    const found = (await containers(machine))
      .filter((c) => ownsContainer(machine, wt, c))
      .map((c) => c.Config.Labels[COMPOSE_PROJECT])
      .filter((name) => name && isTaskName(name, folder, ports));
    if (!found.length) return;
    task.composeProjects ??= {};
    task.composeProjects[machine.name] = [...new Set([...(task.composeProjects[machine.name] ?? []), ...found])];
    store.touch(task);
  } catch { /* docker off: what was recorded before still counts */ }
}

/** Compose project names other tasks have a claim on, on that machine. */
function claimedByOthers(task, machine) {
  const names = new Set();
  for (const other of store.all()) {
    if (other === task) continue;
    for (const name of other.composeProjects?.[machine.name] ?? []) names.add(name);
    const wt = (other.machine ?? 'local') === machine.name ? other.worktreePath : other.places?.[machine.name]?.worktreePath;
    if (wt) names.add(folderName(machine, wt));
  }
  return names;
}

/**
 * Removes what is the worktree's. Answers the failures (empty when done);
 * throws when docker cannot be asked at all.
 */
export async function removeTaskDocker(task, machine, wt, { projects = [], log = () => {} } = {}) {
  const failures = [];
  const remove = async (args, ref, what) => {
    try {
      await docker(machine, [...args, ref], 120_000);
      log(`removed ${what}`);
    } catch (e) {
      failures.push(`${what}: ${e.message}`);
    }
  };

  const all = await containers(machine);
  const mine = all.filter((c) => ownsContainer(machine, wt, c));
  // `-v` takes only the anonymous volumes of that container.
  for (const c of mine) await remove(['rm', '-f', '-v'], c.Id, `container ${String(c.Name).replace(/^\//, '')}`);

  const shared = claimedByOthers(task, machine);
  for (const c of all) if (!mine.includes(c)) shared.add(c.Config?.Labels?.[COMPOSE_PROJECT]);
  const names = [...new Set([...projects, folderName(machine, wt)])].filter((n) => n && !shared.has(n));
  const since = Date.parse(task.createdAt ?? '');
  const id = worktreeId(machine, wt);
  const filters = [
    { label: `${DOCKER_LABEL}=${id}`, is: (labels) => labels?.[DOCKER_LABEL] === id, fresh: () => true },
    ...names.map((name) => ({
      label: `${COMPOSE_PROJECT}=${name}`,
      is: (labels) => labels?.[COMPOSE_PROJECT] === name,
      fresh: (created) => Date.parse(created) >= since,
    })),
  ];
  // Without `-f`: docker refuses whatever is in use.
  const kinds = [
    { kind: 'volume', list: ['volume', 'ls', '-q'], look: ['volume', 'inspect'], ref: (o) => o.Name, name: (o) => o.Name, created: (o) => o.CreatedAt, labels: (o) => o.Labels },
    { kind: 'network', list: ['network', 'ls', '-q'], look: ['network', 'inspect'], ref: (o) => o.Id, name: (o) => o.Name, created: (o) => o.Created, labels: (o) => o.Labels },
    { kind: 'image', list: ['image', 'ls', '-q', '--no-trunc'], look: ['image', 'inspect'], ref: (o) => o.Id, name: (o) => o.RepoTags?.[0] ?? o.Id, created: imageDate, labels: (o) => o.Config?.Labels },
  ];
  for (const k of kinds) {
    for (const f of filters) {
      const found = await inspect(machine, k.look, await ids(machine, [...k.list, '--filter', `label=${f.label}`]));
      for (const o of found) {
        if (f.is(k.labels(o)) && f.fresh(k.created(o))) await remove([k.kind, 'rm'], k.ref(o), `${k.kind} ${k.name(o)}`);
      }
    }
  }
  return failures;
}
