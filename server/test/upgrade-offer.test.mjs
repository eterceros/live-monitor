// The «Buscar actualizaciones» decision and the automatic offer's gates, as pure
// functions (the web has no test runner; see restart-outcome.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoOfferBlocked, installsNewSdk, manualCheckOutcome, localBlockers, selfUpdateMode, blockerText, cleanLogLine,
} from '../../web/src/upgradeOffer.js';

const T0 = '2026-10-08T10:00:00.000Z';
const T1 = '2026-10-08T10:05:00.000Z';
const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const sdkBehind = { current: '0.3.294', latest: '0.3.300', behind: true, installable: true, manual: false, cli: '2.1.300' };
const state = (over = {}) => ({
  checkedAt: T1, sdk: sdkBehind, machines: {}, job: null, settings: {}, ...over,
});

test('the automatic offer shows for a newer, installable SDK', () => {
  assert.equal(autoOfferBlocked(state(), NOW), false);
});

test('the automatic offer is blocked by nothing newer, skipped, seen, a live snooze or a job', () => {
  assert.equal(autoOfferBlocked(null, NOW), true);
  assert.equal(autoOfferBlocked(state({ checkedAt: null }), NOW), true);
  assert.equal(autoOfferBlocked(state({ sdk: { ...sdkBehind, behind: false } }), NOW), true);
  assert.equal(autoOfferBlocked(state({ sdk: { ...sdkBehind, manual: true } }), NOW), true);
  assert.equal(autoOfferBlocked(state({ settings: { skipped: '0.3.300' } }), NOW), true);
  assert.equal(autoOfferBlocked(state({ settings: { seen: '0.3.300' } }), NOW), true);
  assert.equal(autoOfferBlocked(state({ settings: { snoozedUntil: '2026-10-09T10:00:00.000Z' } }), NOW), true);
  assert.equal(autoOfferBlocked(state({ job: { state: 'running' } }), NOW), true);
  assert.equal(autoOfferBlocked(state({ job: { state: 'failed', acknowledged: false, target: { sdk: '0.3.300' } } }), NOW), true);
});

test('an expired snooze no longer blocks the automatic offer', () => {
  assert.equal(autoOfferBlocked(state({ settings: { snoozedUntil: '2026-10-08T09:00:00.000Z' } }), NOW), false);
});

test('a manual check offers a newer SDK even right after «Más tarde», a skip or a seen mark', () => {
  const snoozed = state({ settings: { snoozedUntil: '2026-10-09T10:00:00.000Z', skipped: '0.3.300', seen: '0.3.300' } });
  assert.equal(autoOfferBlocked(snoozed, NOW), true, 'the automatic path stays blocked');
  const out = manualCheckOutcome({ checkedAt: T0 }, snoozed);
  assert.equal(out.kind, 'offer');
  assert.equal(out.sdk.latest, '0.3.300');
});

test('a manual check with nothing newer reports the versions it found', () => {
  const next = state({
    sdk: { current: '0.3.300', latest: '0.3.300', behind: false, installable: true, manual: false, cli: '2.1.300' },
    machines: { 'runner-1': { claude: '2.1.300', ok: true }, laptop: { claude: '2.1.294', ok: false } },
  });
  const out = manualCheckOutcome({ checkedAt: T0 }, next);
  assert.equal(out.kind, 'uptodate');
  assert.deepEqual(out.versions, {
    sdk: '0.3.300', latest: '0.3.300', cli: '2.1.300',
    machines: [{ name: 'runner-1', claude: '2.1.300', ok: true }, { name: 'laptop', claude: '2.1.294', ok: false }],
  });
});

test('a newer SDK the board cannot install is reported, not offered', () => {
  const out = manualCheckOutcome(null, state({ sdk: { ...sdkBehind, manual: true } }));
  assert.deepEqual(out, { kind: 'manual', current: '0.3.294', latest: '0.3.300' });
});

test('an upgrade already running opens its detail instead of a new offer', () => {
  assert.deepEqual(manualCheckOutcome({ checkedAt: T0 }, state({ job: { state: 'running' } })), { kind: 'job' });
});

test('a check that did not advance checkedAt is an error (the server swallowed the failure)', () => {
  const out = manualCheckOutcome({ checkedAt: T1 }, state({ checkedAt: T1 }));
  assert.equal(out.kind, 'error');
});

test('an unreachable registry (no latest) and an empty answer are errors', () => {
  assert.equal(manualCheckOutcome({ checkedAt: T0 }, state({ sdk: { ...sdkBehind, latest: null, behind: false } })).kind, 'error');
  assert.equal(manualCheckOutcome({ checkedAt: T0 }, null).kind, 'error');
  assert.equal(manualCheckOutcome({ checkedAt: T0 }, state({ checkedAt: null })).kind, 'error');
});

test('the first check ever (no previous state) is judged on its own', () => {
  assert.equal(manualCheckOutcome(null, state()).kind, 'offer');
});

test('the automatic offer waits on a board that cannot update itself, or until origin/main pins the version on Linux', () => {
  assert.equal(autoOfferBlocked(state({ selfUpdate: { mode: 'windows' } }), NOW), false);
  assert.equal(autoOfferBlocked(state({ selfUpdate: { mode: 'none', reason: 'no_unit' } }), NOW), true);
  const follow = { mode: 'follow', unit: 'live-monitor-board.service' };
  assert.equal(autoOfferBlocked(state({ selfUpdate: follow, git: { originSdk: '0.3.294' } }), NOW), true, 'the Windows board has not pushed the bump');
  assert.equal(autoOfferBlocked(state({ selfUpdate: follow, git: null }), NOW), true, 'nothing known about origin/main');
  assert.equal(autoOfferBlocked(state({ selfUpdate: follow, git: { originSdk: '0.3.300' } }), NOW), false);
});

test('selfUpdateMode: what the server says, and Windows for a server too old to say', () => {
  assert.equal(selfUpdateMode(state()), 'windows');
  assert.equal(selfUpdateMode(state({ selfUpdate: { mode: 'follow' } })), 'follow');
  assert.equal(selfUpdateMode(null), 'windows');
});

test('localBlockers: a Linux board also shows local commits and an origin/main without the bump', () => {
  const git = { branch: 'main', dirty: [], unpushed: 2, originMain: 'a'.repeat(40), originSdk: '0.3.294' };
  const codes = (u, installs) => localBlockers(u, installs).map((b) => b.code);
  assert.deepEqual(codes(state({ git })), [], 'Windows: upgrade.ps1 pushes those commits itself');
  const follow = state({ git, selfUpdate: { mode: 'follow' } });
  assert.deepEqual(codes(follow), ['unpushed', 'bump']);
  assert.match(localBlockers(follow).at(-1).text, /0\.3\.294.*0\.3\.300/);
  assert.deepEqual(codes(follow, false), [], 'a runner-only job needs neither');
  assert.deepEqual(codes(state({ git: { ...git, unpushed: 0, originSdk: '0.3.300' }, selfUpdate: { mode: 'follow' } })), []);
  assert.deepEqual(codes(state({ git: { ...git, branch: 'dev', dirty: ['x'] }, selfUpdate: { mode: 'follow' } })), ['branch', 'dirty', 'unpushed', 'bump']);
});

test('finishing es un trabajo en marcha, y código nuevo con el mismo SDK se ofrece', () => {
  const sdk = { current: '0.3.1', latest: '0.3.1', behind: false, installable: true, manual: false };
  const next = { checkedAt: '2026-01-02T00:00:00Z', sdk, git: { codeBehind: true } };
  assert.equal(manualCheckOutcome(null, next).kind, 'code');
  assert.equal(manualCheckOutcome(null, { ...next, git: { codeBehind: false } }).kind, 'uptodate');
  assert.equal(manualCheckOutcome(null, { ...next, job: { state: 'finishing' } }).kind, 'job');
  assert.deepEqual(localBlockers({ ...next, git: { codeBehind: true, unpushed: 2 } }, false).map((b) => b.code), ['unpushed']);
});

test('a Linux board installs a newer SDK only once origin/main pins it; before that new code is code-only', () => {
  const follow = (git) => state({ selfUpdate: { mode: 'follow' }, git });
  const unpinned = follow({ codeBehind: true, originSdk: '0.3.294', originMain: 'x' });
  assert.equal(installsNewSdk(unpinned), false);
  assert.deepEqual(localBlockers(unpinned, false), []);
  assert.equal(installsNewSdk(follow({ codeBehind: false, originSdk: '0.3.300' })), true);
  assert.equal(installsNewSdk(follow({ codeBehind: false, originSdk: '0.3.294' })), true, 'no new code: the bump blocker speaks');
  assert.equal(installsNewSdk(state({ git: { codeBehind: true } })), true, 'a Windows board installs it itself');
});

test('new code alone is reported as code, never as an SDK offer', () => {
  const same = { ...sdkBehind, current: '0.3.300', behind: false };
  assert.equal(manualCheckOutcome(null, state({ sdk: same, git: { codeBehind: true } })).kind, 'code');
  const unpinned = state({ selfUpdate: { mode: 'follow' }, git: { codeBehind: true, originSdk: '0.3.294' } });
  assert.equal(manualCheckOutcome(null, unpinned).kind, 'code');
  assert.equal(manualCheckOutcome(null, state({ git: { codeBehind: true } })).kind, 'offer', 'a real SDK is still offered');
});

test('a precheck refusal is told by its code, and an unknown one keeps the server text', () => {
  assert.equal(blockerText({ code: 'unpushed_commits', count: 1, text: '1 local commit(s)' }, {}).includes('commit(s)'), false);
  assert.match(blockerText({ code: 'missing_tool', tool: 'npm', text: 'x' }, {}), /npm/);
  assert.match(blockerText({ code: 'fetch_failed', text: 'git fetch origin main failed: fatal: no route' }, {}), /fatal: no route$/);
  assert.equal(blockerText({ code: 'something_else', text: 'as the server says' }, {}), 'as the server says');
});

test('a log line loses its colour codes and earlier redraws', () => {
  assert.equal(cleanLogLine('10%\r\u001b[32mdone\u001b[0m\r'), 'done');
});

test('localBlockers: an unreachable origin is listed before the button is pressed, for a job that fetches', () => {
  const up = { ...state(), git: { branch: 'main', codeBehind: true, fetchError: 'fatal: unable to access\nfatal: Could not resolve host: github.com' } };
  const list = localBlockers(up, false);
  assert.deepEqual(list.map((b) => b.code), ['fetch_failed']);
  assert.match(list[0].text, /Could not resolve host/);
  assert.doesNotMatch(list[0].text, /unable to access/);
  // A runner-only job never fetches the board's own origin.
  assert.deepEqual(localBlockers({ ...up, git: { ...up.git, codeBehind: false } }, false), []);
});

test('localBlockers: on Windows an SDK update is not blocked by an unreachable origin', () => {
  const up = { ...state(), selfUpdate: { mode: 'windows' }, git: { branch: 'main', codeBehind: true, fetchError: 'fatal: Could not resolve host: github.com' } };
  assert.deepEqual(localBlockers(up, true).map((b) => b.code), []);
  assert.deepEqual(localBlockers(up, false).map((b) => b.code), ['fetch_failed']);
});
