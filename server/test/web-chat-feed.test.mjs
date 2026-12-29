import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createChatFeed, addMessage, missing, MAX_CHAT_MESSAGES, RETRY_MS, RETRY_MAX_MS,
} from '../../web/src/chatFeed.js';
import { NO_ANSWER_MS, STALL_MS } from '../../web/src/loadGuard.js';

// How an open chat combines its GETs with the live events. A close that is
// lost here leaves a background row «running» until the page is reloaded.
const row = (id, status = 'running') => ({ id, kind: 'tool', name: 'SendMessage', status });
const activity = (id, ...items) => ({ id, role: 'activity', items });
const text = (id) => ({ id, role: 'assistant', text: id });
const close = (messageId, id) => ({ messageId, item: row(id, 'done'), parentId: null });
const ids = (messages) => messages.map((m) => m.id);
const open = (messages) => messages.flatMap((m) => m.items ?? []).filter((i) => i.status === 'running').map((i) => i.id);
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A feed whose GETs are answered by hand, in any order. */
function panel() {
  const gets = [];
  const p = { shown: [], chat: null, prepends: 0, gets };
  p.feed = createChatFeed({
    fetchPage: (opts) => new Promise((resolve, reject) => gets.push({ ...opts, resolve, reject })),
    onChange: (chat, { prepended } = {}) => { p.chat = chat; p.shown = chat.messages; if (prepended) p.prepends += 1; },
  });
  p.answer = async (n, chat, earlier) => { gets[n].resolve(structuredClone({ chat, earlier })); await settle(); };
  p.fail = async (n) => { gets[n].reject(new Error('net')); await settle(); };
  p.feed.load();
  return p;
}

test('a close that arrives during the GET survives an older answer', async () => {
  const p = panel();
  p.feed.update(close('m1', 's1'));
  await p.answer(0, [activity('m1', row('s1'))]);
  assert.deepEqual(open(p.shown), []);
  assert.deepEqual(ids(p.shown), ['m1']);
});

test('during a reload, events show at once and are kept once over the answer', async () => {
  const p = panel();
  await p.answer(0, [activity('m1', row('s1'))]);
  p.feed.load();
  p.feed.message(activity('m2', row('s2')));
  p.feed.update(close('m1', 's1'));
  p.feed.update(close('m2', 's2'));
  assert.deepEqual([ids(p.shown), open(p.shown)], [['m1', 'm2'], []]);
  // The answer already holds m2, from before its row closed.
  await p.answer(1, [activity('m1', row('s1')), activity('m2', row('s2'))]);
  assert.deepEqual([ids(p.shown), open(p.shown)], [['m1', 'm2'], []]);
});

test('a reconnection lets a GET that is arriving finish, then asks for what was missed', async () => {
  const p = panel();
  p.feed.load();
  p.feed.load();
  assert.equal(p.gets.length, 1, 'no second download over the first');
  await p.answer(0, [activity('m1', row('s1'))]);
  assert.deepEqual([ids(p.shown), p.gets.length, p.gets[0].signal.aborted], [['m1'], 2, false]);
  p.feed.update(close('m1', 's1'));
  await p.answer(1, [activity('m1', row('s1')), text('m2')]);
  assert.deepEqual([ids(p.shown), open(p.shown), p.gets.length], [['m1', 'm2'], [], 2]);
});

test('a reconnection starts over a GET that has stopped, and its late answer does not count', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const p = panel();
  p.feed.load();
  t.mock.timers.tick(NO_ANSWER_MS - 1);
  p.gets[0].onProgress();
  t.mock.timers.tick(STALL_MS - 1);
  assert.equal(p.gets.length, 1, 'it was moving');
  t.mock.timers.tick(1);
  assert.deepEqual([p.gets.length, p.gets[0].signal.aborted], [2, true]);
  await p.answer(0, [text('old')]);
  assert.deepEqual(p.shown, []);
  await p.answer(1, [text('new')]);
  assert.deepEqual([ids(p.shown), p.gets.length], [['new'], 2]);
});

test('without a reconnection a slow GET is left alone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const p = panel();
  t.mock.timers.tick(NO_ANSWER_MS * 10);
  assert.equal(p.gets.length, 1);
});

test('it says it is loading until an answer lands, also for an empty chat', async () => {
  const p = panel();
  p.feed.message(text('live'));
  assert.equal(p.chat.loaded, false);
  p.feed.reset();
  assert.equal(p.chat.loaded, false);
  await p.answer(0, []);
  assert.deepEqual([p.chat.loaded, p.shown], [true, []]);
});

// Paging: `count` messages before the page, some of them pinned.
const pin = (at, message) => ({ at, message });
const page = (count, pinned = [], paths = []) => ({ count, pinned, paths });

test('an earlier page goes above, and a pinned message takes its place with its live state', async () => {
  const p = panel();
  await p.answer(0, [text('m5'), text('m6')], page(4, [pin(0, activity('m1', row('s1'))), pin(2, activity('m3', row('s3')))], ['/a/x.js']));
  assert.deepEqual([ids(p.shown), missing(p.chat), p.chat.paths], [['m1', 'm3', 'm5', 'm6'], 2, ['/a/x.js']]);
  p.feed.loadEarlier();
  p.feed.loadEarlier();
  assert.deepEqual([p.gets.length, p.gets[1].before, p.chat.loadingEarlier], [2, 'm5', true]);
  p.feed.update(close('m3', 's3'));
  p.feed.update(close('m4', 's4'));
  await p.answer(1, [activity('m3', row('s3')), activity('m4', row('s4'))], page(2));
  assert.deepEqual([ids(p.shown), open(p.shown), missing(p.chat)], [['m1', 'm3', 'm4', 'm5', 'm6'], ['s1'], 1]);
  assert.deepEqual([p.prepends, p.chat.loadingEarlier], [1, false]);
  p.feed.loadEarlier();
  assert.equal(p.gets[2].before, 'm3');
  await p.answer(2, [activity('m1', row('s1')), text('m2')], page(0));
  assert.deepEqual([ids(p.shown), missing(p.chat)], [['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], 0]);
  p.feed.loadEarlier();
  assert.equal(p.gets.length, 3, 'nothing left');
});

test('a reload asks for everything on screen, and an earlier page in flight is asked for again after it', async () => {
  const p = panel();
  await p.answer(0, [text('m3')], page(2));
  p.feed.loadEarlier();
  p.feed.load();
  assert.deepEqual([p.gets[1].signal.aborted, p.gets[2].from, p.chat.loadingEarlier], [true, 'm3', true]);
  await p.answer(1, [text('stale')], page(1));
  await p.answer(2, [text('m3'), text('m4')], page(2));
  assert.equal(p.gets[3].before, 'm3');
  await p.answer(3, [text('m1'), text('m2')], page(0));
  assert.deepEqual([ids(p.shown), p.chat.loadingEarlier], [['m1', 'm2', 'm3', 'm4'], false]);
});

test('an earlier page that fails can be asked for again; one of an emptied chat is dropped', async () => {
  const p = panel();
  await p.answer(0, [text('m3')], page(2));
  p.feed.loadEarlier();
  await p.fail(1);
  assert.equal(p.chat.loadingEarlier, false);
  p.feed.loadEarlier();
  p.feed.reset();
  await p.answer(2, [text('m1'), text('m2')], page(0));
  assert.deepEqual([p.shown, missing(p.chat), p.chat.loadingEarlier], [[], 0, false]);
});

test('the server\'s cap takes the messages not loaded first, a pinned one in its turn', async () => {
  const p = panel();
  const held = Array.from({ length: MAX_CHAT_MESSAGES - 3 }, (_, n) => text(`t${n}`));
  await p.answer(0, held, page(3, [pin(1, activity('old', row('s1')))]));
  p.feed.message(text('n1'));
  assert.deepEqual([p.shown[0].id, p.chat.pins, p.chat.count, missing(p.chat)], ['old', [0], 2, 1]);
  p.feed.message(text('n2'));
  assert.deepEqual([p.shown[0].id, p.chat.pins, p.chat.count, open(p.shown)], ['t0', [], 1, []]);
  p.feed.message(text('n3'));
  p.feed.message(text('n4'));
  assert.deepEqual([p.shown[0].id, p.shown.length], ['t1', MAX_CHAT_MESSAGES]);
});

test('a row that runs again in a message not loaded, or a message the panel needs, is asked for', async () => {
  const p = panel();
  await p.answer(0, [text('m9')], page(8));
  p.feed.update({ messageId: 'm2', item: row('s2', 'done') });
  p.feed.need('m9');
  assert.equal(p.gets.length, 1);
  p.feed.update({ messageId: 'm2', item: row('s2') });
  assert.equal(p.gets.length, 2);
  await p.answer(1, [text('m9')], page(8, [pin(1, activity('m2', row('s2')))]));
  assert.deepEqual(open(p.shown), ['s2']);
  p.feed.need('m4');
  await p.answer(2, [text('m9')], page(8));
  p.feed.need('m4');
  assert.equal(p.gets.length, 3, 'once');
});

test('a message the server no longer has is asked for once, however often its command writes', async () => {
  const p = panel();
  await p.answer(0, [text('m9')], page(8));
  for (let n = 1; n <= 5; n += 1) {
    p.feed.update({ messageId: 'gone', item: row('s1') });
    if (p.gets[n]) await p.answer(n, [text('m9')], page(8));
  }
  assert.equal(p.gets.length, 2);
  // Emptied and grown again: the ids start over.
  p.feed.reset();
  p.feed.load();
  await p.answer(2, [text('m20')], page(8));
  p.feed.update({ messageId: 'gone', item: row('s1') });
  assert.equal(p.gets.length, 4);
});

test('removing a message that is not loaded leaves the right number to load', async () => {
  const p = panel();
  await p.answer(0, [text('m9')], page(8));
  const remove = (messageId) => p.feed.update({ messageId, patch: { removed: true } });
  remove('m2');
  await p.answer(1, [text('m9')], page(7));
  assert.deepEqual([missing(p.chat), p.gets.length], [7, 2]);
  // During a GET whose answer may still count it: asked for once more.
  p.feed.load();
  remove('m3');
  await p.answer(2, [text('m9')], page(7));
  assert.equal(p.gets.length, 4);
  await p.answer(3, [text('m9')], page(6));
  assert.deepEqual([missing(p.chat), p.gets.length], [6, 4]);
  // One on the page needs no other GET.
  p.feed.load();
  remove('m9');
  await p.answer(4, [text('m9'), text('m10')], page(6));
  assert.deepEqual([ids(p.shown), missing(p.chat), p.gets.length], [['m10'], 6, 5]);
});

test('the panel asks for the message it waits on by a clock the thread\'s events do not restart', () => {
  const src = readFileSync(new URL('../../web/src/components/ChatPanel.jsx', import.meta.url), 'utf8');
  assert.match(src, /need\(pendingId\), 1500\);\s*return \(\) => clearTimeout\(timer\);\s*\}, \[pendingId, thread\.loaded\]\);/);
});

test('a reload keeps the detail already here while the row is the same run', async () => {
  const p = panel();
  const done = { ...row('s1', 'done'), endedAt: 't1' };
  await p.answer(0, [activity('m1', { ...done, output: 'read' })]);
  p.feed.load();
  await p.answer(1, [activity('m1', { ...done, cold: true, lazy: true })]);
  assert.deepEqual(p.shown[0].items, [{ ...done, output: 'read' }]);
  p.feed.load();
  await p.answer(2, [activity('m1', { ...done, endedAt: 't2', cold: true, lazy: true })]);
  assert.equal(p.shown[0].items[0].output, undefined);
});

test('a chat emptied during the GET stays empty, and keeps what came after', async () => {
  const p = panel();
  p.feed.message(text('before'));
  p.feed.reset();
  p.feed.message(text('after'));
  await p.answer(0, [text('m1'), text('before')]);
  assert.deepEqual(ids(p.shown), ['after']);
});

test('a message removed during the GET does not come back', async () => {
  const p = panel();
  p.feed.update({ messageId: 'm1', patch: { removed: true } });
  await p.answer(0, [text('m1'), text('m2')]);
  assert.deepEqual(ids(p.shown), ['m2']);
});

test('a failed GET is retried, waiting longer each time, until one lands', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = panel();
  await p.answer(0, [activity('m1', row('s1'))]);
  p.feed.load();
  let wait = RETRY_MS;
  for (let n = 1; n <= 8; n += 1) {
    await p.fail(n);
    assert.deepEqual(ids(p.shown), ['m1'], 'what was on screen stays');
    t.mock.timers.tick(wait - 1);
    assert.equal(p.gets.length, n + 1);
    t.mock.timers.tick(1);
    assert.equal(p.gets.length, n + 2);
    wait = Math.min(wait * 2, RETRY_MAX_MS);
  }
  await p.answer(9, [activity('m1', row('s1', 'done'))]);
  assert.deepEqual(open(p.shown), []);
  t.mock.timers.tick(RETRY_MAX_MS * 2);
  assert.equal(p.gets.length, 10);
});

test('a reconnection replaces the pending retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = panel();
  await p.fail(0);
  p.feed.load();
  p.feed.load();
  assert.equal(p.gets.length, 2);
  await p.answer(1, [text('m1')]);
  await p.answer(2, [text('m1')]);
  t.mock.timers.tick(RETRY_MAX_MS * 2);
  assert.equal(p.gets.length, 3);
});

test('a stopped feed neither retries nor shows a late answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = panel();
  await waiting.fail(0);
  waiting.feed.stop();
  const failing = panel();
  failing.feed.stop();
  await failing.fail(0);
  const late = panel();
  late.feed.stop();
  await late.answer(0, [text('m1')]);
  t.mock.timers.tick(RETRY_MAX_MS * 2);
  assert.deepEqual([waiting.gets.length, failing.gets.length, late.shown], [1, 1, []]);
  assert.equal(late.gets[0].signal.aborted, true, 'the download is let go');
});

test('a chat event for a message the GET already brought replaces it in place', async () => {
  const p = panel();
  await p.answer(0, [activity('m1', row('s1')), text('m2')]);
  p.feed.message(activity('m1', row('s1')));
  assert.deepEqual(ids(p.shown), ['m1', 'm2']);
  p.feed.update(close('m1', 's1'));
  assert.deepEqual(open(p.shown), []);
});

test('the oldest message leaves when the server drops it, with its open rows', async () => {
  const p = panel();
  await p.answer(0, [activity('m1', row('s1'))]);
  for (let n = 1; n < MAX_CHAT_MESSAGES; n += 1) p.feed.message(text(`t${n}`));
  assert.deepEqual([p.shown.length, open(p.shown)], [MAX_CHAT_MESSAGES, ['s1']]);
  p.feed.message(text('last'));
  assert.deepEqual([p.shown.length, p.shown[0].id, p.shown.at(-1).id], [MAX_CHAT_MESSAGES, 't1', 'last']);
  assert.deepEqual(open(p.shown), []);
});

test('replacing a message of a full chat drops nothing', () => {
  const full = Array.from({ length: MAX_CHAT_MESSAGES }, (_, n) => text(`t${n}`));
  assert.deepEqual(ids(addMessage(full, text('t5'))), ids(full));
});

test('the browser keeps as many messages as the server', () => {
  const server = readFileSync(new URL('../src/chats.js', import.meta.url), 'utf8');
  assert.equal(Number(/MAX_CHAT_MESSAGES = (\d+)/.exec(server)[1]), MAX_CHAT_MESSAGES);
});

test('the chat panel changes its messages only through the feed', () => {
  const src = readFileSync(new URL('../../web/src/components/ChatPanel.jsx', import.meta.url), 'utf8');
  assert.deepEqual(src.match(/setThread\(\w+\)/g), ['setThread(EMPTY_CHAT)', 'setThread(next)'], 'the emptying when the chat changes, and the feed');
  assert.match(src, /feed\.stop\(\)/);
  assert.match(src, /addEventListener\('board-connected', feed\.load\)/);
});
