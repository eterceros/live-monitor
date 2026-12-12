import './isolate.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_MARK, takeAnswerMark } from '../src/answermark.js';
import { movedOnMessage } from '../src/plans.js';

test('the mark at the start is taken, with the blank after it', () => {
  assert.deepEqual(takeAnswerMark('<respondida/>\n\nVale.'), { text: 'Vale.', marked: true });
  assert.deepEqual(takeAnswerMark('  \n\t<RESPONDIDA />  Vale.'), { text: 'Vale.', marked: true });
  assert.deepEqual(takeAnswerMark('<respondida>Vale.'), { text: 'Vale.', marked: true });
  assert.deepEqual(takeAnswerMark('<respondida/>'), { text: '', marked: true });
});

test('after a leading spoken summary it counts, and the summary stays first', () => {
  assert.deepEqual(takeAnswerMark('<voz>Hecho.</voz> <respondida/> Detalle.'), { text: '<voz>Hecho.</voz>\n\nDetalle.', marked: true });
  assert.deepEqual(takeAnswerMark('<voz>Hecho.</voz>\n<respondida/>'), { text: '<voz>Hecho.</voz>', marked: true });
});

test('anywhere else it is not the mark and the text is left as written', () => {
  for (const text of ['Vale. <respondida/>', 'Pondría <respondida/> al principio.', '<voz>a</voz> texto <respondida/>', '<voz>a</voz> b <voz>c</voz><respondida/>', '`<respondida/>` es la marca', '<respondidas/> no']) {
    assert.deepEqual(takeAnswerMark(text), { text, marked: false }, text);
  }
  assert.deepEqual(takeAnswerMark(undefined), { text: '', marked: false });
});

test('the release carries the typed message and the exact mark', () => {
  const message = movedOnMessage('la A', '\n\n(files)');
  assert.ok(message.includes(`\n\nla A\n\n(files)\n\n`));
  assert.ok(message.includes(ANSWER_MARK));
  assert.match(message, /si no, no la pongas/);
});
