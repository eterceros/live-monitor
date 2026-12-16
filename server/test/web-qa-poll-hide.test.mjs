// After «Run again» hides the earlier results, a poll that arrives before the
// server has cleared them (a slow remote runner) must not bring them back. The
// rule is pure (`qaShownFromPoll` in qaNote.js); the panel's use of it is read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { qaShownFromPoll, qaClearedForRun } = await import('../../web/src/components/qaNote.js');
const panel = readFileSync(new URL('../../web/src/components/BrowserQaPanel.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const old = { runId: 'r1', ui: true, initial: { steps: [] }, results: { verdict: 'fail' }, evidence: [{ path: 'a.png' }], videos: { 'v.webm': {} } };

test('while hidden, a poll still carrying the old run shows it cleared', () => {
  const shown = qaShownFromPoll({ busy: true, qa: old }, 'r1');
  assert.deepEqual(shown.qa, qaClearedForRun(old));
  assert.equal(shown.qa.results, undefined);
  assert.equal(shown.qa.evidence, undefined);
  assert.equal(shown.qa.videos, undefined);
  assert.equal(shown.busy, true, 'the rest of the answer is untouched');
});

test('the new pass (another runId) shows as it is', () => {
  const fresh = { qa: { ...old, runId: 'r2', results: null, evidence: [] } };
  assert.equal(qaShownFromPoll(fresh, 'r1'), fresh);
});

test('nothing hidden: the poll is the truth (a refused click gets the old results back)', () => {
  const info = { qa: old };
  assert.equal(qaShownFromPoll(info, undefined), info);
  assert.equal(qaShownFromPoll({ qa: null }, 'r1').qa, null);
});

test('an old run with no runId is hidden too, until the pass brings one', () => {
  const noId = { ...old, runId: undefined };
  assert.equal(qaShownFromPoll({ qa: noId }, null).qa.results, undefined);
  assert.equal(qaShownFromPoll({ qa: { ...noId, runId: 'r9' } }, null).qa.runId, 'r9');
});

test('the panel hides from the click until its request ends, refused or not', () => {
  assert.match(panel, /setInfo\(qaShownFromPoll\(r, hiding\.current\)\)/);
  assert.match(panel, /hiding\.current = info\?\.qa\?\.runId \?\? null;/);
  assert.match(panel, /api\.runQa\(task\.project, task\.issue\)\.then\(\(\) => \{ done\(\); return load\(\); \}\)\n\s*\.catch\(\(e\) => \{\n\s*done\(\);/);
  assert.match(panel, /useEffect\(\(\) => \{ hiding\.current = undefined; load\(\); \}, \[task\.issue\]\);/, 'another task starts with nothing hidden');
});
