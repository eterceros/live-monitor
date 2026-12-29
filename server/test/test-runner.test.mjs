// The runner behind `npm test` (tools/test/): batches, exit code, lock, affected.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { tempDir } from './teardown.mjs';
import { SERIAL, nodeArgs, parseArgs, readRows, splitBatches, summaryLines, tidy } from '../../tools/test/run.mjs';
import { aggregate, anotherFits, parseRepeatArgs } from '../../tools/test/repeat.mjs';
import { selectAffected } from '../../tools/test/affected.mjs';
import { usePerformanceCores } from '../../tools/test/cores.mjs';
import { takeSuiteLock } from '../../tools/test/lock.mjs';
import { freePort } from '../../web/test/browser/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HAS_LOCK = ['win32', 'linux'].includes(process.platform);
const lockName = (what) => `livemon-lock-test-${process.pid}-${what}`;

function run(args, { script = 'run', onChild, ...extra } = {}) {
  const env = { ...process.env, INIT_CWD: ROOT, ...extra };
  const child = spawn(process.execPath, [`tools/test/${script}.mjs`, ...args], { cwd: ROOT, env });
  onChild?.(child);
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
  return new Promise((resolve) => { child.on('close', (code) => resolve({ code, out })); });
}

function sample(name, body) {
  const file = path.join(tempDir('hfsmon-runner-'), `${name}.test.mjs`);
  writeFileSync(file, `import { test } from 'node:test';\n${body}\n`);
  return file;
}

const WIN = process.platform === 'win32';
const summaryOf = (out) => out.slice(out.lastIndexOf('Test summary'));
/** Runs one sample, which must fail with `code`, and returns the summary. */
async function failing(name, body, { args = [], code = 1 } = {}) {
  const r = await run([sample(name, body), ...args]);
  assert.equal(r.code, code, r.out);
  return summaryOf(r.out);
}
// For a sample that ends its own process: resolves once the events that say the test
// `name` was queued and started have left it. What is not written yet is lost.
const STARTED = `
const write = process.stdout.write;
let written = '';
process.stdout.write = function (chunk, ...rest) {
  written += Buffer.from(chunk).toString('latin1');
  return write.call(this, chunk, ...rest);
};
const started = async (name) => {
  while (written.split(name).length < 3 || process.stdout.writableLength) await new Promise(setImmediate);
};`;

test('flags go to node with their value, the rest are files', () => {
  const o = parseArgs(['--test-shard', '1/3', '--test-name-pattern=x y', 'a.test.mjs', '--test-only', '-r', './p.cjs']);
  assert.deepEqual(o.flags, ['--test-shard=1/3', '--test-name-pattern=x y', '--test-only', '-r', './p.cjs']);
  assert.deepEqual(o.files, ['a.test.mjs']);
  assert.equal(parseArgs(['--affected', '--base=origin/x']).base, 'origin/x');
  const env = { LIVEMON_TEST_DEADLINE_MIN: '25' };
  assert.equal(parseArgs([], {}).deadlineMin, 0);
  assert.equal(parseArgs([], env).deadlineMin, 25);
  const own = parseArgs(['--deadline-min=0.5'], env);
  assert.equal(own.deadlineMin, 0.5, 'the option wins');
  assert.deepEqual(own.flags, [], 'node never sees it');
  assert.throws(() => parseArgs(['--deadline-min=soon'], {}), /number of minutes/);
});

test('the tight-timing files exist and make a batch of their own, one at a time', () => {
  for (const f of SERIAL) assert.ok(existsSync(path.join(ROOT, f)), `${f} is gone: update SERIAL in tools/test/run.mjs`);
  const { parallel, serial } = splitBatches(['server/test/a11y.test.mjs', ...SERIAL]);
  assert.deepEqual(parallel, ['server/test/a11y.test.mjs']);
  assert.deepEqual(serial, SERIAL);
  const args = nodeArgs({
    flags: ['--test-concurrency=8', '--test-reporter=junit', '--test-reporter-destination=out/r.xml'],
    files: serial, countsFile: 'c', serial: true,
  });
  assert.deepEqual(args.filter((a) => a.startsWith('--test-concurrency')), ['--test-concurrency=1']);
  assert.ok(args.includes('--test-reporter-destination=out/r-serial.xml'), 'the first batch keeps its report');
  assert.deepEqual(args.slice(0, 3), ['--import', './server/test/tmp-guard.mjs', '--test']);
});

test('a failure in any batch fails the run and is named', () => {
  const counts = { passed: 2, failed: 0, cancelled: 0, skipped: 1, todo: 0 };
  const ok = { name: 'parallel', code: 0, files: 2, counts, fails: [], ms: 1000 };
  const bad = {
    name: 'serial', code: 1, files: 1, counts: { ...counts, failed: 1 }, ms: 500,
    fails: [{ file: path.join(ROOT, SERIAL[0]), line: 7, name: 'too slow' }],
  };
  assert.equal(summaryLines([ok]).at(-1), 'Result: passed');
  const text = summaryLines([ok, bad]).join('\n');
  assert.match(text, /total\s+3 files {2}4 passed, 1 failed, 2 skipped, 1\.5 s/);
  assert.match(text, /FAILED {2}server\/test\/pipeline-overlap\.test\.mjs:7 {2}too slow/);
  assert.match(text, /Result: FAILED$/);
  assert.match(summaryLines([{ ...ok, code: 9, counts: {}, files: 0 }]).join('\n'), /batch ended with code 9/);
});

test('the exit code, the summary and the temp guard, for real', async () => {
  const good = sample('good', "test('fine', (t) => { if (!process.env.HFSMON_TEST_TMP) throw new Error('no guard'); });");
  const bad = sample('bad', "test('group', async (t) => { await t.test('broken', () => { throw new Error('x'); }); });");
  const passed = await run([good]);
  assert.equal(passed.code, 0, passed.out);
  assert.match(passed.out, /parallel\s+1 files {2}1 passed, 0 failed/);
  const failed = await run([good, bad]);
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /FAILED .*bad\.test\.mjs:2 {2}broken/);
  assert.doesNotMatch(failed.out, /FAILED .* group$/m, 'only the test that broke is named');
  const none = await run(['no-such-file.test.mjs']);
  assert.equal(none.code, 1);
  assert.match(none.out, /no test file matches/);
});

test('a file whose process is ended in the middle: which one, and what was running', async () => {
  const text = await failing('killed', `${STARTED}
test('one passes', () => {});
test('dies here', async () => { await started('dies here'); process.kill(process.pid); await new Promise(() => { setInterval(() => {}, 1000); }); });
test('never runs', () => {});`);
  assert.match(text, WIN
    ? /FAILED {2}\S+killed\.test\.mjs {2}its process ended with code 1 while its tests were running/
    : /FAILED {2}\S+killed\.test\.mjs {2}its process was ended by SIGTERM while its tests were running/);
  assert.match(text, /running: "dies here" \(line \d+\)/);
  assert.match(text, /1 test had reported, the rest never did/);
  assert.match(text, /no error output: something ended it from outside/);
});

test('a file that calls process.exit() in the middle', async () => {
  const text = await failing('exits', `${STARTED}
test('exits here', async () => { await started('exits here'); process.exit(3); });
test('never runs', () => {});`);
  assert.match(text, /exits\.test\.mjs {2}its process ended with code 3 while its tests were running/);
  assert.match(text, /running: "exits here"/);
  assert.match(text, /no error output: .* it called process\.exit\(\)/);
});

test('an exit handler that throws after the tests passed: its error is in the summary', async () => {
  const text = await failing('handler', `process.on('exit', () => { throw Object.assign(new Error('EPERM: cannot remove'), { code: 'EPERM' }); });
test('passes', () => {});`);
  assert.match(text, /handler\.test\.mjs {2}its process ended with code \d+ after all its tests had finished/);
  assert.match(text, /stderr, last lines:\r?\n[^]*Error: EPERM: cannot remove[^]*code: 'EPERM'/);
});

test('an error after the last test, thrown or rejected', async () => {
  for (const [name, act] of [['throws', "throw new Error('too late')"], ['rejects', "Promise.reject(new Error('too late'))"]]) {
    const text = await failing(name, `test('passes', () => { setTimeout(() => { ${act}; }, 50); });`);
    assert.match(text, new RegExp(`${name}\\.test\\.mjs {2}its process ended with code \\d+ after all its tests had finished`));
    assert.match(text, /asynchronous activity after the test ended.*too late/);
  }
});

test('a test over its time limit and a failed assertion say so in the summary', async () => {
  const hung = await failing('hangs', "test('hangs', () => new Promise((r) => { setTimeout(r, 3000); }));", // flaky-ok: longer than the limit under test
    { args: ['--test-timeout=1000'] });
  assert.match(hung, /FAILED {2}\S+hangs\.test\.mjs:2 {2}hangs {2}test timed out after 1000ms/);
  const wrong = await failing('wrong', "test('adds', () => { assert.equal(1 + 1, 3, 'sum is off\\nsecond line'); });\nimport assert from 'node:assert/strict';");
  assert.match(wrong, /wrong\.test\.mjs:2 {2}adds {2}sum is off\r?\n/);
});

/**
 * A sample that hangs after starting a server that ignores the polite signals. Both stay
 * connected while they live: no pid to look at, another process may get it.
 */
async function hanging(name) {
  const server = net.createServer();
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const open = new Set();
  let changed = () => {};
  server.on('connection', (s) => {
    open.add(s);
    s.on('error', () => {});
    s.on('close', () => { open.delete(s); changed(); });
    s.resume();
    changed();
  });
  const connected = (n) => new Promise((resolve) => {
    changed = () => { if (open.size === n) resolve(); };
    changed();
  });
  const connect = `require('node:net').connect(${server.address().port}, '127.0.0.1')`;
  const stubborn = `for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => {}); ${connect};`;
  const file = sample(name, `import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
${connect};
spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], { stdio: 'ignore' });
test('sleeps', () => new Promise(() => {}));`);
  // Dropping the connections ends whatever a failed test left alive.
  return { file, connected, close: () => { for (const s of open) s.destroy(); server.close(); } };
}

test('past its deadline the run ends with everything it started, and names what hung', async () => {
  const hung = await hanging('sleeps');
  try {
    let up = false;
    hung.connected(2).then(() => { up = true; });
    const r = await run([hung.file, '--deadline-min=0.2']);
    assert.equal(r.code, 124, r.out);
    assert.ok(up, 'the sample and its server had started');
    const text = summaryOf(r.out);
    assert.match(text, /UNFINISHED {2}\S+sleeps\.test\.mjs {2}had started and never finished/);
    assert.doesNotMatch(text, /FAILED {2}the parallel batch/, 'the limit already says why it ended');
    assert.match(text, /Stopped: the run passed its 0\.2 minute limit\./);
    await hung.connected(0);
  } finally {
    hung.close();
  }
});

// Windows cannot send a signal to one process: there the console tells them all.
test('a signal to the run alone ends everything it started', { skip: WIN }, async () => {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const hung = await hanging('stopped');
    try {
      let runner;
      const result = run([hung.file], { onChild: (c) => { runner = c; } });
      await hung.connected(2);
      runner.kill(sig);
      const r = await result;
      assert.equal(r.code, 130, r.out);
      assert.match(r.out, new RegExp(`Stopped by ${sig}\\.`));
      await hung.connected(0);
    } finally {
      hung.close();
    }
  }
});

test('half a row and a cleanup that fails do not change the result', async () => {
  const file = path.join(ROOT, SERIAL[0]);
  const rows = readRows(`${JSON.stringify({ open: file })}\n${JSON.stringify({ fail: { file, line: 3, name: 'x', why: 'because' } })}\n{"counts":{"pas`);
  assert.deepEqual(rows.unfinished, [file]);
  const text = summaryLines([{ name: 'parallel', code: 1, files: 0, counts: {}, ms: 5, ...rows }]).join('\n');
  assert.match(text, /:3 {2}x {2}because\n {2}UNFINISHED {2}server\/test\/pipeline-overlap\.test\.mjs/);
  assert.deepEqual(readRows([{ open: file }, { shut: file }].map((r) => JSON.stringify(r)).join('\n')).unfinished, []);

  const said = [];
  const busy = () => { throw Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' }); };
  await tidy('could not remove C:/x', busy, (l) => said.push(l));
  await tidy('could not remove C:/y', async () => busy(), (l) => said.push(l));
  assert.deepEqual(said, ['[test] could not remove C:/x (EBUSY); left behind\n', '[test] could not remove C:/y (EBUSY); left behind\n']);
});

test('the ways a process ends that only some systems have', () => {
  const exit = { code: null, signal: null, afterTests: false, stderr: [], running: [], reported: 0, late: [] };
  const line = (o) => summaryLines([{ name: 'parallel', code: 1, files: 0, counts: {}, ms: 5,
    fails: [{ file: path.join(ROOT, SERIAL[0]), line: 1, name: 'x', exit: { ...exit, ...o } }] }]).join('\n');
  assert.match(line({ signal: 'SIGKILL' }), /its process was ended by SIGKILL before any of its tests reported/);
  assert.match(line({ code: 4294967295 }), /code 4294967295 \(Stop-Process or \.Kill\(\)\)/);
});

test('repeating: what each run failed in is counted by test, whatever the reason said', () => {
  const summary = (...rows) => ['noise', 'Test summary', '  parallel   2 files', ...rows, 'Result: x', ''].join('\r\n');
  const failures = aggregate([
    { code: 1, out: summary('  FAILED  a.test.mjs:3  slow  took 512 ms', '  FAILED  b.test.mjs  its process ended with code 1', '          stderr, last lines:', '            EPERM') },
    { code: 1, out: `Test summary\n  FAILED  z.test.mjs:1  printed by a test\n${summary('  FAILED  a.test.mjs:3  slow  took 734 ms')}` },
    { code: 0, out: summary() },
    { code: 124, out: summary('  UNFINISHED  c.test.mjs  had started and never finished') },
    { code: 7, out: 'crashed' },
  ]);
  assert.deepEqual(failures.map((f) => [f.times, f.what]), [
    [2, 'a.test.mjs:3  slow'], [1, 'b.test.mjs  its process ended with code 1'],
    [1, 'c.test.mjs  had started and never finished'], [1, 'the run ended with code 7 and named no test'],
  ]);
  assert.match(failures[0].detail[0], /took 512 ms/, 'the first time is the one shown');
  assert.match(failures[1].detail.join('\n'), /stderr, last lines:\n\s+EPERM/);

  const own = parseRepeatArgs(['--times=5', '--strict', '--', '--test-shard=1/4', '--deadline-min=12']);
  assert.deepEqual(own, { times: 5, budgetMin: 0, strict: true, run: ['--test-shard=1/4', '--deadline-min=12'] });
  assert.deepEqual(parseRepeatArgs(['--times=2', 'a.test.mjs', '--deadline-min=12']).run, ['a.test.mjs', '--deadline-min=12'], 'a shell dropped the --');
  assert.throws(() => parseRepeatArgs(['--times=many']), /whole number/);
  assert.equal(parseRepeatArgs(['--budget-min=50', '--', 'a']).budgetMin, 50);
  assert.throws(() => parseRepeatArgs(['--budget-min=long']), /number of minutes/);
});

test('repeating: another run starts only if the longest it can last fits', () => {
  const fits = (budget, spent, longest, deadline) => anotherFits({ budget, spent, longest, deadline });
  assert.equal(fits(50, 35, 9, 15), true);
  assert.equal(fits(50, 36, 9, 15), false, 'it could hang until its deadline');
  assert.equal(fits(50, 36, 9, 0), true, 'without a deadline, the longest so far');
  assert.equal(fits(50, 42, 9, 0), false);
  assert.equal(fits(0, 1000, 9, 15), true, 'no budget');
});

test('the hunt keeps its budget, the installation included, inside the limit of the job', () => {
  const text = readFileSync(path.join(ROOT, '.github/workflows/flaky-hunt.yml'), 'utf8');
  const budget = Number(/BUDGET_MIN: '(\d+)'/.exec(text)?.[1]);
  const limits = [...text.matchAll(/timeout-minutes: (\d+)/g)].map((m) => Number(m[1]));
  assert.equal(limits.length, 2);
  for (const limit of limits) assert.ok(budget + 10 <= limit, `${budget} minutes of runs in a job of ${limit}`);
  assert.equal(text.match(/repeat\.mjs .*--budget-min=.*--deadline-min=/g)?.length, 2, 'both jobs pass it');
});

test('repeating: the page is there after every run, and says how many fitted', async () => {
  const page = path.join(tempDir('hfsmon-runner-'), 'page.md');
  const seen = `${page}.seen`;
  writeFileSync(page, 'from before\n');
  // Each run keeps the page as it found it.
  const file = sample('looks', `import { copyFileSync } from 'node:fs';
test('looks', () => { copyFileSync(${JSON.stringify(page)}, ${JSON.stringify(seen)}); throw new Error('no'); });`);
  const all = await run(['--times=2', '--', file], { script: 'repeat', GITHUB_STEP_SUMMARY: page });
  assert.equal(all.code, 0, all.out);
  assert.match(readFileSync(seen, 'utf8'), /^from before\n### Repeated 1 of 2 times: 1 failed\n[^]*\| 1 of 1 \| \S+looks/, 'the 2nd run found the 1st');
  const last = readFileSync(page, 'utf8');
  assert.match(last, /^from before\n### Repeated 2 of 2 times: 2 failed\n[^]*\| 2 of 2 \| \S+looks/);
  assert.equal(last.split('###').length, 2, 'written again, not added');

  // Its deadline is longer than the budget: only the first runs.
  const short = await run(['--times=3', '--budget-min=1', '--', file, '--deadline-min=2'], { script: 'repeat', GITHUB_STEP_SUMMARY: page });
  assert.match(short.out, /^Repeated 1 of 3 times \(another could pass the 1 minute budget\): 1 failed$/m);
  assert.match(readFileSync(page, 'utf8'), /### Repeated 1 of 3 times \(another/);
  assert.doesNotMatch(short.out, /Run 2 of 3/);
});

test('repeating for real: a test that fails the 2nd time of 3', async () => {
  const dir = tempDir('hfsmon-runner-');
  const file = sample('second', `import { appendFileSync, readFileSync } from 'node:fs';
test('fails the second time', () => {
  appendFileSync(process.env.LIVEMON_TEST_COUNTER, 'x');
  if (readFileSync(process.env.LIVEMON_TEST_COUNTER, 'utf8').length === 2) throw new Error('this time');
});`);
  const page = path.join(dir, 'page.md');
  const repeat = (counter, ...own) => run(['--times=3', ...own, '--', file], {
    script: 'repeat', LIVEMON_TEST_COUNTER: path.join(dir, counter), GITHUB_STEP_SUMMARY: page,
  });
  const calm = await repeat('calm');
  assert.equal(calm.code, 0, calm.out);
  assert.match(calm.out, /1 of 3 {2}\S+second\.test\.mjs:3 {2}fails the second time/);
  assert.match(calm.out, /^::notice title=Intermittent test::Failed in 1 of 3 runs: /m);
  assert.match(readFileSync(page, 'utf8'), /\| 1 of 3 \| \S+second\.test\.mjs:3 {2}fails the second time \|[^]*this time/);
  const strict = await repeat('strict', '--strict');
  assert.equal(strict.code, 1, strict.out);
});

test('a run keeps to the performance cores, where there are two kinds', async () => {
  const said = [];
  const count = await usePerformanceCores({ log: (l) => said.push(l) });
  assert.ok(!said.some((l) => /Could not/.test(l)), said.join('\n'));
  if (process.platform !== 'win32') assert.equal(count, 0);
  if (!count) return;
  assert.equal(availableParallelism(), count, 'the limit applies to this process');
  const part = await run([sample('few', "test('one file', () => {});")], { LIVEMON_SUITE_LOCK_HELD: '' });
  assert.match(part.out, new RegExp(`Running on the ${count} threads of the performance cores`), 'a run of some files too');
});

test('one full suite at a time: the second is told whom it waits for', { skip: !HAS_LOCK }, async () => {
  const name = lockName('order');
  const said = [];
  const events = [];
  const release = await takeSuiteLock({ name, worktree: 'first-tree', log: () => {} });
  let waiting;
  const told = new Promise((resolve) => { waiting = resolve; });
  const second = takeSuiteLock({ name, worktree: 'second-tree', log: (l) => { said.push(l); waiting(); } })
    .then((r) => { events.push('second starts'); return r; });
  await told;
  assert.match(said[0], /waiting for first-tree \(process \d+/);
  events.push('first ends');
  await release();
  await (await second)();
  assert.deepEqual(events, ['first ends', 'second starts']);
});

test('a lock whose process was killed does not block', { skip: !HAS_LOCK }, async () => {
  const name = lockName('dead');
  const lib = new URL('../../tools/test/lock.mjs', import.meta.url).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e',
    `import { takeSuiteLock } from ${JSON.stringify(lib)};
     await takeSuiteLock({ name: ${JSON.stringify(name)}, worktree: 'dead-tree' });
     console.log('held');`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => { holder.stdout.once('data', resolve); });
  const said = [];
  const next = takeSuiteLock({ name, worktree: 'next', log: (l) => { said.push(l); holder.kill('SIGKILL'); } });
  await (await next)();
  assert.match(said[0], /dead-tree/);
});

test('affected: imports, files read as text, folders listed, and the fallback', () => {
  const repo = {
    'package.json': '',
    'stop.ps1': '',
    'docs/a.md': '',
    'server/src/store.js': "import './low.js';",
    'server/src/low.js': '',
    'server/src/other.js': '// see `low.js`',
    'server/src/prompts.js': '',
    'server/prompts/fix.md': '',
    'web/src/Card.jsx': "import x from './icon';",
    'web/src/icon.js': '',
    'server/test/store.test.mjs': "import '../src/store.js';",
    'server/test/other.test.mjs': "await import('../src/other.js?case=1');",
    'server/test/prompts.test.mjs': "import '../src/prompts.js';",
    'server/test/card.test.mjs': "const t = 'it'; // it's\nread(`../../web/src/${p}`); src('Card.jsx');",
    'server/test/ps1.test.mjs': "readFileSync(path.join(ROOT, 'stop.ps1'))",
    'server/test/scan.test.mjs': 'readdirSync(SRC)',
  };
  const pick = (...changed) => {
    const r = selectAffected({ files: Object.keys(repo), changed, read: (f) => repo[f] });
    return r.full ?? r.tests.map((f) => path.basename(f, '.test.mjs')).join(' ');
  };
  assert.equal(pick(), '');
  assert.equal(pick('server/src/low.js'), 'scan store');
  assert.equal(pick('web/src/icon.js'), 'card scan');
  assert.equal(pick('stop.ps1'), 'ps1 scan');
  assert.equal(pick('server/prompts/fix.md'), 'prompts scan');
  assert.equal(pick('docs/a.md'), 'scan');
  assert.equal(pick('server/test/other.test.mjs'), 'other scan');
  assert.match(pick('package.json'), /package\.json affects every test/);
  assert.match(pick('server/src/nobody.js'), /no test is known to cover server\/src\/nobody\.js/);
});

test('the browser tests skip a port that is taken', async () => {
  const first = await freePort('some/worktree/web');
  const taken = net.createServer();
  await new Promise((resolve) => { taken.listen(first, '127.0.0.1', resolve); });
  try {
    assert.notEqual(await freePort('some/worktree/web'), first);
  } finally {
    await new Promise((resolve) => { taken.close(resolve); });
  }
});
