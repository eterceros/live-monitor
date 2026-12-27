// The board's load: the snapshot over HTTP, the changes over the socket, and
// neither ever overwriting something newer (web/src/loadGuard.js, taskSeq.js).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createBoardLink, fetchSnapshot, EARLY_MS, SILENCE_MS, SLOW_MS } from '../../web/src/loadGuard.js';
import { heldSeq, noteSnapshot, noteTask, resetSeq } from '../../web/src/taskSeq.js';

const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
const task = (issue, seq, v) => ({ type: 'task', seq, task: { project: 'p', issue, v } });
const snap = (seq, v = seq) => ({ seq, tasks: [{ project: 'p', issue: 1, v }] });

/** A link over fake sockets and requests, with the clock in the test's hands. */
function rig(t) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  mock.method(console, 'warn', () => {});
  resetSeq();
  const sockets = [];
  const loads = [];
  const seen = [];
  const states = [];
  const link = createBoardLink({
    connect: () => {
      const ws = { closed: false, close() { this.closed = true; }, say(msg) { this.onmessage({ data: JSON.stringify(msg) }); } };
      sockets.push(ws);
      return ws;
    },
    load: (signal, moved) => new Promise((ok, fail) => { loads.push({ ok, fail, signal, moved }); }),
    handlers: {
      onLoadState: (s) => states.push(s),
      snapshot: (m) => seen.push(`snap ${m.seq}`),
      task: (m) => seen.push(`task ${m.task.issue}:${m.task.v}`),
      quota: (m) => seen.push(`quota ${m.state}`),
      chat: () => seen.push('chat'),
    },
  });
  t.after(() => { link.close(); mock.timers.reset(); mock.restoreAll(); });
  return { link, sockets, loads, seen, states, tick: (ms) => mock.timers.tick(ms) };
}

test('taskSeq: older is refused, the same or no seq is taken, a new snapshot starts over', () => {
  resetSeq();
  assert.equal(heldSeq('a'), null);
  assert.equal(noteSnapshot(10), true);
  assert.equal(noteTask('a', 9), false);
  assert.equal(noteTask('a', 10), true);
  assert.equal(noteTask('a', 12), true);
  assert.equal(noteTask('a', 11), false);
  assert.equal(heldSeq('a'), 12);
  assert.equal(heldSeq('b'), 10);
  assert.equal(noteTask('a', undefined), true);
  assert.equal(noteSnapshot(9), false);
  assert.equal(noteSnapshot(20), true);
  assert.equal(heldSeq('a'), 20);
});

test('asks over HTTP once the socket opens; changes wait and only the newer ones are replayed', async (t) => {
  const r = rig(t);
  assert.equal(r.loads.length, 0);
  r.sockets[0].onopen();
  assert.equal(r.loads.length, 1);
  r.sockets[0].say(task(1, 4, 'old'));
  r.sockets[0].say(task(2, 6, 'a'));
  r.sockets[0].say(task(2, 7, 'b'));
  r.sockets[0].say({ type: 'quota', state: 'x' });
  r.sockets[0].say({ type: 'chat' });
  assert.deepEqual(r.seen, ['chat']);
  r.loads[0].ok(snap(5));
  await flush();
  assert.deepEqual(r.seen, ['chat', 'snap 5', 'task 2:b', 'quota x']);
  r.sockets[0].say(task(2, 6, 'late'));
  r.sockets[0].say(task(2, 8, 'c'));
  assert.deepEqual(r.seen.slice(4), ['task 2:c']);
  assert.deepEqual(r.states, ['ok']);
  r.sockets[0].say({ type: 'snapshot', ...snap(3) });
  assert.equal(r.seen.length, 5, 'a broadcast from before the GET is dropped');
});

test('a snapshot over the socket wins over the HTTP answer that comes after it', async (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.sockets[0].say({ type: 'snapshot', ...snap(5) });
  r.sockets[0].say(task(1, 9, 'new'));
  r.loads[0].ok(snap(7));
  await flush();
  assert.deepEqual(r.seen, ['snap 5', 'task 1:new']);
  assert.equal(r.loads.length, 1);
});

test('says slow, then failed, and retries with a growing wait until it loads', async (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.tick(SLOW_MS);
  assert.deepEqual(r.states, ['slow']);
  assert.equal(r.loads[0].signal.aborted, false);
  r.loads[0].fail(new Error('HTTP 401'));
  await flush();
  assert.deepEqual(r.states, ['slow', 'failed']);
  r.tick(2000);
  assert.equal(r.loads.length, 2);
  r.loads[1].fail(new Error('x'));
  await flush();
  r.tick(3999);
  assert.equal(r.loads.length, 2);
  r.tick(1);
  r.loads[2].ok(snap(1));
  await flush();
  assert.equal(r.states.at(-1), 'ok');
  assert.deepEqual(r.seen, ['snap 1']);
  r.tick(SLOW_MS);
  assert.equal(r.states.at(-1), 'ok');
});

test('the socket never opens: loads anyway, and asks again once it does', async (t) => {
  const r = rig(t);
  r.tick(EARLY_MS);
  assert.equal(r.loads.length, 1);
  r.sockets[0].onopen();
  assert.equal(r.loads.length, 1, 'the download under way is left alone');
  r.sockets[0].say(task(1, 6, 'x'));
  r.loads[0].ok(snap(5));
  await flush();
  assert.deepEqual(r.seen, ['snap 5']);
  r.loads[1].ok(snap(5));
  await flush();
  assert.deepEqual(r.seen, ['snap 5', 'snap 5', 'task 1:x']);
  assert.equal(r.loads.length, 2);
});

test('a reconnection reloads, and a restarted board whose seq starts over is believed', async (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.loads[0].ok(snap(500));
  await flush();
  r.sockets[0].onclose();
  r.tick(2000);
  assert.equal(r.sockets.length, 2);
  r.sockets[1].onopen();
  r.loads[1].ok(snap(2));
  await flush();
  r.sockets[1].say(task(1, 3, 'n'));
  assert.deepEqual(r.seen, ['snap 500', 'snap 2', 'task 1:n']);
});

test('a reconnection whose reload is slow or fails says so, until it lands', async (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.loads[0].ok(snap(1));
  await flush();
  r.sockets[0].onclose();
  r.tick(2000);
  r.sockets[1].onopen();
  r.tick(SLOW_MS);
  assert.deepEqual(r.states, ['ok', 'slow']);
  r.loads[1].fail(new Error('HTTP 502'));
  await flush();
  assert.deepEqual(r.states, ['ok', 'slow', 'failed']);
  r.tick(2000);
  r.loads[2].ok(snap(2));
  await flush();
  assert.equal(r.states.at(-1), 'ok');
});

test('a refusal is told also when the socket closed first, and a cut link is not one', async (t) => {
  const refused = () => Object.assign(new Error('HTTP 401'), { status: 401 });
  const synced = async (t2) => {
    const r = rig(t2);
    r.sockets[0].onopen();
    r.loads[0].ok(snap(1));
    await flush();
    r.sockets[0].onclose();
    r.tick(2000);
    r.sockets[1].onopen(); // the token is wrong now: opens, and closes with 4401
    r.sockets[1].onclose();
    return r;
  };
  await t.test('refused while there is no socket', async (t2) => {
    const r = await synced(t2);
    r.loads[1].fail(refused());
    await flush();
    assert.deepEqual(r.states, ['ok', 'failed']);
    r.tick(4000);
    r.sockets[2].onopen();
    assert.equal(r.loads.length, 3, 'the next connection asks again');
    r.loads[2].ok(snap(2));
    await flush();
    assert.equal(r.states.at(-1), 'ok');
  });
  await t.test('refused once the next socket is open', async (t2) => {
    const r = await synced(t2);
    r.tick(4000);
    r.sockets[2].onopen();
    r.loads[1].fail(refused());
    await flush();
    assert.deepEqual(r.states, ['ok', 'failed']);
    assert.equal(r.loads.length, 3);
  });
  await t.test('the link was cut', async (t2) => {
    const r = await synced(t2);
    r.loads[1].fail(new Error('network'));
    await flush();
    assert.deepEqual(r.states, ['ok']);
  });
});

/** A first download, cut off from its connection after `ms`; the next one opens 2 s later. */
function reconnected(t, ms, moved = []) {
  const r = rig(t);
  r.sockets[0].onopen();
  for (const at of moved) { r.tick(at); r.loads[0].moved(); }
  r.tick(ms);
  r.sockets[0].onclose();
  r.tick(2000);
  assert.equal(r.loads[0].signal.aborted, false, 'it may still arrive while there is no connection');
  r.sockets[1].onopen();
  return r;
}

test('a new connection keeps a download that still moves, shows it and asks again', async (t) => {
  const r = reconnected(t, 1000, [20000]);
  // On a weak link the socket may drop again and again: the download goes on.
  for (let i = 1; i < 6; i += 1) {
    r.sockets[i].onclose();
    for (let s = 0; s < 10; s += 1) { r.loads[0].moved(); r.tick(1000); } // longer than any wait to reopen
    assert.equal(r.sockets.length, i + 2);
    r.sockets[i + 1].onopen();
  }
  assert.equal(r.loads[0].signal.aborted, false);
  assert.equal(r.loads.length, 1);
  r.sockets.at(-1).say(task(1, 6, 'x'));
  r.loads[0].ok(snap(5));
  await flush();
  assert.deepEqual(r.seen, ['snap 5'], 'provisional: the changes still wait');
  assert.equal(r.loads.length, 2);
  r.loads[1].ok(snap(5));
  await flush();
  assert.deepEqual(r.seen, ['snap 5', 'snap 5', 'task 1:x']);
});

test('a new connection drops a download that stalled or was never answered, and asks at once', async (t) => {
  for (const [ms, moved] of [[4000, [1000]], [9000, []]]) {
    await t.test(moved.length ? 'stalled' : 'no answer', async (t2) => {
      const r = reconnected(t2, ms, moved);
      assert.equal(r.loads[0].signal.aborted, true);
      assert.equal(r.loads.length, 2);
      r.loads[0].fail(new Error('aborted'));
      await flush();
      assert.equal(r.states.includes('failed'), false, 'the abort is not a failure');
      r.loads[0].moved();
      r.loads[1].ok(snap(5));
      await flush();
      assert.deepEqual(r.seen, ['snap 5']);
      assert.equal(r.loads.length, 2);
    });
  }
});

test('a kept download that stalls later, or fails, gives way to a new one', async (t) => {
  await t.test('stalls', (t2) => {
    const r = reconnected(t2, 1000, [1000]);
    assert.equal(r.loads.length, 1);
    r.tick(10000);
    assert.equal(r.loads[0].signal.aborted, true);
    assert.equal(r.loads.length, 2);
    r.tick(30000);
    assert.equal(r.loads[1].signal.aborted, false, 'its own connection: only IDLE_MS ends it');
  });
  await t.test('fails', async (t2) => {
    const r = reconnected(t2, 1000, [1000]);
    r.loads[0].fail(new Error('network'));
    await flush();
    assert.equal(r.loads.length, 2);
    assert.equal(r.states.includes('failed'), false);
  });
});

test('silence replaces the socket, a tick does not let it; the next wait is longer', async (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.loads[0].ok(snap(1));
  await flush();
  for (let i = 0; i < 8; i += 1) { r.tick(25000); r.sockets[0].say({ type: 'tick' }); }
  assert.equal(r.sockets.length, 1);
  r.tick(SILENCE_MS + 5000);
  assert.equal(r.sockets.length, 2);
  assert.equal(r.sockets[0].closed, true);
  r.sockets[0].say(task(1, 99, 'ghost'));
  assert.equal(r.seen.length, 1);
  r.tick(SILENCE_MS + 5000); // never said a word
  assert.equal(r.sockets.length, 3);
  r.tick(SILENCE_MS + 5000);
  assert.equal(r.sockets.length, 3);
  r.tick(SILENCE_MS);
  assert.equal(r.sockets.length, 4);
});

test('a board from before ticks may stay quiet', (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.sockets[0].say({ type: 'snapshot', tasks: [] });
  r.tick(SILENCE_MS * 5);
  assert.equal(r.sockets.length, 1);
});

test('coming back to the front replaces a stale socket, and not a live one', (t) => {
  const doc = new EventTarget();
  doc.visibilityState = 'visible';
  globalThis.document = doc;
  t.after(() => { delete globalThis.document; });
  const r = rig(t);
  r.sockets[0].onopen();
  r.tick(30000);
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(r.sockets.length, 1);
  r.tick(10000);
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(r.sockets.length, 2);
  r.sockets[1].onclose();
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(r.sockets.length, 3, 'a pending reconnection does not wait');
  r.tick(2000);
  assert.equal(r.sockets.length, 3);
});

test('close() stops the request and every timer', async (t) => {
  const r = rig(t);
  r.sockets[0].onopen();
  r.link.close();
  assert.equal(r.loads[0].signal.aborted, true);
  r.loads[0].fail(new Error('aborted'));
  r.sockets[0].onclose();
  await flush();
  r.tick(10 * 60 * 1000);
  assert.equal(r.sockets.length, 1);
  assert.equal(r.loads.length, 1);
  assert.deepEqual(r.states, []);
});

test('fetchSnapshot refuses what is not a snapshot, and gives up only when no byte arrives', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const answer = (body, status = 200) => { globalThis.fetch = async () => new Response(body, { status }); };
  answer('{"error":"token"}', 401);
  await assert.rejects(fetchSnapshot('/x', {}), { status: 401 });
  answer('{"error":"no"}');
  await assert.rejects(fetchSnapshot('/x', {}), { message: 'not a snapshot', status: 200 });
  answer('<html>');
  await assert.rejects(fetchSnapshot('/x', {}), { status: 200 });

  const parts = ['{"seq":3,', '"tasks":', '[{"v":"ñ"}]', '}'].map((p) => new TextEncoder().encode(p));
  const stream = (stallAt) => {
    globalThis.fetch = async (_url, { signal }) => {
      let i = 0;
      return new Response(new ReadableStream({
        start(c) { signal.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* done */ } }); },
        async pull(c) {
          if (i === stallAt) return new Promise(() => {});
          await new Promise((ok) => { setTimeout(ok, 60); });
          if (i < parts.length) c.enqueue(parts[i++]); else c.close();
        },
      }));
    };
  };
  stream(-1); // 300 ms in all, against 200 without a byte
  let moves = 0;
  assert.deepEqual(await fetchSnapshot('/x', {}, { idleMs: 200, onProgress: () => { moves += 1; } }), { seq: 3, tasks: [{ v: 'ñ' }] });
  assert.equal(moves, 1 + parts.length, 'the answer, and each piece');
  stream(2);
  await assert.rejects(fetchSnapshot('/x', {}, { idleMs: 200 }), { message: 'aborted', timeout: true });
});
