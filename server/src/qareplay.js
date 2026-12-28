import { qaHelpers, qaRunMark } from './qa.js';
import { ensureStackRunning, stackPids, stopStack } from './stack.js';
import { openSide, closeSide } from './stack-side.js';
import { forgetSide, rememberProcesses, rememberSide, freeFolder } from './qasides.js';
import { removeWorktree } from './worktree.js';
import { removeTaskDocker } from './taskdocker.js';
import { taskTmpDir } from './taskenv.js';

/**
 * Browser QA evidence on other devices, and before/after pairs, with no model:
 * the session already wrote `qa.spec.ts`, so the board plays that same spec
 * again, once per device and appearance. It costs time, never tokens.
 *
 * - Devices alone: the spec runs against the task's own servers.
 * - Before/after: the app runs a second time from a worktree of its own, first
 *   on the commit the task's branch started from and then on the task's commit.
 *   Both start from a clean checkout and create the same records in the same
 *   order, so a pair shows the same screen with the same data.
 *
 * What it cannot do: a spec written on a desktop may not fit another device (a
 * menu folded behind a button). That replay stops there and is reported as
 * `partial`; only a new Browser QA session could write other steps for it.
 *
 * Nothing here changes the verdict, and nothing here throws: what could not be
 * captured is said in the record, which the panel shows.
 */

/** Names in Playwright's own registry since long before any version in use; all three run on Chromium. */
const DEVICES = { phone: 'Pixel 5', tablet: 'Galaxy Tab S4', desktop: 'Desktop Chrome' };

/** Installed on the fly (npx) only for a project that has no Playwright of its own. */
const FALLBACK_PLAYWRIGHT = '1.65.2';
const RESOLVER = 'board-resolve.cjs';
/** What a clean checkout keeps between the two sides: slow to make and holds no app data. */
const KEEP_ON_CLEAN = ['node_modules', 'target', '.venv', 'venv'];
/** The pause around each capture, for the video. */
const PACE_MS = 900;
const BEFORE_MINUTES = 10;
const AFTER_MINUTES = 60;

/**
 * The replays a project asked for: every device with every appearance. A
 * missing half means the usual one (desktop, light). Without before/after the
 * desktop-light one is left out: it is what the session itself recorded.
 */
export function replayVariants({ devices = [], themes = [], compare = false } = {}) {
  if (!devices.length && !themes.length && !compare) return [];
  const all = (devices.length ? devices : ['desktop'])
    .flatMap((device) => (themes.length ? themes : ['light']).map((theme) => ({ id: `${device}-${theme}`, device, theme })));
  return compare ? all : all.filter((v) => v.id !== 'desktop-light');
}

export function replayConfig({ variant, side, baseURL, testFile, outputDir, maxWaitMinutes = 45, longWaitsPerTest = 1, channel = null }) {
  const before = side === 'before';
  const minutes = before ? 3 : maxWaitMinutes * Math.max(1, longWaitsPerTest) + 5;
  return `// Written by hfs-monitor: the recorded Browser QA spec on another device. Not part of the repo.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ${JSON.stringify(testFile)},
  outputDir: ${JSON.stringify(outputDir)},
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: ${minutes * 60_000},
  globalTimeout: ${(before ? BEFORE_MINUTES : AFTER_MINUTES) * 60_000},
  reporter: [['list']],
  use: {
    ...devices[${JSON.stringify(DEVICES[variant.device])}],
    baseURL: ${JSON.stringify(baseURL)},
    colorScheme: ${JSON.stringify(variant.theme)},
    video: 'on',
    screenshot: ${before ? "'off'" : "'only-on-failure'"},
    trace: 'off',
    // Played at a pace a person can follow: these videos are kept as recorded.
    launchOptions: { slowMo: 400 },
    actionTimeout: ${before ? 5_000 : 15_000},
    navigationTimeout: 60_000,${channel ? `\n    channel: ${JSON.stringify(channel)},` : ''}
  },
});
`;
}

/**
 * Playwright for the «before» side. The base does not have the change, so the
 * assertions that prove it are bound to fail; soft, they let the walk go on and
 * the later screens be captured. A click on something that is not there still
 * ends it.
 */
export const SOFT_PLAYWRIGHT = `// Written by hfs-monitor. Not part of the repo.
import { expect as strict } from '@playwright/test';
export * from '@playwright/test';
export const expect = strict.configure({ soft: true });
`;

const PLAYWRIGHT_IMPORT = /(['"])@playwright\/test\1/g;

/**
 * The session's spec, made to run beside itself: its own output folder, its own
 * names for the records it creates (the same ones before and after), and the
 * servers it is told to use when it wrote their address down.
 */
export function rewriteSpec(text, { resultsDir, outputDir, runMark, variant, urls = [], helpers, playwright = null }) {
  let out = String(text);
  // The folder, as Windows or POSIX, plain or escaped inside a string.
  const slashed = resultsDir.replaceAll('\\', '/');
  const target = outputDir.replaceAll('\\', '/');
  for (const form of new Set([resultsDir.replaceAll('\\', '\\\\'), resultsDir, slashed])) out = out.replaceAll(form, target);
  out = out.replaceAll(runMark, `${runMark}-${variant.id}`);
  for (const [from, to] of urls) {
    out = out.replaceAll(from, to).replaceAll(from.replace('127.0.0.1', 'localhost'), to);
  }
  out = out.replace(/(['"])\.\/qa-helpers(\.[jt]s)?\1/g, `'./${helpers}'`);
  return playwright ? out.replace(PLAYWRIGHT_IMPORT, `'./${playwright}'`) : out;
}

/** The service a person would open: the same choice the session's own config makes. */
const mainService = (services) => {
  const all = Object.values(services ?? {});
  return all.find((s) => /hfs/i.test(s.label)) ?? all[0];
};
const addressOf = (s) => s.localUrl ?? s.url;

/**
 * What stopped a failed run, and what it was waiting for. A failed assertion
 * comes last: on the base they are soft, and it is the action after them that
 * ended the walk. Empty when nothing but assertions failed there.
 */
export function reasonIn(output, { soft = false } = {}) {
  // eslint-disable-next-line no-control-regex
  const lines = String(output ?? '').replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const errors = lines.map((l, i) => ({ l, i })).filter(({ l }) => /^(\w*Error|Timed out)\b/.test(l));
  const hard = errors.find(({ l }) => !/^Error: expect\b/.test(l));
  if (soft && !hard) return '';
  const { l, i } = hard ?? errors[0] ?? { l: lines.at(-1) ?? '', i: lines.length };
  const waiting = lines.slice(i + 1, i + 8).map((x) => /waiting for (.+)$/.exec(x)?.[1]).find(Boolean);
  return `${l}${waiting ? ` (${waiting})` : ''}`.slice(0, 300);
}

const failed = (code, detail = null) => ({ status: 'error', code, detail });

/** Seams for tests: the second copy of the app, and Playwright itself. */
export const replayHooks = { ensureStackRunning, stopStack, removeWorktree, run: runPlaywright, resolve: resolvePlaywright };

/**
 * The `node_modules` that holds the project's Playwright, or null. Looked up
 * where the session runs it (the suite's folder), then the worktree, then the
 * QA folder; a project with none gets one from npx, as the live browser does.
 */
async function resolvePlaywright(machine, { dirs, qaDir, signal, log }) {
  const file = machine.path.join(qaDir, RESOLVER);
  await machine.fs.writeFile(file, `const path = require('node:path');
const bins = String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)
  .filter((p) => /node_modules[\\\\/]\\.bin[\\\\/]?$/.test(p)).map((p) => path.dirname(path.dirname(path.resolve(p))));
for (const dir of [...process.argv.slice(2), ...bins]) {
  try {
    console.log('PW:' + path.resolve(path.dirname(require.resolve('@playwright/test/package.json', { paths: [dir] })), '..', '..'));
    break;
  } catch { /* the next one */ }
}
`);
  const found = (r) => /^PW:(.+)$/m.exec(r.stdout ?? '')?.[1].trim() ?? null;
  try {
    const own = found(await machine.exec('node', [file, ...dirs], { cwd: qaDir, timeoutMs: 60_000, signal }));
    if (own || signal?.aborted) return own;
    log('this project has no Playwright of its own: getting one with npx');
    return found(await machine.shell(`npx -y -p @playwright/test@${FALLBACK_PLAYWRIGHT} node "${file}"`, { cwd: qaDir, timeoutMs: 10 * 60_000, signal }));
  } finally {
    await machine.fs.rm(file).catch(() => {});
  }
}

async function runPlaywright(machine, { modules, config, cwd, timeoutMs, signal, onLine }) {
  return machine.exec('node', [machine.path.join(modules, '@playwright', 'test', 'cli.js'), 'test', '--config', config], {
    cwd, timeoutMs, signal, onLine,
    // The spec lives outside the repository, where nothing would find it.
    env: { NODE_PATH: modules, FORCE_COLOR: '0' },
  });
}

/** One replay: writes its files next to the spec (so its fixtures resolve), runs it, removes them. */
async function replayOne(ctx, variant, side, services) {
  const { machine, qaDir, spec, runId, modules, log, signal } = ctx;
  const name = `board-${variant.id}-${side}`;
  const at = (file) => machine.path.join(qaDir, file);
  const outputDir = machine.path.join(qaDir, 'replays', runId, side, variant.id);
  const before = side === 'before';
  const soft = before ? `${name}.pw` : null;
  const urls = Object.entries(ctx.services)
    .filter(([key]) => services[key] && services !== ctx.services)
    .flatMap(([key, s]) => [s.localUrl, s.url].filter(Boolean).map((from) => [from, addressOf(services[key])]));
  const maxWaitMinutes = before ? 1 : ctx.maxWaitMinutes;
  const helpers = qaHelpers({ maxWaitMinutes, resultsDir: outputDir, paceMs: PACE_MS });
  const files = {
    [`${name}.spec.ts`]: rewriteSpec(spec, {
      resultsDir: machine.path.join(qaDir, 'results'), outputDir, runMark: qaRunMark(runId), variant, urls,
      helpers: `${name}.helpers`, playwright: soft,
    }),
    [`${name}.helpers.ts`]: soft ? helpers.replace(PLAYWRIGHT_IMPORT, `'./${soft}'`) : helpers,
    ...(soft ? { [`${soft}.ts`]: SOFT_PLAYWRIGHT } : {}),
  };
  const config = `${name}.config.ts`;
  const run = async (channel) => {
    await machine.fs.writeFile(at(config), replayConfig({
      variant, side, baseURL: addressOf(mainService(services)), testFile: `${name}.spec.ts`, outputDir,
      maxWaitMinutes, longWaitsPerTest: ctx.longWaitsPerTest, channel,
    }));
    return replayHooks.run(machine, {
      modules, config: at(config), cwd: qaDir, signal,
      timeoutMs: ((before ? BEFORE_MINUTES : AFTER_MINUTES) + 2) * 60_000,
    });
  };
  try {
    await machine.fs.mkdir(outputDir);
    for (const [file, text] of Object.entries(files)) await machine.fs.writeFile(at(file), text);
    let r = await run(null);
    const noBrowser = (res) => /Executable doesn't exist|browserType\.launch: Chromium distribution/.test(`${res.stdout}\n${res.stderr}`);
    // The browser of that Playwright is not downloaded here; the machine's Chrome will do.
    if (!r.ok && noBrowser(r) && !signal?.aborted) r = await run('chrome');
    if (signal?.aborted) return { status: 'stopped' };
    if (!r.ok && noBrowser(r)) return failed('no_browser');
    if (r.ok) return { status: 'ok' };
    const captured = (await machine.fs.readdirDeep(outputDir).catch(() => [])).some((f) => /\.(png|webm)$/i.test(f));
    const detail = reasonIn(`${r.stdout}\n${r.stderr}`, { soft: before });
    if (!captured) return failed('replay_failed', detail);
    // Failed assertions are what the base is expected to give; an action that could not be done is said.
    return detail || !before ? { status: 'partial', detail } : { status: 'ok' };
  } catch (e) {
    return signal?.aborted ? { status: 'stopped' } : failed('replay_failed', e.message);
  } finally {
    for (const file of [...Object.keys(files), config]) await machine.fs.rm(at(file)).catch(() => {});
    log(`replayed on ${variant.id} (${side})`);
  }
}

/** Every variant, one after another, against the given servers. */
async function replayAll(ctx, side, services) {
  const out = {};
  for (const variant of ctx.variants) {
    out[variant.id] = ctx.signal?.aborted ? { status: 'stopped' } : await replayOne(ctx, variant, side, services);
  }
  return out;
}

const git = async (machine, args, cwd) => {
  const r = await machine.exec('git', args, { cwd });
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().split('\n').pop()}`);
  return r.stdout.trim();
};

/**
 * The spec on the base and on the task's commit, each from a clean checkout.
 * Answers `{ before, after, base }`; a side that could not run is `{ problem }`,
 * and then the caller captures the task's own servers instead.
 */
async function replayBothSides(ctx, task) {
  const { machine, log, signal, baseBranch, head } = ctx;
  const sha = await git(machine, ['merge-base', head, `origin/${baseBranch}`], task.worktreePath);
  const base = { branch: baseBranch, sha };
  if (sha === head) return { base, problem: { code: 'no_changes', detail: null } };

  const dir = machine.path.join(machine.worktreeRoot, `qa-compare-${task.issue}`);
  const { side, key } = openSide(task, { worktreePath: dir, label: 'before/after' });
  const out = { base };
  let made = false;
  const stop = async () => {
    while (side.stack?.status === 'starting') await new Promise((r) => { setTimeout(r, 1000); });
    if (side.stack) await replayHooks.stopStack(key);
  };
  const close = async () => {
    try {
      await stop().catch((e) => log(`⚠️ could not stop the second copy of the app: ${e.message}`));
      if (side.composeProjects) await removeTaskDocker(side, machine, dir, { projects: side.composeProjects[machine.name] ?? [], log }).catch(() => {});
      // Not made: the folder is somebody else's, who took the name meanwhile.
      if (!made) return;
      await replayHooks.removeWorktree(machine, dir);
      forgetSide(key);
      await machine.fs.rm(taskTmpDir(machine, dir), { retries: 3 });
    } catch (e) {
      log(`⚠️ could not delete ${dir}: ${e.message}`);
    } finally {
      closeSide(key);
    }
  };
  try {
    await freeFolder(key, machine, dir, log);
    // Deleted by hand, git may still have it registered.
    await git(machine, ['worktree', 'prune'], machine.repoPath);
    await git(machine, ['worktree', 'add', '--detach', dir, sha], machine.repoPath);
    made = true;
    // Only what a crash leaves depends on it, so it stops nothing.
    const unwritten = (e) => log(`⚠️ a board crash would leave ${dir} behind: ${e.message}`);
    await rememberSide(key, side, machine).catch(unwritten);
    for (const [name, commit] of [['before', sha], ['after', head]]) {
      if (signal?.aborted) break;
      if (name === 'after') {
        await git(machine, ['checkout', '--force', '--detach', commit], dir);
        await git(machine, ['clean', '-ffdxq', ...KEEP_ON_CLEAN.flatMap((k) => ['-e', k])], dir);
      }
      log(`starting a second copy of the app at ${commit.slice(0, 8)} (${name})`);
      const stack = await replayHooks.ensureStackRunning(key, { signal });
      await rememberProcesses(key, stackPids(key)).catch(unwritten);
      out[name] = await replayAll(ctx, name, stack.services);
      await stop();
    }
  } catch (e) {
    if (!signal?.aborted) out.problem = { code: 'side_failed', detail: e.message.slice(0, 300) };
  } finally {
    // A start already going is not cut by «Stop»: it is cleaned when it settles.
    if (signal?.aborted && side.stack?.status === 'starting') void close();
    else await close();
  }
  return out;
}

/**
 * Plays the recorded spec on what the project asked for. Answers the record the
 * panel reads (`task.qa.replay`); the files are left under `replays/`, where
 * `listEvidence` finds them. Never throws.
 */
export async function replayQa(task, {
  machine, qaDir, e2eDir, runId, variants, compare, services, head, baseBranch,
  maxWaitMinutes = 45, longWaitsPerTest = 1, signal = null, log = () => {},
}) {
  const record = { compare, base: null, problem: null, variants: [] };
  const say = (results) => variants.map((v) => ({ ...v, after: results.after?.[v.id] ?? null, before: results.before?.[v.id] ?? null }));
  const stamp = machine.path.join(qaDir, 'package.json');
  let stamped = false;
  try {
    const specFile = machine.path.join(qaDir, 'qa.spec.ts');
    if (!(await machine.fs.exists(specFile))) return { ...record, problem: { code: 'no_spec', detail: null } };
    const spec = await machine.fs.readFile(specFile, 'utf8');
    const modules = await replayHooks.resolve(machine, { dirs: [e2eDir, task.worktreePath, qaDir], qaDir, signal, log });
    if (signal?.aborted) return { ...record, problem: { code: 'stopped', detail: null } };
    if (!modules) return { ...record, problem: { code: 'no_playwright', detail: null } };
    // The folder may hang under a package of ES modules, where `NODE_PATH` does not count.
    if (!(await machine.fs.exists(stamp))) {
      await machine.fs.writeFile(stamp, '{ "private": true, "type": "commonjs" }\n');
      stamped = true;
    }
    const ctx = { machine, qaDir, spec, runId, variants, services, head, baseBranch, maxWaitMinutes, longWaitsPerTest, signal, log, modules };
    let results = {};
    if (compare) {
      results = await replayBothSides(ctx, task).catch((e) => ({ problem: { code: 'side_failed', detail: e.message.slice(0, 300) } }));
      record.base = results.base ?? null;
      record.problem = results.problem ?? null;
    }
    if (!results.after && !signal?.aborted) results.after = await replayAll(ctx, 'after', services);
    if (signal?.aborted) record.problem ??= { code: 'stopped', detail: null };
    return { ...record, variants: say(results) };
  } catch (e) {
    return { ...record, problem: { code: 'replay_failed', detail: e.message.slice(0, 300) } };
  } finally {
    if (stamped) await machine.fs.rm(stamp).catch(() => {});
  }
}
