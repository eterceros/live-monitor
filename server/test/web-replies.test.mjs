// The «Review replies» window: its rules run here; its wiring is read as text,
// like the other web-* tests. The browser side is web/test/browser/replies.spec.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  canRequestReview, countReplies, hasReplies, lateReplies, publishBlock, repliesClosed, replyCount, replyState, unansweredOf, wordDiff,
} from '../../web/src/replies.js';
import { pageCount, pageOf } from '../../web/src/decide.js';
import en from '../../web/src/i18n/strings/en.js';
import es from '../../web/src/i18n/strings/es.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

const read = (p) => readFileSync(fileURLToPath(new URL(`../../web/src/${p}`, import.meta.url)), 'utf8');
const reply = (o) => ({ threadId: 't', path: 'a.js', line: 1, body: 'x', ...o });

test('each draft has one state, and old drafts are undecided', () => {
  assert.equal(replyState(reply()), 'undecided');
  assert.equal(replyState(reply({ decision: 'publish', status: 'draft' })), 'publish');
  assert.equal(replyState(reply({ decision: 'skip' })), 'skip');
  assert.equal(replyState(reply({ decision: 'publish', status: 'failed' })), 'failed');
  assert.equal(replyState(reply({ decision: 'publish', status: 'posted' })), 'posted');
});

test('the counts: a failed one is retried, a posted one is not sent again', () => {
  const counts = countReplies([
    reply(), reply({ decision: 'publish' }), reply({ decision: 'skip' }),
    reply({ decision: 'publish', status: 'failed' }), reply({ decision: 'publish', status: 'posted' }),
  ]);
  assert.deepEqual(counts, { total: 5, publish: 2, skip: 1, undecided: 1, posted: 1, failed: 1 });
});

test('Publish never goes out with no decision at all', () => {
  const cr = { status: 'fixed' };
  assert.equal(publishBlock(cr, [reply(), reply()]), 'undecided');
  assert.equal(publishBlock(cr, [reply({ decision: 'skip' }), reply()]), 'undecided');
  assert.equal(publishBlock(cr, [reply({ decision: 'skip' }), reply({ decision: 'skip' })]), null);
  assert.equal(publishBlock(cr, [reply({ decision: 'publish' }), reply()]), null);
  assert.equal(publishBlock(cr, []), null, 'a lone PR comment');
});

test('Publish waits for the push, for unsaved edits and for a rewrite; failures stay retryable', () => {
  const ok = [reply({ decision: 'publish' })];
  assert.equal(publishBlock({ status: 'needs_attention' }, ok), 'notPushed');
  assert.equal(publishBlock({ status: 'fixed' }, ok, { unsaved: 1 }), 'unsaved');
  assert.equal(publishBlock({ status: 'fixed' }, [reply({ decision: 'publish', rewriting: true })]), 'rewriting');
  assert.equal(publishBlock({ status: 'fixed' }, [...ok, reply({ rewriting: true })]), 'rewriting', 'any reply, approved or not');
  assert.equal(publishBlock({ status: 'resolved' }, [reply({ decision: 'publish', status: 'posted' })]), 'done');
  assert.equal(publishBlock({ status: 'resolved' }, [reply({ decision: 'publish', status: 'failed' })]), null);
  assert.equal(publishBlock({ status: 'resolved' }, [reply({ decision: 'skip' }), reply()]), 'noneApproved');
  assert.equal(publishBlock({ status: 'resolved' }, [reply({ decision: 'publish' }), reply()]), null);
});

test('unanswered threads, the announced count and who can be asked again', () => {
  const cr = { status: 'fixed', comments: [{ threadId: 'a' }, { threadId: 'b' }], draftReplies: [reply({ threadId: 'a' })] };
  assert.deepEqual(unansweredOf(cr).map((c) => c.threadId), ['b']);
  assert.deepEqual(unansweredOf({ ...cr, unanswered: [] }), []);
  assert.equal(replyCount(cr), 1);
  assert.equal(replyCount({ draftReplies: [], draftSummary: 'done' }), 1);
  assert.equal(hasReplies({ status: 'resolved', draftReplies: [reply()] }), true, 'to read what was published');
  assert.equal(hasReplies({ status: 'superseded', draftReplies: [reply()] }), false);
  assert.equal(repliesClosed({ status: 'resolved', draftReplies: [reply()] }), false, 'still answerable');
  assert.equal(repliesClosed({ status: 'resolved', draftReplies: [reply({ status: 'posted' })] }), true);
  assert.deepEqual(lateReplies({ status: 'resolved', draftReplies: [reply({ status: 'posted' }), reply({ decision: 'skip' })] }).length, 1);
  assert.equal(lateReplies({ status: 'fixed', draftReplies: [reply()] }).length, 0);
  assert.equal(repliesClosed({ status: 'resolved', draftReplies: [reply({ status: 'failed' })] }), false);
  assert.equal(canRequestReview({ source: 'comments' }), false);
  assert.equal(canRequestReview({ outsider: true }), false);
  assert.equal(canRequestReview({}), true);
});

test('the difference between two versions is by words and rebuilds both', () => {
  const before = 'Renamed the helper, añadí a test.';
  const after = 'Renamed the parser, added a test.';
  const parts = wordDiff(before, after);
  const side = (skip) => parts.filter((p) => p.type !== skip).map((p) => p.text).join('');
  assert.equal(side('ins'), before);
  assert.equal(side('del'), after);
  assert.ok(parts.some((p) => p.type === 'del' && p.text === 'helper'));
  assert.ok(parts.some((p) => p.type === 'ins' && p.text === 'parser'));
  assert.deepEqual(wordDiff('same text', 'same text'), [{ type: 'same', text: 'same text' }]);
});

test('every path that publishes replies goes through the window', () => {
  const app = read('App.jsx');
  assert.equal((app.match(/api\.resolveCr/g) ?? []).length, 1);
  assert.match(app, /onPublish=\{\(requestReview\) =>/);
  assert.doesNotMatch(app, /t\.app\.publishCr\.text/);
  for (const name of ['components/ChangeRequestPanel.jsx', 'components/ChangeRequestCard.jsx']) {
    assert.doesNotMatch(read(name), /resolveCr|onPublish\(/, name);
    assert.match(read(name), /t\.card\.cr\.review/, name);
  }
});

test('a late publish asks for no review unless ticked, and offers no redraft', () => {
  const dialog = read('components/RepliesDialog.jsx');
  assert.match(dialog, /const \[lateReview, setLateReview\] = useState\(false\)/);
  assert.match(dialog, /onPublish\(reviewable && wantsReview\)/);
  assert.match(dialog, /!done && !late && \(/);
});

test('the reply is shown without the board additions, and nothing is primary for Enter', () => {
  const dialog = read('components/RepliesDialog.jsx');
  assert.match(dialog, /<GithubText text=\{d\.body\}/);
  assert.doesNotMatch(read('components/GithubText.jsx'), /import [^\n]*(Markdown|MachineChips)/);
  assert.match(read('components/GithubText.jsx'), /purify\.sanitize/);
  assert.match(dialog, /\bpassive\b/);
  assert.doesNotMatch(dialog, /data-primary/);
  assert.match(dialog, /tone: 'danger'/);
});

test('the preview writes out what GitHub would get, and can show the source', () => {
  const src = read('components/GithubText.jsx');
  for (const name of ['html', 'def', 'image', 'link', 'code']) assert.match(src, new RegExp(`\\b${name}\\(\\{`), name);
  assert.match(src, /aria-pressed=\{raw\}/);
});

test('approving names the text shown, and a changed reply is not approved', () => {
  const dialog = read('components/RepliesDialog.jsx');
  assert.match(dialog, /expected: d\.body/);
  assert.match(dialog, /code !== 'reply_changed'/);
  assert.match(dialog, /disabled=\{locked \|\| busy\[id\]\} onClick=\{\(\) => setEdits/);
});

test('a refused publish reaches the window', () => {
  const app = read('App.jsx');
  assert.match(app, /api\.resolveCr\([^)]*\), \(e\) => \{ throw e; \}\)/);
  assert.match(app, /return onError\(e\)/);
  assert.match(app, /hacer\(true\)\.catch\(onError\)/);
});

test('what the window remembers, hides and moves to', () => {
  const dialog = read('components/RepliesDialog.jsx');
  assert.match(dialog, /hfsmon-replies-noreview:\$\{task\.project\}#\$\{task\.issue\}:\$\{reviewId\}/);
  assert.match(dialog, /const comparing = open && /);
  assert.match(dialog, /problems\.length \? t\.rejected : e\.message/);
  assert.match(read('components/ChangeRequestCard.jsx'), /!\['resolved', 'superseded'\]\.includes\(cr\.status\) && \(/);
  assert.match(read('components/DecideDialog.jsx'), /firstPoint\.current\?\.focus\(\)/);
  assert.match(read('styles/replies.css'), /\.decide-point :is\(legend[^}]*overflow-wrap: anywhere/);
});

test('both windows share the remembered «One by one | All» switch', () => {
  for (const name of ['components/RepliesDialog.jsx', 'components/DecideDialog.jsx']) {
    assert.match(read(name), /useViewMode\(\)/, name);
    assert.match(read(name), /<ViewSwitch /, name);
  }
  const points = [1, 2, 3, 4, 5];
  assert.equal(pageCount(points, 1), 5);
  assert.deepEqual(pageOf(points, 0, points.length), points);
});

test('the window speaks the four languages with the same keys', () => {
  const keys = (o, at = '') => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v, `${at}${k}.`) : [`${at}${k}`]));
  for (const table of [es, fr, de]) assert.deepEqual(keys(table.dialogs.replies), keys(en.dialogs.replies));
});
