// Enter and Escape in the board's dialogs. Read as text, like the other web-*
// tests; the browser side is in web/test/browser/dialogKeys.spec.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p) => readFileSync(fileURLToPath(new URL(`../../web/src/${p}`, import.meta.url)), 'utf8');

test('the shell ignores held and composing Enter and clicks only an enabled primary', () => {
  const shell = read('components/Dialog.jsx');
  assert.match(shell, /e\.isComposing \|\| e\.keyCode === 229/);
  assert.match(shell, /!e\.repeat/);
  assert.match(shell, /if \(!primary \|\| primary\.disabled\) return;/);
  assert.match(shell, /!chord && \(passive \|\| at\.tagName === 'TEXTAREA'\)/);
});

test('dialogs that can appear unasked are passive', () => {
  for (const name of ['PublishConfirm', 'QuestionDialog', 'PlanReview']) {
    assert.match(read(`components/${name}.jsx`), /<Dialog [^]*?\bpassive\b/, name);
  }
  assert.match(read('App.jsx'), /offerUpgrade\(upgrade\.sdk, \{ unasked: true \}\)/);
});

test('a force action is never the Enter default', () => {
  for (const name of ['RestartControl', 'UpgradeDialog', 'LoginDialog', 'CloseIssueDialog']) {
    for (const button of read(`components/${name}.jsx`).split('<button').slice(1)) {
      const tag = button.slice(0, button.indexOf('</button>'));
      if (/forceNow|updateNow|forceButton|forceBtn/.test(tag)) assert.doesNotMatch(tag, /data-primary/, name);
    }
  }
});

test('the primary button is ringed with a token', () => {
  assert.match(read('styles/dialogs.css'), /\[data-primary\][^{]*\{ outline: 2px solid var\(--accent\)/);
});
