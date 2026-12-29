import './isolate.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { removeTreeReported, tempDir } from './teardown.mjs';
import { chatPage, detailOf, lightItem, lightUpdate, speaks, stillAsks, CHAT_PAGE } from '../src/chatwire.js';
import { collectPaths } from '../../web/src/viewer/chatPaths.js';
import { lastSpokenReply, splitVoice } from '../../web/src/voice.js';
import { blockedReason } from '../../web/src/projectMachines.js';
import * as web from '../../web/src/decide.js';

/**
 * What of a chat travels (`chatwire.js`): the newest page, light, and the rest
 * on demand. Then the routes, against a board of its own.
 */

const LONG = 'x'.repeat(500);
const END = '2026-12-28T10:00:00.000Z';
const tool = (id, over = {}) => ({ id, kind: 'tool', name: 'Read', summary: `/repo/${id}.js`, status: 'done', endedAt: END, output: LONG, ...over });
const agent = (id, children, over = {}) => ({ id, kind: 'agent', name: 'Agent', summary: 'look', status: 'done', endedAt: END, output: 'report', text: 'said', children, ...over });
const act = (id, ...items) => ({ id, role: 'activity', ts: END, items });
const text = (id, role = 'user', over = {}) => ({ id, role, text: id, ts: END, ...over });
const ids = (list) => list.map((m) => m.id);
const chatOf = (messages, over = {}) => ({ id: 'c', messages, ...over });

test('a finished item leaves its detail behind; a short one, one running and a cooled one do not', () => {
  const light = lightItem(agent('a', [tool('t1'), tool('t2', { status: 'error' })]));
  assert.deepEqual(light, {
    id: 'a', kind: 'agent', name: 'Agent', summary: 'look', status: 'done', endedAt: END,
    cold: true, lazy: true, coldCounts: { tools: 2, agents: 0, failed: 1, lastEndedAt: END }, coldPaths: ['/repo/t1.js', '/repo/t2.js'],
  });
  const short = tool('s', { output: 'ok' });
  const running = tool('r', { status: 'running' });
  const cooled = { id: 'k', status: 'done', cold: true };
  for (const i of [short, running, cooled]) assert.equal(lightItem(i), i);
});

test('an agent still running keeps its own detail, and only its finished calls travel light', () => {
  const boss = agent('a', [tool('t1'), tool('t2', { status: 'running' })], { status: 'running' });
  const stored = structuredClone(boss);
  const light = lightItem(boss);
  assert.deepEqual([light.cold, light.output, light.text], [undefined, 'report', 'said']);
  assert.deepEqual(light.children.map((c) => [c.lazy, c.output]), [[true, undefined], [undefined, LONG]]);
  assert.deepEqual(boss, stored, 'what is stored is not touched');
});

test('an update carries the item that changed whole, and its children light', () => {
  const boss = agent('a', Array.from({ length: 100 }, (_, n) => tool(`t${n}`, { output: 'y'.repeat(8000) })), { output: LONG });
  const { item } = lightUpdate({ messageId: 'm', patch: null, item: boss, parentId: null });
  assert.equal(item.output, LONG);
  assert.ok(JSON.stringify(item).length < 30_000, String(JSON.stringify(item).length));
  assert.equal(lightUpdate({ item: null, patch: { items: [boss] } }).patch.items[0].cold, true);
  assert.deepEqual(lightUpdate({ item: null, patch: { removed: true } }), { item: null, patch: { removed: true } });
  assert.equal(detailOf(boss).children[0].lazy, true);
});

test('pages: the newest, then the ones before, until none is left', () => {
  const all = Array.from({ length: 250 }, (_, n) => text(`m${n}`, 'assistant'));
  const chat = chatOf(all);
  const last = chatPage(chat);
  assert.deepEqual([last.chat.length, last.chat[0].id, last.earlier], [CHAT_PAGE, 'm150', { count: 150, pinned: [], paths: [] }]);
  const mid = chatPage(chat, { before: 'm150' });
  const first = chatPage(chat, { before: mid.chat[0].id });
  assert.deepEqual([mid.earlier.count, first.earlier.count], [50, 0]);
  assert.deepEqual(ids([...first.chat, ...mid.chat, ...last.chat]), ids(all));
  assert.deepEqual(chatPage(chat, { before: 'gone' }), { chat: [], earlier: { count: 0, pinned: [], paths: [] } });
  assert.equal(chatPage(chat, { from: 'm20' }).chat.length, 230);
  assert.equal(chatPage(chat, { from: 'm240' }).chat.length, CHAT_PAGE);
  assert.equal(chatPage(chat, { from: 'gone' }).chat.length, CHAT_PAGE);
  assert.equal(chatPage(chat, { limit: '0' }).chat.length, 1);
  assert.equal(chatPage(chat, { limit: 'x' }).chat.length, CHAT_PAGE);
});

test('older messages the panel needs come pinned, with their place', () => {
  const chat = chatOf([
    text('q', 'question'), text('plan', 'plan', { record: { id: 'p1' } }), text('taskplan', 'plan', { scope: 'task', record: { id: 'p1' } }),
    act('bg', agent('a', [tool('t', { status: 'running' })])), act('over', tool('o')),
    text('r1', 'assistant'), text('r2', 'assistant'), text('why', 'board', { block: { machine: 'm' } }),
    ...Array.from({ length: CHAT_PAGE }, (_, n) => text(`u${n}`)),
  ], { pending: { messageId: 'q' }, plan: { id: 'p1' }, blocked: { machine: 'm' } });
  const { earlier } = chatPage(chat);
  assert.deepEqual(earlier.pinned.map((p) => [p.at, p.message.id]), [[0, 'q'], [1, 'plan'], [3, 'bg'], [6, 'r2'], [7, 'why']]);
  assert.deepEqual(chatPage(chat, { before: 'u0' }).earlier.pinned, []);
});

test('what the panel looks up from the end is found on a page as in the whole chat', () => {
  const messages = [
    text('spoken', 'assistant', { text: '<voz>Done.</voz> More' }),
    text('mine', 'board', { block: { machine: 'm' }, text: 'Not set up.\n\nAuthorise it.' }),
    text('other', 'board', { block: { machine: 'n' } }),
    ...Array.from({ length: CHAT_PAGE - 2 }, (_, n) => text(`u${n}`)),
    text('silent', 'assistant'), text('other2', 'board', { block: { machine: 'n' } }),
  ];
  const chat = chatOf(messages, { blocked: { machine: 'm', code: 'x' } });
  const page = chatPage(chat);
  const shown = [...page.earlier.pinned.map((p) => p.message), ...page.chat];
  assert.deepEqual(ids(shown.slice(0, 2)), ['spoken', 'mine']);
  assert.deepEqual(lastSpokenReply(shown, splitVoice), lastSpokenReply(messages, splitVoice));
  assert.equal(blockedReason(chat.blocked, shown), 'Not set up.');
  for (const said of ['', 'x', '<voz></voz>', '<voz> \n </voz>', '<voz>a</voz>', '<VOZ>\na', '<voz>', '<voz></voz>b', '<voz></voz><voz>c</voz>', '<voz> </voz> <voz>d']) {
    assert.equal(speaks(said), splitVoice(said).spoken.length > 0, said);
  }
});

test('a review still to decide comes pinned, by the rule its bubble follows', () => {
  const cr = (reviewId, over = {}) => ({ reviewId, status: 'pending', ...over });
  const task = {
    activeChangeRequest: 6,
    changeRequests: [cr(1), cr(2, { decidedAt: END }), cr(3, { quiet: true }), cr(4, { answeredAt: END }), cr(5, { status: 'resolved' }), cr(6)],
  };
  const request = (n) => text(`r${n}`, 'board', { board: { kind: 'prRequest', reviewId: n } });
  const chat = chatOf([...[1, 2, 3, 4, 5, 6, 7].map(request), ...Array.from({ length: CHAT_PAGE }, (_, n) => text(`u${n}`))]);
  assert.deepEqual(chatPage(chat, { owner: task }).earlier.pinned.map((p) => p.message.id), ['r1', 'r7']);
  for (let n = 1; n <= 7; n += 1) assert.equal(stillAsks(task, n), web.stillAsks(task, n), String(n));
});

test('the file links find what earlier messages and folded agents touched', () => {
  const chat = chatOf([
    act('m1', tool('w', { summary: '/old/plan.md' }), tool('x', { summary: '/tmp/only.md' })),
    act('m2', agent('a', [tool('n', { summary: '/new/plan.md' })])),
  ]);
  const { chat: shown, earlier } = chatPage(chat, { limit: 1 });
  const paths = collectPaths(shown, earlier.paths);
  assert.deepEqual([paths.get('plan.md'), paths.get('only.md')], [['/new/plan.md', '/old/plan.md'], ['/tmp/only.md']]);
});

/* -------------------------------------------------------------- the board */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OWNERS = { task: '/api/projects/hfs/tasks/12', project: '/api/projects/hfs/project-chats/local' };
const noise = (bytes) => randomBytes(bytes / 2).toString('hex');
let dir;
let port;
let child;
let heavy;

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port: p } = srv.address(); srv.close(() => resolve(p)); });
});

/** Raw http: `fetch` would hide the encoding and the size on the wire. */
const get = (url, encoding = 'gzip') => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: url, headers: { 'accept-encoding': encoding } }, (res) => {
    const parts = [];
    res.on('data', (d) => parts.push(d));
    res.on('end', () => {
      const raw = Buffer.concat(parts);
      const zipped = res.headers['content-encoding'] === 'gzip';
      resolve({ status: res.statusCode, encoding: res.headers['content-encoding'], bytes: raw.length, body: JSON.parse(zipped ? zlib.gunzipSync(raw) : raw) });
    });
  }).on('error', reject);
});

before(async () => {
  // The chat of the report: 600 messages, 176 of them turns with 30 calls each. Of now, so nothing cools.
  const ts = new Date().toISOString();
  heavy = Array.from({ length: 600 }, (_, n) => (Math.floor(((n + 1) * 176) / 600) > Math.floor((n * 176) / 600)
    ? { ...act(`m${n}`, ...Array.from({ length: 30 }, (__, k) => ({
      id: `toolu_${noise(24)}`, kind: 'bash', name: 'Bash', summary: `step ${k} of turn ${n}`, status: 'done',
      startedAt: ts, endedAt: ts, command: `run ${noise(600)}`, output: noise(2400),
    }))), ts }
    : { ...text(`m${n}`, n % 2 ? 'user' : 'assistant'), ts, text: `Message ${n}: ${noise(200)}` }));
  dir = tempDir('hfsmon-chatpage-');
  const dataDir = path.join(dir, 'data');
  const repo = path.join(dir, 'hfs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const chats = [{ id: 'main', title: 'Main', sessionId: null, messages: heavy }];
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([{
    id: 'hfs', name: 'hfs', repoPath: repo, worktreeRoot: `${repo}-wt`, repo: null, assignee: 'nobody', reviewer: 'nobody', overrides: {},
  }]));
  writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({
    12: { issue: 12, title: 't', labels: [], url: 'https://example.invalid/12', state: 'assigned', log: [], chats },
  }));
  writeFileSync(path.join(dataDir, 'projectchats.json'), JSON.stringify({
    version: 1, holders: { 'hfs@local': { kind: 'project', project: 'hfs', machine: 'local', log: [], chats } },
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
    env: { ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(String(b)));
  child.stderr.on('data', (b) => log.push(String(b)));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await get('/api/tasks')).status === 200) break; } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`the board did not start:\n${log.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  await removeTreeReported('chat-page', dir);
});

for (const [owner, base] of Object.entries(OWNERS)) {
  test(`board, ${owner} chat: a heavy chat opens under 100 KB, compressed`, async (t) => {
    const r = await get(`${base}/chat?chatId=main&paged=1`);
    t.diagnostic(`${r.bytes} bytes on the wire`);
    assert.equal(r.encoding, 'gzip');
    assert.ok(r.bytes < 100_000, `${r.bytes} bytes`);
    assert.deepEqual(ids(r.body.chat), ids(heavy.slice(-CHAT_PAGE)));
    assert.equal(r.body.earlier.count, 500);
    assert.equal((await get(`${base}/chat?chatId=main&paged=1`, 'identity')).encoding, undefined);
    assert.equal((await get(`${base}/chat?chatId=nope`)).status, 404);
  });

  test(`board, ${owner} chat: the pages before bring the whole history, and each item its detail`, async () => {
    const all = [];
    for (let before = null; ;) {
      const { body } = await get(`${base}/chat?chatId=main&paged=1${before ? `&before=${before}` : ''}`);
      all.unshift(...body.chat);
      if (!body.earlier.count) break;
      before = body.chat[0].id;
    }
    assert.deepEqual(ids(all), ids(heavy));
    const at = heavy.findIndex((m) => m.role === 'activity');
    const [item] = heavy[at].items;
    assert.deepEqual([all[at].items[0].lazy, all[at].items[0].output], [true, undefined]);
    const detail = await get(`${base}/chats/main/activity/${item.id}/detail`);
    assert.deepEqual([detail.encoding, detail.body], ['gzip', { detail: { output: item.output, command: item.command } }]);
    assert.equal((await get(`${base}/chats/main/activity/nope/detail`)).status, 404);
    assert.equal((await get(`${base}/chats/nope/activity/${item.id}/detail`)).status, 404);
  });

  test(`board, ${owner} chat: a tab from before the pages gets the history as stored, compressed`, async () => {
    const r = await get(`${base}/chat?chatId=main`);
    assert.deepEqual([r.encoding, r.body.earlier], ['gzip', undefined]);
    assert.deepEqual(r.body.chat, heavy);
  });
}
