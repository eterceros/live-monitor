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
  assert.equal(url, '/api/projects/p/tasks/1/chat?chatId=a%20b');
});
