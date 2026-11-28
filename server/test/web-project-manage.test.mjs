import './isolate.mjs';
// The project picker panel and the manage-projects dialog, fixed as source text
// (the web has no browser runner; see web-topbar.test.mjs for the pattern).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');
const picker = read('web/src/components/ProjectPicker.jsx');
const dialog = read('web/src/components/ManageProjectsDialog.jsx');
const css = read('web/src/styles/projects.css');
const main = read('web/src/main.jsx');
const LANGS = ['es', 'en', 'fr', 'de'];
const cat = async (l) => (await import(`../../web/src/i18n/strings/${l}.js`)).default.topbar;

test('the picker never confirms a removal and stops icon clicks from selecting', () => {
  assert.match(picker, /e\.stopPropagation\(\)/);
  assert.match(picker, /onRemove\(x\)/);
  assert.ok(!picker.includes('useDialog') && !picker.includes('confirm('));
  assert.match(picker, /onToggleRestricted\(x\.id, !restricted\)/);
});

test('the picker keeps the active project listed even when restricted, and filters past eight', () => {
  assert.match(picker, /activeRestricted/);
  assert.match(picker, /FILTER_FROM = 8/);
  assert.match(picker, /projects\.length > FILTER_FROM/);
  assert.match(picker, /aria-expanded=\{privateShown\}/);
  assert.match(picker, /onManage\(\)/);
});

test('icon buttons carry aria-labels', () => {
  for (const src of [picker, dialog]) {
    assert.match(src, /aria-label=/);
  }
});

test('the dialog has the card grid, badges, the import button and the removal note', () => {
  assert.match(dialog, /<Dialog/);
  assert.match(dialog, /className="pm-grid"/);
  assert.match(dialog, /onImport\?\.\(\)/);
  assert.match(dialog, /onSelect\?\.\(x\.id\); onClose\?\.\(\)/);
  assert.match(dialog, /onToggleRestricted\?\.\(x\.id, !x\.restricted\)/);
  assert.match(dialog, /onRemove\?\.\(x\)/);
  assert.match(dialog, /m\.note/);
  assert.match(dialog, /m\.empty/);
  assert.match(dialog, /x\.repoPath/);
});

test('each card shows its runners, with retry, the permission switch and the way back to the machines table', () => {
  assert.match(dialog, /<CardMachines/);
  assert.match(dialog, /api\.retryClone\(project, row\.machine\)/);
  assert.match(dialog, /checked=\{row\.authorised === true\}/);
  assert.match(dialog, /api\.setMachineOptions\(project, row\.machine, \{ authorised \}\)/);
  assert.match(dialog, /if \(asksFirst\) onInstall\?\.\(project, row\.machine\);/, 'a button that clones asks first');
  assert.doesNotMatch(dialog, /autoClone/);
  assert.match(dialog, /onInstall\?\.\(project\)/);
});

test('the machines dialog sends what was confirmed in one request, says what never happens and scopes its promise', async () => {
  const install = read('web/src/components/InstallDepsDialog.jsx');
  assert.match(install, /<Dialog/);
  assert.match(install, /<MachinesTable/);
  assert.match(install, /useState\(\(\) => initialDraft\(focusMachine\)\)/);
  assert.match(install, /changesOf\(shown, draft, preselected\)/);
  assert.match(install, /api\.applyMachines\(project, body\)/);
  assert.doesNotMatch(install, /api\.(prepareProject|setMachineOptions|retryClone)/, 'nothing happens before Confirm');
  assert.match(install, /onApplied\?\.\(response\)/);
  assert.match(install, /d\.neverDeletes/);
  assert.match(install, /d\.outcome\[r\.outcome\]/);
  assert.match(install, /d\.scope/);
  for (const l of LANGS) {
    const { installDeps } = (await import(`../../web/src/i18n/strings/${l}.js`)).default.dialogs;
    assert.match(installDeps.scope, /worktree/i, `${l}.installDeps.scope`);
    assert.match(installDeps.note.elsewhere, /\{path\}/, l);
    assert.deepEqual(Object.keys(installDeps.outcome), ['saved', 'already_there', 'started', 'refused'], l);
  }
});

test('the table is a real table with labelled boxes, an indeterminate «All» and a search', () => {
  const table = read('web/src/components/MachinesTable.jsx');
  for (const tag of ['<table', '<caption', '<thead>', 'scope="col"', 'scope="row"']) assert.ok(table.includes(tag), tag);
  assert.match(table, /box\.current\.indeterminate = state\.indeterminate/);
  assert.match(table, / label=\{`\$\{d\.all\}: \$\{columnName\[column\]\}`\}/);
  assert.match(table, /aria-label=\{`\$\{columnName\[column\]\}: \$\{label\}`\}/);
  assert.match(table, /aria-describedby=\{note \? noteId : undefined\}/);
  assert.match(table, /type="search"/);
  // The decisions are the pure ones.
  assert.match(table, /cellOf\(row, column, draft\)/);
  assert.match(table, /headerOf\(everyRunner, column, draft\)/);
  assert.match(css, /\.pm-mt \{[^}]*table-layout: fixed/);
  assert.match(css, /\.pm-mt-scroll \{[^}]*overflow: auto/);
});

test('App reopens the install question, asks it after an import and forwards checkout messages', () => {
  const app = read('web/src/App.jsx');
  assert.match(app, /checkout: \(msg\) => window\.dispatchEvent\(new CustomEvent\('board-checkout'/);
  assert.match(app, /selectProject\(project\.id\);\s+openMachines\(project\.id\);/, 'after an import nothing is preselected');
  assert.match(app, /onInstall=\{openMachines\}/);
  assert.match(app, /<InstallDepsDialog/);
});

const logic = () => import('../../web/src/projectMachines.js');
const runnerRow = (over = {}) => ({
  machine: 'devbox', kind: 'runner', reason: null, authorised: true, present: true, checkout: 'ready', nodeModules: false, deferred: false, install: 'yes',
  job: { status: 'idle', step: null, error: null, code: null }, ...over,
});
const failedJob = (code = null) => ({ status: 'failed', step: null, error: 'boom', code });

test('dismissing an import with warnings still counts as imported, so the install question follows', async () => {
  const { dismissOf } = await logic();
  const seen = [];
  const handlers = { onClose: () => seen.push('closed'), onImported: (p) => seen.push(p.id) };
  dismissOf({ busy: false, imported: { id: 'ehr' }, ...handlers })();
  dismissOf({ busy: false, imported: null, ...handlers })();
  assert.deepEqual(seen, ['ehr', 'closed']);
  assert.equal(dismissOf({ busy: true, imported: null, ...handlers }), null);
  assert.match(read('web/src/components/ImportProjectDialog.jsx'), /onDismiss=\{dismissOf\(\{ busy, imported, onClose, onImported \}\)\}/);
});

test('a card says «deferred» only of work the board will run again, and offers the retry otherwise', async () => {
  const { cloneState, cloneActions } = await logic();
  const s = (await cat('en')).manage.cloneState;
  const deferred = runnerRow({ job: failedJob('upgrading'), deferred: true });
  assert.equal(cloneState(s, deferred, true), s.deferred);
  const byHand = runnerRow({ job: failedJob('upgrading'), reason: 'explicit_path' });
  assert.equal(cloneState(s, byHand, true), s.failed.replace('{message}', 'boom'));
  assert.deepEqual(cloneActions(byHand), { failed: true, asksFirst: false, canClone: true, wraps: true });
  for (const authorised of [null, false]) {
    assert.equal(cloneActions(runnerRow({ authorised, present: false })).asksFirst, true, String(authorised));
    assert.equal(cloneState(s, runnerRow({ authorised, present: false }), true), s.notAllowed);
  }
  assert.equal(cloneActions(runnerRow({ reason: 'explicit_path', present: false })).canClone, false);
  assert.equal(cloneActions(runnerRow({ present: false })).canClone, true);
  assert.equal(cloneActions(runnerRow()).canClone, false);
  assert.equal(cloneState(s, runnerRow({ reason: 'default_project', present: false }), true), s.explicitPath);
});

test('a row says it installed only after an install that ran and left its node_modules', async () => {
  const { restingNote } = await logic();
  const done = { job: { status: 'done' }, nodeModules: true, installOutcome: 'ran' };
  for (const kind of ['local', 'runner']) {
    assert.equal(restingNote(runnerRow({ ...done, kind })), 'installed', kind);
  }
  assert.equal(restingNote(runnerRow({ ...done, installOutcome: 'present' })), null);
  assert.equal(restingNote(runnerRow({ ...done, nodeModules: false })), null, 'gone since');
  assert.equal(restingNote(runnerRow({ ...done, job: { status: 'running' } })), null);
  assert.equal(restingNote(runnerRow({ ...done, job: failedJob() })), null);
});

test('a job that only looks at an existing checkout is not called cloning', async () => {
  const { cloneState } = await logic();
  const s = (await cat('en')).manage.cloneState;
  const busy = (step) => cloneState(s, runnerRow({ job: { status: 'running', step } }), true);
  assert.deepEqual([busy('check'), busy('clone'), busy('install')], [s.checking, s.cloning, s.installing]);
});

test('a card never calls cloned a folder that is not this project', async () => {
  const { cloneState, cloneActions } = await logic();
  const s = (await cat('en')).manage.cloneState;
  for (const checkout of ['wrong_origin', 'incomplete']) {
    const row = runnerRow({ checkout, present: true, repoPath: '/home/zoe/src/ehr' });
    assert.equal(cloneState(s, row, true), s.elsewhere.replace('{path}', '/home/zoe/src/ehr'), checkout);
    const actions = cloneActions(row);
    assert.equal(actions.canClone, false, 'nothing is cloned over it');
    assert.equal(actions.wraps, true, 'the path is read whole');
  }
  assert.equal(cloneState(s, runnerRow({ checkout: 'ready' }), true), s.cloned);
});

test('the four catalogs carry the same new keys and holes', async () => {
  const es = await cat('es');
  for (const l of LANGS) {
    const c = await cat(l);
    for (const k of ['choose', 'restrict', 'unrestrict', 'remove', 'restrictedHint', 'privateN', 'manage', 'filter', 'filterPlaceholder', 'list', 'noMatch']) {
      assert.ok(c.picker[k], `${l}.picker.${k}`);
    }
    for (const k of Object.keys(es.manage)) assert.ok(c.manage[k], `${l}.manage.${k}`);
    assert.deepEqual(Object.keys(c.manage), Object.keys(es.manage));
    assert.match(c.picker.privateN, /\{n\}/);
  }
  assert.equal(es.picker.privateN, 'Privados ({n})');
  assert.equal((await cat('en')).picker.privateN, 'Private ({n})');
  assert.equal((await cat('fr')).picker.privateN, 'Privés ({n})');
  assert.equal((await cat('de')).picker.privateN, 'Privat ({n})');
});

test('projects.css follows the CSS rules and is loaded', () => {
  assert.match(css, /^\/\*/);
  assert.match(css, /@media \(max-width: 780px\)/);
  assert.match(css, /44px/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /!important/);
  for (const m of css.matchAll(/^\.([a-z][\w-]*)/gm)) assert.match(m[1], /^pm-/, `.${m[1]} must start with pm-`);
  assert.match(main, /import '\.\/styles\/projects\.css';/);
});

test('the picker moves focus in, returns it, and opens Privados for filter matches', () => {
  assert.match(picker, /\.pm-filter/);
  assert.match(picker, /anchorRef\.current\?\.focus/);
  assert.match(picker, /privateShown = privateOpen \|\| Boolean\(needle && priv\.length\)/);
});

test('only the topmost Dialog handles Esc', () => {
  const d = read('web/src/components/Dialog.jsx');
  assert.match(d, /openDialogs\[openDialogs\.length - 1\] !== token\.current/);
});
