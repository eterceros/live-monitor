// What `npm test` runs.
//
//   npm test                        the full suite; one at a time on this machine
//   npm test -- <files or globs>    only those files, without waiting
//   npm run test:affected           only what the changes against origin/main affect
//                                   (--base=<ref> compares with another ref,
//                                    --list prints the files and runs nothing)
//   npm test -- --deadline-min=<n>  ends the run after n minutes and names the files
//                                   that had not finished; the variable
//                                   LIVEMON_TEST_DEADLINE_MIN does the same
//
// Any other flag goes to `node --test` as it is (--test-shard, --test-name-pattern,
// --test-reporter...). The files in SERIAL have tight timing: they run one by one
// after the rest, when the machine is quiet.
import { execFile, spawn } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { affectedTests } from './affected.mjs';
import { usePerformanceCores } from './cores.mjs';
import { takeSuiteLock } from './lock.mjs';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '..', '..');

export const SERIAL = ['pipeline-overlap', 'metrics-pipeline', 'installgate', 'runner-offline', 'store-flush-sliced']
  .map((n) => `server/test/${n}.test.mjs`);

// node flags whose value may come as the next argument.
const TAKES_VALUE = new Set([
  '--test-shard', '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination',
  '--test-concurrency', '--test-timeout', '--test-isolation', '--test-global-setup', '--test-coverage-include',
  '--test-coverage-exclude', '--test-coverage-lines', '--test-coverage-branches', '--test-coverage-functions',
  '--import', '--require', '-r', '--loader', '--experimental-loader', '--conditions', '-C', '--env-file',
]);

/** An error the person can fix from its message alone. */
const usageError = (message) => Object.assign(new Error(message), { usage: true });

/** Splits the command line into our options, node's flags and test files. */
export function parseArgs(argv, env = process.env) {
  const out = { affected: false, list: false, base: 'origin/main', deadlineMin: 0, flags: [], files: [] };
  let deadline = env.LIVEMON_TEST_DEADLINE_MIN;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--affected') out.affected = true;
    else if (a === '--list') out.list = true;
    else if (a.startsWith('--base=')) out.base = a.slice('--base='.length);
    else if (a.startsWith('--deadline-min=')) deadline = a.slice('--deadline-min='.length);
    else if (a === '--test' || a === '--') continue;
    else if (a.startsWith('-')) {
      if (TAKES_VALUE.has(a) && i + 1 < argv.length) out.flags.push(`${a}=${argv[i += 1]}`);
      else out.flags.push(a);
    } else out.files.push(a);
  }
  out.deadlineMin = Number(deadline || 0);
  if (!(out.deadlineMin >= 0)) throw usageError(`the deadline is a number of minutes, not "${deadline}"`);
  // Short flags do not accept `=`.
  out.flags = out.flags.flatMap((f) => (/^-\w=/.test(f) ? [f.slice(0, 2), f.slice(3)] : [f]));
  return out;
}

/** The quiet batch goes last; both keep the order they came in. */
export function splitBatches(files) {
  return {
    parallel: files.filter((f) => !SERIAL.includes(f)),
    serial: files.filter((f) => SERIAL.includes(f)),
  };
}

/** The node arguments of one batch, with our counting reporter beside the visible one. */
export function nodeArgs({ flags, files, countsFile, serial }) {
  let mine = [...flags];
  if (serial) {
    mine = mine.filter((f) => !f.startsWith('--test-concurrency'));
    // A report written to a file would be overwritten by the second batch.
    mine = mine.map((f) => f.replace(/^(--test-reporter-destination=)(?!stdout$|stderr$)(.*?)(\.[^./\\]*)?$/, '$1$2-serial$3'));
    mine.push('--test-concurrency=1');
  }
  const reporters = mine.filter((f) => f.startsWith('--test-reporter=')).length;
  const destinations = mine.filter((f) => f.startsWith('--test-reporter-destination=')).length;
  if (!reporters) mine.push('--test-reporter=spec');
  if (destinations < Math.max(reporters, 1)) mine.push('--test-reporter-destination=stdout');
  return [
    '--import', './server/test/tmp-guard.mjs', '--test', ...mine,
    `--test-reporter=${pathToFileURL(path.join(HERE, 'count-reporter.mjs')).href}`,
    `--test-reporter-destination=${countsFile}`,
    ...files,
  ];
}

const slash = (p) => p.replaceAll('\\', '/');
const fromRoot = (file) => slash(path.relative(ROOT, file));

/** Files and globs as typed, relative to where npm was called or to the root. */
function expand(patterns) {
  const found = new Set();
  for (const p of patterns) {
    const bases = [...new Set([process.env.INIT_CWD, ROOT].filter(Boolean))];
    let hits = [];
    for (const base of bases) {
      const exact = path.resolve(base, p);
      hits = existsSync(exact) ? [exact] : globSync(slash(p), { cwd: base }).map((f) => path.resolve(base, f));
      if (hits.length) break;
    }
    if (!hits.length) throw usageError(`no test file matches ${p}`);
    for (const h of hits) found.add(slash(path.relative(ROOT, h)));
  }
  return [...found];
}

const WIN = process.platform === 'win32';
/** A test of another run started this one. */
const NESTED = Boolean(process.env.LIVEMON_SUITE_LOCK_HELD);
// What a batch gets to end by itself. A nested run needs less than the run around
// it: it has a group of its own to end before it is killed.
const GRACE_MS = NESTED ? 500 : 3000;

let child = null;
let ending = null;
let stopped = null;
let overtime = false;

/**
 * Ends the running batch and what it started. Its `exit` event goes on from there.
 *
 * Outside Windows the batch leads a process group, and everything in it gets `signal`
 * and, after a moment, SIGKILL. The leader is paused first: if it ended before the
 * servers its tests started, the number of the group could by then belong to another.
 * Asked a second time, it does not wait. Only a process that a test started with
 * `detached` is out of reach.
 */
function endBatch(signal = 'SIGTERM') {
  const batch = child;
  if (!batch?.pid) return;
  if (WIN) {
    execFile('taskkill', ['/PID', String(batch.pid), '/T', '/F'], { windowsHide: true }, (e) => { if (e) batch.kill(); });
    return;
  }
  // `child` is ours until its `exit` event, so until then its number is too.
  const kill = () => { if (child === batch) process.kill(-batch.pid, 'SIGKILL'); };
  if (ending === batch) { kill(); return; }
  ending = batch;
  batch.kill('SIGSTOP');
  process.kill(-batch.pid, signal);
  setTimeout(kill, GRACE_MS);
}

/** What the reporter wrote. A batch killed while writing leaves half a line: not a row. */
export function readRows(text) {
  const out = { fails: [], unfinished: [] };
  const open = new Set();
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.fail) out.fails.push(row.fail);
    else if (row.open) open.add(row.open);
    else if (row.shut) open.delete(row.shut);
    else Object.assign(out, row);
  }
  out.unfinished = [...open];
  return out;
}

/** Runs a step of the cleanup. It never throws: the tests already have their result. */
export async function tidy(problem, step, write = (s) => process.stderr.write(s)) {
  try {
    await step();
  } catch (e) {
    write(`[test] ${problem} (${e.code ?? e.message}); left behind\n`);
  }
}

function runBatch(name, files, flags, dir) {
  const countsFile = path.join(dir, `${name}.jsonl`);
  const env = { ...process.env, LIVEMON_SUITE_LOCK_HELD: '1' };
  delete env.NODE_TEST_CONTEXT; // set when a test runs us: node would skip every file
  delete env.LIVEMON_TEST_DEADLINE_MIN; // ours, not of a run that a test starts
  const started = Date.now();
  return new Promise((resolve) => {
    const done = (code, why) => {
      child = null;
      let text = '';
      try { text = readFileSync(countsFile, 'utf8'); } catch { /* it never got to report */ }
      resolve({ name, code, why, overtime, files: 0, counts: {}, ms: Date.now() - started, ...readRows(text) });
    };
    child = spawn(process.execPath, nodeArgs({ flags, files, countsFile, serial: name === 'serial' }), {
      cwd: ROOT, env, stdio: 'inherit',
      // The leader of a group of its own, for endBatch. Ctrl+C in a terminal then
      // reaches only us, and we pass it on. On Windows it would open a console.
      detached: !WIN,
    });
    child.on('error', (e) => done(1, e.message));
    child.on('exit', (code, signal) => done(code ?? 1, signal ? `ended by ${signal}` : null));
  });
}

const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** Why a whole file failed, for which node only says `test failed`. */
function exitLines(file, x) {
  const early = x.running.length || x.reported ? 'while its tests were running' : 'before any of its tests reported';
  const how = x.signal ? `was ended by ${x.signal}`
    : `ended with code ${x.code}${x.code === 4294967295 ? ' (Stop-Process or .Kill())' : ''}`;
  const lines = [`  FAILED  ${file}  its process ${how} ${
    x.afterTests ? 'after all its tests had finished (an exit handler, or an error after the last test)' : early}`];
  const detail = (text) => lines.push(`${' '.repeat(10)}${text}`);
  if (!x.afterTests) {
    const running = x.running.map((t) => `"${t.name}" (line ${t.line})`).join(', ');
    if (running) detail(`running: ${running}`);
    detail(x.reported ? `${plural(x.reported, 'test')} had reported, the rest never did and are not counted` : 'its tests are not counted');
  }
  for (const text of x.late) detail(text);
  if (x.stderr.length) {
    detail('stderr, last lines:');
    for (const text of x.stderr) detail(`  ${text}`);
  } else if (!x.late.length) {
    detail(`no error output: something ended it from outside (a kill by pid) or it ${
      x.afterTests ? 'set process.exitCode' : 'called process.exit()'}`);
  }
  return lines;
}

export function summaryLines(batches) {
  const n = (b, k) => b.counts[k] ?? 0;
  const row = (label, files, get, ms) => `  ${label.padEnd(9)}${String(files).padStart(4)} files  `
    + `${get('passed')} passed, ${get('failed') + get('cancelled')} failed, ${get('skipped') + get('todo')} skipped, ${(ms / 1000).toFixed(1)} s`;
  const lines = ['', 'Test summary'];
  for (const b of batches) lines.push(row(b.name, b.files, (k) => n(b, k), b.ms));
  if (batches.length > 1) {
    const sum = (f) => batches.reduce((t, b) => t + f(b), 0);
    lines.push(row('total', sum((b) => b.files), (k) => sum((b) => n(b, k)), sum((b) => b.ms)));
  }
  for (const b of batches) {
    for (const f of b.fails) {
      const file = f.file ? fromRoot(f.file) : '?';
      if (f.exit) lines.push(...exitLines(file, f.exit));
      else lines.push(`  FAILED  ${file}${f.line ? `:${f.line}` : ''}  ${f.name}${f.why ? `  ${f.why}` : ''}`);
    }
    for (const f of b.unfinished ?? []) lines.push(`  UNFINISHED  ${fromRoot(f)}  had started and never finished`);
    if (b.code && !b.fails.length && !b.overtime) lines.push(`  FAILED  the ${b.name} batch ended with code ${b.code}${b.why ? ` (${b.why})` : ''}`);
  }
  lines.push(batches.some((b) => b.code) ? 'Result: FAILED' : 'Result: passed');
  return lines;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suite = readdirSync(path.join(ROOT, 'server/test'))
    .filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `server/test/${f}`);
  let files = suite;
  let lock = true;

  if (opts.affected) {
    const { full, tests, changed } = affectedTests(ROOT, opts.base);
    if (full) {
      console.log(`[test] Falling back to the full suite: ${full}.`);
    } else {
      files = tests;
      // Most of the suite weighs as much as all of it.
      lock = files.length > suite.length / 2;
      console.log(`[test] ${changed.length} changed files against ${opts.base} affect ${files.length} of ${suite.length} test files.`
        + `${lock ? ' That is most of the suite, so it takes its turn like a full run.' : ''}`);
    }
    if (changed.some((f) => f.startsWith('web/'))) {
      console.log('[test] Browser tests are separate: npm run test:browser --prefix web');
    }
    if (opts.list) { for (const f of files) console.log(f); return 0; }
    if (!files.length) return 0;
  } else if (opts.files.length) {
    files = expand(opts.files);
    lock = false;
  } else if (opts.list) {
    for (const f of files) console.log(f);
    return 0;
  }

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      stopped = sig;
      if (!child) process.exit(130);
      // On Windows the console tells every process by itself.
      else if (WIN) child.kill(sig);
      else endBatch(sig);
    });
  }

  // A GitHub runner is one machine per job: nobody to wait for. A run started by
  // a test of a run that holds the lock would wait for itself.
  const free = !lock || process.env.GITHUB_ACTIONS === 'true' || NESTED;
  const release = free ? async () => {} : await takeSuiteLock({
    name: process.env.LIVEMON_SUITE_LOCK_NAME || undefined, worktree: path.basename(ROOT),
  });

  const dir = mkdtempSync(path.join(tmpdir(), 'hfsmon-run-summary-'));
  const batches = [];
  let deadline;
  try {
    // A nested run has the limit of the run around it.
    if (!NESTED) await usePerformanceCores();
    if (opts.deadlineMin) deadline = setTimeout(() => { overtime = true; endBatch(); }, opts.deadlineMin * 60_000);
    for (const [name, list] of Object.entries(splitBatches(files))) {
      if (list.length && !stopped && !overtime) batches.push(await runBatch(name, list, opts.flags, dir));
    }
    console.log(summaryLines(batches).join('\n'));
  } finally {
    clearTimeout(deadline);
    await tidy(`could not remove ${dir}`, () => rmSync(dir, { recursive: true, force: true }));
    await tidy('could not release the lock', release);
  }
  if (stopped) { console.log(`Stopped by ${stopped}.`); return 130; }
  if (overtime) { console.log(`Stopped: the run passed its ${opts.deadlineMin} minute limit.`); return 124; }
  return batches.find((b) => b.code)?.code ?? 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`[test] ${e.usage ? e.message : e.stack}`);
    process.exit(1);
  });
}
