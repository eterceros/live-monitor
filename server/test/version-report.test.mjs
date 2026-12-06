// The version report: the running commit, how far behind origin/main, and a pending restart.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upgradeHooks } from '../src/upgrade.js';
import { versionReport } from '../src/version.js';
import es from '../../web/src/i18n/strings/es.js';
import en from '../../web/src/i18n/strings/en.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const web = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'src');

function fakeGit({ head = A, origin = B, behind = '3', fail = [] } = {}) {
  const calls = [];
  const git = async (args) => {
    calls.push(args.join(' '));
    const key = args[0];
    if (fail.includes(key)) return { ok: false, stdout: '', stderr: 'x' };
    if (key === 'fetch') return { ok: true, stdout: '', stderr: '' };
    if (key === 'rev-parse') return { ok: true, stdout: `${args.includes('origin/main') ? origin : head}\n`, stderr: '' };
    if (key === 'log') return { ok: true, stdout: 'abc1234\t2026-01-01T00:00:00Z\tsubject here\n', stderr: '' };
    if (key === 'rev-list') return { ok: true, stdout: `${behind}\n`, stderr: '' };
    return { ok: false, stdout: '', stderr: '' };
  };
  return { git, calls };
}

test('the report names the board commit and how many commits it lacks', async () => {
  const orig = upgradeHooks.git;
  const { git } = fakeGit();
  upgradeHooks.git = git;
  try {
    const r = await versionReport();
    assert.equal(r.originMain, B);
    assert.equal(r.board.diskCommit, A);
    assert.equal(typeof r.board.restartPending, 'boolean');
    assert.ok(Array.isArray(r.runners));
    // The checkout this test runs in has a real boot commit, so `behind` comes from rev-list.
    if (r.board.commit) assert.equal(r.board.behind, 3);
  } finally { upgradeHooks.git = orig; }
});

test('without origin/main nothing is counted, and nothing throws', async () => {
  const orig = upgradeHooks.git;
  upgradeHooks.git = fakeGit({ fail: ['rev-parse', 'rev-list'] }).git;
  try {
    const r = await versionReport();
    assert.equal(r.originMain, null);
    assert.equal(r.board.behind, null);
    assert.equal(r.board.restartPending, false);
  } finally { upgradeHooks.git = orig; }
});

test('the route and the menu are wired, with the strings in all four languages', () => {
  const index = readFileSync(join(web, '..', '..', 'server', 'src', 'index.js'), 'utf8');
  assert.match(index, /app\.get\('\/api\/version'/);
  const menu = readFileSync(join(web, 'components', 'topbar', 'SettingsMenu.jsx'), 'utf8');
  assert.match(menu, /<VersionRows /);
  assert.match(menu, /api\.version\(\)/);
  for (const [name, l] of Object.entries({ es, en, fr, de })) {
    const s = l.topbar.settings;
    for (const k of ['versionTitle', 'versionBoard', 'versionUnknown', 'versionCurrent', 'versionWarn', 'versionRestart', 'versionOffline']) {
      assert.equal(typeof s[k], 'string', `${name}.${k}`);
    }
    assert.ok(s.versionBehind.one && s.versionBehind.other, `${name}.versionBehind`);
  }
  assert.match(es.topbar.settings.versionWarn, /^tienes \{text\}/);
});

test('an uncounted `behind` reads as unknown, never as up to date', () => {
  const menu = readFileSync(join(web, 'components', 'topbar', 'SettingsMenu.jsx'), 'utf8');
  assert.match(menu, /behind == null \? S\.versionUnknown/);
});
