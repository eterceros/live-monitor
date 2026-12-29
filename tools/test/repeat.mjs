// Runs the tests several times to find the ones that fail only now and then.
//
//   node tools/test/repeat.mjs --times=<n> [--strict] -- <arguments for run.mjs>
//
// It ends with how many of the runs each failure appeared in, and with code 0
// whatever happened: it informs, it does not judge. `--strict` ends with 1 if any
// run failed. On GitHub the same goes to the run's summary page.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = path.join(import.meta.dirname, 'run.mjs');

/** Our options come first. A shell may drop the `--`: the first argument that is not ours ends them too. */
export function parseRepeatArgs(argv) {
  const out = { times: 3, strict: false, run: [] };
  let i = 0;
  for (; i < argv.length; i += 1) {
    if (argv[i] === '--strict') out.strict = true;
    else if (argv[i].startsWith('--times=')) out.times = Number(argv[i].slice('--times='.length));
    else break;
  }
  if (argv[i] === '--') i += 1;
  out.run = argv.slice(i);
  if (!Number.isInteger(out.times) || out.times < 1) throw new Error('--times is a whole number from 1 up');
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

function markdown(title, failures, times) {
  const cell = (s) => s.replaceAll('|', '\\|').replaceAll('<', '&lt;');
  const lines = [`### ${title}`, ''];
  if (failures.length) lines.push('| Failed in | Test |', '| --- | --- |');
  for (const f of failures) lines.push(`| ${f.times} of ${times} | ${cell(f.what)} |`);
  for (const f of failures) lines.push('', '~~~~text', ...f.detail, '~~~~');
  return `${lines.join('\n')}\n\n`;
}

async function main() {
  const { times, strict, run } = parseRepeatArgs(process.argv.slice(2));
  const runs = [];
  for (let i = 1; i <= times; i += 1) {
    console.log(`\n[repeat] Run ${i} of ${times}`);
    runs.push(await runOnce(run));
  }
  const failed = runs.filter((r) => r.code).length;
  const failures = aggregate(runs);
  const title = `Repeated ${times} times: ${failed ? `${failed} failed` : 'none failed'}`;
  console.log(`\n${title}`);
  for (const f of failures) console.log(`  ${f.times} of ${times}  ${f.what}`);
  for (const f of failures) console.log(`\nFirst time:\n  ${f.detail.join('\n  ')}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown(title, failures, times));
    for (const f of failures.filter((x) => x.times < times)) {
      console.log(`::notice title=Intermittent test::Failed in ${f.times} of ${times} runs: ${f.what.replaceAll('%', '%25')}`);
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
