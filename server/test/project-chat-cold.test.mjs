import './isolate.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, readdirSync, rmSync, utimesSync, renameSync,
} from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DATA_DIR } from './isolate.mjs';
import { removeTreeReported, tempDir } from './teardown.mjs';
import { readTasksFileMerged } from '../src/splitfmt.js';
import { coldPath, coldChatDir, coldHolderDir, DETAIL_FIELDS, finishedAt } from '../src/coldstore.js';
import { durableHooks, generationPath } from '../src/durable.js';
import { applyEvent } from '../src/activity.js';

process.env.HFSMON_PERSIST_DELAY_MS ??= '60000';
process.env.HFSMON_SWEEP_INTERVAL_MS ??= '0';

const { store } = await import('../src/store.js');
const pc = await import('../src/projectchats.js');
// The real guard: `pipeline.js` registers which chats have a turn running.
const pipeline = await import('../src/pipeline.js');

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

test('nothing cools under 24 h, or while anything in it runs', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const fresh = pushTurn(h, chat, { endedAt: NOW - DAY + 60_000 });
  const running = pushTurn(h, chat, { agentStatus: 'running' });
  const childRunning = pushTurn(h, chat, { childStatus: 'running' });
  await pc.coolProjectChats({ now: NOW });
  assert.ok(!fresh.m.items.some((i) => i.cold), 'under a day stays hot');
  assert.ok(!running.m.items[0].cold, 'a running agent stays hot');
  assert.equal(running.m.items[1].cold, true, 'its finished sibling cools');
  assert.ok(!childRunning.m.items[0].cold, 'a running child keeps its agent hot');
  assert.equal(fresh.m.items[0].output, 'the agent report');
});

test('a chat with a turn running is not cooled at all (the guard pipeline.js registers), whatever chat.activity says', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const old = pushTurn(h, chat);
  // In production `chat.activity` is a label; the live tree lives in pipeline's live session.
  chat.activity = 'pensando…';
  chat.busy = true;
  assert.equal(pipeline.chatTurnRunning(h, chat), true);
  try {
    const r = await pc.coolProjectChats({ now: NOW });
    assert.equal(r.cooled, 0);
    assert.ok(!old.m.items.some((i) => i.cold), 'nothing of a running chat cools');
  } finally {
    chat.busy = false;
    chat.activity = null;
  }
  assert.equal(pipeline.chatTurnRunning(h, chat), false);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(old.m.items[0].cold, true, 'once the turn ended it cools');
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

test('coldDetailOf: a row under an agent answers hot and once the agent is cold', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m, original } = pushTurn(h, chat);
  const [read] = original.items[0].children;
  const want = { status: 200, body: { detail: { output: read.output } } };
  assert.deepEqual(pc.coldDetailOf(h, chat.id, read.id), want);
  const agent = pc.coldDetailOf(h, chat.id, original.items[0].id).body.detail;
  assert.equal(agent.output, 'the agent report');
  assert.deepEqual([agent.children[0].id, agent.children[0].lazy, agent.children[0].output], [read.id, true, undefined]);
  pc.flushProjectChats();
  await pc.coolProjectChats({ now: NOW });
  assert.equal(m.items[0].cold, true);
  assert.deepEqual(pc.coldDetailOf(h, chat.id, read.id), want);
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
  assert.equal(existsSync(f), false, 'the damaged file was moved aside');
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

  // Re-cooled a day after the warm, the entry is rewritten with what the item holds then.
  agent.children.push({ id: 'toolu_late', kind: 'tool', name: 'Read', summary: 'late', status: 'done', startedAt: iso(NOW - 3 * DAY), endedAt: iso(NOW - 3 * DAY) });
  pc.persistHolder(h);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(agent.cold, undefined, 'not within a day of its warm');
  await pc.coolProjectChats({ now: Date.parse(agent.warmedAt) + DAY + 1000 });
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

/** Saves, forgets memory and loads again from disk, as a restart does (a clean load). */
function reload() {
  pc.flushProjectChats();
  pc._resetProjectChatsForTests();
  pc.migrateProjectChatsOnBoot();
  return pc.getHolder('hfs', 'local');
}

/** Files in `dir` (starting with `base`, if given) whose name has `.pruned-` (set aside by a prune). */
const asideIn = (dir, base = '') => { try { return readdirSync(dir).filter((n) => n.startsWith(base) && n.includes('.pruned-')); } catch { return []; } };

/** A heavy write that rotates `.bak` to what is on disk now (so `.bak` stops pointing at something). */
function rewrite(h) {
  h.log.push({ ts: new Date().toISOString(), phase: 'chat', line: `touch ${(seq += 1)}` });
  pc.persistHolder(h);
  pc.flushProjectChats();
}

test('prune: a message the history dropped is set aside (not deleted) once neither the hot file nor its .bak lists it', async () => {
  let h = reload();
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  pc.flushProjectChats();
  h = reload();
  const c2 = h.chats[0];
  const f = fileOf(c2, m);
  c2.messages.splice(c2.messages.findIndex((x) => x.id === m.id), 1);
  pc.persistHolder(h);
  await pc.coolProjectChats({ now: NOW });
  assert.ok(existsSync(f), 'kept while the hot file on disk may still list it');
  pc.flushProjectChats();
  await pc.coolProjectChats({ now: NOW });
  assert.ok(existsSync(f), 'kept while the .bak still lists it');
  rewrite(h);
  const r = await pc.coolProjectChats({ now: NOW });
  assert.ok(r.pruned >= 1);
  assert.equal(existsSync(f), false);
  assert.equal(asideIn(path.dirname(f), path.basename(f)).length, 1, 'set aside, not deleted');
});

/* ------------------------------------------- data-safety review fixes */

/** A holder with one cooled turn, saved, loaded again cleanly; returns what the cold file holds. */
async function cooledOnDisk() {
  let h = reload();
  const { m } = pushTurn(h, h.chats[0]);
  await pc.coolProjectChats({ now: NOW });
  pc.flushProjectChats();
  h = reload();
  const chat = h.chats[0];
  const f = fileOf(chat, m);
  assert.ok(existsSync(f));
  return { h, chat, m, f, text: readFileSync(f, 'utf8') };
}

const HEAVY = path.join(DATA_DIR, 'taskdata', 'projectchats', `${KEY}.json`);

test('prune (1): a holder whose data file was unreadable with no .bak starts empty, but its cold files survive the cooling', async () => {
  const { f, text } = await cooledOnDisk();
  pc.flushProjectChats();
  pc._resetProjectChatsForTests();
  writeFileSync(HEAVY, '{"v":1,"log":[');               // damaged
  rmSync(generationPath(HEAVY, 0), { force: true });     // and nothing to recover it from
  await errorsDuring(async () => {
    pc.migrateProjectChatsOnBoot();                       // the boot write marks it clean on disk
    const h = pc.getHolder('hfs', 'local');
    assert.equal(h.chats[0].messages.length, 0, 'it starts with no history');
    await pc.coolProjectChats({ now: NOW });
    await pc.coolProjectChats({ now: Date.now() + 30 * DAY });
  });
  assert.equal(readFileSync(f, 'utf8'), text, 'the cold file is untouched');
});

test('prune (1): a lost main file (holder created fresh, new chat ids) does not take the old chat folders', async () => {
  const { chat, f, text } = await cooledOnDisk();
  const asideBefore = asideIn(coldHolderDir(DATA_DIR, KEY));
  pc.flushProjectChats();
  pc._resetProjectChatsForTests();
  rmSync(HOT, { force: true });
  rmSync(generationPath(HOT, 0), { force: true });
  await errorsDuring(async () => {
    pc.migrateProjectChatsOnBoot();
    const h = pc.getHolder('hfs', 'local');
    assert.notEqual(h.chats[0].id, chat.id, 'a fresh holder');
    pc.flushProjectChats();
    await pc.coolProjectChats({ now: NOW });
    await pc.coolProjectChats({ now: Date.now() + 30 * DAY });
  });
  assert.equal(readFileSync(f, 'utf8'), text);
  assert.deepEqual(asideIn(coldHolderDir(DATA_DIR, KEY)), asideBefore, 'no chat folder set aside');
});

test('prune (1): a holder recovered from its .bak is not pruned in that process', async () => {
  const { h, chat, m, f, text } = await cooledOnDisk();
  // The .bak (previous version) does not list the turn; the current one does, and gets damaged.
  const at = chat.messages.findIndex((x) => x.id === m.id);
  const kept = chat.messages.splice(at, 1)[0];
  pc.persistHolder(h);
  pc.flushProjectChats();
  chat.messages.splice(at, 0, kept);
  pc.persistHolder(h);
  pc.flushProjectChats();
  pc._resetProjectChatsForTests();
  writeFileSync(HEAVY, Buffer.alloc(200, 0));
  await errorsDuring(async () => {
    pc.migrateProjectChatsOnBoot();
    const back = pc.getHolder('hfs', 'local');
    assert.ok(!back.chats[0].messages.some((x) => x.id === m.id), 'the older copy came back');
    await pc.coolProjectChats({ now: NOW });
  });
  assert.equal(readFileSync(f, 'utf8'), text);
});

test('prune (1): what was set aside is deleted only after the grace period; one pointed at again comes back; old .tmp/.corrupt leftovers go', async () => {
  const { h, chat, m, f } = await cooledOnDisk();
  const dir = path.dirname(f);
  const at = chat.messages.findIndex((x) => x.id === m.id);
  const msg = chat.messages.splice(at, 1)[0];
  pc.persistHolder(h);
  pc.flushProjectChats();
  rewrite(h);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(existsSync(f), false);
  assert.equal(asideIn(dir, path.basename(f)).length, 1);
  // The detail is still readable while aside, and pointed at again it comes back under its name.
  chat.messages.splice(at, 0, msg);
  pc.persistHolder(h);
  pc.flushProjectChats();
  assert.equal(pc.coldDetailOf(h, chat.id, msg.items[0].id).body.detail.output, 'the agent report', 'read from the set-aside copy');
  await errorsDuring(() => pc.coolProjectChats({ now: NOW }));
  assert.ok(existsSync(f), 'restored');
  assert.deepEqual(asideIn(dir, path.basename(f)), []);

  // Dropped again: aside; within the grace it stays, past it it goes.
  chat.messages.splice(chat.messages.indexOf(msg), 1);
  pc.persistHolder(h);
  pc.flushProjectChats();
  rewrite(h);
  // Leftovers: an old and a fresh temp file, an old and a fresh damaged copy.
  const oldTmp = path.join(dir, 'x.json.tmp');
  const newTmp = path.join(dir, 'y.json.tmp');
  writeFileSync(oldTmp, '{');
  writeFileSync(newTmp, '{');
  const old = (Date.now() - 8 * DAY) / 1000;
  utimesSync(oldTmp, old, old);
  const oldCorrupt = path.join(dir, 'z.json.corrupt-20200101T000000Z');
  const newCorrupt = path.join(dir, `z.json.corrupt-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`);
  writeFileSync(oldCorrupt, '{');
  writeFileSync(newCorrupt, '{');
  await pc.coolProjectChats({ now: Date.now() });
  assert.equal(asideIn(dir, path.basename(f)).length, 1);
  await pc.coolProjectChats({ now: Date.now() + 6 * DAY });
  assert.equal(asideIn(dir, path.basename(f)).length, 1, 'kept within the grace period');
  assert.equal(existsSync(oldTmp), false, 'an old temp file goes');
  assert.equal(existsSync(oldCorrupt), false, 'an old damaged copy goes');
  assert.ok(existsSync(newTmp) && existsSync(newCorrupt), 'fresh ones stay');
  await pc.coolProjectChats({ now: Date.now() + 8 * DAY });
  assert.deepEqual(asideIn(dir, path.basename(f)), [], 'deleted past it');
  assert.equal(existsSync(newTmp) || existsSync(newCorrupt), false, 'and the rest of the leftovers with it');
});

test('warm (2): an item warmed back is not cooled again for a day, so a backfill keeps its children', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m, original, childAgentId } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(pc.warmColdItem(h, chat, childAgentId), true);
  const agent = m.items[0];
  assert.ok(Number.isFinite(Date.parse(agent.warmedAt)), 'stamped');
  // A cooling right now (as during a backfill's transcript read) leaves it alone.
  await pc.coolProjectChats({ now: Date.now() });
  assert.equal(agent.cold, undefined);
  assert.deepEqual(agent.children, original.items[0].children);
  assert.equal(pc.coldDetailOf(h, chat.id, agent.id).body.detail.children.length, 2, 'the route answers the hot children');
});

test('identity (3): a nested change while the cold file is written keeps the item hot; nothing is lost', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  const agent = m.items[0];
  const nested = agent.children[1];
  const realOpen = durableHooks.ops.open;
  durableHooks.ops.open = async (p, ...a) => {
    // What mergeAgentCalls does to a nested agent: its children replaced, the top-level array untouched.
    if (String(p).includes('projectchats-cold')) nested.children = [{ id: 'toolu_new', kind: 'tool', name: 'Read', summary: 'new', status: 'done', endedAt: iso(NOW - 3 * DAY) }];
    return realOpen(p, ...a);
  };
  try {
    await pc.coolProjectChats({ now: NOW });
  } finally {
    durableHooks.ops.open = realOpen;
  }
  const detail = agent.cold ? pc.coldDetailOf(h, chat.id, agent.id).body.detail : agent;
  assert.deepEqual(detail.children[1].children.map((c) => c.id), ['toolu_new'], 'the change is in whichever copy is the one read');
  assert.equal(agent.cold, undefined, 'stays hot: what was written is not what it holds');
  assert.equal(m.items[1].cold, true, 'its untouched sibling cools');
});

test('events (4): applyEvent tolerates a cold agent parent; an event aimed into a cold item warms it first', async () => {
  // A cold agent has no children: a call under it lands at the top, nothing throws.
  const tree = { role: 'activity', id: 'mx', items: [{ id: 'ag', kind: 'agent', status: 'done', cold: true }], dropped: 0 };
  const r = applyEvent(tree, { kind: 'tool', id: 'c1', name: 'Read', parentId: 'ag', input: 'a', args: {} });
  assert.equal(r.parentId, null);
  assert.equal(tree.items[0].children, undefined, 'the cold item is not given children');
  assert.equal(applyEvent(tree, { kind: 'text', text: 'x', parentId: 'ag' }), null, 'no narrative into a cold item');

  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  m.items[0].children[1].taskId = 'bg-task-1';   // the nested agent, launched in the background
  await pc.coolProjectChats({ now: NOW });
  assert.equal(m.items[0].cold, true);
  // A late task_done for the nested call (only its task id names it).
  const ev = { kind: 'task_done', taskId: 'bg-task-1', status: 'completed', summary: 'late report' };
  assert.equal(pc.warmForEvent(h, chat, null, ev), true);
  assert.equal(m.items[0].cold, undefined);
  const changed = applyEvent(m, ev);
  assert.equal(changed.item.output, 'late report', 'the event lands on the hot nested item');
  assert.equal(pc.warmForEvent(h, chat, null, ev), false, 'hot now: nothing to warm');
});

test('read errors (6): an unreadable cold file is never moved aside or rewritten; the turn waits', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  const f = fileOf(chat, m);
  mkdirSync(f, { recursive: true });                   // reading it fails with EISDIR, like a held file
  writeFileSync(path.join(f, 'keep'), 'x');
  const lines = await errorsDuring(() => pc.coolProjectChats({ now: NOW }));
  assert.ok(existsSync(path.join(f, 'keep')), 'left exactly where it was');
  assert.deepEqual(readdirSync(path.dirname(f)).filter((n) => n.includes('.corrupt-')), []);
  assert.ok(!m.items.some((i) => i.cold), 'the turn stays hot this round');
  assert.ok(lines.length >= 1, lines.join('\n'));
  rmSync(f, { recursive: true });
});

test('read errors (6): a cold file of the wrong shape is moved aside (and reported), never overwritten', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  const f = fileOf(chat, m);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, '{"v":1,"something":"else"}');
  await errorsDuring(() => pc.coolProjectChats({ now: NOW }));
  const kept = readdirSync(path.dirname(f)).filter((n) => n.startsWith(path.basename(f)) && n.includes('.corrupt-'));
  assert.equal(kept.length, 1, 'kept aside');
  assert.equal(readFileSync(path.join(path.dirname(f), kept[0]), 'utf8'), '{"v":1,"something":"else"}');
});

test('clear mid-cooling (6): no cold file is written for the rest of a chat emptied while an earlier turn was written', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const first = pushTurn(h, chat);
  const second = pushTurn(h, chat);
  pc.flushProjectChats();
  const realOpen = durableHooks.ops.open;
  let cleared = false;
  durableHooks.ops.open = async (p, ...a) => {
    if (!cleared && String(p).includes('projectchats-cold')) {
      cleared = true;
      store.resetChat(h, chat);
      pc.forgetColdChat(h, chat.id);
    }
    return realOpen(p, ...a);
  };
  try {
    await pc.coolProjectChats({ now: NOW });
  } finally {
    durableHooks.ops.open = realOpen;
  }
  assert.ok(cleared);
  assert.equal(existsSync(fileOf(chat, second.m)), false, 'nothing written for the next turn');
  assert.ok(!first.m.items.some((i) => i.cold));
  pc.flushProjectChats();
});

test('warm (6): an unknown id reads the chat\'s cold files once, not on every ask', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  assert.equal(pc.warmColdItem(h, chat, 'toolu_nowhere'), false);
  const f = fileOf(chat, m);
  const text = readFileSync(f, 'utf8');
  writeFileSync(f, '{"damaged');                        // a read now would be logged
  try {
    const lines = await errorsDuring(() => {
      for (let i = 0; i < 5; i++) assert.equal(pc.warmColdItem(h, chat, `toolu_nowhere${i}`), false);
    });
    assert.deepEqual(lines, [], 'no file was read');
  } finally {
    writeFileSync(f, text);
  }
});

test('coldCounts (7): what the stripped children counted, never the item itself; gone when warmed', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m, childAgentId } = pushTurn(h, chat);
  const agent = m.items[0];
  agent.hiddenChildren = 7;                               // its own: stays on it, not counted
  agent.children[1].hiddenChildren = 3;                   // a descendant agent's: counted
  agent.children[1].children = [{ id: uid('toolu_e'), kind: 'tool', name: 'Bash', status: 'error', startedAt: iso(NOW - 3 * DAY), endedAt: iso(NOW - 2 * DAY - 25_000), output: 'boom' }];
  await pc.coolProjectChats({ now: NOW });
  assert.equal(agent.cold, true);
  assert.deepEqual(agent.coldCounts, { tools: 3 + 3, agents: 1, failed: 1, lastEndedAt: iso(NOW - 2 * DAY - 20_000) });
  assert.equal(agent.hiddenChildren, 7);
  assert.deepEqual(m.items[1].coldCounts, { tools: 0, agents: 0, failed: 0, lastEndedAt: null });
  pc.warmColdItem(h, chat, childAgentId);
  assert.equal(agent.coldCounts, undefined);
});

test('empty detail (8): an item with nothing to move stays as it is', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  m.items[1].output = '';
  m.items[1].command = '';
  m.items[0].output = '';
  m.items[0].text = '';
  m.items[0].children = [];
  await pc.coolProjectChats({ now: NOW });
  assert.ok(!m.items.some((i) => i.cold));
});

/* ------------------------------------------------- second review fixes */

/** A stamp as `quarantine` writes it, for `t` ms. */
const stampAt = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** Starts from an empty cold store for this holder (earlier tests leave folders of chats that no longer exist). */
const wipeCold = () => rmSync(coldHolderDir(DATA_DIR, KEY), { recursive: true, force: true });

test('prune (review 2): cool → warm → prune → cool again leaves one live file; the set-aside copy goes past the grace', async () => {
  wipeCold();
  const { h, chat, m, f } = await cooledOnDisk();
  const dir = path.dirname(f);
  const msg = chat.messages.find((x) => x.id === m.id);
  for (const it of [...msg.items]) assert.equal(pc.warmColdItem(h, chat, it.id), true);
  pc.flushProjectChats();
  rewrite(h);                                           // the .bak no longer lists it cold either
  await pc.coolProjectChats({ now: Date.now() });
  assert.equal(existsSync(f), false, 'no cold item left: set aside');
  assert.equal(asideIn(dir, path.basename(f)).length, 1);

  // A day later the warmed items cool again, merged from the set-aside copy.
  await pc.coolProjectChats({ now: Date.now() + 2 * DAY });
  assert.ok(msg.items.every((i) => i.cold));
  assert.ok(existsSync(f));
  pc.flushProjectChats();
  await pc.coolProjectChats({ now: Date.now() + 2 * DAY });
  assert.equal(asideIn(dir, path.basename(f)).length, 1, 'within the grace the copy stays');
  await pc.coolProjectChats({ now: Date.now() + 9 * DAY });
  assert.deepEqual(asideIn(dir, path.basename(f)), [], 'the live file is there: the copy goes past the grace');
  assert.ok(existsSync(f));
  assert.equal(pc.coldDetailOf(h, chat.id, msg.items[0].id).body.detail.output, 'the agent report');
});

test('prune (review 3): of several set-aside copies the newest comes back, the one coldFileOf reads; older ones go past the grace', async () => {
  wipeCold();
  const { h, chat, m, f, text } = await cooledOnDisk();
  const dir = path.dirname(f);
  const agentId = m.items[0].id;
  const newer = JSON.parse(text);
  newer.items[agentId].detail.output = 'the newer copy';
  renameSync(f, `${f}.pruned-20200101T000000Z`);        // older, and sorted first by name
  writeFileSync(`${f}.pruned-${stampAt(Date.now() - 60_000)}`, JSON.stringify(newer));
  assert.equal(pc.coldDetailOf(h, chat.id, agentId).body.detail.output, 'the newer copy', 'what is read meanwhile');
  await errorsDuring(() => pc.coolProjectChats({ now: Date.now() }));
  assert.ok(existsSync(f), 'restored');
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).items[agentId].detail.output, 'the newer copy', 'the newest copy came back');
  assert.deepEqual(asideIn(dir, path.basename(f)), [], 'the older one, past its grace, went');
});

test('index (review 4): a damaged cold file is read once, moved aside as .corrupt-, and not re-read for every unknown id', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  const f = fileOf(chat, m);
  writeFileSync(f, '{"damaged');
  const first = await errorsDuring(() => assert.equal(pc.warmColdItem(h, chat, 'toolu_nowhere_a'), false));
  assert.ok(first.length >= 1, 'the damage is logged');
  assert.equal(existsSync(f), false, 'it no longer holds the live name (snapshots list it no more)');
  assert.equal(readdirSync(path.dirname(f)).filter((n) => n.startsWith(path.basename(f)) && n.includes('.corrupt-')).length, 1);
  const again = await errorsDuring(() => {
    for (let i = 0; i < 5; i++) assert.equal(pc.warmColdItem(h, chat, `toolu_nowhere_b${i}`), false);
  });
  assert.deepEqual(again, [], 'nothing read again');
});

test('index (review 4): a cold file that cannot be read now is never moved; it is retried after a while, not on every unknown id', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m, childAgentId } = pushTurn(h, chat);
  await pc.coolProjectChats({ now: NOW });
  const f = fileOf(chat, m);
  const text = readFileSync(f, 'utf8');
  unlinkSync(f);
  mkdirSync(f);                                         // reading it fails with EISDIR, like a held file
  writeFileSync(path.join(f, 'keep'), 'x');
  const realNow = pc.coldHooks.now;
  const t0 = Date.now();
  pc.coldHooks.now = () => t0;
  try {
    const first = await errorsDuring(() => assert.equal(pc.warmColdItem(h, chat, 'toolu_nowhere_c'), false));
    assert.ok(first.length >= 1);
    assert.ok(existsSync(path.join(f, 'keep')), 'left where it was');
    const again = await errorsDuring(() => {
      for (let i = 0; i < 5; i++) assert.equal(pc.warmColdItem(h, chat, `toolu_nowhere_d${i}`), false);
    });
    assert.deepEqual(again, [], 'not re-read on every ask');
    rmSync(f, { recursive: true });
    writeFileSync(f, text);
    pc.coldHooks.now = () => t0 + 60 * 60_000;
    assert.equal(pc.warmColdItem(h, chat, childAgentId), true, 'retried later, and indexed then');
  } finally {
    pc.coldHooks.now = realNow;
  }
});

test('index (review 4): an event on a chat builds its index in the background, yielding between files', async () => {
  const h = reload();
  const chat = h.chats[0];
  const turns = Array.from({ length: 6 }, () => pushTurn(h, chat));
  await pc.coolProjectChats({ now: NOW });
  pc.flushProjectChats();
  const back = reload();
  const c = back.chats[0];
  let ticks = 0;
  let stop = false;
  const spin = () => { if (!stop) { ticks += 1; setImmediate(spin); } };
  setImmediate(spin);
  try {
    assert.equal(pc.warmForEvent(back, c, null, { kind: 'turn_start' }), false);
    const building = pc._coldIndexBuildForTests?.(back, c);
    assert.ok(building, 'started by the event');
    await building;
  } finally {
    stop = true;
  }
  assert.ok(ticks >= turns.length, `the loop turned between files (${ticks})`);
  for (const t of turns) writeFileSync(fileOf(c, t.m), '{"damaged');
  const lines = await errorsDuring(() => assert.equal(pc.warmColdItem(back, c, 'toolu_nowhere_e'), false));
  assert.deepEqual(lines, [], 'built: an unknown id reads no file');
  for (const t of turns) rmSync(fileOf(c, t.m), { force: true });
});

test('prune (review 5): the .bak copies are not read when every cold file is one memory points at', async () => {
  wipeCold();
  const { f } = await cooledOnDisk();
  const bak = generationPath(HEAVY, 0);
  const stray = path.join(path.dirname(f), 'stray.json');
  writeFileSync(bak, '{"damaged');
  try {
    const lines = await errorsDuring(() => pc.coolProjectChats({ now: Date.now() }));
    assert.ok(!lines.some((l) => /poda en frío/.test(l)), lines.join('\n'));
    writeFileSync(stray, '{"v":1,"items":{}}');
    const lines2 = await errorsDuring(() => pc.coolProjectChats({ now: Date.now() }));
    assert.ok(lines2.some((l) => /poda en frío/.test(l)), 'with something to prune it is read');
    assert.ok(existsSync(stray), 'and, unreadable, nothing is pruned');
  } finally {
    rmSync(bak, { force: true });
    rmSync(stray, { force: true });
  }
});

test('prune (review 5): the cooling yields to the event loop before each holder\'s prune', async () => {
  wipeCold();
  const { f } = await cooledOnDisk();
  const bak = generationPath(HEAVY, 0);
  const stray = path.join(path.dirname(f), 'stray.json');
  writeFileSync(bak, '{"damaged');
  writeFileSync(stray, '{"v":1,"items":{}}');
  const order = [];
  const orig = console.error;
  console.error = (...a) => { if (/poda en frío/.test(a.join(' '))) order.push('bak'); };
  try {
    setImmediate(() => order.push('immediate'));
    await pc.coolProjectChats({ now: Date.now() });
  } finally {
    console.error = orig;
    rmSync(bak, { force: true });
    rmSync(stray, { force: true });
  }
  assert.deepEqual(order, ['immediate', 'bak']);
});

test('guard (review 7): a chat whose turn is still starting, or whose live session has a tree or a turn, is not cooled', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const old = pushTurn(h, chat);
  const seams = pipeline._chatTestSeams;
  chat.busy = false;
  // Starting (the worktree is being prepared), chat.busy aside.
  let undo = seams.markStarting(h, chat);
  try {
    assert.equal(pipeline.chatTurnRunning(h, chat), true);
    assert.equal((await pc.coolProjectChats({ now: NOW })).cooled, 0);
  } finally { undo(); }
  // A live session with a tree.
  undo = seams.setLive(h, chat, { activity: { items: [] }, session: { busy: false } });
  try {
    assert.equal(pipeline.chatTurnRunning(h, chat), true);
    assert.equal((await pc.coolProjectChats({ now: NOW })).cooled, 0);
  } finally { undo(); }
  // A live session in a turn, no tree yet.
  undo = seams.setLive(h, chat, { activity: null, session: { busy: true } });
  try {
    assert.equal(pipeline.chatTurnRunning(h, chat), true);
    assert.equal((await pc.coolProjectChats({ now: NOW })).cooled, 0);
  } finally { undo(); }
  assert.ok(!old.m.items.some((i) => i.cold));

  // Without the guard pipeline.js registers, a starting turn's chat would cool: the guard is what holds it.
  undo = seams.markStarting(h, chat);
  pc.setColdGuard(null);
  try {
    assert.ok((await pc.coolProjectChats({ now: NOW })).cooled > 0);
  } finally {
    pc.setColdGuard(pipeline.chatTurnRunning);
    undo();
  }
  assert.equal(old.m.items[0].cold, true);
});

test('events (review 7): the session event path warms a cold item before applying the event to it', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  m.items[0].children[1].taskId = 'bg-task-late';
  await pc.coolProjectChats({ now: NOW });
  assert.equal(m.items[0].cold, true);
  pipeline._chatTestSeams.onChatEvent(h, chat, { activity: null, tails: new Map() }, {
    kind: 'task_done', taskId: 'bg-task-late', status: 'completed', summary: 'late report',
  });
  assert.equal(m.items[0].cold, undefined, 'warmed');
  assert.equal(m.items[0].children[1].output, 'late report', 'and the event landed on it');
});

test('the session event path closes every open row of a task, across turns, and publishes each one', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m: old } = pushTurn(h, chat);
  old.items[0].taskId = 'bg-shared';
  await pc.coolProjectChats({ now: NOW });
  assert.equal(old.items[0].cold, true);
  const coldBefore = JSON.stringify(old.items[0]);

  const open = (id, startedAt, over = {}) => ({ id, kind: 'tool', name: 'SendMessage', summary: id, status: 'running', background: true, taskId: 'bg-shared', startedAt: iso(startedAt), ...over });
  const first = store.pushChat(h, chat, { role: 'activity', id: uid('m'), ts: iso(NOW), dropped: 0, items: [
    { id: 'boss', kind: 'agent', name: 'Agent', summary: 'boss', status: 'done', startedAt: iso(NOW), endedAt: iso(NOW), text: '', children: [open('sm-nested', NOW)] },
  ] });
  const second = store.pushChat(h, chat, { role: 'activity', id: uid('m'), ts: iso(NOW), dropped: 0, items: [
    open('sm-top', NOW + 1000),
    open('bash-shared', NOW, { kind: 'bash', name: 'Bash', command: 'x', outputFile: '/tmp/none' }),
  ] });

  const stopped = [];
  const live = { activity: null, tails: new Map([['bash-shared', () => stopped.push('bash-shared')], ['unrelated', () => stopped.push('unrelated')]]) };
  const updates = [];
  const on = (_issue, _chatId, change) => updates.push([change.messageId, change.item.id, change.parentId, change.item.status]);
  store.on('chat-update', on);
  try {
    pipeline._chatTestSeams.onChatEvent(h, chat, live, { kind: 'task_done', taskId: 'bg-shared', toolUseId: null, status: 'completed', summary: 'the report' });
  } finally {
    store.off('chat-update', on);
  }
  assert.deepEqual(updates.sort((a, b) => a[1].localeCompare(b[1])), [
    [second.id, 'bash-shared', null, 'done'],
    [first.id, 'sm-nested', 'boss', 'done'],
    [second.id, 'sm-top', null, 'done'],
  ]);
  assert.equal(second.items[0].output, 'the report', 'the newest open row gets it');
  assert.deepEqual(stopped, ['bash-shared']);
  assert.deepEqual([...live.tails.keys()], ['unrelated']);
  assert.equal(JSON.stringify(old.items[0]), coldBefore, 'the cold finished row is not touched');
});

test('the session event path warms and reopens a cold agent that runs again, even with a hot row of its task', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m: old } = pushTurn(h, chat);
  const agent = old.items[0];
  Object.assign(agent, { taskId: 'bg-again', runId: 'r1' });
  await pc.coolProjectChats({ now: NOW });
  assert.equal(agent.cold, true);
  const hot = store.pushChat(h, chat, { role: 'activity', id: uid('m'), ts: iso(NOW), dropped: 0, items: [
    { id: uid('sm'), kind: 'tool', name: 'SendMessage', summary: '', status: 'done', background: true, taskId: 'bg-again', runId: 'r2', output: 'report 2', startedAt: iso(NOW), endedAt: iso(NOW) },
  ] });
  const live = { activity: null, tails: new Map() };
  const send = (ev) => pipeline._chatTestSeams.onChatEvent(h, chat, live, { taskId: 'bg-again', toolUseId: agent.id, runId: 'r3', ...ev });
  const updates = [];
  const on = (_issue, _chatId, change) => updates.push([change.messageId, change.item.id, change.item.status]);
  store.on('chat-update', on);
  try {
    send({ kind: 'task_started', background: true, taskType: 'local_agent' });
  } finally {
    store.off('chat-update', on);
  }
  assert.equal(agent.cold, undefined);
  assert.equal(agent.status, 'running');
  assert.deepEqual(updates.at(-1), [old.id, agent.id, 'running'], 'the reopened row is published');
  await pc.coolProjectChats({ now: NOW + 3 * DAY });
  assert.equal(agent.cold, undefined, 'and does not cool while it works');

  send({ kind: 'task_done', status: 'completed', summary: 'again' });
  assert.equal(agent.status, 'done');
  assert.equal(agent.output, 'the agent report\n\n---\n\nagain');
  assert.equal(hot.items[0].status, 'done');
});

test('progress of a finished task neither warms its cold row nor changes it', async () => {
  const h = pc.getHolder('hfs', 'local');
  const chat = h.chats[0];
  const { m } = pushTurn(h, chat);
  m.items[0].taskId = 'bg-late-progress';
  await pc.coolProjectChats({ now: NOW });
  const before = JSON.stringify(m.items[0]);
  assert.equal(m.items[0].cold, true);
  for (const toolUseId of [m.items[0].id, null]) {
    pipeline._chatTestSeams.onChatEvent(h, chat, { activity: null, tails: new Map() }, {
      kind: 'task_progress', taskId: 'bg-late-progress', toolUseId, description: 'late',
    });
  }
  assert.equal(JSON.stringify(m.items[0]), before);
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
  dir = tempDir('hfsmon-cold-');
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

