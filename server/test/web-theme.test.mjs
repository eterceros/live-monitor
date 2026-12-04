// The colour theme (web/src/theme.js): stored per browser, «system» resolved
// against prefers-color-scheme and followed live, applied as <html data-theme>
// and the browser's theme-color. The module only touches `localStorage`,
// `window` and `document` when called, so it runs here over small fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'src');

// ---- fakes: a storage, a window with events and matchMedia, a document ----
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const media = { matches: false, listeners: [], addEventListener(_, fn) { this.listeners.push(fn); } };
const winListeners = {};
globalThis.window = {
  matchMedia: () => media,
  addEventListener: (type, fn) => { (winListeners[type] ??= new Set()).add(fn); },
  removeEventListener: (type, fn) => winListeners[type]?.delete(fn),
  dispatchEvent: (e) => { for (const fn of winListeners[e.type] ?? []) fn(e); return true; },
};
const meta = { content: '#161b24', setAttribute(_, v) { this.content = v; } };
globalThis.document = { documentElement: { dataset: {} }, querySelector: () => meta };

const theme = await import('../../web/src/theme.js');
const html = document.documentElement;

test('the stored choice is validated: dark by default, unknown values ignored', () => {
  store.clear();
  assert.equal(theme.readTheme(), 'dark');
  store.set('hfsmon-theme', JSON.stringify('sepia'));
  assert.equal(theme.readTheme(), 'dark');
  store.set('hfsmon-theme', 'not json');
  assert.equal(theme.readTheme(), 'dark');
  assert.deepEqual(theme.THEME_OPTIONS, ['dark', 'light', 'system']);
});

test('resolveTheme maps the three choices to light or dark', () => {
  assert.equal(theme.resolveTheme('dark', true), 'dark');
  assert.equal(theme.resolveTheme('light', false), 'light');
  assert.equal(theme.resolveTheme('system', true), 'light');
  assert.equal(theme.resolveTheme('system', false), 'dark');
  assert.equal(theme.resolveTheme('bogus', true), 'dark');
});

test('writeTheme stores, applies data-theme and theme-color, and tells listeners', () => {
  store.clear();
  theme.bootTheme();
  assert.equal(html.dataset.theme, 'dark');
  let told = 0;
  const off = theme.onThemeChange(() => { told += 1; });
  theme.writeTheme('light');
  assert.equal(store.get('hfsmon-theme'), '"light"');
  assert.equal(html.dataset.theme, 'light');
  assert.equal(meta.content, theme.THEME_COLORS.light);
  assert.equal(told, 1);
  theme.writeTheme('purple');
  assert.equal(store.get('hfsmon-theme'), '"light"', 'a value not offered is not stored');
  off();
  theme.writeTheme('dark');
  assert.equal(told, 1, 'unsubscribed');
  assert.equal(html.dataset.theme, 'dark');
  assert.equal(meta.content, theme.THEME_COLORS.dark);
});

test('«system» follows the operating system live', () => {
  theme.writeTheme('system');
  media.matches = false;
  for (const fn of media.listeners) fn();
  assert.equal(html.dataset.theme, 'dark');
  media.matches = true;
  for (const fn of media.listeners) fn();
  assert.equal(html.dataset.theme, 'light');
  theme.writeTheme('dark');
  assert.equal(html.dataset.theme, 'dark', 'an explicit choice wins over the system');
});

test('main.jsx applies the theme right after the language, before the app', () => {
  const main = readFileSync(join(root, 'main.jsx'), 'utf8');
  const lang = main.indexOf("import './i18n/boot.js';");
  const boot = main.indexOf("import './themeBoot.js';");
  assert.ok(lang >= 0 && boot > lang, 'themeBoot.js after i18n/boot.js');
  assert.ok(boot < main.indexOf("import React"), 'before anything renders');
});
