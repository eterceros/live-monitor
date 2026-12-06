import './isolate.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DATA_DIR } from './isolate.mjs';
import { removeTreeReported } from './teardown.mjs';
import { readTasksFileMerged } from '../src/splitfmt.js';
import { coldPath, coldChatDir, DETAIL_FIELDS, finishedAt } from '../src/coldstore.js';
import { durableHooks } from '../src/durable.js';

process.env.HFSMON_PERSIST_DELAY_MS ??= '60000';
process.env.HFSMON_SWEEP_INTERVAL_MS ??= '0';

const { store } = await import('../src/store.js');
const pc = await import('../src/projectchats.js');

/**
 * Cold activity (`coldstore.js`): the detail of a project chat's activity that
 * finished more than a day ago moves to a cold file, the hot item keeps
 * `cold: true` and its light fields, and the route reads it back.
 */

const KEY = 'hfs@local';
const HOT = path.join(DATA_DIR, 'projectchats.json');
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const hotOnDisk = () => readTasksFileMerged(HOT, { key: (raw) => raw.holders }).holders[KEY];

let seq = 0;
const uid = (p) => `${p}${(seq += 1)}`;

/** A finished turn: an agent with a call and narrative, and a Bash with its console. */
function turn({ endedAt = NOW - 2 * DAY, agentStatus = 'done', childStatus = 'done' } = {}) {
  const agentId = uid('toolu_agent');
  const childAgentId = uid('toolu_inner');
  const bashId = uid('toolu_bash');
  return {
    role: 'activity',
    id: uid('m'),
    ts: iso(endedAt - 60_000),
    dropped: 0,
    items: [
      {
        id: agentId, kind: 'agent', name: 'Agent', summary: 'look around', status: agentStatus,
        startedAt: iso(endedAt - 60_000), endedAt: agentStatus === 'running' ? undefined : iso(endedAt),
        subagentType: 'Explore', output: 'the agent report', text: 'narrative',
        children: [
          { id: uid('toolu_read'), kind: 'tool', name: 'Read', summary: 'a.js', status: childStatus, startedAt: iso(endedAt - 50_000), endedAt: iso(endedAt - 40_000), output: 'x'.repeat(500) },
          { id: childAgentId, kind: 'agent', name: 'Agent', summary: 'nested', status: 'done', startedAt: iso(endedAt - 30_000), endedAt: iso(endedAt - 20_000), output: 'inner report', text: '', children: [] },
        ],
      },
      { id: bashId, kind: 'bash', name: 'Bash', summary: 'npm test', status: 'done', startedAt: iso(endedAt - 10_000), endedAt: iso(endedAt - 5_000), command: 'npm test', output: 'ok 1\nok 2' },
    ],
    childAgentId,
  };
}

function pushTurn(holder, chat, opts) {
  const m = turn(opts);
  const { childAgentId } = m;
  delete m.childAgentId;
  store.pushChat(holder, chat, m);
  return { m, childAgentId, original: JSON.parse(JSON.stringify(m)) };
}

const fileOf = (chat, m) => coldPath(DATA_DIR, KEY, chat.id, m.id);

/** Every line written to console.error while `fn` runs. */
async function errorsDuring(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return lines;
}

beforeEach(() => pc._resetProjectChatsForTests());
after(() => { pc.flushProjectChats(); store.flush(); });

/* -------------------------------------------------------------- unit */

test('finishedAt: the latest end of the subtree; null while anything in it runs', () => {
  const m = turn();
  assert.equal(finishedAt(m.items[0], m), NOW - 2 * DAY);
  assert.equal(finishedAt({ ...m.items[0], children: [{ status: 'running' }] }, m), null);
  assert.equal(finishedAt({ id: 'x', status: 'stopping' }, m), null);
  assert.equal(finishedAt({ id: 'x', status: 'done' }, m), Date.parse(m.ts), 'no endedAt: the turn stamp stands in');
});

test('cooling moves the detail to the cold file and marks the hot item cold', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m, original } = pushTurn(h, chat);
  pc.flushProjectChats();

  const r = await pc.coolProjectChats({ now: NOW });
  assert.ok(r.cooled >= 2);
  for (const [i, item] of m.items.entries()) {
    assert.equal(item.cold, true);
    for (const f of DETAIL_FIELDS) assert.equal(item[f], undefined, `${f} stripped`);
    for (const f of ['id', 'kind', 'name', 'summary', 'status', 'startedAt', 'endedAt']) assert.equal(item[f], original.items[i][f], `${f} kept`);
  }
  assert.equal(m.items[0].subagentType, 'Explore', 'light fields stay');

  const doc = JSON.parse(readFileSync(fileOf(chat, m), 'utf8'));
  assert.equal(doc.v, 1);
  assert.equal(doc.key, KEY);
  assert.equal(doc.chatId, chat.id);
  assert.equal(doc.messageId, m.id);
  const pick = (it) => Object.fromEntries(DETAIL_FIELDS.filter((f) => it[f] !== undefined).map((f) => [f, it[f]]));
  assert.deepEqual(doc.items[original.items[0].id].detail, pick(original.items[0]));
  assert.deepEqual(doc.items[original.items[1].id].detail, pick(original.items[1]));

  pc.flushProjectChats();
  const disk = hotOnDisk().chats[0].messages.find((x) => x.id === m.id);
  assert.equal(disk.items[0].cold, true);
  assert.equal(disk.items[0].children, undefined, 'the hot file no longer carries it');

  assert.deepEqual(pc.coldDetailOf(h, chat.id, original.items[1].id), { status: 200, body: { detail: { command: 'npm test', output: 'ok 1\nok 2' } } });
  const again = await pc.coolProjectChats({ now: NOW });
  assert.equal(again.cooled, 0, 'a second run finds nothing to move');
});

test('nothing cools under 24 h, while anything in it runs, or in the live turn', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const fresh = pushTurn(h, chat, { endedAt: NOW - DAY + 60_000 });
  const running = pushTurn(h, chat, { agentStatus: 'running' });
  const childRunning = pushTurn(h, chat, { childStatus: 'running' });
  const live = pushTurn(h, chat);
  chat.activity = live.m;
  try {
    await pc.coolProjectChats({ now: NOW });
    assert.ok(!fresh.m.items.some((i) => i.cold), 'under a day stays hot');
    assert.ok(!running.m.items[0].cold, 'a running agent stays hot');
    assert.equal(running.m.items[1].cold, true, 'its finished sibling cools');
    assert.ok(!childRunning.m.items[0].cold, 'a running child keeps its agent hot');
    assert.ok(!live.m.items.some((i) => i.cold), 'the live turn is never cooled');
    assert.equal(fresh.m.items[0].output, 'the agent report');
  } finally {
    chat.activity = null;
  }
});

test('crash safety: the cold file is on disk before the hot item is stripped; a failed write strips nothing', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  // A write that fails at the rename: nothing is stripped, nothing cold is left.
  const failing = pushTurn(h, chat);
  pc.flushProjectChats();
  const realRename = durableHooks.ops.renameSync;
  durableHooks.ops.renameSync = (from, to) => {
    if (String(to).includes('projectchats-cold')) throw Object.assign(new Error('disk said no'), { code: 'EIO' });
    return realRename(from, to);
  };
  try {
    await errorsDuring(() => pc.coolProjectChats({ now: NOW }));
  } finally {
    durableHooks.ops.renameSync = realRename;
  }
  assert.ok(!failing.m.items.some((i) => i.cold), 'stays hot when the cold write failed');
  assert.equal(failing.m.items[0].output, 'the agent report');
  assert.equal(existsSync(fileOf(chat, failing.m)), false);

  // The order of operations, recorded: the cold rename comes before any strip.
  const order = [];
  durableHooks.ops.renameSync = (from, to) => {
    if (String(to).includes('projectchats-cold')) order.push(['rename', failing.m.items[0].output !== undefined]);
    return realRename(from, to);
  };
  try {
    await pc.coolProjectChats({ now: NOW });
  } finally {
    durableHooks.ops.renameSync = realRename;
  }
  assert.ok(order.length && order.every(([, stillHot]) => stillHot), 'every cold file landed while the hot item still had its detail');
  // A "crash" now (before the debounced hot write): the hot file on disk still has the detail, the cold file too.
  const disk = hotOnDisk().chats[0].messages.find((x) => x.id === failing.m.id);
  assert.equal(disk.items[0].output, 'the agent report');
  assert.equal(JSON.parse(readFileSync(fileOf(chat, failing.m), 'utf8')).items[failing.original.items[0].id].detail.output, 'the agent report');
  // Restarting from that disk re-cools the same items, overwriting the entries.
  pc._resetProjectChatsForTests();
  const back = pc.getHolder('hfs', 'local');
  const m2 = back.chats[0].messages.find((x) => x.id === failing.m.id);
  assert.ok(!m2.items[0].cold);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(m2.items[0].cold, true);
  assert.equal(pc.coldDetailOf(back, back.chats[0].id, m2.items[0].id).body.detail.output, 'the agent report');
});

test('coldDetailOf: 404 for an unknown chat, item, or a missing / damaged cold file; the item stays cold', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(pc.coldDetailOf(h, 'no-such-chat', m.items[0].id).status, 404);
  assert.equal(pc.coldDetailOf(h, chat.id, 'no-such-item').status, 404);

  const f = fileOf(chat, m);
  writeFileSync(f, '{"v":1,"items":');   // damaged
  const lines = await errorsDuring(() => {
    const r = pc.coldDetailOf(h, chat.id, m.items[0].id);
    assert.equal(r.status, 404);
    assert.match(r.body.error, /cold store/);
  });
  assert.ok(lines.length >= 1, 'the damage is logged');
  unlinkSync(f);
  assert.equal(pc.coldDetailOf(h, chat.id, m.items[1].id).status, 404, 'missing file');
  assert.equal(m.items[0].cold, true);
  assert.throws(() => pc.warmColdItem(h, chat, m.items[0].id), /could not be read back/);
  assert.equal(m.items[0].cold, true, 'a failed warm leaves it cold');
  assert.equal(m.items[0].children, undefined);
});

test('backfill path: warming a cold agent (or one nested in it) restores its detail and saves it', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m, original, childAgentId } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  pc.flushProjectChats();

  const updates = [];
  const on = (...a) => updates.push(a);
  store.on('chat-update', on);
  try {
    assert.equal(pc.warmColdItem(h, chat, childAgentId), true, 'found inside the cold agent');
  } finally {
    store.off('chat-update', on);
  }
  const agent = m.items[0];
  assert.equal(agent.cold, undefined);
  assert.deepEqual(agent.children, original.items[0].children);
  assert.equal(agent.output, 'the agent report');
  assert.equal(updates.length, 1, 'the panels hear the restored item');
  assert.equal(pc.warmColdItem(h, chat, agent.id), false, 'already hot: nothing to do');
  assert.equal(m.items[1].cold, true, 'its sibling stays cold');

  pc.flushProjectChats();
  const disk = hotOnDisk().chats[0].messages.find((x) => x.id === m.id);
  assert.equal(disk.items[0].cold, undefined);
  assert.equal(disk.items[0].children.length, 2);
  assert.deepEqual(await pc.sweepProjectChats(), [], 'the warm went through persistHolder');

  // Re-cooled later, the entry is rewritten with what the item holds then.
  agent.children.push({ id: 'toolu_late', kind: 'tool', name: 'Read', summary: 'late', status: 'done', startedAt: iso(NOW - 3 * DAY), endedAt: iso(NOW - 3 * DAY) });
  pc.persistHolder(h);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(agent.cold, true);
  assert.equal(pc.coldDetailOf(h, chat.id, agent.id).body.detail.children.length, 3);
});

test('cooling never trips the «cambió sin persistHolder» sweep', async () => {
  const h = pc.getHolder('hfs', 'local');
  pushTurn(h, h.chats[0]);
  pc.flushProjectChats();
  assert.deepEqual(await pc.sweepProjectChats(), [], 'clean baseline');
  const lines = await errorsDuring(async () => {
    const r = await pc.coolProjectChats({ now: NOW });
    assert.ok(r.cooled > 0);
    assert.deepEqual(await pc.sweepProjectChats(), []);
  });
  assert.ok(!lines.some((l) => /sin persistHolder/.test(l)), lines.join('\n'));
});

test('clear and delete: the cold folder goes only after the hot file stopped listing it', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  pc.flushProjectChats();
  const dir = coldChatDir(DATA_DIR, KEY, chat.id);
  assert.ok(existsSync(fileOf(chat, m)));

  store.resetChat(h, chat);
  pc.forgetColdChat(h, chat.id);
  assert.ok(existsSync(dir), 'not before the hot write');
  pc.flushProjectChats();
  assert.equal(existsSync(dir), false, 'removed once the emptied chat is on disk');

  // Async write path: same rule.
  const second = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  assert.ok(existsSync(fileOf(chat, second.m)));
  store.resetChat(h, chat);
  pc.forgetColdChat(h, chat.id);
  await pc._flushProjectChatsAsyncForTests();
  assert.equal(existsSync(dir), false);
});

test('prune: a message the history dropped loses its cold file, only once the hot file says so', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  const f = fileOf(chat, m);
  chat.messages.splice(chat.messages.indexOf(m), 1);
  pc.persistHolder(h);
  await pc.coolProjectChats({ now: NOW });
  assert.ok(existsSync(f), 'kept while the hot file on disk may still list it');
  pc.flushProjectChats();
  const r = await pc.coolProjectChats({ now: NOW });
  assert.ok(r.pruned >= 1);
  assert.equal(existsSync(f), false);
});

/* --------------------------------------------------- the real board */

let dir;
let port;
let child;
const boardLog = [];
const url = (p) => `http://127.0.0.1:${port}${p}`;
const H = '/api/projects/hfs/project-chats/local';

async function call(method, p, body) {
  const res = await fetch(url(p), {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port: p } = srv.address(); srv.close(() => resolve(p)); });
});

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OLD = Date.now() - 3 * DAY;
let seeded;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'hfsmon-cold-'));
  const dataDir = path.join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const repo = path.join(dir, 'hfs');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([{
    id: 'hfs', name: 'hfs', repoPath: repo, worktreeRoot: `${repo}-wt`, repo: null, assignee: 'nobody', reviewer: 'nobody', overrides: {},
  }]));
  const strip = (m) => { const c = { ...m }; delete c.childAgentId; return c; };
  const main = turn({ endedAt: OLD });
  const side = turn({ endedAt: OLD });
  const gone = turn({ endedAt: OLD });
  seeded = { main: strip(main), side: strip(side), gone: strip(gone), childAgentId: main.childAgentId };
  const chat = (id, title, messages, extra = {}) => ({ id, title, sessionId: null, messages, ...extra });
  writeFileSync(path.join(dataDir, 'projectchats.json'), JSON.stringify({
    version: 1,
    holders: {
      [KEY]: {
        kind: 'project', project: 'hfs', machine: 'local', log: [],
        chats: [
          chat('main', 'Main', [seeded.main]),
          chat('side', 'Side', [seeded.side]),
          chat('gone', 'Gone', [seeded.gone]),
        ],
      },
    },
  }));
  port = await freePort();
  const configFile = path.join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'nobody', reviewer: 'nobody' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath: repo, worktreeRoot: `${repo}-wt` },
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: { chatModel: 'sonnet', available: ['sonnet'] },
  }));
  child = spawn(process.execPath, [path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1',
      HFSMON_PERSIST_DELAY_MS: '50', HFSMON_SWEEP_INTERVAL_MS: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => boardLog.push(String(b)));
  child.stderr.on('data', (b) => boardLog.push(String(b)));
  child.once('exit', (code) => boardLog.push(`[exit ${code}]`));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await call('GET', '/api/tasks')).status === 200) break; } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`the board did not start:\n${boardLog.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  await removeTreeReported('project-chat-cold', dir);
});

async function messagesOf(chatId) {
  return (await call('GET', `${H}/chat?chatId=${chatId}`)).body.chat;
}

async function until(fn, what) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${boardLog.join('')}`);
    await new Promise((r) => { setTimeout(r, 100); });
  }
}

test('board: no «cambió sin persistHolder» from boot or cooling', async () => {
  await until(async () => (await messagesOf('main'))?.[0]?.items?.[1]?.cold === true, 'boot cooling');
  await new Promise((r) => { setTimeout(r, 500); });   // several sweeps
  const text = boardLog.join('');
  assert.ok(!/sin persistHolder/.test(text), text);
});

test('board: boot cools old activity; the detail route answers 200 and 404', async () => {
  await until(async () => (await messagesOf('main'))?.[0]?.items?.[0]?.cold === true, 'boot cooling');
  const [m] = await messagesOf('main');
  assert.equal(m.items[0].children, undefined);
  assert.equal(m.items[0].output, undefined);

  const ok = await call('GET', `${H}/chats/main/activity/${m.items[0].id}/detail`);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.detail.children, seeded.main.items[0].children);
  assert.equal(ok.body.detail.output, 'the agent report');
  assert.equal(ok.body.detail.text, 'narrative');
  const bash = await call('GET', `${H}/chats/main/activity/${m.items[1].id}/detail`);
  assert.deepEqual(bash.body, { detail: { command: 'npm test', output: 'ok 1\nok 2' } });

  for (const p of [`${H}/chats/nope/activity/${m.items[0].id}/detail`, `${H}/chats/main/activity/nope/detail`]) {
    const r = await call('GET', p);
    assert.equal(r.status, 404, p);
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal((await call('GET', `/api/projects/hfs/project-chats/nowhere/chats/main/activity/${m.items[0].id}/detail`)).status, 404);
});

test('board: backfill on a cold agent warms it before reading the transcript', async () => {
  await until(async () => (await messagesOf('main'))?.[0]?.items?.[0]?.cold === true, 'boot cooling');
  const r = await call('POST', `${H}/chats/main/agents/${seeded.childAgentId}/backfill`, {});
  assert.equal(r.status, 400, 'no transcript in this test, so the backfill itself fails');
  const [m] = await messagesOf('main');
  assert.equal(m.items[0].cold, undefined, 'but the agent that holds it came back hot');
  assert.equal(m.items[0].children.length, 2);
});

test('board: clear and delete take the chat\'s cold folder away', async () => {
  const dataDir = path.join(dir, 'data');
  const sideDir = coldChatDir(dataDir, KEY, 'side');
  const goneDir = coldChatDir(dataDir, KEY, 'gone');
  await until(async () => existsSync(sideDir) && existsSync(goneDir), 'cold folders');

  const cleared = await call('POST', `${H}/chats/side/clear`, {});
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  await until(async () => !existsSync(sideDir), 'clear to drop the cold folder');

  assert.equal((await call('POST', `${H}/chats/gone/close`, {})).status, 200);
  assert.equal((await call('POST', `${H}/chats/gone/delete`, {})).status, 200);
  await until(async () => !existsSync(goneDir), 'delete to drop the cold folder');
});

