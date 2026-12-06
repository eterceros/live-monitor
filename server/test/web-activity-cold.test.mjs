import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import es from '../../web/src/i18n/strings/es.js';
import en from '../../web/src/i18n/strings/en.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

// A cooled activity item (project chats only) arrives `cold: true` without its
// detail; opening it fetches that detail once. No web test runner: the wiring
// is pinned by reading the sources as text, like web-artifact.test.mjs does.
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const api = read('api.js');
const activity = read('components/ActivityGroup.jsx');

test('api.activityDetail GETs the project-chat detail route', () => {
  assert.match(api, /activityDetail: \(project, machine, chatId, itemId\) => get\(/);
  assert.match(api, /\/api\/projects\/\$\{encodeURIComponent\(project\)\}\/project-chats\/\$\{encodeURIComponent\(machine\)\}\/chats\/\$\{encodeURIComponent\(chatId\)\}\/activity\/\$\{encodeURIComponent\(itemId\)\}\/detail`/);
});

test('a cold item can be opened, and only an open one fetches', () => {
  assert.match(activity, /const hasDetail = Boolean\([^)]*raw\.cold\)/);
  assert.match(activity, /if \(!open \|\| !item\.cold \|\| fetched\.current\) return undefined;/);
});

test('only a project-chat owner asks for cold detail', () => {
  assert.match(activity, /owner\?\.kind === 'project'/);
  assert.match(activity, /api\.activityDetail\(owner\.project, owner\.machine, ctx\.chatId, item\.id\)/);
});

test('the fetched detail is laid over a copy, never onto the item prop', () => {
  assert.match(activity, /\{ \.\.\.raw, \.\.\.cold\.detail \}/);
  assert.doesNotMatch(activity, /raw\.(output|command|children|text)\s*=/);
  assert.doesNotMatch(activity, /Object\.assign\(raw/);
});

test('a cold agent is not backfilled', () => {
  assert.match(activity, /if \(!open \|\| !isAgent \|\| raw\.cold \|\| backfilled\.current/);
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
  const from = activity.indexOf('const READS');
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
