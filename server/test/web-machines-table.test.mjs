import './isolate.mjs';
// What the machines table decides about each box (web/src/projectMachines.js),
// and, as source text, the places that open it when a use is blocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  arrangeRows, authorisedNow, blockedAction, blockedReason, cellOf, changesOf, headerOf, initialDraft, rerunOf, setCell, setColumn,
} from '../../web/src/projectMachines.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

const idle = { status: 'idle', step: null, error: null, code: null, skipped: null };
/** A runner with no copy, never asked about. */
const row = (over = {}) => ({
  machine: 'devbox', kind: 'runner', authorised: null, present: false, checkout: 'missing', repoPath: '/home/u/src/app',
  nodeModules: null, installer: 'npm', noLockfile: null, installOutcome: null, install: null, job: idle, ...over,
});
const ready = (over = {}) => row({ checkout: 'ready', present: true, authorised: true, nodeModules: false, ...over });
const local = (over = {}) => ready({ machine: 'laptop', kind: 'local', authorised: null, ...over });
const cell = (checked, enabled, note = null) => ({ checked, enabled, note });
const seen = (r, column, draft) => {
  const c = cellOf(r, column, draft);
  return c && cell(c.checked, c.enabled, c.note);
};

test('take: a copy that is there, or something else at its path, is greyed', () => {
  const draft = { devbox: { take: false } };
  assert.deepEqual(seen(ready(), 'take', draft), cell(true, false, 'already'), 'what exists is never asked again');
  for (const checkout of ['incomplete', 'wrong_origin']) {
    assert.deepEqual(seen(row({ checkout, authorised: true }), 'take', {}), cell(false, false, 'elsewhere'), checkout);
  }
  for (const status of ['queued', 'running']) {
    assert.deepEqual(seen(row({ job: { status } }), 'take', {}), cell(true, false, 'progress'), status);
  }
  assert.equal(cellOf(local(), 'take', {}), null, 'the board’s own machine has no take cell');
});

test('take: without a copy it follows the permission, and an offline runner can be allowed', () => {
  assert.deepEqual(seen(row(), 'take', {}), cell(false, true));
  assert.deepEqual(seen(row({ authorised: false }), 'take', {}), cell(false, true));
  assert.deepEqual(seen(row({ authorised: true }), 'take', {}), cell(true, true));
  assert.deepEqual(seen(row({ authorised: true }), 'take', { devbox: { take: false } }), cell(false, true));
  assert.deepEqual(seen(row({ checkout: null }), 'take', {}), cell(false, true, 'offline'));
});

test('install: only where the project is, or is being taken', () => {
  assert.deepEqual(seen(row({ install: 'yes' }), 'install', {}), cell(false, false, 'needsTake'));
  assert.deepEqual(seen(row({ install: 'yes' }), 'install', { devbox: { take: true } }), cell(true, true));
  assert.deepEqual(seen(row({ authorised: true }), 'install', {}), cell(false, true));
  assert.deepEqual(seen(ready(), 'install', { devbox: { install: 'yes' } }), cell(true, true));
  assert.deepEqual(seen(local(), 'install', {}), cell(false, true));
  assert.equal(cellOf(local({ checkout: 'missing' }), 'install', {}).enabled, false);
  assert.equal(cellOf(row({ checkout: 'wrong_origin' }), 'install', {}).enabled, false);
});

test('install: never repeated, and never over a node_modules unless pnpm finishes its own', () => {
  const draft = { devbox: { install: 'yes' } };
  assert.deepEqual(seen(ready({ nodeModules: true }), 'install', draft), cell(true, false, 'already'));
  assert.deepEqual(seen(ready({ noLockfile: true }), 'install', draft), cell(false, false, 'nothing'));
  assert.deepEqual(seen(ready({ installOutcome: 'nothing' }), 'install', draft), cell(false, false, 'nothing'));
  const failed = { nodeModules: true, installOutcome: 'failed', install: 'yes' };
  assert.deepEqual(seen(ready({ ...failed, installer: 'npm' }), 'install', draft), cell(false, false, 'manual'));
  // The retry starts unticked, so ticking it is a change even over a saved yes.
  const pnpm = ready({ ...failed, installer: 'pnpm' });
  assert.deepEqual(seen(pnpm, 'install', {}), cell(false, true, 'retry'));
  assert.deepEqual(changesOf([pnpm], draft), { devbox: { install: 'yes' } });
  assert.deepEqual(seen(ready({ job: { status: 'running', step: 'install' }, install: 'yes' }), 'install', {}), cell(true, false, 'progress'));
});

test('«All» ticks, mixes and disables over the enabled cells of the runners only', () => {
  const rows = [row({ machine: 'a' }), row({ machine: 'b', authorised: true }), ready({ machine: 'c' }), local()];
  assert.deepEqual(headerOf(rows, 'take', {}), { checked: false, indeterminate: true, disabled: false });
  const all = setColumn(rows, 'take', {}, true);
  assert.deepEqual(all, { a: { take: true }, b: { take: true } }, 'the greyed copy and this machine are left alone');
  assert.deepEqual(headerOf(rows, 'take', all), { checked: true, indeterminate: false, disabled: false });
  assert.deepEqual(headerOf(rows, 'take', setColumn(rows, 'take', all, false)), { checked: false, indeterminate: false, disabled: false });
  assert.deepEqual(headerOf([ready({ machine: 'c' }), local()], 'take', {}), { checked: false, indeterminate: false, disabled: true });
  // Install counts what take has opened, and never this machine.
  const installAll = setColumn(rows, 'install', all, true);
  assert.deepEqual(Object.keys(installAll).sort(), ['a', 'b', 'c']);
  assert.equal(installAll.laptop, undefined);
  assert.equal(headerOf(rows, 'install', installAll).checked, true);
  assert.equal(headerOf([row({ machine: 'a' })], 'install', {}).disabled, true);
});

test('Confirm sends only what changed, plus the ticked take of the blocked runner', () => {
  const rows = [row({ machine: 'a' }), row({ machine: 'b', authorised: true, install: 'yes' }), local({ install: 'yes' })];
  assert.deepEqual(changesOf(rows, {}), {});
  // Clicked and clicked back is no change.
  assert.deepEqual(changesOf(rows, setCell(setCell({}, 'a', 'take', true), 'a', 'take', false)), {});
  // Taking back the permission of an allowed runner with no copy is sent.
  assert.deepEqual(changesOf(rows, setCell({}, 'b', 'take', false)), { b: { take: false } });
  assert.deepEqual(changesOf(rows, setCell({}, 'laptop', 'install', false)), { laptop: { install: 'no' } });
  assert.deepEqual(initialDraft(null), {});
  assert.deepEqual(changesOf(rows, initialDraft('a'), 'a'), { a: { take: true } });
  assert.deepEqual(changesOf(rows, initialDraft('b'), 'b'), { b: { take: true } }, 'already allowed: sent, so the clone starts');
  assert.deepEqual(changesOf(rows, setCell(initialDraft('a'), 'a', 'take', false), 'a'), {}, 'an unticked preselection is nothing');
  // A box that went grey after it was clicked is not sent.
  assert.deepEqual(changesOf([ready({ machine: 'a', nodeModules: true })], { a: { take: true, install: 'yes' } }, 'a'), {});
});

test('a saved answer can run again from its own button', () => {
  assert.deepEqual(rerunOf(ready({ install: 'yes' })), { install: 'yes' });
  assert.deepEqual(rerunOf(local({ install: 'yes' })), { install: 'yes' });
  const failedClone = row({ authorised: true, job: { status: 'failed', error: 'boom' } });
  assert.deepEqual(rerunOf(failedClone), { take: true });
  assert.deepEqual(rerunOf({ ...failedClone, install: 'yes' }), { take: true, install: 'yes' });
  assert.equal(rerunOf({ ...failedClone, authorised: false }), null);
  assert.equal(rerunOf(ready({ install: 'yes', nodeModules: true })), null);
  assert.equal(rerunOf(ready({ install: 'yes', noLockfile: true })), null);
  assert.equal(rerunOf(ready({ install: 'yes' }), { devbox: { install: 'no' } }), null);
  assert.equal(rerunOf(ready({ install: 'yes', job: { status: 'queued' } })), null);
});

test('the blocked runner comes first and survives the search; this machine is apart', () => {
  const rows = [local(), row({ machine: 'alpha' }), row({ machine: 'beta' }), row({ machine: 'gamma' })];
  const names = (a) => a.runners.map((r) => r.machine);
  assert.deepEqual(names(arrangeRows(rows, 'gamma')), ['gamma', 'alpha', 'beta']);
  assert.deepEqual(names(arrangeRows(rows, 'gamma', ' BET ')), ['gamma', 'beta']);
  assert.deepEqual(names(arrangeRows(rows, null, 'zzz')), []);
  assert.deepEqual(arrangeRows(rows, null, 'zzz').local.map((r) => r.machine), ['laptop']);
});

test('what was blocked goes on only when its runner ended up allowed', () => {
  const answer = (over, outcome = 'started') => ({ results: { devbox: { outcome } }, machines: [row(over)] });
  assert.equal(authorisedNow(answer({ authorised: true }), 'devbox'), true);
  assert.equal(authorisedNow(answer({ authorised: true }, 'saved'), 'devbox'), true);
  assert.equal(authorisedNow(answer({ authorised: true }, 'refused'), 'devbox'), false);
  assert.equal(authorisedNow(answer({ authorised: false }, 'saved'), 'devbox'), false);
  assert.equal(authorisedNow(answer({ authorised: true }), 'other'), false);
  assert.equal(authorisedNow({ results: {}, machines: [ready()] }, 'devbox'), true);
});

test('take: a revoked copy says it is there, unticked, and is never sent', () => {
  const revoked = ready({ authorised: false });
  assert.deepEqual(seen(revoked, 'take', { devbox: { take: true } }), cell(false, false, 'revoked'));
  assert.deepEqual(changesOf([revoked], { devbox: { take: true } }, 'devbox'), {});
  assert.deepEqual(seen(ready({ authorised: null }), 'take', {}), cell(true, false, 'already'));
  // The copy still works, so its dependencies can still be installed.
  assert.deepEqual(seen(revoked, 'install', {}), cell(false, true));
});

test('a path set in the config is taken only together with the install', () => {
  for (const reason of ['explicit_path', 'default_project']) {
    const written = row({ reason });
    assert.deepEqual(seen(written, 'install', {}), cell(false, false, 'needsTake'), reason);
    const ticked = setCell({}, 'devbox', 'take', true);
    assert.deepEqual(seen(written, 'install', ticked), cell(true, false, 'withClone'), reason);
    assert.deepEqual(seen(written, 'install', setCell(ticked, 'devbox', 'install', false)), cell(true, false, 'withClone'), 'locked');
    assert.deepEqual(changesOf([written], ticked), { devbox: { take: true, install: 'yes' } }, reason);
    assert.deepEqual(changesOf([written], setCell(ticked, 'devbox', 'install', false)), { devbox: { take: true, install: 'yes' } });
    // From a blocked chat: the preselection carries both, so the clone starts and the chat goes on.
    const allowed = row({ reason, authorised: true });
    assert.deepEqual(changesOf([allowed], initialDraft('devbox'), 'devbox'), { devbox: { take: true, install: 'yes' } });
    // What a lost checkout left remembered does not unlock it.
    assert.equal(cellOf({ ...written, installOutcome: 'nothing' }, 'install', ticked).note, 'withClone');
    // Already allowed and nothing changed: nothing is sent, the row's button does it.
    assert.deepEqual(changesOf([allowed], {}), {});
    assert.deepEqual(rerunOf(allowed), { take: true, install: 'yes' });
    assert.equal(rerunOf(written), null);
    // Taking the permission back sends no install.
    assert.deepEqual(changesOf([allowed], setCell({}, 'devbox', 'take', false)), { devbox: { take: false } });
  }
  // A path by convention keeps the two boxes apart, and so does a copy that is there.
  const ticked = setCell({}, 'devbox', 'take', true);
  assert.deepEqual(changesOf([row()], ticked), { devbox: { take: true } });
  assert.deepEqual(seen(ready({ reason: 'explicit_path' }), 'install', {}), cell(false, true));
});

test('a blocked chat offers to authorise only while its runner is not allowed', () => {
  const waiting = { code: 'not_authorised', machine: 'devbox' };
  const broken = { code: 'clone_failed', machine: 'devbox' };
  assert.equal(blockedAction(null, waiting), 'authorise');
  assert.equal(blockedAction([row()], waiting), 'authorise');
  assert.equal(blockedAction([row({ authorised: true })], waiting), 'resume');
  assert.equal(blockedAction([ready()], waiting), 'resume');
  // A turn runs on a correct copy whatever the permission says.
  for (const authorised of [false, null]) {
    assert.equal(blockedAction([ready({ authorised })], waiting), 'resume', String(authorised));
    assert.equal(blockedAction([ready({ authorised })], broken), 'retry', String(authorised));
  }
  for (const checkout of ['incomplete', 'wrong_origin', null]) {
    assert.equal(blockedAction([row({ checkout, authorised: false })], waiting), 'authorise', String(checkout));
  }
  assert.equal(blockedAction(null, broken), 'retry');
  assert.equal(blockedAction([row({ authorised: true })], broken), 'retry');
  assert.equal(blockedAction([row({ authorised: false })], broken), 'authorise');
});

test('a failed continuation says what the chat was told', () => {
  const blocked = { code: 'no_access', machine: 'devbox' };
  const told = (text) => ({ text, block: { machine: 'devbox' } });
  assert.equal(blockedReason(blocked, [told('old'), told('⚠️ No access to the repo.\n\nThe message was not sent.'), { text: 'later' }]),
    'No access to the repo.');
  assert.equal(blockedReason(blocked, []), 'no_access');
  assert.equal(blockedReason({ ...blocked, error: 'direct' }, []), 'direct');
  const bubble = read('web/src/components/chat/ChatBubbles.jsx');
  assert.match(bubble, /blockedReason\(blocked, messages\)/);
  assert.match(bubble, /action === 'retry' \? t\.common\.retry : t\.chat\.panel\.blockedContinue/);
});

test('every blocked place opens the table for its machine and goes on from there', () => {
  const app = read('web/src/App.jsx');
  assert.match(app, /if \(!authorisedNow\(response, asked\.focusMachine\)\) return;/);
  assert.match(app, /asked\.then = null;/, 'once');
  assert.match(app, /e\.data\?\.code !== 'not_authorised'/, 'the create-worktree button');
  assert.match(app, /api\.retry\(task\.project, task\.issue\)/, 'the task card');
  assert.match(app, /<MoveDialog[\s\S]{0,300}onAuthorise=\{openMachines\}/);
  assert.match(app, /<ChatPanel[\s\S]*onAuthorise=\{openMachines\}/);

  assert.match(read('web/src/components/TaskCard.jsx'), /task\.errorCode === 'not_authorised'[\s\S]{0,300}onAuthorise\(task\)/);
  const move = read('web/src/components/MoveDialog.jsx');
  assert.match(move, /b\.code === 'project_not_authorised'[\s\S]{0,300}onAuthorise\(task\.project, to, checkAgain\)/);
  assert.match(move, /errorCode === 'not_authorised'/, 'the Prepare button');

  assert.match(read('web/src/components/ChatPanel.jsx'), /chat\?\.blocked && !chat\.busy[\s\S]{0,200}<BlockedBubble/);
  const bubble = read('web/src/components/chat/ChatBubbles.jsx');
  assert.match(bubble, /const ref = \{ key: blocked\.key, chatId: blocked\.chatId \};/, 'this chat only');
  assert.match(bubble, /onAuthorise\(blocked\.project, machine, \(\) => act\(api\.resumeBlockedChat\)\)/);
  assert.match(bubble, /act\(api\.discardBlockedChat\)/);
  assert.doesNotMatch(bubble, /'not_authorised'\) await/, 'resume no longer answers 409 not_authorised');
  assert.match(bubble, /code === 'busy'\) notice\(fill\(t\.chat\.panel\.blockedBusy/, 'a busy chat says the message still waits');
  assert.match(bubble, /DELIVERY_ICON = \{[^}]*discarded: 'ban'/);

  const api = read('web/src/api.js');
  assert.match(api, /\/machines\/apply`, \{ machines \}\)/);
  assert.match(api, /send\('\/api\/chats\/blocked\/resume', \{ key, chatId \}\)/);
  assert.match(api, /send\('\/api\/chats\/blocked\/discard', \{ key, chatId \}\)/);
});

test('a discarded note has its own label in the four languages', async () => {
  for (const l of ['es', 'en', 'fr', 'de']) {
    const { chat } = (await import(`../../web/src/i18n/strings/${l}.js`)).default;
    assert.ok(chat.bubbles.delivery.discarded, l);
    assert.match(chat.panel.blockedBusy, /\{reason\}/, l);
  }
});
