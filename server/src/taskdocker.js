import { ONE_SHOT } from './composecheck.js';
import { store } from './store.js';
import { DOCKER_LABEL, worktreeId, composeName } from './taskenv.js';

/**
 * The docker resources of one task's worktree. The rule is proof, never a
 * guess:
 *
 * - a container is the task's when compose says it was started from a folder
 *   inside the worktree, or it carries the worktree's label, or (outside
 *   compose) it was created after the task and bind-mounts the worktree and no
 *   other task's;
 * - a volume with no labels is the task's when it came into being with one of
 *   those containers (`docker run -v name:/path`) and no other container
 *   mounts it. Being mounted is not enough: that one may be anybody's data;
 * - a volume, network or image is the task's when it carries the label, or
 *   belongs to a compose project whose name is the task's own (it holds the
 *   worktree's folder name or a port the board gave the task), that no other
 *   folder or task uses, and was created after the task. Compose leaves no
 *   folder on those, hence the extra conditions. A fixed name (`perf`) never
 *   qualifies.
 */

const COMPOSE_PROJECT = 'com.docker.compose.project';
const WORKING_DIR = 'com.docker.compose.project.working_dir';
/** The one label docker itself puts, on a volume without a name: `compose down` leaves those behind. */
const ANONYMOUS = 'com.docker.volume.anonymous';
/** Docker makes a missing volume while it creates the container: seconds apart. */
const BORN_WITH_MS = 10_000;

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

/** A bind source as the machine writes paths: Docker Desktop shows `C:\x` as its VM sees it. */
function hostPath(machine, source) {
  const m = machine.platform === 'win32' && /^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])(\/.*)?$/i.exec(source);
  return m ? `${m[1]}:${m[2] ?? '/'}` : source;
}

function bindsOnlyThisWorktree(machine, wt, c) {
  const sources = (c.Mounts ?? []).filter((m) => m.Type === 'bind' && m.Source).map((m) => hostPath(machine, m.Source));
  const root = machine.path.dirname(wt);
  return sources.some((s) => within(machine, s, wt))
    // The worktrees' root, or another worktree in it: not this task's alone.
    && sources.every((s) => within(machine, s, wt) || !within(machine, s, root));
}

function ownsContainer(task, machine, wt, c) {
  const labels = c.Config?.Labels ?? {};
  if (labels[DOCKER_LABEL] === worktreeId(machine, wt)) return true;
  if (labels[WORKING_DIR]) return within(machine, labels[WORKING_DIR], wt);
  return !labels[DOCKER_LABEL] && !labels[COMPOSE_PROJECT]
    && Date.parse(c.Created) >= Date.parse(task.createdAt ?? '')
    && bindsOnlyThisWorktree(machine, wt, c);
}

/** The name of the container that publishes a port, or null. Never throws. */
export async function containerOnPort(machine, port) {
  try {
    return (await docker(machine, ['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}'], 10_000)).trim().split(/\r?\n/)[0] || null;
  } catch { return null; }
}

/** The folder outside `wt` that containers of a compose project were started from, or null. Throws when docker does not answer. */
export async function composeElsewhere(machine, name, wt) {
  try {
    const dirs = await ids(machine, ['ps', '-a', '--filter', `label=${COMPOSE_PROJECT}=${name}`, '--format', `{{.Label "${WORKING_DIR}"}}`]);
    return dirs.find((dir) => !within(machine, dir, wt)) ?? null;
  } catch (e) {
    throw Object.assign(new Error(`docker does not answer, so nothing was started: ${e.message}`), { code: e.exit === -1 ? 'docker_missing' : 'docker_stopped', info: {} });
  }
}

/**
 * What the containers of a compose project still have to do before it can be
 * said to work: `{ failed, pending }`, a text with the end of its log (or null)
 * and the services waited for. Throws when docker does not answer.
 */
export async function composeOwes(machine, project) {
  const list = await inspect(machine, ['inspect', '--type', 'container'], await ids(machine, ['ps', '-aq', '--no-trunc', '--filter', `label=${COMPOSE_PROJECT}=${project}`]));
  const pending = [];
  for (const c of list) {
    const name = c.Config?.Labels?.['com.docker.compose.service'] ?? c.Name;
    const { Status: status, ExitCode: code, Health: health } = c.State ?? {};
    const restarts = !['', 'no', undefined].includes(c.HostConfig?.RestartPolicy?.Name);
    const how = status === 'exited' && code !== 0 && !restarts ? `ended with code ${code}` : status === 'running' && health?.Status === 'unhealthy' ? 'is running, but its own health check fails' : null;
    if (how) {
      const r = await dockerHooks.exec(machine, ['logs', '--tail', '8', c.Id], { timeoutMs: 20_000 });
      return { failed: `the container ${name} ${how}: ${`${r.stdout}\n${r.stderr}`.trim().slice(-500)}`, pending };
    }
    const done = status === 'exited' ? code === 0 : status === 'running' && (health?.Status ?? 'healthy') === 'healthy' && (restarts || !ONE_SHOT.test(name));
    if (!done) pending.push(name);
  }
  return { failed: null, pending: [...new Set(pending)].sort() };
}

const mounted = (c) => (c.Mounts ?? []).filter((m) => m.Type === 'volume' && m.Name).map((m) => m.Name);
const volumeNames = (machine) => ids(machine, ['volume', 'ls', '-q']);

/**
 * Writes down the volumes born with the task's containers, while the containers
 * are there to prove it. The date tells a later volume of the same name apart.
 */
async function recordVolumes(task, machine, mine) {
  const wanted = new Set(mine.flatMap(mounted));
  if (!wanted.size) return;
  const there = (await volumeNames(machine)).filter((name) => wanted.has(name));
  const born = (await inspect(machine, ['volume', 'inspect'], there))
    .filter((v) => Object.keys(v.Labels ?? {}).every((l) => l === ANONYMOUS) && mine.some((c) => {
      // A volume's date has no fraction of a second.
      const after = Date.parse(v.CreatedAt) - Math.floor(Date.parse(c.Created) / 1000) * 1000;
      return mounted(c).includes(v.Name) && after >= 0 && after <= BORN_WITH_MS;
    }));
  if (!born.length) return;
  const known = task.dockerVolumes?.[machine.name] ?? [];
  task.dockerVolumes ??= {};
  task.dockerVolumes[machine.name] = [
    ...known.filter((k) => !born.some((v) => v.Name === k.name)),
    ...born.map((v) => ({ name: v.Name, created: v.CreatedAt })),
  ];
  store.touch(task);
}

const isTaskName = (name, folder, ports) => [folder, ...ports.map(String)].filter(Boolean)
  .some((token) => new RegExp(`(^|[^a-z0-9])${token}($|[^a-z0-9])`).test(name));

/**
 * Notes the compose projects the task's containers belong to and the volumes
 * born with them, while there are containers to prove it: after a `down` only
 * the volumes are left, and those name no folder. Never throws.
 */
export async function recordComposeProjects(task, machine, wt = task.worktreePath) {
  if (!wt) return;
  try {
    const folder = folderName(machine, wt);
    const ports = Object.values(task.stack?.services ?? {}).map((s) => s.port).filter(Boolean);
    const mine = (await containers(machine)).filter((c) => ownsContainer(task, machine, wt, c));
    await recordVolumes(task, machine, mine);
    const found = mine
      .map((c) => c.Config?.Labels?.[COMPOSE_PROJECT])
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
  const mine = all.filter((c) => ownsContainer(task, machine, wt, c));
  // Before the containers go: afterwards nothing ties those volumes to the task.
  await recordVolumes(task, machine, mine);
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

  const recorded = task.dockerVolumes?.[machine.name] ?? [];
  if (recorded.length) {
    const present = new Set(await volumeNames(machine));
    const found = await inspect(machine, ['volume', 'inspect'], recorded.map((r) => r.name).filter((n) => present.has(n)));
    const elsewhere = new Set(all.filter((c) => !mine.includes(c)).flatMap(mounted));
    const kept = [];
    for (const r of recorded) {
      const same = found.some((v) => v.Name === r.name && v.CreatedAt === r.created);
      if (!same || elsewhere.has(r.name)) continue;
      const before = failures.length;
      await remove(['volume', 'rm'], r.name, `volume ${r.name}`);
      if (failures.length > before) kept.push(r);
    }
    task.dockerVolumes[machine.name] = kept;
    store.touch(task);
  }
  return failures;
}
