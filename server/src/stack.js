import { store } from './store.js';
import { StoppedByUser, outsideRunControl } from './stop.js';
import { machineOf, machineViewFor } from './machine.js';
import { isRunnerOffline } from './runner-client.js';
import { serviceEnv, fillPorts, portsNamed } from './stack-env.js';
import { taskEnv, isTaskWorktree, composeName } from './taskenv.js';
import { recordComposeProjects, containerOnPort, composeElsewhere, composeOwes } from './taskdocker.js';
import { checkStart, dockerCalls, namesEngine } from './composecheck.js';
import { readValues, maskValues } from './recipevalues.js';
import { configSectionFor, projectOf } from './projects.js';
import { config, DEFAULT_PORT_RANGE } from './config.js';
import { isToolEnv, letThrough } from './appenv.js';
import { repoStackText, repoStackKnown, loadRepoStack, machineStackHint, SOURCES } from './repo-stack.js';
import { keyOf } from './keys.js';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';

/** Lockfiles whose content decides whether `installCommand` must run again. */
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'requirements.txt'];
/** The install marker: a name inside the worktree's git dir (never in the tree). */
const INSTALL_MARKER = 'board-stack-installed';
/** How long a service's `stopCommand` may run when it declares no `stopTimeoutSeconds`. */
const DEFAULT_STOP_SECONDS = 120;

/** Ports handed out this run, per machine, so two concurrent allocations can't pick the same one. */
const reserved = new Map();   // machine name -> Set<port>
/**
 * Composite task key (`<project>#<issue>`, see `keys.js`) -> { name -> daemon handle }.
 *
 * Keyed by the key and never by the bare issue number. It used to be indexed by
 * `task.issue` while every caller — `index.js`, `move.js`, `pipeline.js` —
 * handed in a key, so the two halves never met: `stopStack` looked up a key in
 * a map full of numbers, found nothing, and killed none of its own handles
 * (only `freeWorktree`, which searches by path, masked it), the map leaked one
 * entry per stack started, and two projects with the same issue number would
 * have shared an entry.
 */
const children = new Map();
/** Ports a recipe fixes, while its stack holds them, and projects that run once at a time: `<machine>:<port or project>` -> { key, task }. */
const claims = new Map();
/** Task keys whose stack is being built right now. */
const starting = new Set();
/** Task keys whose stack is being stopped right now: two stops must not run at once. */
const stopping = new Set();

/**
 * What a caller names a stack by: a task's key or, for a trial of a recipe
 * (`startrial.js`), the trial itself. A trial is shaped like a task but is in no
 * store, and brings its own `recipe`, `machineView`, `env` and `signal`.
 */
const taskOf = (ref) => (ref?.kind === 'trial' ? ref : store.get(ref));

/** The machine by name as the task's project sees it. A trial holds its own view: its project may be gone by now. */
const viewOf = (task, name) => (task.machineView ? { machine: task.machineView, error: null } : machineViewFor(task, name));
const hostOf = (task) => task.machineView ?? machineOf(task);

const reservedOn = (machine) => {
  if (!reserved.has(machine.name)) reserved.set(machine.name, new Set());
  return reserved.get(machine.name);
};

/**
 * The stack definition in force **for one project**: the servers to build and
 * run, or `null` when there are none. A stack the board sets for the project
 * (`overrides.stack`, not `null`) wins; otherwise the machine's own file, then
 * the repository's `.board/stack.json` (both in `repo-stack.js`); otherwise what
 * the board's configuration says.
 *
 * **Every read of the stack in this module goes through here**, and that is the
 * whole point. The board watches a second project (app-b: Python + Vite,
 * no server binary at all) whose stack is nothing like hfs's, so the definition
 * is the project's, not the board's — and `configFor` replaces the `stack`
 * section outright rather than merging it, so a project that declares one
 * inherits nothing of hfs's.
 *
 * **A fresh clone on every call, never a cached one.** `configFor` deep-clones
 * `config`, and `config` is a singleton reloaded in place when `config.json`
 * changes; a value cached here would go on serving what the file no longer
 * says. It is also what keeps `stack-health.test.mjs` honest: it swaps
 * `config.stack.buildCommand` between calls and expects the next one to obey.
 *
 * Note what changed with the clone: this no longer returns the live object, so
 * mutating what it hands back changes nothing anywhere.
 *
 * @param {string} projectId
 * @param {string} [machine] the machine whose recipe files are read.
 * @returns {Object|null}
 * @throws {Error} if no project is registered under `projectId` — a task whose
 *   project vanished from the registry must not silently run on hfs's stack —
 *   or (`code: 'repo_stack'`) if a recipe file cannot be used.
 */
export function stackConfig(projectId, machine = 'local') {
  const board = configSectionFor(projectId, 'stack') ?? null;
  if (projectOf(projectId).overrides?.stack) return board;
  for (const source of SOURCES) {
    const stack = fileStack(projectId, machine, source);
    if (stack) return stack;
  }
  return board;
}

/** The variables a repository's recipe asks for and does not get. A symbol: no hash, copy to disk or screen has it. */
const ASKED = Symbol('asked');

/** A recipe file, parsed and checked, or `null` when there is none. */
function fileStack(projectId, machine, source) {
  const found = repoStackText(projectId, machine, source);
  if (!found) return null;
  let stack;
  let problem;
  try {
    stack = JSON.parse(found.text.replace(/^\uFEFF/, ''));
    problem = stack && typeof stack === 'object' && !Array.isArray(stack) ? stackProblem(stack) : 'expected a JSON object';
  } catch (e) {
    problem = e.message;
  }
  if (problem) throw Object.assign(new Error(`invalid ${found.file}: ${problem}`), { status: 409, code: 'repo_stack' });
  // Ports are the board's: two boards on one machine keep to their own ranges.
  const range = config.stack?.portRange;
  // Whose keys a project may have is the person's to say, never the repository's.
  if (source === 'repo' && stack.passEnv) { stack[ASKED] = stack.passEnv; delete stack.passEnv; }
  if (stack.portRange === undefined && range) stack.portRange = { ...range };
  return stack;
}

/** Reads a runner's recipe files again before {@link stackConfig} is asked about this task. */
async function loadTaskStack(task) {
  if (task.recipe) return;
  if (projectOf(task.project)?.overrides?.stack) return;
  await loadRepoStack(task.project, task.machine ?? 'local');
}

/**
 * Whether this task's project has servers to run, decided **exactly as the
 * start decides it**: the recipe read again from the task's machine (a runner's
 * own file included), then {@link stackConfig}. Triage, Browser QA and the demo
 * ask here instead of reading `config.stack` from the board's settings, which
 * is `null` for every project whose recipe lives on the runner.
 *
 * - `yes`: there is a stack (`stack` is it), or a recipe that exists but cannot
 *   be used (`invalid` says why; `stack` is null): the project does declare
 *   servers, and starting them is what fails.
 * - `no`: no recipe anywhere; `reason` says where to put one.
 * - `unknown`: the machine could not be asked (a runner offline) and nothing
 *   was ever read from it; `reason` says why. Never to be read as `no`.
 *
 * A runner that does not answer now but was read before is answered from that
 * last copy (`stale` is the reason it could not be read again): the recipe
 * barely ever changes, and the start would read it again anyway.
 *
 * @param {{ project: string, machine?: string }} task
 * @returns {Promise<{ state: 'yes'|'no'|'unknown', stack: Object|null, reason: string|null, invalid?: string, stale?: string }>}
 */
export async function stackAvailability(task) {
  const machine = task.machine ?? 'local';
  let stale;
  try {
    await loadTaskStack(task);
  } catch (e) {
    stale = `could not read the stack recipe on ${machine}: ${e.message}`;
    if (!repoStackKnown(task.project, machine)) return { state: 'unknown', stack: null, reason: stale };
  }
  const extra = stale ? { stale } : {};
  try {
    const stack = stackConfig(task.project, machine);
    return stack ? { state: 'yes', stack, reason: null, ...extra } : { state: 'no', stack: null, reason: noStack(task.project), ...extra };
  } catch (e) {
    if (e.code === 'repo_stack') return { state: 'yes', stack: null, reason: e.message, invalid: e.message, ...extra };
    return { state: 'unknown', stack: null, reason: e.message };
  }
}

/** What to say when a project has no servers to run. Clear beats a `TypeError`. */
const noStack = (projectId) => 'Este proyecto no define config.stack: no hay servidores que levantar. '
  + `Crea su receta de arranque en ${machineStackHint(projectId)}, en la máquina de la tarea, sin añadir archivos al repositorio del proyecto `
  + '(formato: docs/project-stack.md de live-monitor)';

/** The recipe a task runs: its project's, or the one a trial brings. */
const recipeOf = (task) => task.recipe ?? stackConfig(task.project, task.machine ?? 'local');

/** The stack definition, or a refusal that says why there is none. */
function requireStack(task) {
  const stack = recipeOf(task);
  if (!stack) throw Object.assign(new Error(noStack(task.project)), { status: 409 });
  const problem = stackProblem(stack);
  if (problem) throw Object.assign(new Error(`invalid config.stack: ${problem}`), { status: 409 });
  // A command service may omit its label: the name stands in.
  for (const [name, spec] of Object.entries(stack.services)) spec.label ??= name;
  return stack;
}

/** Why a value is not a relative, in-tree folder, or null: no absolute path, drive letter, UNC or `..`. */
function badRelativeDir(value) {
  if (typeof value !== 'string' || !value.trim()) return 'debe ser una ruta relativa no vacía';
  if (path.win32.isAbsolute(value) || path.posix.isAbsolute(value)
    || /^[A-Za-z]:/.test(value) || value.startsWith('\\\\')) return 'no puede ser absoluta';
  if (value.split(/[\\/]/).includes('..')) return 'no puede contener «..»';
  return null;
}

/**
 * Why a stack definition cannot be run, or null. Checked when a stack is about
 * to start, and not at registry load: a throw there would break `load()` for
 * every project. Accepts the hfs shape (binName services, no cwd) as is.
 */
export function stackProblem(stack) {
  const str = (v) => typeof v === 'string' && v.trim() !== '';
  const services = stack.services;
  if (!services || typeof services !== 'object' || Array.isArray(services) || !Object.keys(services).length) {
    return 'services debe declarar al menos un servicio';
  }
  if (stack.cwd !== undefined && badRelativeDir(stack.cwd)) return `cwd ${badRelativeDir(stack.cwd)}`;
  for (const key of ['installCommand', 'buildCommand']) {
    if (stack[key] !== undefined && !str(stack[key])) return `${key} debe ser un texto no vacío`;
  }
  if (stack.requireHealthy !== undefined && typeof stack.requireHealthy !== 'boolean') return 'requireHealthy debe ser true o false';
  if (stack.oneAtATime !== undefined && typeof stack.oneAtATime !== 'boolean') return 'oneAtATime debe ser true o false';
  if (stack.passEnv !== undefined && !(Array.isArray(stack.passEnv) && stack.passEnv.every((n) => typeof n === 'string' && /^[A-Za-z_]\w*$/.test(n)))) {
    return 'passEnv has to be a list of variable names, without values';
  }
  if (stack.installFolders !== undefined) {
    if (!Array.isArray(stack.installFolders)) return 'installFolders debe ser una lista de carpetas';
    for (const dir of stack.installFolders) if (badRelativeDir(dir)) return `installFolders ${badRelativeDir(dir)}`;
  }
  for (const key of ['installTimeoutMinutes', 'buildTimeoutMinutes', 'healthTimeoutMinutes']) {
    if (stack[key] !== undefined && !(Number.isFinite(stack[key]) && stack[key] > 0)) return `${key} debe ser un número positivo`;
  }
  const r = stack.portRange;
  if (r !== undefined && !(Number.isInteger(r?.from) && Number.isInteger(r?.to) && r.from > 0 && r.to >= r.from && r.to < 65536)) {
    return 'portRange debe ser { from, to } con puertos válidos';
  }
  const isPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;
  const fixed = new Set();
  const { services: _services, ...top } = stack;
  const elsewhere = [top, ...Object.values(services).map((spec) => ({ ...spec, env: undefined }))];
  if (valuesNamed(JSON.stringify(elsewhere)).length) return '{value:NOMBRE} solo vale dentro de env';
  for (const [name, spec] of Object.entries(services)) {
    // Integer-like keys are reordered by JS objects, which would defeat `primary`.
    if (/^\d+$/.test(name)) return `el servicio «${name}» no puede llamarse solo con dígitos`;
    if (!spec || typeof spec !== 'object') return `el servicio «${name}» debe ser un objeto`;
    const bin = spec.binName !== undefined;
    const cmd = spec.command !== undefined;
    if (bin === cmd) return `el servicio «${name}» debe tener exactamente uno de binName o command`;
    if (cmd && !str(spec.command)) return `el servicio «${name}»: command debe ser un texto no vacío`;
    if (bin && !str(spec.binName)) return `el servicio «${name}»: binName debe ser un texto no vacío`;
    if (spec.cwd !== undefined && badRelativeDir(spec.cwd)) return `el servicio «${name}»: cwd ${badRelativeDir(spec.cwd)}`;
    if (spec.stopCommand !== undefined) {
      if (!cmd) return `el servicio «${name}»: stopCommand solo vale en un servicio con command`;
      if (!str(spec.stopCommand)) return `el servicio «${name}»: stopCommand debe ser un texto no vacío`;
    }
    if (spec.stopTimeoutSeconds !== undefined && !(Number.isFinite(spec.stopTimeoutSeconds) && spec.stopTimeoutSeconds > 0)) {
      return `el servicio «${name}»: stopTimeoutSeconds debe ser un número positivo`;
    }
    if (spec.healthPath !== undefined && !str(spec.healthPath)) return `el servicio «${name}»: healthPath debe ser un texto`;
    if (spec.healthPath !== undefined && !spec.healthPath.startsWith('/')) {
      return `el servicio «${name}»: healthPath debe empezar por «/» (por defecto «/»), no «${spec.healthPath}»`;
    }
    if (spec.env !== undefined && (typeof spec.env !== 'object' || spec.env === null || Array.isArray(spec.env))) {
      return `el servicio «${name}»: env debe ser un objeto`;
    }
    if (spec.healthAny !== undefined && typeof spec.healthAny !== 'boolean') return `el servicio «${name}»: healthAny debe ser true o false`;
    if (spec.fixedPort !== undefined && !isPort(spec.fixedPort)) return `el servicio «${name}»: fixedPort debe ser un puerto válido`;
    if (spec.usesPorts !== undefined && !(Array.isArray(spec.usesPorts) && spec.usesPorts.every(isPort))) return `el servicio «${name}»: usesPorts debe ser una lista de puertos válidos`;
    for (const port of fixedOf(spec)) {
      if (fixed.has(port)) return `el puerto ${port} está dos veces en la receta`;
      fixed.add(port);
    }
    const bad = Object.values(spec.env ?? {}).flatMap(valuesNamed).find((n) => !/^[A-Za-z_]\w*$/.test(n));
    if (bad !== undefined) return `el servicio «${name}»: «{value:${bad}}» no nombra una variable`;
    const unknown = otherPorts(spec).find((other) => !Object.hasOwn(services, other));
    if (unknown !== undefined) return `el servicio «${name}» usa {port:${unknown}}, y «${unknown}» no es ninguno de los servicios (${Object.keys(services).join(', ')})`;
  }
  if (stack.primary !== undefined && !Object.hasOwn(services, stack.primary)) {
    return `primary «${stack.primary}» no es ninguno de los servicios (${Object.keys(services).join(', ')})`;
  }
  return null;
}

/** The services whose port this one is told, wherever its recipe names them. */
function otherPorts(spec) {
  return [spec.command, spec.stopCommand, ...Object.values(spec.env ?? {})].flatMap(portsNamed);
}

/** A variable of the machine's values file, asked for inside a service's `env`. */
const VALUE_OF = /\{value:([^{}]*)\}/g;
const valuesNamed = (text) => (typeof text === 'string' ? [...text.matchAll(VALUE_OF)].map((m) => m[1]) : []);

/**
 * An environment with the person's values in place. One that is gone becomes
 * `unset`: a start is refused before it gets here, and a stop must go on
 * (`docker compose down` fails on a `${NAME:?}` with nothing in it).
 */
const withValues = (env, values) => (env && Object.fromEntries(Object.entries(env).map(([k, v]) => [k,
  typeof v === 'string' ? v.replace(VALUE_OF, (_, name) => (Object.hasOwn(values, name) ? values[name] : 'unset')) : v])));

const usesValues = (spec) => Object.values(spec.env ?? {}).some((v) => valuesNamed(v).length > 0);

/** A values file that cannot be read must not leave containers running. */
const valuesToStop = (projectId) => { try { return readValues(projectId); } catch { return {}; } };

/** Every port a service holds without being given it. */
const fixedOf = (spec) => [spec.fixedPort, ...(spec.usesPorts ?? [])].filter((p) => p !== undefined);

/**
 * The name `{task}` stands for: what compose calls this task's project. Always the
 * same for a task, so its volumes are found again on the next start, and with the
 * worktree's folder in it, so `taskdocker.js` knows them as the task's. The board's
 * project goes first: two made from one template can both have a `feat-1-login`.
 * Its hash goes last: `a-b` with `c` and `a` with `b-c` read the same.
 */
const projectName = (task, machine) => composeName(task.env?.COMPOSE_PROJECT_NAME
  ?? `${task.project}-${machine.path.basename(task.worktreePath)}-${createHash('sha256').update(task.project).digest('hex').slice(0, 6)}`);

/** A command the board wrote for docker compose: it names its project `{task}`. */
const composes = (spec) => (spec.command ?? '').includes('{task}') && namesEngine(spec.command);
/** One of those that leaves nothing in front: its end is the end of its last step. */
const launches = (spec) => composes(spec) && Boolean(dockerCalls(spec.command, 'command')?.at(-1)?.last);
/** What a system and docker need to work, and says nothing of the person's accounts. */
const NEEDED_ENV = /^(path|pathext|system(root|drive)|windir|comspec|os|te?mp|tmpdir|home|homedrive|homepath|userprofile|user(name)?|logname|computername|shell|lang|lc_\w+|tz|(local)?appdata|program(data|files|files\(x86\)|w6432)|commonprogram\w*(\(x86\))?|number_of_processors|processor_\w+|xdg_(runtime_dir|config_home)|docker_(host|context|config|cert_path|tls_verify|api_version))$/i;
/**
 * The rest of the board's own environment, taken out: a `${OPENAI_API_KEY:-}` in a
 * project's compose would put the person's real key in a container. (`undefined`
 * leaves a variable out of what a process gets. A runner's own is not the board's.)
 * Every other command goes through `passEnv` (`appenv.js`), which also lets the
 * variables of developer tools through; `pass` is what the owner lets through here.
 */
export const withoutOwn = (pass = []) => Object.fromEntries(Object.keys(process.env).filter((k) => !NEEDED_ENV.test(k) && !letThrough(pass, k)).map((k) => [k, undefined]));

/** The service names in launch order: `primary` first, then the declared order. */
function serviceOrder(stack) {
  const names = Object.keys(stack.services);
  if (!stack.primary) return names;
  return [stack.primary, ...names.filter((n) => n !== stack.primary)];
}

/** `<worktree>/<rel>` on the machine, refusing anything that leaves the worktree. */
function underWorktree(machine, worktree, ...rel) {
  const full = machine.path.join(worktree, ...rel.filter(Boolean));
  const back = machine.path.relative(worktree, full);
  if (back.startsWith('..') || machine.path.isAbsolute(back)) {
    throw new Error(`path ${rel.join('/')} is outside the worktree`);
  }
  return full;
}

/**
 * The stack of a project that may no longer be registered, for the paths whose
 * whole job is to clean up: stopping a stack and asking whether one is healthy
 * must not blow up over a registry entry someone deleted.
 */
function stackOrNull(task) {
  try {
    return recipeOf(task);
  } catch {
    return null;
  }
}

/**
 * Scans the stack's port range for a port no other process on that machine
 * holds. The stack comes in already resolved: this is called from the middle of
 * `startStack`, which has it, and looking it up again would mean knowing which
 * project a bare `machine` belongs to — which it does not.
 */
export async function findFreePort(machine, stack) {
  const { from, to } = stack.portRange ?? DEFAULT_PORT_RANGE;
  const taken = reservedOn(machine);
  for (let p = from; p <= to; p++) {
    if (taken.has(p)) continue;
    // Taken before asking: a second start asking meanwhile must not get it too.
    taken.add(p);
    let free = false;
    try { free = await machine.portFree(p); } finally { if (!free) taken.delete(p); }
    if (free) return p;
  }
  throw new Error(`No free ports in range ${from}-${to} on ${machine.name}`);
}

/**
 * Finds a base port where every `base + offset` is free, for suites that derive
 * a whole block from one number. Ports stay reserved until `releasePorts`, so a
 * second lane can't pick the same block.
 */
export async function findFreePortBase(machine, offsets, range) {
  // The range is always the caller's. There used to be a fallback to the
  // stack's, which cannot survive per-project configuration: which stack is a
  // question about a project, and this function is handed a machine. Its one
  // caller is the e2e phase, and it only gets here when the project declared
  // `e2e.portRange` — a project without one runs its suite with no port block
  // at all rather than borrowing hfs's.
  if (!range) throw new Error('findFreePortBase: a port range {from, to} is required');
  const { from, to } = range;
  const taken = reservedOn(machine);
  const span = Math.max(...offsets);
  for (let base = from; base + span <= to; base++) {
    if (offsets.some((o) => taken.has(base + o))) continue;
    // As in `findFreePort`: taken first, given back when the block is not free.
    for (const o of offsets) taken.add(base + o);
    let free = false;
    try {
      free = true;
      for (const o of offsets) {
        if (!(await machine.portFree(base + o))) { free = false; break; }
      }
    } catch (e) { free = false; throw e; } finally { if (!free) for (const o of offsets) taken.delete(base + o); }
    if (free) return base;
  }
  throw new Error(`No free port block (offsets ${offsets.join(',')}) in ${from}-${to} on ${machine.name}`);
}

export function releasePorts(machine, ports) {
  const taken = reservedOn(machine);
  for (const p of ports) taken.delete(p);
}

const nameOf = (task) => (task.kind === 'trial' ? { kind: 'trial', project: task.project }
  : { kind: 'task', key: keyOf(task), issue: task.issue, title: task.title ?? null });

/** Who holds a port, as far as the board knows: a task, a trial, a container, or null. */
async function holderOf(machine, port, claim) {
  const task = claim?.task ?? store.all().find((t) => (t.machine ?? 'local') === machine.name
    && Object.values(t.stack?.services ?? {}).some((s) => s.port === port || s.usesPorts?.includes(port)));
  if (task) return nameOf(task);
  const name = await containerOnPort(machine, port);
  return name ? { kind: 'container', name } : null;
}

const WHO = { task: (w) => `task ${w.key}`, trial: (w) => `a trial of ${w.project}`, container: (w) => `the container ${w.name}` };

/**
 * Takes the ports the recipe fixes, or refuses the start (`port_busy`): a server
 * that finds its port taken fails late, or leaves the board talking to another.
 */
async function claimFixedPorts(task, machine, stack) {
  const key = keyOf(task);
  if (stack.oneAtATime) {
    // Names the machine has one of (containers, images): not even with other ports.
    const at = `${machine.name}:${task.project}`;
    const other = claims.get(at)?.task ?? store.all().find((t) => t !== task && t.project === task.project
      && (t.machine ?? 'local') === machine.name && ['running', 'starting', 'stopping'].includes(t.stack?.status));
    if (other) {
      const who = nameOf(other);
      throw Object.assign(new Error(`${WHO[who.kind](who)} has this project started, and its recipe runs once at a time: stop that first`), { code: 'one_at_a_time', info: { who } });
    }
    claims.set(at, { key, task });
  }
  const usesDocker = Object.values(stack.services).some((s) => /\bdocker\b/.test(s.command));
  for (const port of Object.values(stack.services).flatMap(fixedOf)) {
    const at = `${machine.name}:${port}`;
    const claim = claims.get(at);
    let free = !claim && !reservedOn(machine).has(port);
    if (free) {
      // Taken before asking, as in `findFreePort`.
      claims.set(at, { key, task });
      reservedOn(machine).add(port);
      // A server just stopped may take a moment to let its port go.
      for (let i = 0; !(free = await machine.portFree(port)) && i < 3; i++) await sleep(stackHooks.portRetryMs);
      // Docker Desktop opens the port of a container a moment after starting it.
      if (free && usesDocker) free = !(await containerOnPort(machine, port));
      if (!free) { claims.delete(at); releasePorts(machine, [port]); }
    }
    if (free) continue;
    const who = await holderOf(machine, port, claim);
    throw Object.assign(new Error(`port ${port} is taken by ${who ? WHO[who.kind](who) : 'another program'}, and this recipe always uses it: stop that first`), { code: 'port_busy', info: { port, who } });
  }
}

function releaseFixedPorts(key, machine) {
  for (const [at, claim] of claims) {
    if (claim.key !== key) continue;
    claims.delete(at);
    const port = Number(at.slice(at.indexOf(':') + 1));
    if (port) releasePorts(machine, [port]);
  }
}

/** {@link startStack} after reading the repository's recipe again, for a task on a runner. */
export async function startStackFresh(issue) {
  const task = store.get(issue);
  if (task) await loadTaskStack(task);
  return startStack(issue);
}

/**
 * Starts this worktree's app (what the project's stack declares) on free
 * ports, on the task's machine. For hfs that is `hfs` plus `hts`.
 *
 * hfs specifics: release profile. Debug is right for compiling and testing code (it is what CI
 * does), but a debug `hfs` given an explicit `HFS_DATABASE_URL` overflows the
 * 1 MB main-thread stack Windows gives it — reproduced 2026-09-03 with that one
 * variable and nothing else. Release also shares artifacts with the e2e phase,
 * which must use it for the same reason.
 */
export function startStack(issue) {
  const task = taskOf(issue);
  if (!task) throw new Error(`Unknown task #${issue}`);
  // Everything in flight is indexed by the task's key, never by the number the
  // caller happened to pass — routes and `move.js` pass keys, tests pass bare
  // numbers, and both have to land on the same entry.
  const key = keyOf(task);
  // Before anything is touched: a project with no servers has nothing to start,
  // and saying so is not a failed stack — `task.stack` stays as it was.
  const stack = requireStack(task);
  // The same rule as `assertNotMoving` in pipeline.js, inlined: importing it
  // from there would close an import cycle through this module.
  const m = task.moving;
  if (m && (!m.error || m.step === 'chats')) {
    throw Object.assign(new Error(m.error ? 'The move was left half-done: try again' : 'The task is moving to another machine'), { status: 409 });
  }
  if (!task.worktreePath) throw new Error('The task has no worktree');
  if (stopping.has(key)) throw Object.assign(new Error('The stack is being stopped'), { status: 409 });
  if (starting.has(key) || task.stack?.status === 'starting') {
    throw new Error('The stack is already starting');
  }
  if (task.stack?.status === 'running') throw new Error('The stack is already running');
  // The e2e suite runs its own servers out of this same worktree; clearing the
  // way for a build would pull them out from under a run in progress.
  if (task.state === 'testing') {
    throw new Error('The e2e suite is using this worktree right now; wait for it to finish');
  }

  // A values file nobody can read stops only what needs one of them.
  const values = Object.values(stack.services).some(usesValues) ? readValues(task.project) : {};
  const names = [...new Set(Object.values(stack.services).flatMap((spec) => Object.values(spec.env ?? {}).flatMap(valuesNamed)))]
    .filter((name) => !values[name]);
  if (names.length) throw Object.assign(new Error(`these variables have no value yet: ${names.join(', ')}`), { status: 409, code: 'values_missing', names, info: { names } });

  const machine = hostOf(task);
  starting.add(key);
  // What the stack being replaced still owes the machine (its stop commands) is
  // carried over: the new stack runs it before building anything.
  const owed = pendingStops(task.stack);
  const before = task.stack?.services;
  const held = Object.keys(children.get(key) ?? {});
  task.stack = { status: 'starting', services: {}, error: null, host: machine.host, ...(owed.length ? { leftover: owed } : {}) };
  store.touch(task);

  // Nobody awaits this: the card follows it through `task.stack`. Which is
  // why it ends in a `catch` of its own — the handler below runs on a machine
  // that may vanish mid-build, and a rejection escaping here would reach Node
  // as an unhandled one and end the board with every other task in it.
  void (async () => {
    const mask = maskValues(task.project);
    const log = (l) => store.addLog(task, 'stack', mask(l));
    let cleanupFailed = false;
    let withheld = [];
    // The port of each service, by name. One is taken when its service starts,
    // or earlier when another service has to be told it.
    const ports = {};
    const portOf = async (name) => (ports[name] ??= stack.services[name].fixedPort ?? await findFreePort(machine, stack));
    try {
      if (owed.length) {
        const failures = await runPendingStops(task, log);
        if (failures.length) {
          cleanupFailed = true;
          throw new Error(`the previous stack could not be cleaned up: ${failures.join('; ')}`);
        }
      }
      await stopOrphans(machine, before, held, log);
      const profile = stack.profile ?? 'debug';
      const buildCommand = stack.buildCommand && profile === 'release' && !/--release/.test(stack.buildCommand)
        ? `${stack.buildCommand} --release`
        : stack.buildCommand;
      // Windows will not let cargo replace a binary that is running, and the
      // error it gives says nothing about why. Clear the way first.
      await freeWorktree(task, machine, log, stack);
      releaseFixedPorts(key, machine);
      await claimFixedPorts(task, machine, stack);
      if (Object.values(stack.services).some(composes)) {
        // Its environment and its files are only looked at here, not on another machine.
        if (machine.kind !== 'local') throw Object.assign(new Error(`a recipe with docker compose -p {task} runs only on the board's own machine, not on ${machine.name}`), { code: 'compose_runner', info: { name: machine.name } });
        const name = projectName(task, machine);
        const dir = await composeElsewhere(machine, name, task.worktreePath);
        if (dir) throw Object.assign(new Error(`docker already has containers called ${name}, started from ${dir}: remove those first`), { code: 'compose_taken', info: { name, dir } });
      }
      // Where install, build and services run: the worktree, or a folder in it.
      const stackCwd = stack.cwd ? underWorktree(machine, task.worktreePath, stack.cwd) : task.worktreePath;
      const owned = await ownEnv(task, machine);
      if (stack[ASKED]?.length) log(`⚠️ the repository's recipe (.board/stack.json) asks for variables of this computer, and that is only yours to give, so it is ignored: ${stack[ASKED].join(', ')}. To allow one, put it in «passEnv» in your own recipe`);
      withheld = await withheldFrom(task, machine, stack, log);
      if (withheld.length) { task.stack.withheld = withheld; store.touch(task); }
      await installDependencies(task, machine, log, stack, stackCwd);
      if (buildCommand) {
        task.onStep?.('building');
        log(`building (${profile}) on ${machine.name}: ${buildCommand}`);
        const build = await machine.shell(buildCommand, {
          cwd: stackCwd,
          env: owned,
          passEnv: stack.passEnv ?? [],
          timeoutMs: (stack.buildTimeoutMinutes ?? 90) * 60 * 1000,
          signal: task.signal,
          onLine: (l) => log(l),
        });
        if (!build.ok) {
          const locked = /failed to remove file[\s\S]*?Access is denied/i.test(build.stderr);
          throw new Error(locked
            ? 'the build could not replace the binary because something has it open (another server, a debugger or the antivirus). Press "Stop stack" and try again.'
            : `the build failed: ${build.stderr.slice(-600)}`);
        }
      }

      const extraEnv = await seedHtsDatabase(task, machine, log, stack);

      task.onStep?.('starting');
      for (const name of serviceOrder(stack)) {
        task.signal?.throwIfAborted();
        const spec = stack.services[name];
        const port = await portOf(name);
        for (const other of otherPorts(spec)) await portOf(other);
        log(spec.fixedPort ? `${spec.label}: its fixed port ${port}` : `${spec.label}: free port ${port}`);
        task.stack.services[name] = {
          // `url` is how this board reaches the server for health checks —
          // loopback for a local task, the machine's tailnet name otherwise.
          // `localUrl` is how a process *on that machine* (a Claude session)
          // reaches it. The browser builds its own link from `task.stack.host`.
          label: spec.label,
          port,
          ...(spec.usesPorts?.length ? { usesPorts: spec.usesPorts } : {}),
          host: machine.host,
          url: `http://${machine.host}:${port}`,
          localUrl: `http://127.0.0.1:${port}`,
          healthy: false,
          launchedAt: Date.now(),
        };
        store.touch(task);
        await launch(task, machine, name, spec, port, log, extraEnv[name], stack, stackCwd, ports);
      }

      await waitHealthy(task, log, stack);
      task.stack.status = 'running';
      store.touch(task);
      log('stack ready ✅');
      void recordComposeProjects(task, machine);
    } catch (e) {
      // Whatever this start already launched may own things outside its tree:
      // run the saved stop commands (never throwing) before the kill. A failed
      // cleanup keeps its records for the next Stop or Start.
      // A trial reads here what its containers said: after the stop there are none.
      await task.onFailure?.().catch(() => {});
      if (task.stack) await recordComposeProjects(task, machine);
      if (!cleanupFailed && task.stack) await runPendingStops(task, log).catch(() => {});
      await stopProcesses(key, machine, task.stack?.services, log);
      // A port taken for a service that never got to start has no record to be
      // released by when the stack is stopped.
      releasePorts(machine, Object.entries(ports).filter(([name]) => !task.stack?.services?.[name]).map(([, port]) => port));
      releaseFixedPorts(key, machine);
      const error = mask(e.message);
      task.stack = { ...(task.stack ?? {}), status: 'error', error, ...(typeof e.info === 'object' ? { errorCode: e.code, errorInfo: e.info } : {}) };
      store.addLog(task, 'stack', `⚠️ ${error}`);
      if (withheld.length) store.addLog(task, 'stack', withheldLine(withheld));
      store.touch(task);
    } finally {
      starting.delete(key);
    }
  })().catch((e) => console.error(`[stack] ${key}: ${e.stack ?? e.message}`));
}

/**
 * Copies the main checkout's already-seeded HTS store into the worktree — both
 * on the task's machine. Without it, HTS either starts empty (every page lists
 * zero rows) or spends many minutes importing the bootstrap set. Copied, never
 * shared: startup runs migrations against it.
 */
async function seedHtsDatabase(task, machine, log, stack) {
  const rel = stack?.seedHtsFromMain;
  if (!rel) return {};
  const source = machine.path.join(machine.repoPath, rel);
  const target = machine.path.join(task.worktreePath, rel);
  if (!(await machine.fs.exists(source))) {
    log(`no seeded HTS store at ${source}; HTS will start empty`);
    return {};
  }
  if (await machine.fs.exists(target)) {
    log('the worktree already has an HTS store; reusing it');
  } else {
    await machine.fs.mkdir(machine.path.dirname(target));
    log('copying the seeded HTS store (may take a while, it is large)');
    await machine.fs.copy(source, target);
  }
  // Returned rather than written into `config`: a global mutation leaked
  // between tasks, was lost on a config reload, and skipped the store entirely
  // when the worktree already had one.
  return { hts: { HTS_DATABASE_URL: `./${rel}` } };
}

/** The task's temp folder (made here) and docker label; nothing outside a task worktree. */
async function ownEnv(task, machine) {
  if (!isTaskWorktree(machine, task.worktreePath)) return undefined;
  const env = taskEnv(machine, task.worktreePath);
  await machine.fs.mkdir(env.TMPDIR);
  return { ...env, ...task.env };
}

/** Where a variable's name says nothing about what the app needs. */
const NOT_THE_APP = [':(exclude,glob)**/*.md', ':(exclude,glob).github/**', ':(exclude,glob)**/*lock*'];

const withheldLine = (names) => `⚠️ this app's files mention variables of this computer that it does not get: ${names.join(', ')}. If it needs one, put its name in «passEnv» in the board's own start recipe`;

/** Which of these variables the files of a folder mention. */
async function mentionedIn(machine, all, cwd) {
  // A one-word name (`EDITOR`) is in any text, and what `npm start` sets is about the board itself.
  const names = all.filter((n) => /^[A-Za-z]\w*_\w+$/.test(n) && !isToolEnv(n) && !/^(npm_(package|lifecycle)_\w+|npm_(command|execpath|node_execpath)|init_cwd)$/i.test(n));
  if (!names.length) return [];
  // `-o -h`: git answers the names it found and nothing else of a line.
  const r = await machine.exec('git', ['grep', '--untracked', '-I', '-h', '-o', '-w', '-F', ...names.flatMap((n) => ['-e', n]), '--', '.', ...NOT_THE_APP], { cwd, timeoutMs: 15_000 }).catch(() => null);
  const found = new Set(r?.ok ? r.stdout.split(/\r?\n/) : []);
  return names.filter((n) => found.has(n));
}

/**
 * What the owner lets an install of a project have, when no app is being started: the
 * `passEnv` of the project's settings (for one with no recipe) and that of its recipe.
 */
export async function installPassEnv(projectId, machine = 'local') {
  const own = configSectionFor(projectId, 'passEnv');
  let recipe = null;
  // A recipe that cannot be read or used lets nothing through; starting the app is what says why.
  try { await loadRepoStack(projectId, machine); recipe = stackConfig(projectId, machine); } catch { /* as said */ }
  return [...new Set([...(Array.isArray(own) ? own : []), ...(recipe?.passEnv ?? [])])].filter((n) => typeof n === 'string');
}

/** For an install that failed: the variables it did not get and may have needed, in a line, or ''. */
export async function installMissed(machine, passEnv, cwd) {
  try {
    const names = await machine.withheldEnv(passEnv);
    const missed = [...names.filter(isToolEnv), ...await mentionedIn(machine, names, cwd)];
    return missed.length ? `⚠️ the install did not get these variables of this computer: ${missed.join(', ')}. If it needs one (a private registry's token), put its name in «passEnv», in the board's own start recipe or in the project's settings` : '';
  } catch { return ''; }
}

/**
 * The variables the machine has, the project's commands do not get, and its files
 * mention: what to look at when an app that worked no longer does. Names only.
 * Never fails a start.
 */
async function withheldFrom(task, machine, stack, log) {
  let names;
  try {
    names = await machine.withheldEnv(stack.passEnv ?? []);
  } catch (e) {
    log(`⚠️ ${machine.name} did not say which of its variables it holds back (${e.message}): a runner older than this board gives an app its whole environment until it is updated`);
    // Its route is not there: the card says it too.
    if (/→ 404$/.test(e.message)) { task.stack.wholeEnv = machine.name; store.touch(task); }
    return [];
  }
  // A tool's variable is only held back for the login in it, and no file has to mention it.
  const tools = names.filter(isToolEnv);
  if (tools.length) log(`⚠️ held back because a login seems to be in it: ${tools.join(', ')}. If the app needs it, put its name in «passEnv» in the board's own start recipe`);
  const mentioned = await mentionedIn(machine, names, task.worktreePath);
  if (mentioned.length) log(withheldLine(mentioned));
  return [...tools, ...mentioned];
}

/**
 * Runs `installCommand` once per worktree. The marker lives in the worktree's
 * git dir (invisible to git, to `wipCommit` and to machine moves) and stores a
 * hash of the lockfile in `cwd` (and of those in `installFolders`), so a changed
 * lockfile installs again.
 */
async function installDependencies(task, machine, log, stack, stackCwd) {
  if (!stack.installCommand) return;
  let lock = '';
  for (const name of LOCKFILES) {
    const file = machine.path.join(stackCwd, name);
    if (await machine.fs.exists(file)) {
      lock = createHash('sha256').update(await machine.fs.readFile(file, 'utf8')).digest('hex');
      break;
    }
  }
  // Folders that install on their own, each with its own lockfile.
  for (const dir of stack.installFolders ?? []) {
    for (const name of LOCKFILES) {
      const file = machine.path.join(underWorktree(machine, stackCwd, dir), name);
      if (!(await machine.fs.exists(file))) continue;
      lock = createHash('sha256').update(`${lock}\n${dir}\n${await machine.fs.readFile(file, 'utf8')}`).digest('hex');
      break;
    }
  }
  const stamp = `lock:${lock}`;
  let marker = null;
  const git = await machine.exec('git', ['rev-parse', '--git-path', INSTALL_MARKER], { cwd: task.worktreePath, timeoutMs: 30_000 });
  if (git.ok && git.stdout.trim()) {
    marker = machine.path.resolve(task.worktreePath, git.stdout.trim());
    if (await machine.fs.exists(marker) && (await machine.fs.readFile(marker, 'utf8')).trim() === stamp) {
      log('dependencies already installed in this worktree; skipping the install');
      return;
    }
  } else {
    log('⚠️ could not locate the install marker; installing anyway');
  }
  task.onStep?.('installing');
  log(`installing dependencies on ${machine.name}: ${stack.installCommand}`);
  const install = await machine.shell(stack.installCommand, {
    cwd: stackCwd,
    env: await ownEnv(task, machine),
    passEnv: stack.passEnv ?? [],
    timeoutMs: (stack.installTimeoutMinutes ?? 10) * 60 * 1000,
    signal: task.signal,
    onLine: (l) => log(l),
  });
  if (!install.ok) throw new Error(`dependency install failed: ${`${install.stdout ?? ''}\n${install.stderr ?? ''}`.trim().slice(-600)}`);
  if (marker) await machine.fs.writeFile(marker, stamp);
}

async function launch(task, machine, name, spec, port, log, extra, stack, stackCwd = task.worktreePath, ports = {}) {
  // The project's own settings win over the task's.
  const env = { ...await ownEnv(task, machine), ...serviceEnv(name, spec, port, extra, ports) };
  const fill = (text) => fillPorts(String(text), port, ports).replaceAll('{task}', projectName(task, machine));
  const tag = (spec.label ?? name).toLowerCase();
  const cwd = spec.cwd ? underWorktree(machine, stackCwd, spec.cwd) : stackCwd;
  const passEnv = stack?.passEnv ?? [];
  const full = { ...(composes(spec) ? withoutOwn(passEnv) : {}), ...withValues(env, usesValues({ env }) ? readValues(task.project) : {}) };
  // Before anything is written down: what is refused has nothing to stop.
  if (`${spec.command}${spec.stopCommand}`.includes('{task}')) await checkStart(machine, { command: spec.command, stopCommand: spec.stopCommand, fill, cwd, env: full, root: task.worktreePath, signal: task.signal });
  let bin;
  let args = [];
  if (spec.command !== undefined) {
    // A command service goes through the machine's own shell: `npm` is
    // `npm.cmd` on Windows. The wrapping quotes are cmd's `/s` convention
    // (see `windowsVerbatimArguments` in `LocalDaemons.spawn`).
    const command = fill(spec.command);
    if (machine.platform === 'win32') { bin = 'cmd.exe'; args = ['/d', '/s', '/c', `"${command}"`]; }
    else { bin = 'sh'; args = ['-c', command]; }
  } else {
    // `binName` is the bare name; the machine says whether it ends in `.exe`.
    // A config written when the board only knew Windows still carries the
    // suffix, and on the dev box that named a binary that could not exist.
    const bare = String(spec.binName).replace(/\.exe$/i, '');
    const rel = machine.path.join('target', stack?.profile ?? 'debug', bare + machine.binSuffix);
    bin = machine.path.join(task.worktreePath, rel);
    if (!(await machine.fs.exists(bin))) throw new Error(`binary ${rel} not found after building`);
  }

  // Saved resolved, at launch: editing the config later must not change what
  // stopping this running stack does. Persisted with `task.stack`, so it also
  // survives a board restart. Its `env` keeps `{value:NAME}`: no value is stored.
  if (spec.stopCommand !== undefined) {
    task.stack.services[name].stop = {
      command: fill(spec.stopCommand),
      cwd,
      env,
      passEnv,
      ...(composes(spec) ? { bare: true } : {}),
      timeoutMs: (spec.stopTimeoutSeconds ?? DEFAULT_STOP_SECONDS) * 1000,
      machine: machine.name,
    };
  }
  // This launch's own record. An exit can arrive after a newer start replaced
  // it (a runner's `kill` returns before the process is gone).
  const own = task.stack.services[name];
  const handle = await machine.daemon.spawn(bin, { cwd, env: full, args, passEnv });
  const mask = maskValues(task.project);
  // A trial keeps each service's output apart: it shows it service by service.
  const say = task.kind === 'trial'
    ? (line) => store.addLog(task, `service:${name}`, mask(line))
    : (line) => log(`[${tag}] ${line}`);
  handle.on('line', say);
  handle.on('exit', (code) => {
    // Once a trial has its verdict on a service, that is the trial ending it: not news.
    if (task.kind !== 'trial' || own.seconds === undefined) say(`process exited (code ${code})`);
    if (task.stack?.services?.[name] !== own) return;
    own.exited = true;
    own.exitCode = code;
    // A launcher that declares a stopCommand leaves the real server running
    // (`docker compose up --wait` exits 0 once the stack is up), so its clean
    // exit says nothing about health: the health check decides.
    if (spec.stopCommand !== undefined && code === 0) {
      store.touch(task);
      // Look now instead of waiting for the poller sweep: if the launcher
      // really took everything down, the stack must not stay `running`.
      if (task.stack.status === 'running') refreshStackHealth(task).catch(() => {});
      return;
    }
    own.healthy = false;
    if (task.stack.status === 'running') {
      task.stack.status = 'error';
      task.stack.error = `${spec.label} stopped (code ${code})`;
    }
    store.touch(task);
  });

  const key = keyOf(task);
  if (!children.has(key)) children.set(key, {});
  children.get(key)[name] = handle;
  if (machine.kind === 'local' && handle.pid) {
    // Which process this is, kept with the task: after a board crash there is no
    // handle, and only this tells our server from whoever got its pid later.
    void machine.daemon.startedAt(handle.pid).then((startedAt) => {
      if (!startedAt || own.exited) return;
      own.process = { pid: handle.pid, startedAt };
      store.touch(task);
    }, () => {});
  }
}

/** Whether the process a service was started as is still that same process. */
async function ownProcessAlive(machine, svc) {
  if (machine.kind !== 'local' || !svc?.process) return false;
  return (await machine.daemon.startedAt(svc.process.pid)) === svc.process.startedAt;
}

/** Whether the board still holds a service, by its handle or, after a restart, by its process. */
async function stillOurs(task, name, svc) {
  if (svc.exited) return false;
  return Boolean(children.get(keyOf(task))?.[name]) || ownProcessAlive(hostOf(task), svc);
}

/**
 * Ends the servers of a stack that a board crash left without a handle: only
 * processes the board itself started, checked by pid and start time.
 */
async function stopOrphans(machine, services, held, log) {
  const ended = [];
  for (const [name, svc] of Object.entries(services ?? {})) {
    if (held.includes(name) || svc.exited || !(await ownProcessAlive(machine, svc))) continue;
    log(`stopping ${svc.label ?? name} (PID ${svc.process.pid}), left running by an earlier board`);
    await machine.daemon.kill(svc.process.pid);
    ended.push(svc);
  }
  await portsLetGo(machine, ended, log);
}

/**
 * Test seam: how long the health and start loops sleep between looks (a trial
 * looks more often: it tells the person the seconds), and how much longer the
 * other services of a trial are waited for once one of them ended.
 */
export const stackHooks = { pollMs: 3000, trialPollMs: 500, trialRestMs: 30_000, containersMs: 2000, stopGraceMs: 5000, portRetryMs: 500, portGoneMs: 10_000 };

/** Whether a service ended while it should be up: a launcher with a `stopCommand` may exit 0. */
const died = (svc, spec) => Boolean(svc?.failed) || Boolean(svc?.exited) && !(spec.stopCommand !== undefined && svc.exitCode === 0);

/**
 * Throws when a service ended while the stack was starting. Whatever answers on
 * its port afterwards is some other process — another board picks ports from
 * the same range — so a health check cannot be trusted to notice. A service
 * with a `stopCommand` that exits 0 is not a death: it declares that it leaves
 * something running, as a launcher of a detached server does.
 */
function assertStillStarting(task, stack) {
  const dead = Object.entries(stack.services).filter(([name, spec]) => died(task.stack.services[name], spec));
  if (!dead.length) return;
  for (const [name] of dead) Object.assign(task.stack.services[name], { healthy: false, seconds: null });
  const [name, spec] = dead[0];
  const svc = task.stack.services[name];
  if (svc.failed) throw new Error(`${spec.label ?? name}: ${svc.failed}`);
  throw new Error(`${spec.label ?? name} exited (code ${svc.exitCode}) while the stack was starting; its log says why${launches(spec) ? '' : ` (port ${svc.port} may have been taken)`}`);
}

/**
 * What a docker compose service still has to do before its page counts, as
 * `{ code: 'command' | 'containers', names }`, or null. A page can answer while
 * the command is still at its migrations, or while a seed fails beside it: what
 * failed is written in `svc.failed`.
 */
async function stillToDo(task, svc, spec) {
  if (!composes(spec)) return null;
  if (launches(spec) && !svc.exited) return { code: 'command' };
  const machine = hostOf(task);
  if (Date.now() - (svc.askedAt ?? 0) < stackHooks.containersMs) return svc.waiting ?? null;
  const { failed, pending } = await composeOwes(machine, projectName(task, machine)).catch(() => ({ pending: ['docker'] }));
  svc.askedAt = Date.now();
  if (failed) svc.failed = failed;
  return pending.length ? { code: 'containers', names: pending } : null;
}

/**
 * Waits for every service to answer, noting on each how many `seconds` it took
 * (null: it did not). A trial has to say so of every one, so there a service
 * that ends does not cut the others short: they get a little longer.
 */
async function waitHealthy(task, log, stack) {
  const trial = task.kind === 'trial';
  let deadline = Date.now() + (stack.healthTimeoutMinutes ?? 5) * 60 * 1000;
  const pending = new Map(Object.entries(stack.services));

  while (pending.size && Date.now() < deadline) {
    for (const [name, spec] of [...pending]) {
      task.signal?.throwIfAborted();
      const svc = task.stack.services[name];
      const step = await stillToDo(task, svc, spec);
      if (JSON.stringify(step) !== JSON.stringify(svc.waiting ?? null)) {
        svc.waiting = step;
        log(`${spec.label}: ${!step ? 'waiting for its page' : step.code === 'command' ? 'its command is still running' : `waiting for ${step.names.join(', ')}`}`);
        store.touch(task);
      }
      const up = !step && await answers(svc, spec);
      // After asking, not before: the answer counts only if ours is still alive.
      if (!trial) assertStillStarting(task, stack);
      else if (died(svc, spec)) {
        svc.seconds = null;
        store.touch(task);
        pending.delete(name);
        deadline = Math.min(deadline, Date.now() + stackHooks.trialRestMs);
        continue;
      }
      if (up) {
        svc.healthy = true;
        svc.seconds = Math.round((Date.now() - svc.launchedAt) / 100) / 10;
        store.touch(task);
        log(`${spec.label} responds at ${svc.url}`);
        pending.delete(name);
      }
    }
    if (pending.size) await sleep(trial ? stackHooks.trialPollMs : stackHooks.pollMs, undefined, { signal: task.signal });
  }
  for (const name of pending.keys()) task.stack.services[name].seconds = null;
  assertStillStarting(task, stack);
  if (pending.size && stack.requireHealthy) {
    const silent = [...pending].map(([name, spec]) => `${spec.label ?? name} (port ${task.stack.services[name].port})`);
    throw new Error(`no good answer from ${silent.join(', ')} in ${stack.healthTimeoutMinutes ?? 5} min: it never listened, or it answers with an error; its log says why`);
  }
  if (pending.size) {
    log(`⚠️ no response from: ${[...pending.keys()].join(', ')} (the links stay anyway)`);
  }
}

/**
 * One service answering its health path right now, within a few seconds. With
 * `healthAny` any answer but a server error counts: an API often has nothing at
 * `/`, and its 404 already proves it is listening.
 */
async function answers(svc, spec) {
  try {
    const res = await fetch(`${svc.url}${spec.healthPath ?? '/'}`, { signal: AbortSignal.timeout(4000) });
    return spec.healthAny ? res.status < 500 : res.ok;
  } catch {
    return false;
  }
}

/**
 * A stack the board lost sight of: a board restart forgot the servers it
 * started (containers and detached servers outlive it), or a health check got
 * no answer at all — which a network cut of a few seconds is enough for. If
 * every service of the task answers its own health path, they are taken back
 * as running; otherwise the stack stays in error and is asked again on the
 * next look. A service that takes any answer as good (`healthAny`) must also be
 * the process the board started: any other server would pass on that port.
 * Nothing here names a project: the services and their paths are
 * the stack's own.
 */
async function recoverLostStack(task) {
  const current = task.stack;
  // A stop that failed halfway is a stop somebody asked for: some servers may
  // still answer, and that must not turn it back into «running».
  if (current.stopFailed) return false;
  const stack = stackOrNull(task);
  const entries = stack ? Object.entries(stack.services).filter(([name]) => current.services?.[name]) : [];
  if (!entries.length) return false;
  for (const [name, spec] of entries) {
    if (!(await answers(current.services[name], spec))) return false;
    if (spec.healthAny && !(await stillOurs(task, name, current.services[name]))) return false;
  }
  // Each answer takes up to 4 s: meanwhile the stack may have been stopped, or
  // replaced by a fresh start. What that one is now is not ours to overwrite.
  if (task.stack !== current || current.status !== 'error' || !current.lost) return false;
  for (const [name] of entries) current.services[name].healthy = true;
  task.stack.status = 'running';
  task.stack.error = null;
  delete task.stack.lost;
  store.addLog(task, 'stack', 'the servers of this task answer again: taken back as running');
  store.touch(task);
  return true;
}

/**
 * Asks a `running` stack whether it still is.
 *
 * The status only ever learned about a server dying from its exit event, and
 * there are ways to stop answering without one reaching the board — a hung
 * process, a runner that lost its socket. The card then showed green links to
 * nothing, and Browser QA was handed servers that were not there. Marks each
 * service as found; a stack with none answering is an error. That error is
 * also marked `lost`, so later looks keep asking (see `recoverLostStack`): a
 * short network cut must not leave healthy servers shown as failed until
 * someone restarts them by hand. Returns true only when every service answers.
 */
export async function refreshStackHealth(task) {
  if (task.stack?.lost && task.stack.status === 'error') return recoverLostStack(task);
  if (task.stack?.status !== 'running') return false;
  await loadTaskStack(task).catch(() => {});
  if (task.stack?.status !== 'running') return false;
  // A project with no stack has nothing that can be unhealthy. This one answers
  // `false` instead of throwing because its contract is a boolean and it is
  // called from sweeps that must not blow up over a project that defines none —
  // nor over one that is no longer in the registry, hence `stackOrNull`.
  const stack = stackOrNull(task);
  if (!stack) return false;
  const current = task.stack;
  const entries = Object.entries(stack.services).filter(([name]) => current.services?.[name]);
  let up = 0;
  let changed = false;
  for (const [name, spec] of entries) {
    const svc = current.services[name];
    const ok = await answers(svc, spec);
    if (ok) up += 1;
    if (svc.healthy !== ok) { svc.healthy = ok; changed = true; }
  }
  // The answers took seconds: a stop or a fresh start may have taken the stack
  // in the meantime. Then the verdict is about a stack that no longer exists.
  if (task.stack !== current || current.status !== 'running') return false;
  if (entries.length && up === 0) {
    task.stack.status = 'error';
    task.stack.error = 'the task servers stopped responding';
    // Asked again on every poll: back to running once they all answer.
    task.stack.lost = true;
    store.addLog(task, 'stack', `⚠️ ${task.stack.error}`);
    changed = true;
  }
  if (changed) store.touch(task);
  return entries.length > 0 && up === entries.length;
}

/**
 * Leaves the worktree free of running servers, whoever started them.
 *
 * `children` only holds what *this* process spawned, so a board restart turns
 * every running server into an orphan it can neither see nor stop — and on
 * Windows a running executable cannot be replaced, so the next build dies with
 * "Access is denied" and a page of cargo output that says nothing about the
 * real cause. Scoped to the task's own worktree on purpose: binaries under
 * `hfs-wt/<task>` can only be this board's doing.
 */
async function freeWorktree(task, machine, log, stack) {
  if (!task.worktreePath) return 0;
  const names = Object.values(stack?.services ?? {}).map((s) => String(s.binName ?? '').replace(/\.exe$/i, '')).filter(Boolean);
  if (!names.length) return 0;
  let found;
  try {
    found = await machine.daemon.find(task.worktreePath, names);
  } catch (e) {
    // A machine that cannot be reached is not holding a binary open: whatever
    // ran there went with it. Saying so beats refusing to stop a stack — or
    // failing a build — over a box that is not there.
    if (!isRunnerOffline(e)) throw e;
    log(`⚠️ ${e.message}; nothing to stop there`);
    return 0;
  }
  if (!found.length) return 0;
  log(`${found.length} server(s) of this task were already running; stopping them so the build can proceed`);
  for (const p of found) {
    log(`  stopping ${machine.path.basename(p.path)} (PID ${p.pid})`);
    await machine.daemon.kill(p.pid);
  }
  return found.length;
}

/**
 * Waits until nothing holds the ports of services that were just ended. The end of
 * a kill is not that moment: Windows closes a process's sockets after `taskkill`
 * has returned (its pid already reads as gone), and a runner's `kill` only sends
 * the order. So the port itself is asked, up to `stackHooks.portGoneMs`.
 */
async function portsLetGo(machine, all, log) {
  const services = all.filter((svc) => Number.isInteger(svc.port));
  if (!services.length) return;
  const waiting = new Set(services);
  const ctl = new AbortController();
  const gone = Promise.all(services.map(async (svc) => {
    try {
      while (!ctl.signal.aborted && !(await machine.portFree(svc.port))) await sleep(50);
    } catch { /* a machine that does not answer: nothing to wait for */ }
    waiting.delete(svc);
  }));
  await Promise.race([gone, sleep(stackHooks.portGoneMs, undefined, { signal: ctl.signal }).catch(() => {})]);
  for (const svc of waiting) log(`⚠️ ${svc.label}: port ${svc.port} is still in use after stopping it`);
  ctl.abort();
}

/** @param {string} key a composite task key, never a bare issue number. */
async function stopProcesses(key, machine, services, log) {
  const procs = children.get(key) ?? {};
  children.delete(key);
  // Read before the kill, which marks them all: the port of one that had already ended may be somebody else's.
  const live = Object.keys(procs).map((name) => services?.[name]).filter((svc) => svc && !svc.exited);
  // Waits for every tree to die: a port or a file is not free until it has.
  // `kill` may be sync (a runner handle) or async; a throw is a gone process.
  await Promise.allSettled(Object.values(procs).map((handle) => Promise.resolve().then(() => handle.kill())));
  await portsLetGo(machine, live, log);
}

/**
 * The stop commands a stack still owes, as `{ name, command, cwd, env,
 * passEnv, timeoutMs, machine }`: the ones saved on its services plus the `leftover`
 * of stacks it replaced. Safe on `null`.
 */
export function pendingStops(stack) {
  return [
    ...Object.entries(stack?.services ?? {}).filter(([, svc]) => svc.stop).map(([name, svc]) => ({ name, ...svc.stop })),
    ...(stack?.leftover ?? []),
  ];
}

/** What the browser may see of a stack: the saved stop commands carry resolved `env` values (secrets). */
export function publicStack(stack) {
  if (!stack) return stack;
  const { leftover, services, ...rest } = stack;
  if (!services) return rest;
  return { ...rest, services: Object.fromEntries(Object.entries(services).map(([name, { stop, process: _process, ...svc }]) => [name, svc])) };
}

/**
 * Runs the stop commands one after another, each from its own machine, with its
 * own timeout. Answers one entry per record: `null` when it succeeded, else why
 * not. Never throws. `timeoutMs` makes the machine kill the command, but on
 * Windows that reaches only the direct child and `close` may then never come, so
 * a hard deadline of its own (plus `stackHooks.stopGraceMs`) cuts the wait; a
 * process that outlived it is left alone and its record is kept.
 */
async function runStopRecords(task, records, log) {
  const reasons = [];
  for (const rec of records) {
    const { machine, error } = viewOf(task, rec.machine);
    if (!machine) { reasons.push(`${rec.name}: ${error}`); continue; }
    const ctl = new AbortController();
    let timer;
    try {
      // The folder may be gone (the worktree was deleted): the repo is always there.
      const cwd = (await machine.fs.exists(rec.cwd)) ? rec.cwd : machine.repoPath;
      log(`running the stop command of ${rec.name} on ${machine.name}: ${rec.command}`);
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => { ctl.abort(); resolve({ ok: false, code: -2 }); }, rec.timeoutMs + stackHooks.stopGraceMs);
        timer.unref?.();
      });
      // A record of a board from before `passEnv` has none: it stops with what it was started with.
      const res = await Promise.race([
        machine.shell(rec.command, { cwd, env: { ...(rec.bare ? withoutOwn(rec.passEnv) : {}), ...withValues(rec.env, valuesToStop(task.project)) }, passEnv: rec.passEnv, timeoutMs: rec.timeoutMs, signal: ctl.signal, onLine: (l) => log(`[stop ${rec.name}] ${l}`) }),
        deadline,
      ]);
      if (res.ok) { reasons.push(null); continue; }
      const how = res.code === -2 ? 'timed out' : `exit code ${res.code}`;
      reasons.push(`${rec.name}: the stop command failed (${how})${res.stderr ? `: ${String(res.stderr).trim().slice(-300)}` : ''}`);
    } catch (e) {
      reasons.push(`${rec.name}: the stop command could not run: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return reasons;
}

/**
 * Runs everything `pendingStops` lists for the task's stack and drops the
 * records that succeeded; the failed ones stay, so a second try repeats only
 * those. Answers the failure messages (empty when all went well).
 */
async function runPendingStops(task, log) {
  const stack = task.stack;
  const names = Object.keys(stack.services ?? {}).filter((name) => stack.services[name].stop);
  const left = stack.leftover ?? [];
  const reasons = await runStopRecords(task, pendingStops(stack), log);
  names.forEach((name, i) => { if (!reasons[i]) delete stack.services[name].stop; });
  const kept = left.filter((_, i) => reasons[names.length + i]);
  if (kept.length) stack.leftover = kept; else delete stack.leftover;
  store.touch(task);
  return reasons.filter(Boolean);
}

export async function stopStack(issue) {
  const task = taskOf(issue);
  if (!task?.stack) throw new Error('The task has no stack');
  const key = keyOf(task);
  if (stopping.has(key)) throw Object.assign(new Error('The stack is already stopping'), { status: 409 });
  const machine = hostOf(task);
  const mask = maskValues(task.project);
  const log = (l) => store.addLog(task, 'stack', mask(l));
  stopping.add(key);
  try {
    // Set first, so the exit handler of a killed server does not report a crash.
    task.stack.status = 'stopping';
    task.stack.error = null;
    // Stopping it is the answer to «lost»: nothing may bring it back as running.
    delete task.stack.lost;
    store.touch(task);
    log('stopping the servers');
    // While the containers still say which folder started them.
    if (pendingStops(task.stack).length) await recordComposeProjects(task, machine);
    // A server may own things outside its own process tree (containers), and a
    // kill gives it no chance to clean them: each service's saved stop command
    // runs first, and also after a restart, when `children` is empty.
    const failures = await runPendingStops(task, log);
    const held = Object.keys(children.get(key) ?? {});
    await stopProcesses(key, machine, task.stack.services, log);
    await stopOrphans(machine, task.stack.services, held, log);
    // And anything left from before a restart, which `children` cannot know about.
    // `stackOrNull`: stopping is cleanup, and it has to work for a task whose
    // project is no longer registered just as much as for one whose is.
    await loadTaskStack(task).catch(() => {});
    await freeWorktree(task, machine, log, stackOrNull(task));
    releasePorts(machine, Object.values(task.stack.services ?? {}).map((svc) => svc.port));
    releaseFixedPorts(key, machine);
    if (failures.length) {
      const error = mask(`could not stop everything: ${failures.join('; ')}. Press «Stop stack» to try again.`);
      task.stack.status = 'error';
      task.stack.error = error;
      task.stack.stopFailed = true;
      log(`⚠️ ${error}`);
      store.touch(task);
      throw new Error(error);
    }
    task.stack = null;
    store.touch(task);
  } catch (e) {
    if (task.stack && task.stack.status === 'stopping') {
      task.stack.status = 'error';
      task.stack.error = e.message;
      store.touch(task);
    }
    throw e;
  } finally {
    stopping.delete(key);
  }
}

/** Called before deleting a worktree — the binaries live inside it. */
export function stackRunning(issue) {
  const task = store.get(issue);
  return Boolean(task) && children.has(keyOf(task));
}

/**
 * The stack up and answering, starting it when it is not. `startStack` returns
 * at once and works in the background; this waits for it to reach `running`,
 * or explains why it did not. Browser QA needs the app in front of it.
 */
export async function ensureStackRunning(issue, { timeoutMs, signal } = {}) {
  const task = store.get(issue);
  if (!task) throw new Error(`Unknown task #${issue}`);
  // Asked for servers a project does not define: say that, rather than dying on
  // `stack.services` three calls deeper with a `TypeError`. The 409 is what
  // `runQaOnce` is written to never provoke — it checks for a stack first — so
  // reaching it means a button, not the pipeline.
  // «Stop» (`signal`) ends the wait. A build or start already going goes on in
  // the background: it costs no tokens, and the next pass takes it from there.
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason instanceof StoppedByUser ? signal.reason : new StoppedByUser();
  };
  throwIfAborted();
  await loadTaskStack(task);
  const stack = requireStack(task);
  const key = keyOf(task);
  // `running` is what the board last knew, not what is true. Ask; and when
  // anything does not answer — or a stack sits in error — clear it out (its
  // processes and its ports) and start from scratch. Compiling is incremental.
  if (task.stack?.status === 'running' && !(await refreshStackHealth(task))) {
    store.addLog(task, 'stack', 'the stack was marked as running but does not fully respond; restarting it');
    await stopStack(key);
  } else if (task.stack && task.stack.status !== 'running' && task.stack.status !== 'starting') {
    await stopStack(key);
  }
  throwIfAborted();
  // Outside the run's control: the servers are not part of what «Stop» cuts.
  if (!task.stack) outsideRunControl(() => startStack(key));
  const limit = Date.now() + (timeoutMs ?? ((stack.buildCommand ? (stack.buildTimeoutMinutes ?? 90) : 0)
    + (stack.installCommand ? (stack.installTimeoutMinutes ?? 10) : 0)
    + (stack.healthTimeoutMinutes ?? 5) + 2) * 60_000);
  while (Date.now() < limit) {
    throwIfAborted();
    if (task.stack?.status === 'running') return task.stack;
    if (task.stack?.status === 'error') throw new Error(`the stack did not start: ${task.stack.error}`);
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, stackHooks.pollMs);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }
  throw new Error('the stack was not ready in time');
}
