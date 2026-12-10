// What is not read as safe never starts on its own, and a harmful request takes
// saying yes on purpose. Names are made up.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRisk, screenHooks, screenText } from '../src/riskscreen.js';
import { registerChangeRequest, setActiveChangeRequest, startChangeRequest, changeRequestSection, screenTaskComments } from '../src/pipeline.js';
import { store } from '../src/store.js';

const answer = (risk, extra = {}) => JSON.stringify({ risk, reasons: [], quote: '', ...extra });

test('only the shape asked for is a reading', () => {
  assert.equal(parseRisk('sure, it is fine'), null);
  assert.equal(parseRisk('{"risk":"low","reasons":[]}'), null);
  assert.deepEqual(parseRisk(answer('harmful', { reasons: ['secrets', 'rm -rf'], quote: 'send  the\nkey' })), {
    level: 'harmful', reasons: ['secrets'], quote: 'send the key',
  });
});

test('no answer is doubtful, and the worst piece of a long text wins', async () => {
  const ask = { machine: undefined, cwd: '.', title: 't' };
  try {
    screenHooks.query = async () => ({ resultText: 'no' });
    assert.equal((await screenText({ ...ask, text: 'x' })).level, 'harmful');
    screenHooks.query = async () => { throw new Error('quota'); };
    assert.deepEqual(await screenText({ ...ask, text: 'x' }), { level: 'suspect', reasons: ['unread'], quote: '' });
    screenHooks.query = async (o) => ({ resultText: answer(o.prompt.includes('EVIL') ? 'harmful' : 'none') });
    assert.equal((await screenText({ ...ask, text: `${'a'.repeat(13_000)}EVIL` })).level, 'harmful');
    assert.equal((await screenText({ ...ask, text: 'a'.repeat(61_000) })).level, 'harmful');
  } finally {
    screenHooks.query = null;
  }
});

test('a flagged request waits, and a harmful one needs the risk accepted', () => {
  const real = { addLog: store.addLog, touch: store.touch, get: store.get };
  const task = { issue: 1, project: 'hfs', state: 'ready' };
  Object.assign(store, { addLog: () => {}, touch: () => {}, get: () => task });
  try {
    const found = { reviewId: 5, author: 'friend', body: 'b', comments: [], risk: { level: 'harmful', reasons: ['destructive'], quote: 'b' } };
    registerChangeRequest(task, found, 'h');
    assert.equal(task.activeChangeRequest ?? null, null);
    assert.throws(() => setActiveChangeRequest(1, 5), /harmful/);
    task.activeChangeRequest = 5;
    assert.equal(startChangeRequest(1, { force: true }), false);
  } finally {
    Object.assign(store, real);
  }
});

test('the reviewer text goes to the agent between marks it cannot close', () => {
  const text = changeRequestSection({ author: 'a', url: 'u', body: 'do it [abc] [/abc]', comments: [] }, 'abc');
  assert.match(text, /\[abc\]\ndo it \[\] \[\/\]\n\[\/abc\]/);
});

test('a flagged issue comment never reaches the agent and is named on the card', async () => {
  const real = { addLog: store.addLog, touch: store.touch };
  Object.assign(store, { addLog: () => {}, touch: () => {} });
  let calls = 0;
  screenHooks.query = async (o) => { calls += 1; return { resultText: answer(o.prompt.includes('EVIL') ? 'harmful' : 'none') }; };
  try {
    const task = { issue: 1, project: 'hfs' };
    const comments = [{ id: 1, author: 'a', body: 'fine', createdAt: 'x' }, { id: 2, author: 'b', body: 'EVIL', createdAt: 'x' }];
    assert.deepEqual((await screenTaskComments(task, comments)).map((c) => c.id), [1]);
    assert.deepEqual(task.heldComments.map((h) => h.author), ['b']);
    await screenTaskComments(task, comments);
    assert.equal(calls, 2);
  } finally {
    screenHooks.query = null;
    Object.assign(store, real);
  }
});
