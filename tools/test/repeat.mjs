// Runs the tests several times to find the ones that fail only now and then.
//
//   node tools/test/repeat.mjs --times=<n> [--budget-min=<n>] [--strict] -- <arguments for run.mjs>
//
// It ends with how many of the runs each failure appeared in, and with code 0
// whatever happened: it informs, it does not judge. `--strict` ends with 1 if any
// run failed. On GitHub the same goes to the run's summary page, written again after
// every run so that a job that is killed keeps what it had. `--budget-min` starts no
// run that could end after that many minutes; the first one always runs.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './run.mjs';

const RUNNER = path.join(import.meta.dirname, 'run.mjs');

/** Our options come first. A shell may drop the `--`: the first argument that is not ours ends them too. */
export function parseRepeatArgs(argv) {
  const out = { times: 3, budgetMin: 0, strict: false, run: [] };
  let i = 0;
  for (; i < argv.length; i += 1) {
    if (argv[i] === '--strict') out.strict = true;
    else if (argv[i].startsWith('--times=')) out.times = Number(argv[i].slice('--times='.length));
    else if (argv[i].startsWith('--budget-min=')) out.budgetMin = Number(argv[i].slice('--budget-min='.length));
    else break;
  }
  if (argv[i] === '--') i += 1;
  out.run = argv.slice(i);
  if (!Number.isInteger(out.times) || out.times < 1) throw new Error('--times is a whole number from 1 up');
  if (!(out.budgetMin >= 0)) throw new Error('--budget-min is a number of minutes');
  return out;
}

/** The failures in the last "Test summary" of an output: `{ what, detail }`, `detail` as printed. */
function failuresOf({ code, out }) {
  const lines = out.split(/\r?\n/);
  const found = [];
  let last = null;
  for (const line of lines.slice(lines.lastIndexOf('Test summary') + 1)) {
    const [, text] = /^ {2}(?:FAILED|UNFINISHED) {2}(.*)$/.exec(line) ?? [];
    if (text) {
      // File and test. The reason after them can change from one run to the next.
      last = { what: text.split(/ {2,}/).slice(0, 2).join('  '), detail: [line.trim()] };
      found.push(last);
    } else if (last && /^ {10}/.test(line)) last.detail.push(line.slice(2));
    else last = null;
  }
  if (code && !found.length) found.push({ what: `the run ended with code ${code} and named no test`, detail: lines.filter(Boolean).slice(-5) });
  return found;
}

/**
 * @param {{ code: number, out: string }[]} runs
 * @returns {{ what: string, times: number, detail: string[] }[]} most frequent first, with the detail of the first time
 */
export function aggregate(runs) {
  const all = new Map();
  for (const run of runs) {
    const seen = new Set();
    for (const { what, detail } of failuresOf(run)) {
      if (!all.has(what)) all.set(what, { what, times: 0, detail });
      if (!seen.has(what)) all.get(what).times += 1;
      seen.add(what);
    }
  }
  return [...all.values()].sort((a, b) => b.times - a.times);
}

function runOnce(args) {
  const child = spawn(process.execPath, [RUNNER, ...args], { stdio: ['inherit', 'pipe', 'pipe'] });
  let out = '';
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    from.setEncoding('utf8');
    from.on('data', (d) => { out += d; to.write(d); });
  }
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

/**
 * Whether one more run ends within the budget, taking the longest it can last: its
 * own deadline, or without one the longest so far. All in ms; no budget = always.
 */
export function anotherFits({ budget, spent, longest, deadline }) {
  return !budget || spent + Math.max(longest, deadline) <= budget;
}

function markdown(title, failures, done) {
  const cell = (s) => s.replaceAll('|', '\\|').replaceAll('<', '&lt;');
  const lines = [`### ${title}`, ''];
  if (failures.length) lines.push('| Failed in | Test |', '| --- | --- |');
  for (const f of failures) lines.push(`| ${f.times} of ${done} | ${cell(f.what)} |`);
  for (const f of failures) lines.push('', '~~~~text', ...f.detail, '~~~~');
  return `${lines.join('\n')}\n\n`;
}

async function main() {
  const { times, budgetMin, strict, run } = parseRepeatArgs(process.argv.slice(2));
  const deadline = parseArgs(run).deadlineMin * 60_000;
  const page = process.env.GITHUB_STEP_SUMMARY;
  const before = page && existsSync(page) ? readFileSync(page, 'utf8') : '';
  const started = performance.now();
  const runs = [];
  let longest = 0;
  let failed = 0;
  let failures = [];
  let title = '';
  let cut = '';
  while (runs.length < times && !cut) {
    const at = performance.now();
    console.log(`\n[repeat] Run ${runs.length + 1} of ${times}`);
    runs.push(await runOnce(run));
    longest = Math.max(longest, performance.now() - at);
    if (runs.length < times
      && !anotherFits({ budget: budgetMin * 60_000, spent: performance.now() - started, longest, deadline })) {
      cut = ` (another could pass the ${budgetMin} minute budget)`;
    }
    failed = runs.filter((r) => r.code).length;
    failures = aggregate(runs);
    title = `Repeated ${runs.length} of ${times} times${cut}: ${failed ? `${failed} failed` : 'none failed'}`;
    if (page) writeFileSync(page, before + markdown(title, failures, runs.length));
  }
  const done = runs.length;
  console.log(`\n${title}`);
  for (const f of failures) console.log(`  ${f.times} of ${done}  ${f.what}`);
  for (const f of failures) console.log(`\nFirst time:\n  ${f.detail.join('\n  ')}`);
  if (page) {
    for (const f of failures.filter((x) => x.times < done)) {
      console.log(`::notice title=Intermittent test::Failed in ${f.times} of ${done} runs: ${f.what.replaceAll('%', '%25')}`);
    }
  }
  return strict && failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    console.error(`[repeat] ${e.message}`);
    process.exitCode = 1;
  });
}
