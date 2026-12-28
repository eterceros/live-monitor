// The runner behind `npm test` (tools/test/): batches, exit code, lock, affected.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { tempDir } from './teardown.mjs';
import { SERIAL, nodeArgs, parseArgs, splitBatches, summaryLines } from '../../tools/test/run.mjs';
import { selectAffected } from '../../tools/test/affected.mjs';
import { usePerformanceCores } from '../../tools/test/cores.mjs';
import { takeSuiteLock } from '../../tools/test/lock.mjs';
import { freePort } from '../../web/test/browser/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HAS_LOCK = ['win32', 'linux'].includes(process.platform);
const lockName = (what) => `livemon-lock-test-${process.pid}-${what}`;

function run(args) {
  const env = { ...process.env, INIT_CWD: ROOT };
  const child = spawn(process.execPath, ['tools/test/run.mjs', ...args], { cwd: ROOT, env });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
  return new Promise((resolve) => { child.on('close', (code) => resolve({ code, out })); });
}

function sample(name, body) {
  const file = path.join(tempDir('hfsmon-runner-'), `${name}.test.mjs`);
  writeFileSync(file, `import { test } from 'node:test';\n${body}\n`);
  return file;
}

test('flags go to node with their value, the rest are files', () => {
  const o = parseArgs(['--test-shard', '1/3', '--test-name-pattern=x y', 'a.test.mjs', '--test-only', '-r', './p.cjs']);
  assert.deepEqual(o.flags, ['--test-shard=1/3', '--test-name-pattern=x y', '--test-only', '-r', './p.cjs']);
  assert.deepEqual(o.files, ['a.test.mjs']);
  assert.equal(parseArgs(['--affected', '--base=origin/x']).base, 'origin/x');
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

test('the full suite keeps to the performance cores, where there are two kinds', async () => {
  const said = [];
  const count = await usePerformanceCores({ log: (l) => said.push(l) });
  assert.ok(!said.some((l) => /Could not/.test(l)), said.join('\n'));
  if (process.platform !== 'win32') assert.equal(count, 0);
  if (count) assert.equal(availableParallelism(), count, 'the limit applies to this process');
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
