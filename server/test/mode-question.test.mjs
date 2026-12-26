import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { modeQuestionOpen } from '../src/mode.js';

test('a finished task stops asking «automatic or manual?»', () => {
  const asking = { mode: 'unconfirmed', state: 'assigned' };
  assert.equal(modeQuestionOpen(asking), true);
  // The case seen on a board: issue closed elsewhere, the question left behind.
  assert.equal(modeQuestionOpen({ ...asking, state: 'done', issueClosed: true }), false);
  assert.equal(modeQuestionOpen({ ...asking, state: 'done' }), false);
  assert.equal(modeQuestionOpen({ ...asking, issueClosed: true }), false);
  assert.equal(modeQuestionOpen({ mode: 'auto', state: 'assigned' }), false);
});

test('the banner and the card both follow it', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../src/index.js'), /if \(modeQuestionOpen\(t\)\) reasons\.push\('modo'\)/);
  assert.match(read('../../web/src/components/TaskCard.jsx'), /task\.state === 'done' \|\| task\.issueClosed\) \? 'auto'/);
});
