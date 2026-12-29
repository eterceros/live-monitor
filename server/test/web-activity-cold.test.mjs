import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import es from '../../web/src/i18n/strings/es.js';
import en from '../../web/src/i18n/strings/en.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

// A finished activity item arrives `cold: true` without its detail; opening it fetches that detail once. No web test runner: the wiring
// is pinned by reading the sources as text, like web-artifact.test.mjs does.
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const api = read('api.js');
const activity = read('components/ActivityGroup.jsx');

test('api.activityDetail GETs the detail route of the chat\'s owner', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const urls = [];
  globalThis.fetch = async (u) => { urls.push(u); return new Response('{"detail":{}}'); };
  const { api: calls } = await import('../../web/src/api.js');
  await calls.activityDetail({ kind: 'project', project: 'p', machine: 'm' }, 'c', 'i/1');
  await calls.activityDetail({ project: 'p', issue: 7 }, 'c', 'i1');
  assert.deepEqual(urls, [
    '/api/projects/p/project-chats/m/chats/c/activity/i%2F1/detail',
    '/api/projects/p/tasks/7/chats/c/activity/i1/detail',
  ]);
});

test('a cold item can be opened, and only an open one fetches', () => {
  assert.match(activity, /const hasDetail = Boolean\([^)]*raw\.cold\)/);
  assert.match(activity, /if \(!open \|\| !item\.cold \|\| fetched\.current\) return undefined;/);
});

test('a task and a project chat ask for cold detail, each by its own address', () => {
  assert.match(activity, /owner\.kind === 'project' \? owner\.machine : owner\.issue/);
  assert.match(activity, /api\.activityDetail\(owner, ctx\.chatId, item\.id\)/);
});

test('the fetched detail is laid over a copy, never onto the item prop', () => {
  assert.match(activity, /\{ \.\.\.raw, \.\.\.cold\.detail \}/);
  assert.doesNotMatch(activity, /raw\.(output|command|children|text)\s*=/);
  assert.doesNotMatch(activity, /Object\.assign\(raw/);
});

test('an agent in the cold store is not backfilled; one still in the chat is', () => {
  assert.match(activity, /if \(!open \|\| !isAgent \|\| \(raw\.cold && !raw\.lazy\) \|\| backfilled\.current/);
});

test('loading and failure show translated lines', () => {
  assert.match(activity, /cold\?\.state === 'loading' && <p className="ac-dim">\{t\.chat\.activity\.loadingDetail\}<\/p>/);
  assert.match(activity, /cold\?\.state === 'error' && <p className="ac-dim" role="status">\{t\.chat\.activity\.detailUnavailable\}<\/p>/);
  for (const table of [es, en, fr, de]) {
    assert.equal(typeof table.chat.activity.loadingDetail, 'string');
    assert.equal(typeof table.chat.activity.detailUnavailable, 'string');
  }
});

test('the overlay and the loading/error lines only hold while the item is cold', () => {
  assert.match(activity, /const item = raw\.cold && cold\?\.state === 'ok' \? \{ \.\.\.raw, \.\.\.cold\.detail \} : raw;/);
  // Warmed (or warmed mid-fetch): the hook hands back nothing.
  assert.match(activity, /return item\.cold \? cold : null;/);
});

test('warming forgets the snapshot, so a later cooling fetches afresh', () => {
  assert.match(activity, /if \(item\.cold\) return;\s*fetched\.current = false;\s*setCold\(null\);\s*\}, \[item\.cold\]\);/);
});

test('a fetched detail with nothing to draw says so', () => {
  assert.match(activity, /const emptyCold = cold\?\.state === 'ok' && !\(/);
  assert.match(activity, /\{emptyCold && <p className="ac-dim">\{t\.chat\.activity\.noDetail\}<\/p>\}/);
  for (const table of [es, en, fr, de]) assert.equal(typeof table.chat.activity.noDetail, 'string');
});

// The head's counting, lifted out of the component source and run: a cooled
// item without children must read the same as it did before cooling.
const summarize = (() => {
  const from = activity.indexOf('const isWaiting');
  const to = activity.indexOf('/** Seconds between two stamps');
  assert.ok(from > 0 && to > from, 'summarize source not found');
  return new Function(`${activity.slice(from, to)}\nreturn summarize;`)();
})();

test('a cooled item counts its stripped subtree through coldCounts', () => {
  const tree = {
    items: [{
      id: 'a', kind: 'agent', status: 'done', hiddenChildren: 2,
      children: [
        { id: 'r', kind: 'tool', name: 'Read', status: 'done' },
        { id: 'b', kind: 'agent', status: 'error', hiddenChildren: 3, children: [
          { id: 'x', kind: 'bash', status: 'error' },
        ] },
      ],
    }, { id: 't', kind: 'tool', name: 'Grep', status: 'done' }],
  };
  const hot = summarize(tree);
  const { children, ...light } = tree.items[0];
  // What the server must send: the stripped descendants only, not the item.
  const cooled = { items: [{ ...light, cold: true, coldCounts: { tools: 6, agents: 1, failed: 2 } }, tree.items[1]] };
  const s = summarize(cooled);
  assert.equal(s.tools, hot.tools);
  assert.deepEqual(s.agents, hot.agents);
  assert.equal(s.failed, hot.failed);
  // Warmed back (children present): counters are ignored, no double count.
  assert.deepEqual(summarize({ items: [{ ...tree.items[0], cold: true, coldCounts: { tools: 6, agents: 1, failed: 2 } }, tree.items[1]] }).tools, hot.tools);
  // Older cold items without counters still render.
  assert.equal(summarize({ items: [{ ...light, cold: true }] }).tools, 3);
});

test('a 503 (the cold file is there but cannot be read now) says «try again», and the next open asks again', () => {
  assert.match(activity, /\.catch\(\(e\) => \{ if \(live\) setCold\(\{ state: e\?\.status === 503 \? 'busy' : 'error' \}\); \}\)/);
  assert.match(activity, /cold\?\.state === 'busy' && <p className="ac-dim" role="status">\{t\.chat\.activity\.detailBusy\}<\/p>/);
  // Only a 200 marks it fetched: a 503 (or a 404) leaves the next open free to ask.
  assert.match(activity, /\.then\(\(r\) => \{ if \(!live\) return; fetched\.current = true;/);
  assert.doesNotMatch(activity, /\.catch\([^)]*fetched\.current = true/);
  for (const table of [es, en, fr, de]) assert.equal(typeof table.chat.activity.detailBusy, 'string');
  assert.notEqual(en.chat.activity.detailBusy, en.chat.activity.detailUnavailable);
});

// The server's counts (`coldCountsOf`) fed to the web's head (`summarize`),
// both run for real: a turn reads the same before and after cooling.
test('server coldCountsOf + web summarize: the folded line is the same hot and cold', async () => {
  const { coldCountsOf, DETAIL_FIELDS } = await import('../src/coldstore.js');
  const agent = {
    id: 'a', kind: 'agent', status: 'done', hiddenChildren: 4, output: 'r', text: 'n',
    children: [
      { id: 'r1', kind: 'tool', status: 'done' },
      { id: 'b', kind: 'agent', status: 'done', hiddenChildren: 2, children: [{ id: 'x', kind: 'bash', status: 'error' }, { id: 'y', kind: 'tool', status: 'done' }] },
      { id: 'e', kind: 'tool', status: 'error' },
    ],
  };
  const tree = { items: [agent, { id: 'g', kind: 'tool', status: 'done', output: 'o' }] };
  const hot = summarize(tree);
  const cool = (i) => {
    const c = { ...i, cold: true, coldCounts: coldCountsOf(i) };
    for (const f of DETAIL_FIELDS) delete c[f];
    return c;
  };
  const cold = summarize({ items: tree.items.map(cool) });
  assert.deepEqual({ tools: cold.tools, agents: cold.agents, failed: cold.failed }, { tools: hot.tools, agents: hot.agents, failed: hot.failed });
});
