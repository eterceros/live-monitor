import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createChatFeed, addMessage, MAX_CHAT_MESSAGES, RETRY_MS, RETRY_MAX_MS,
} from '../../web/src/chatFeed.js';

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
  const p = { shown: [], gets };
  p.feed = createChatFeed({
    fetchMessages: () => new Promise((resolve, reject) => gets.push({ resolve, reject })),
    onChange: (messages) => { p.shown = messages; },
  });
  p.answer = async (n, messages) => { gets[n].resolve(structuredClone(messages)); await settle(); };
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

test('two GETs answered out of order: only the latest counts', async () => {
  const p = panel();
  p.feed.load();
  await p.answer(1, [activity('m1', row('s1', 'done')), text('m2')]);
  await p.answer(0, [activity('m1', row('s1'))]);
  assert.deepEqual([ids(p.shown), open(p.shown)], [['m1', 'm2'], []]);
});

test('an older GET answered first is not shown and does not end the wait of the latest', async () => {
  const p = panel();
  p.feed.load();
  await p.answer(0, [text('old')]);
  assert.deepEqual(p.shown, []);
  p.feed.update(close('m1', 's1'));
  await p.answer(1, [activity('m1', row('s1'))]);
  assert.deepEqual(open(p.shown), []);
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

test('a reconnection replaces the pending retry, and an older failure starts none', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = panel();
  await p.fail(0);
  p.feed.load();
  p.feed.load();
  await p.fail(1);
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
  assert.match(src, /createChatFeed\(\{[^}]*onChange: setMessages/);
  assert.equal(src.match(/setMessages\(/g)?.length, 1, 'only the emptying when the chat changes');
  assert.match(src, /addEventListener\('board-connected', feed\.load\)/);
});
