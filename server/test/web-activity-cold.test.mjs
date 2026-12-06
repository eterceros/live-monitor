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
  assert.match(activity, /const item = cold\?\.state === 'ok' \? \{ \.\.\.raw, \.\.\.cold\.detail \} : raw;/);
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
