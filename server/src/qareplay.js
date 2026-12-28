import { CAPTURED, listEvidence, qaHelpers, qaRunMark } from './qa.js';

/**
 * Browser QA evidence on a phone, with no model: the session already wrote
 * `qa.spec.ts`, so the board plays that same spec again on the task's own
 * servers, as a phone. It costs time, never tokens.
 *
 * What it cannot do: a spec written on a desktop may not fit a phone (a menu
 * folded behind a button). The replay stops there and is reported as `partial`;
 * only a new Browser QA session could write other steps for it.
 */

/** In Playwright's own registry since long before any version in use; it runs on Chromium. */
const PHONE = 'Pixel 5';

/** Installed on the fly (npx) only for a project that has no Playwright of its own. */
const FALLBACK_PLAYWRIGHT = '1.65.2';
const RESOLVER = 'board-resolve.cjs';
const NAME = 'board-phone';
/** The pause around each capture, for the video. */
const PACE_MS = 900;
/** The whole replay, a second try with Chrome included. */
const TOTAL_MINUTES = 60;
/** The one after a pass, which the task's run waits for. */
export const AUTO_MINUTES = 5;
/** Between Playwright giving up by itself, which closes the videos, and being killed. */
const CLOSING_MS = 15_000;

export function replayConfig({ baseURL, outputDir, maxWaitMinutes = 45, longWaitsPerTest = 1, totalMs = TOTAL_MINUTES * 60_000, channel = null }) {
  return `// Written by hfs-monitor: the recorded Browser QA spec on a phone. Not part of the repo.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ${JSON.stringify(`${NAME}.spec.ts`)},
  outputDir: ${JSON.stringify(outputDir)},
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: ${(maxWaitMinutes * Math.max(1, longWaitsPerTest) + 5) * 60_000},
  globalTimeout: ${totalMs},
  reporter: [['list']],
  use: {
    ...devices[${JSON.stringify(PHONE)}],
    baseURL: ${JSON.stringify(baseURL)},
    video: 'on',
    screenshot: 'only-on-failure',
    trace: 'off',
    // Played at a pace a person can follow: these videos are kept as recorded.
    launchOptions: { slowMo: 400 },
    actionTimeout: 15_000,
    navigationTimeout: 60_000,${channel ? `\n    channel: ${JSON.stringify(channel)},` : ''}
  },
});
`;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Each address the servers had when the spec was recorded, with the one they have now. */
function movedAddresses(recorded, services) {
  const moved = new Map();
  for (const [name, was] of Object.entries(recorded ?? {})) {
    const now = services[name]?.localUrl ?? services[name]?.url;
    if (!now) continue;
    for (const from of [was.localUrl, was.url].filter(Boolean)) {
      moved.set(from, now);
      moved.set(from.replace('127.0.0.1', 'localhost'), now);
    }
  }
  return moved;
}

/**
 * The session's spec, made to run beside itself: its own output folder, its own
 * names for the records it creates, and the servers where they are now.
 */
export function rewriteSpec(text, { resultsDir, outputDir, recordedMark, mark, moved = new Map() }) {
  let out = String(text);
  // The folder, as Windows or POSIX, plain or escaped inside a string.
  const target = outputDir.replaceAll('\\', '/');
  for (const form of new Set([resultsDir.replaceAll('\\', '\\\\'), resultsDir, resultsDir.replaceAll('\\', '/')])) out = out.replaceAll(form, target);
  out = out.replaceAll(recordedMark, mark);
  // In one pass: the new port of a server may be the old one of another.
  if (moved.size) out = out.replace(new RegExp(`(${[...moved.keys()].map(escape).join('|')})(?!\\d)`, 'g'), (from) => moved.get(from));
  return out.replace(/(['"])\.\/qa-helpers(\.[jt]s)?\1/g, `'./${NAME}.helpers'`);
}

/** The service a person would open: the same choice the session's own config makes. */
const mainService = (services) => {
  const all = Object.values(services ?? {});
  return all.find((s) => /hfs/i.test(s.label)) ?? all[0];
};

/** What stopped a failed run: a code, the error with what it was waiting for, and the title of the test it was in. */
export function reasonIn(output) {
  // eslint-disable-next-line no-control-regex
  const lines = String(output ?? '').replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const title = lines.map((l) => /^1\) .+? › (.+?)[\s─]*$/.exec(l)?.[1]).find(Boolean) ?? '';
  const i = lines.findIndex((l) => /^(\w*Error|Timed out)\b/.test(l));
  const line = i < 0 ? lines.at(-1) ?? '' : lines[i];
  const waiting = i < 0 ? null : lines.slice(i + 1, i + 8).map((x) => /waiting for (.+)$/.exec(x)?.[1]).find(Boolean);
  const code = /^Error: expect\b/.test(line) ? 'check_failed' : /time(d )?out/i.test(line) ? 'action_timeout' : 'replay_failed';
  return { code, detail: `${line}${waiting ? ` (${waiting})` : ''}`.slice(0, 300), title };
}

const failed = (code, detail = null) => ({ status: 'failed', code, detail });

/** Seams for tests: Playwright itself. */
export const replayHooks = { run: runPlaywright, resolve: resolvePlaywright };

/**
 * The `node_modules` that holds the project's Playwright, or null. Looked up
 * where the session runs it (the suite's folder), then the worktree, then the
 * QA folder; a project with none gets one from npx, as the live browser does.
 */
async function resolvePlaywright(machine, { dirs, qaDir, signal, log, timeLeft }) {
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
    const own = found(await machine.exec('node', [file, ...dirs], { cwd: qaDir, timeoutMs: Math.min(60_000, timeLeft()), signal }));
    if (own || signal?.aborted) return own;
    log('this project has no Playwright of its own: getting one with npx');
    return found(await machine.shell(`npx -y -p @playwright/test@${FALLBACK_PLAYWRIGHT} node "${file}"`, { cwd: qaDir, timeoutMs: Math.min(10 * 60_000, timeLeft()), signal, killTree: true }));
  } finally {
    await machine.fs.rm(file).catch(() => {});
  }
}

async function runPlaywright(machine, { modules, config, cwd, timeoutMs, signal, onLine }) {
  return machine.exec('node', [machine.path.join(modules, '@playwright', 'test', 'cli.js'), 'test', '--config', config], {
    // The browser is a process of its own: without the tree it outlives a stop.
    cwd, timeoutMs, signal, onLine, killTree: true,
    // The spec lives outside the repository, where nothing would find it.
    env: { NODE_PATH: modules, FORCE_COLOR: '0' },
  });
}

/** Whether a file or a title names a step: `q1` is not in `q10`. */
const names = (text, id) => new RegExp(`(?<!\\w)${escape(id)}(?![^\\W_])`).test(text);
/** Playwright's own screenshots, which no step asked for. */
const automatic = (file) => /(^|\/)test-(failed|finished)-\d+\.png$/i.test(file);

/** What a run left in its folder, each capture with the desktop one of the same step. */
function capturesOf(files, { root, steps, evidence }) {
  const own = listEvidence(files, { steps });
  const desktop = evidence.filter((e) => !automatic(e.path) && e.path.startsWith('results/'));
  const same = (e) => desktop.find((d) => d.path === `results/${e.path}`)
    ?? desktop.find((d) => d.kind === e.kind && e.steps.some((id) => d.steps?.includes(id)));
  const pair = (e) => ({ steps: e.steps, name: e.name, phone: `${root}/${e.path}`, desktop: same(e)?.path ?? null });
  const at = own.find((e) => /(^|\/)test-failed-/.test(e.path));
  return {
    shots: own.filter((e) => e.kind === 'image' && !automatic(e.path)).map(pair),
    videos: own.filter((e) => e.kind === 'video').map(pair),
    stoppedShot: at ? `${root}/${at.path}` : null,
  };
}

/**
 * Plays the recorded spec as a phone. Answers `{ status: 'complete' | 'partial',
 * id, shots, videos, … }`, or `{ status: 'failed', code, detail }` when it left
 * no capture of any step; then its folder is gone too. Never throws. `cwds[0]` is
 * where the session ran the spec, and so where it runs again.
 */
export async function replayQa({
  machine, qaDir, id, previousId = null, recordedMark, recordedServers, services, steps, evidence = [], cwds,
  maxWaitMinutes = 45, longWaitsPerTest = 1, totalMinutes = TOTAL_MINUTES, signal = null, log = () => {}, onProgress = () => {},
}) {
  const deadline = Date.now() + totalMinutes * 60_000;
  // Never 0, which Playwright reads as «no limit».
  const timeLeft = (less = 0) => Math.max(1000, deadline - less - Date.now());
  const at = (...parts) => machine.path.join(qaDir, ...parts);
  const root = `replays/${id}`;
  const outputDir = at('replays', id);
  const written = [];
  const write = async (file, text) => { written.push(file); await machine.fs.writeFile(at(file), text); };
  const play = async () => {
    if (!(await machine.fs.exists(at('qa.spec.ts')))) return failed('no_spec');
    const spec = await machine.fs.readFile(at('qa.spec.ts'), 'utf8');
    // One carried from an earlier attempt is in the plan and not in this spec.
    const inSpec = steps.map((s) => s.id).filter((step) => names(spec, step));
    onProgress({ stepsDone: 0, stepsTotal: inSpec.length });
    const seen = new Set();
    const onLine = (line) => {
      const [, name] = String(line).split(CAPTURED);
      const step = name && inSpec.find((s) => names(name, s) && !seen.has(s));
      if (step) onProgress({ stepsDone: seen.add(step).size, stepsTotal: inSpec.length });
    };
    // Folders of a replay that a board restart cut.
    const left = (await machine.fs.readdirDeep(at('replays')).catch(() => [])).map((f) => f.split('/')[0]);
    for (const old of new Set(left)) if (old !== previousId) await machine.fs.rm(at('replays', old), { retries: 3 });
    const modules = await replayHooks.resolve(machine, { dirs: cwds, qaDir, signal, log, timeLeft });
    if (signal?.aborted) return failed('stopped');
    if (!modules) return failed('no_playwright');
    await machine.fs.mkdir(outputDir);
    // The folder may hang under a package of ES modules, where `NODE_PATH` does not count.
    if (!(await machine.fs.exists(at('package.json')))) await write('package.json', '{ "private": true, "type": "commonjs" }\n');
    await write(`${NAME}.helpers.ts`, qaHelpers({ maxWaitMinutes, resultsDir: outputDir, paceMs: PACE_MS }));
    await write(`${NAME}.spec.ts`, rewriteSpec(spec, {
      resultsDir: at('results'), outputDir, recordedMark, mark: qaRunMark(id), moved: movedAddresses(recordedServers, services),
    }));
    const main = mainService(services);
    const run = async (channel) => {
      await write(`${NAME}.config.ts`, replayConfig({ baseURL: main.localUrl ?? main.url, outputDir, maxWaitMinutes, longWaitsPerTest, totalMs: timeLeft(CLOSING_MS), channel }));
      return replayHooks.run(machine, { modules, config: at(`${NAME}.config.ts`), cwd: cwds[0], signal, onLine, timeoutMs: timeLeft() });
    };
    const noBrowser = (r) => !r.ok && /Executable doesn't exist|browserType\.launch: Chromium distribution/.test(`${r.stdout}\n${r.stderr}`);
    let r = await run(null);
    // The browser of that Playwright is not downloaded here; the machine's Chrome will do.
    if (noBrowser(r) && !signal?.aborted) r = await run('chrome');
    // What a stopped run left is not shown: it would take the place of a whole one.
    if (signal?.aborted) return failed('stopped');
    if (noBrowser(r)) return failed('no_browser');

    const captures = capturesOf(await machine.fs.readdirDeep(outputDir), { root, steps, evidence });
    const taken = new Set(captures.shots.flatMap((s) => s.steps));
    const missing = steps.map((s) => s.id).filter((step) => !taken.has(step));
    const counts = { stepsDone: inSpec.filter((step) => taken.has(step)).length, stepsTotal: inSpec.length };
    if (r.ok) return captures.shots.length ? { status: 'complete', id, ...counts, ...captures, missing } : failed('no_captures');
    const { title, ...reason } = reasonIn(`${r.stdout}\n${r.stderr}`);
    if (!captures.shots.length) return failed(reason.code, reason.detail);
    // The first step of that test without a capture.
    const inTest = inSpec.filter((step) => names(title, step));
    const stoppedAt = inTest.find((step) => !taken.has(step)) ?? inTest.at(-1) ?? inSpec.find((step) => !taken.has(step)) ?? null;
    return { status: 'partial', id, ...reason, stoppedAt, ...counts, ...captures, missing };
  };
  let outcome;
  try {
    outcome = await play();
  } catch (e) {
    outcome = signal?.aborted ? failed('stopped') : failed('replay_failed', e.message.slice(0, 300));
  }
  for (const file of written) await machine.fs.rm(at(file)).catch(() => {});
  if (outcome.status === 'failed') await machine.fs.rm(outputDir, { retries: 3 }).catch(() => {});
  return outcome;
}
