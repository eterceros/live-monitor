// A reader over HTTP in the middle of a burst must not make a socket miss a change.
import './isolate.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { freePort } from './free-port.mjs';
import { removeTreeReported, tempDir } from './teardown.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (what, ok) => {
  for (const end = Date.now() + 60_000; !ok(); await sleep(10)) assert.ok(Date.now() < end, `never happened: ${what}`);
};
let dir; let child;
const rename = async (issue, title) => {
  const r = await fetch(`${base}/api/projects/hfs/tasks/${issue}/chats/c2/rename`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
  assert.equal(r.status, 200, await r.text());
};
const titleOf = (t) => t?.chats?.find((c) => c.id === 'c2')?.title;
/** Once it is open the board already counts it: every later change reaches it. */
async function client(q) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${q}`); const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  return { ws, msgs, titles: (n) => msgs.filter((m) => m.type === 'task' && m.task.issue === n).map((m) => titleOf(m.task)) };
}
/** What each socket was told up to `title`, which must arrive: a later title marks the end of it. */
async function toldUntil(socks, issue, title) {
  await until(`${title} is always delivered`, () => socks.every((s) => s.titles(issue).at(-1) === title));
  await rename(issue, 'end');
  await until('the end mark', () => socks.every((s) => s.titles(issue).at(-1) === 'end'));
  return socks.map((s) => s.titles(issue).slice(0, -1));
}
/** Leaves `title` announced and its 1 s window over, so the next change goes out at once. */
async function rest(issue, title) {
  const s = await client('/ws?snap=0');
  await rename(issue, title);
  await until(`${title} goes out`, () => s.titles(issue).at(-1) === title);
  s.ws.close();
  // flaky-ok: the window itself, which the board does not show; if it is still open, A→B→A plays another round
  await sleep(1300);
}
before(async () => {
  dir = tempDir('hfsmon-compat-'); const data = path.join(dir, 'data'); const repo = path.join(dir, 'hfs'); mkdirSync(data); mkdirSync(repo);
  const chats = () => ['main', 'c2'].map((id) => ({ id, title: 'A', createdAt: '2026-09-24T00:00:00.000Z', messages: [] }));
  const t = (issue, state) => ({ issue, title: `t${issue}`, labels: [], url: 'https://example.invalid/', state, log: [], chats: chats() });
  writeFileSync(path.join(data, 'tasks.json'), JSON.stringify({ 20: t(20, 'assigned'), 21: { ...t(21, 'done'), doneAt: '2026-09-24T01:00:00.000Z' } }));
  writeFileSync(path.join(data, 'projects.json'), JSON.stringify([{ id: 'hfs', name: 'hfs', repoPath: repo, worktreeRoot: `${repo}-wt`, repo: null, assignee: 'nobody', reviewer: 'nobody', overrides: {} }]));
  const cfg = path.join(dir, 'config.json');
  writeFileSync(cfg, JSON.stringify({ port, access: { token: '' }, runners: [], github: { repo: 'nobody/nothing-at-all', assignee: 'nobody', reviewer: 'nobody' }, poll: { intervalSeconds: 36000 }, project: { repoPath: repo, worktreeRoot: `${repo}-wt` }, limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 }, claude: { chatModel: 'sonnet', available: ['sonnet'] } }));
  child = spawn(process.execPath, ['server/src/index.js'], { cwd: ROOT, env: { ...process.env, HFSMON_CONFIG: cfg, HFSMON_DATA_DIR: data, HFSMON_NO_AUTOSTART: '1' }, stdio: 'ignore' });
  for (let i = 0; ; i += 1) { try { if ((await fetch(`${base}/api/projects`)).ok) break; } catch { /* booting */ } if (i > 200) throw new Error('no start'); await sleep(100); }
});
after(async () => { if (child?.exitCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); } await removeTreeReported('compat-two-clients', dir); });

const READS = { nothing: null, list: '/api/tasks', project: '/api/projects/hfs/tasks', one: (n) => `/api/projects/hfs/tasks/${n}` };
for (const issue of [20, 21]) for (const [name, r] of Object.entries(READS)) for (const readAt of ['B', 'A']) {
  test(`#${issue} A→B→A inside a second, reader: ${name} at ${readAt}`, async (t) => {
    // The board may touch a task on its own at any time (a poll whose `gh` failed
    // writes to its log). That opens the 1 s window, and B is then rightly merged
    // into A. Such a round still has to end on A, but it is not the one under
    // test: play it again until B goes out at once.
    for (let round = 1; ; round += 1) {
      await rest(issue, 'A');
      const socks = [await client('/ws?snap=0'), await client('/ws')]; t.after(() => socks.forEach((s) => s.ws.close()));
      const read = async () => { if (!r) return null; const b = await (await fetch(base + (typeof r === 'function' ? r(issue) : r))).json(); return titleOf(b.task ?? b.tasks.find((x) => x.issue === issue)); };
      await rename(issue, 'B'); if (readAt === 'B' && r) assert.equal(await read(), 'B');
      await rename(issue, 'A'); if (readAt === 'A' && r) assert.equal(await read(), 'A');
      const seen = await toldUntil(socks, issue, 'A');
      for (const s of socks) { const q = s.msgs.filter((m) => m.type === 'task').map((m) => m.seq); assert.deepEqual(q, [...q].sort((a, b) => a - b)); }
      if (seen.every((titles) => titles.join() === 'B,A')) break;
      assert.ok(round < 5, `B never went out at once: ${JSON.stringify(seen)}`);
      socks.forEach((s) => s.ws.close());
    }
  });
}
test('the leading edge already sent A; B is seen only by the reader; back to A', async (t) => {
  await rest(20, 'x'); const s = await client('/ws?snap=0'); t.after(() => s.ws.close());
  await rename(20, 'A'); await rename(20, 'B');
  const other = await client('/ws?snap=0'); t.after(() => other.ws.close());
  const b = await (await fetch(`${base}/api/tasks`)).json(); assert.equal(titleOf(b.tasks.find((x) => x.issue === 20)), 'B');
  await rename(20, 'A');
  await until('the reader held B and must be told', () => other.titles(20).at(-1) === 'A');
  for (const titles of await toldUntil([s, other], 20, 'A')) assert.equal(titles.at(-1), 'A');
});
test('a long burst ends on the last value for both sockets', async (t) => {
  const a = await client('/ws?snap=0'); const b = await client('/ws'); t.after(() => { a.ws.close(); b.ws.close(); });
  for (let i = 0; i < 60; i += 1) { await rename(20, `v${i}`); if (i % 3 === 0) await fetch(`${base}/api/tasks`).then((r) => r.text()); await sleep(40); }
  for (const titles of await toldUntil([a, b], 20, 'v59')) assert.equal(titles.at(-1), 'v59');
});
