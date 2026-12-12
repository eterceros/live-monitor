// The phrase rule that colours «Responder»: no model, only a guess. Its cases
// are invented, one per pattern the rule was measured on (a ported, hand-labelled
// sample of real messages gave the same answers: 0.79 precision, 0.94 recall).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probablyAsks } from '../../web/src/pendingHint.js';
import { splitVoice } from '../../web/src/voice.js';

const YES = [
  // A question near the end
  'Hay dos formas de hacerlo.\n\n¿Cuál prefieres?',
  'The fix is ready.\n\nDo you want the retry to be silent?',
  'Resumen:\n- cambié A\n- cambié B\n\n¿Lo hago así?',
  // A request
  'Ya está el cambio. Dime si lo subo.',
  'Dímelo cuando lo hayas probado.',
  'Avísame cuando termine el despliegue y sigo.',
  'Confírmame que el puerto es el 8080.',
  'Indícame qué rama usar.',
  'Mándame el log y lo reviso.',
  'Pega aquí la salida del comando.',
  'Let me know which one you prefer.',
  'Tell me if the build passes on your side.',
  'Should I open the pull request now?',
  'Shall I go ahead with the migration.',
  'Do you want me to rename the files.',
  'Would you like the short version.',
  // It is your turn
  'Queda a la espera de tu aprobación.',
  'Necesito tu visto bueno antes de seguir.',
  'Esperando tu decisión sobre el esquema.',
  'Te espero para continuar.',
  'Esto lo decides tú: tú decides el nombre.',
  'Cuando apruebes el plan lo ejecuto.',
  'Solo tú puedes entrar en esa cuenta.',
  'Los permisos quedan pendientes tuyos.',
  'Waiting for you to approve the plan.',
  'This is your call, and your decision is final.',
  'The deploy is up to you.',
  'This step needs your sign-in.',
];

const NO = [
  'Hecho. Los tests pasan y el cambio está en la rama.',
  'Done: three files changed, all green.',
  '## ¿Por qué falla?\n\nLa causa es una carrera en el sondeo.',
  '| Pregunta | Respuesta |\n|---|---|\n| ¿Pasa? | Sí |',
  'Resultado:\n```js\nconst a = x ? 1 : 2;\n```\nTodo correcto.',
  'Si quieres, también puedo añadir una prueba más.',
  'If you want, I can also add a test for it.',
  'Si prefieres, lo dejo para otro día.',
  'No necesito nada de ti: sigo con la siguiente tarea.',
  'Nothing needed from you. Moving on.',
  'No hay nada pendiente por tu parte. ¿Qué tal si cierro?',
  'Nothing pending. Should I stop here?',
  'Cambié el nombre y actualicé la documentación.',
  'The rule is simple: names end in -er.',
];

test('a message that waits for you is recognised', () => {
  for (const t of YES) assert.equal(probablyAsks(t), true, t);
});

test('a plain report, a heading, a table, a code block, a courtesy offer do not count', () => {
  for (const t of NO) assert.equal(probablyAsks(t), false, t);
});

test('saying that nothing is pending wins over a question mark', () => {
  assert.equal(probablyAsks('Nothing pending. Should I stop here?'), false);
  assert.equal(probablyAsks('Nothing pending, I will carry on.'), false);
});

test('only the end of a long message is searched for a question', () => {
  const long = `¿Qué opinas del enfoque?\n${'Línea de relleno sin nada más. '.repeat(40)}\nFin.`;
  assert.equal(probablyAsks(long), false);
});

test('empty and missing text asks nothing', () => {
  for (const t of ['', '   ', null, undefined, []]) assert.equal(probablyAsks(t), false);
});

test('a voice-only message is judged by what it says aloud, and a spoken text counts as well as the written one', () => {
  const onlyVoice = splitVoice('<voz>Ya terminé. Dime si lo subo.</voz>');
  assert.equal(onlyVoice.text, '');
  assert.equal(probablyAsks([onlyVoice.text, ...onlyVoice.spoken]), true);
  const quiet = splitVoice('<voz>Ya terminé.</voz>\n\nCambié tres archivos.');
  assert.equal(probablyAsks([quiet.text, ...quiet.spoken]), false);
  const written = splitVoice('<voz>Ya terminé.</voz>\n\nCambié tres archivos. ¿Los subo?');
  assert.equal(probablyAsks([written.text, ...written.spoken]), true);
});
