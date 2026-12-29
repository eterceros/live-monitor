// No new copies of the patterns that made tests fail now and then
// (`tools/test/flaky-patterns.mjs`). What was already here is in the baseline.
import './tmp-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, newInstances, readBaseline, scan, scanSuite } from '../../tools/test/flaky-patterns.mjs';

const rulesIn = (text) => scan(text).map((f) => f.rule);

// [rule, a line that counts, a line that does not]
// flaky-ok on each: they are the examples, not code that runs.
const EXAMPLES = [
  ['own-free-port', 'const freePort = () => new Promise((resolve) => {', "import { freePort } from './free-port.mjs';"], // flaky-ok: example
  ['own-free-port', 's.listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); });', 's.close(() => resolve());'], // flaky-ok: example
  ['closed-port', "const probe = net.createServer().listen(0, '127.0.0.1');\nport = probe.address().port;\nawait new Promise((r) => { probe.close(r); });", // flaky-ok: example
    "before(() => {\n  server = app.listen(0);\n  port = server.address().port;\n});\nafter(async () => {\n  await new Promise((r) => server.close(r));\n});"],
  ['closed-port', 'const gone = await listen(() => {});\nconst dead = gone.address().port;\nawait closeServer(gone);\nawait ask(dead);', // flaky-ok: example
    'const srv = await listen(() => {});\nconst port = srv.address().port;\nawait ask(port);\nawait closeServer(srv);'],
  ['kill-by-pid', "process.kill(pid, 'SIGTERM');", 'process.kill(process.pid);'], // flaky-ok: example
  ['kill-by-pid', "execFileSync('taskkill', ['/PID', pid]);", "assert.match(script, /taskkill/);"], // flaky-ok: example
  ['pid-liveness', 'try { process.kill(pid, 0); } catch { gone = true; }', 'function alive(pid) {'], // flaky-ok: example
  ['pid-liveness', 'assert.ok(!alive(board.pid));', 'assert.ok(!pipeline.isRunning(key));'], // flaky-ok: example
  ['fixed-sleep', 'await delay(1_500);', 'await delay(20);'], // flaky-ok: example
  ['fixed-sleep', 'await new Promise((r) => { setTimeout(r, 300); });', 'while (!done) await new Promise((r) => { setTimeout(r, 300); });'], // flaky-ok: example
  ['elapsed-bound', 'assert.ok(Date.now() - t0 < 2000);', 'assert.ok(items.length < 2000);'], // flaky-ok: example
  ['elapsed-bound', 'assert.ok(closeMs <= 150, `took ${closeMs}`);', 'assert.ok(elapsed >= 150);'], // flaky-ok: example
  ['elapsed-variable', 'assert.ok(window < 220, `the triage took ${Math.round(window)} ms`);', 'assert.ok(limit <= 220, `it gives ${limit} ms`);'], // flaky-ok: example
  ['elapsed-variable', 'const total = performance.now() - t0;\nassert.ok(total < LIMIT_MS);', 'const total = sizes.length;\nassert.ok(total < LIMIT);'], // flaky-ok: example
  ['page-sleep', 'await page.waitForTimeout(350);', 'while (!(await open())) await page.waitForTimeout(350);'], // flaky-ok: example
];

test('each rule finds its pattern and lets the good form pass', () => {
  assert.deepEqual([...new Set(EXAMPLES.map(([rule]) => rule))], Object.keys(RULES));
  for (const [rule, bad, good] of EXAMPLES) {
    assert.deepEqual(rulesIn(bad), [rule], bad);
    assert.deepEqual(rulesIn(good), [], good);
  }
  assert.deepEqual(rulesIn('for (;;) {\n  await delay(200);\n}'), [], 'the pause of a loop that looks at a condition');
});

test('a reason on the line or in the comment above lets it be; a bare mark does not', () => {
  const line = 'await delay(500);'; // flaky-ok: example
  assert.deepEqual(rulesIn(`${line} // flaky-ok: the timer itself is under test`), []);
  assert.deepEqual(rulesIn(`// flaky-ok: the timer itself is under test\n${line}`), []);
  assert.deepEqual(rulesIn(`${line} // flaky-ok:`), ['fixed-sleep']);
  assert.deepEqual(rulesIn(`// ${line}`), [], 'a comment');
});

test('more than the baseline is an error that names the lines; fewer is not', () => {
  const suite = { 'server/test/x.test.mjs': [{ rule: 'fixed-sleep', line: 4 }, { rule: 'fixed-sleep', line: 9 }] };
  assert.deepEqual(newInstances(suite, { 'server/test/x.test.mjs': { 'fixed-sleep': 2 } }), []);
  assert.deepEqual(newInstances(suite, { 'server/test/x.test.mjs': { 'fixed-sleep': 5 }, 'server/test/gone.test.mjs': { 'kill-by-pid': 1 } }), []);
  const [message] = newInstances(suite, {});
  assert.match(message, /^server\/test\/x\.test\.mjs: fixed-sleep, 2 now and 0 in the baseline \(lines 4, 9\): wait for the condition/);
});

test('the browser tests are looked at too', () => {
  assert.ok(Object.keys(scanSuite()).some((f) => f.startsWith('web/test/')));
});

test('no test file has more of them than before', () => {
  const added = newInstances(scanSuite(), readBaseline());
  assert.deepEqual(added, [], `${added.join('\n')}\nIf one is right as it is, say why on its line: "flaky-ok: <reason>".`);
});
