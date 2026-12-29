// The board's GETs fail on a refusal: a 401's body has none of the fields the
// panels read, and drawing it took the whole page down.
import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../../web/src/api.js';

const calls = {
  tasks: [], projects: [], machines: [], models: [], preview: [],
  log: ['p', 1], demo: ['p', 1], qa: ['p', 1], chat: [{ project: 'p', issue: 1 }, 'main'],
};

test('a refused, cut or foreign answer rejects; a good one arrives', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let url;
  const answer = (body, status = 200) => { globalThis.fetch = async (u) => { url = u; return new Response(body, { status }); }; };
  for (const [name, args] of Object.entries(calls)) {
    answer('{"error":"token"}', 401);
    await assert.rejects(api[name](...args), { message: 'token', status: 401 }, name);
    answer('<html>', 502);
    await assert.rejects(api[name](...args), { status: 502 }, name);
    answer('{"chat":[');
    await assert.rejects(api[name](...args), SyntaxError, name);
    answer('{"ok":1}');
    assert.deepEqual(await api[name](...args), { ok: 1 }, name);
  }
  await api.chat({ project: 'p', issue: 1 }, 'a b');
  assert.equal(url, '/api/projects/p/tasks/1/chat?chatId=a%20b&paged=1');
  await api.chat({ kind: 'project', project: 'p', machine: 'm' }, 'c', { before: 'm1' });
  assert.equal(url, '/api/projects/p/project-chats/m/chat?chatId=c&paged=1&before=m1');
});

test('a chat download is abandoned with its signal, and says when bytes arrive', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let sent;
  globalThis.fetch = (u, opts) => new Promise((resolve, reject) => {
    sent = opts.signal;
    opts.signal.addEventListener('abort', () => reject(new DOMException('gone', 'AbortError')));
  });
  const ctl = new AbortController();
  const gone = assert.rejects(api.chat({ project: 'p', issue: 1 }, 'c', { signal: ctl.signal }), { name: 'AbortError' });
  ctl.abort();
  await gone;
  assert.equal(sent.aborted, true);

  globalThis.fetch = async () => new Response('{"chat":[]}');
  let moved = 0;
  await api.chat({ project: 'p', issue: 1 }, 'c', { onProgress: () => { moved += 1; } });
  assert.ok(moved >= 2, 'the headers and the body');
});
