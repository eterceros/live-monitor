import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { configFor } from './projects.js';
import { machineOf, machineViewFor } from './machine.js';
import { store } from './store.js';
import { buildReport, mainService, publicReport, targetsOf, visitedPages, SIZES } from './a11yreport.js';

/**
 * The accessibility check of a task's running application: axe-core in a real
 * browser, at phone and desktop size. No model and no tokens. It belongs to no
 * phase: it never starts by itself, holds nothing the pipeline waits for, and
 * its result is a list to read, not a verdict. The skill `accessibility-audit`
 * of the hfs-ux plugin is the other half, done by a session.
 *
 * The browser part is `a11ycheck.mjs`, copied to the machine of the task and
 * run there through `npx`, like the Playwright MCP of Browser QA and with its
 * version. axe-core (Deque, MPL-2.0) is fetched from npm the same way,
 * unmodified: the board neither bundles nor redistributes it.
 *
 * On disk, next to the worktrees: `.a11y/<issue>/<run>/` with the report and
 * its captures. The last run is kept, and the one the next is compared with.
 */
export const AXE_VERSION = '4.14.1';
const RUN_MS = 8 * 60_000;
const LANGUAGES = ['es', 'en', 'fr', 'de'];
const CHECK = readFileSync(new URL('./a11ycheck.mjs', import.meta.url), 'utf8');

const refused = (code, message) => Object.assign(new Error(message), { status: 409, code });

const runs = new WeakMap(); // task -> { id, done, total }: the check in flight
const reports = new WeakMap(); // task -> its last report, once read

const dirOf = (machine, task) => machine.path.join(machine.worktreeRoot, '.a11y', String(task.issue));

const liveServices = (task) => (task.stack?.status === 'running'
  ? Object.values(task.stack.services ?? {}).filter((s) => s.healthy) : []);

/** A report of the task by its run id, or null (never made, or its machine does not answer). */
async function readReport(task, id) {
  if (!id) return null;
  const cached = reports.get(task);
  if (cached?.id === id) return cached;
  const { machine } = machineViewFor(task, task.a11y.machine);
  try {
    return JSON.parse(await machine.fs.readFile(machine.path.join(task.a11y.dir, id, 'report.json')));
  } catch { return null; }
}

/** The pages Browser QA opened, to offer them. */
async function qaPages(task) {
  let spec = '';
  if (task.qa?.dir) {
    const { machine } = machineViewFor(task, task.qa.machine ?? task.machine);
    spec = await machine?.fs.readFile(machine.path.join(task.qa.dir, 'qa.spec.ts')).catch(() => '') ?? '';
  }
  return visitedPages({ spec, log: task.log.filter((l) => l.phase === 'qa').map((l) => l.line), services: Object.values(task.stack?.services ?? {}) });
}

/** What the window shows. */
export async function a11yInfo(task) {
  const run = runs.get(task) ?? null;
  const saved = task.a11y ?? null;
  const services = liveServices(task);
  const report = await readReport(task, saved?.last);
  if (report && !run) reports.set(task, report);
  return {
    busy: Boolean(run),
    progress: run ? { done: run.done, total: run.total } : null,
    live: services.length > 0,
    main: mainService(services)?.label ?? null,
    pages: saved?.pages ?? [],
    qaPages: await qaPages(task),
    error: saved?.error ?? null,
    axe: AXE_VERSION,
    report: publicReport(report),
    unreadable: Boolean(saved?.last && !report),
  };
}

/** The command that supplies the tools: fixed text and versions, no path of anybody. */
export function checkCommand(mcpVersion) {
  if (!/^[\w.-]+$/.test(mcpVersion)) throw new Error(`invalid qa.mcpVersion: ${mcpVersion}`);
  return `npx -y -p @playwright/mcp@${mcpVersion} -p axe-core@${AXE_VERSION} node a11ycheck.mjs`;
}

async function runCheck(task, machine, targets, language, run) {
  const root = dirOf(machine, task);
  const dir = machine.path.join(root, run.id);
  await machine.fs.mkdir(dir);
  await machine.fs.writeFile(machine.path.join(dir, 'a11ycheck.mjs'), CHECK);
  await machine.fs.writeFile(machine.path.join(dir, 'job.json'), JSON.stringify({ targets, sizes: SIZES, language, timeoutMs: RUN_MS }));
  const res = await machine.shell(checkCommand(configFor(task.project).qa?.mcpVersion ?? '0.0.80'), {
    cwd: dir, timeoutMs: RUN_MS + 4 * 60_000,
    onLine: (line) => { const m = /^A11Y (\d+)\/\d+/.exec(line); if (m) run.done = Number(m[1]); },
  });
  const raw = await machine.fs.readFile(machine.path.join(dir, 'raw.json')).then(JSON.parse).catch(() => null);
  if (!raw?.ok) {
    await machine.fs.rm(dir, { retries: 3 }).catch(() => {}); // a run with no report leaves nothing worth keeping
    throw Object.assign(new Error(raw?.message ?? (String(res.stderr ?? '').trim().slice(-300) || `exit code ${res.code}`)), { code: raw?.code ?? 'a11y_tools' });
  }
  // Compared with the last run that checked something: one that opened no page says nothing.
  const sameMachine = task.a11y?.dir === root && task.a11y.machine === machine.name;
  const last = sameMachine ? await readReport(task, task.a11y.last) : null;
  const base = last?.complete.length ? last : sameMachine ? await readReport(task, task.a11y.base) : null;
  const report = buildReport({ id: run.id, at: new Date().toISOString(), raw, previous: base });
  await machine.fs.writeFile(machine.path.join(dir, 'report.json'), JSON.stringify(report));
  reports.set(task, report);
  task.a11y = { dir: root, machine: machine.name, last: run.id, base: base?.id ?? null, pages: task.a11y?.pages ?? [], error: null };
  const keep = new Set([run.id, base?.id]);
  for (const old of await machine.fs.readdir(root).catch(() => [])) {
    if (!keep.has(old)) await machine.fs.rm(machine.path.join(root, old), { retries: 3 }).catch(() => {});
  }
  const places = report.causes.reduce((n, c) => n + c.places.length, 0);
  store.addLog(task, 'a11y', `accessibility check (axe-core ${report.axe}, no AI): ${report.complete.length} page(s) checked, ${report.causes.length} cause(s) in ${places} place(s)`);
}

/**
 * The button. Refuses what cannot start; the check itself goes on in the
 * background and `a11yInfo` tells how it ends. `ended` is for the tests.
 */
export function startA11y(task, { pages, language } = {}) {
  if (runs.has(task)) throw refused('a11y_busy', 'An accessibility check is already running');
  const services = liveServices(task);
  if (!services.length) throw refused('a11y_app_down', 'The application of this task is not running');
  const targets = targetsOf(pages, services);
  const machine = machineOf(task);
  const run = { id: randomUUID().slice(0, 8), done: 0, total: targets.length * SIZES.length };
  runs.set(task, run);
  task.a11y = { ...(task.a11y ?? {}), pages: pages.map((p) => String(p).trim()).filter(Boolean), error: null };
  const ended = runCheck(task, machine, targets, LANGUAGES.includes(language) ? language : 'en', run)
    .catch((e) => {
      task.a11y = { ...task.a11y, error: { code: e.code ?? 'a11y_failed', message: e.message, at: new Date().toISOString() } };
      store.addLog(task, 'a11y', `⚠️ the accessibility check could not run: ${e.message}`);
    })
    .finally(() => { runs.delete(task); store.touch(task); });
  return { ended };
}

/** A capture of a run, as bytes, from the machine that took it. */
export async function a11yShot(task, id, name) {
  if (!task.a11y?.dir || !/^[\w-]+$/.test(id) || !/^shot-\d+\.png$/.test(name)) throw new Error('No such capture');
  const { machine, error } = machineViewFor(task, task.a11y.machine);
  if (!machine) throw new Error(error);
  return machine.fs.readBinary(machine.path.join(task.a11y.dir, id, name));
}
