// Cada pasada de Browser QA crea los datos que usa y no abre los que ya
// existían. El plan lo dice sin marca (su texto tiene que ser idéntico entre
// reintentos: los pasos arrastrados se comparan letra por letra) y `qa-run`
// pone la marca de la pasada, `{{runMark}}`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALLOWED, PLACEHOLDER, renderPrompt } from '../src/prompts.js';
import { qaPlanContract } from '../src/qa.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts');
const template = (name) => readFileSync(path.join(DIR, `${name}.md`), 'utf8');
const placeholders = (text) => [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);

const OWN_NAME = 'con un nombre propio de esta ejecución';

test('qa-plan pide datos propios, sin marca por pasada, y sigue siendo de sólo lectura', () => {
  const text = template('qa-plan');
  assert.match(text, /nombre propio de esta ejecución/);
  assert.match(text, /no abre registros que ya existían/);
  assert.match(text, /lo crea ese mismo paso/);
  assert.match(text, /lo dice explícitamente/, 'la excepción de los datos previos se nombra');
  assert.doesNotMatch(text, /qué datos hay/, 'ya no invita a elegir un dato existente');
  assert.ok(!placeholders(text).includes('runMark'), 'el plan no lleva la marca de la pasada');
  assert.match(text, /Tú no creas nada/);
  assert.match(text, /No toques nada/);
});

test('qaPlanContract lleva la regla en triage y en el refinado, y su ejemplo no usa un dato fijo', () => {
  for (const contract of [qaPlanContract(), qaPlanContract(undefined, { continuity: true })]) {
    assert.match(contract, /Datos propios de cada ejecución/);
    assert.match(contract, /no abre\s+registros que ya existían/);
    assert.match(contract, /idéntico en cada reintento/);
    assert.match(contract, /explícitamente/);
    assert.ok(contract.includes(OWN_NAME), 'el ejemplo del plan crea su dato');
    assert.doesNotMatch(contract, /informe-mensual/);
    assert.doesNotMatch(contract, /runMark|qa-[0-9a-f]{4,}/, 'ninguna marca concreta en el plan');
  }
});

test('qa-run usa {{runMark}}, con sufijo en las repeticiones, y su regla de datos no lo contradice', () => {
  const text = template('qa-run');
  assert.ok(placeholders(text).includes('runMark'));
  assert.match(text, /\{\{runMark\}\}-2/);
  assert.match(text, /no abre registros que ya existían/);
  assert.match(text, /lo has creado o visto en la app o en la API en esta ejecución/);
  assert.doesNotMatch(text, /lo has visto en la app o en la API\.$/m);
});

test('qa-run renderiza la marca que le pasa el tablero', () => {
  assert.ok(ALLOWED['qa-run'].includes('runMark'), '`ALLOWED[\'qa-run\']` en prompts.js debe incluir runMark');
  const r = renderPrompt('qa-run', {
    issueNumber: 1, issueTitle: 't', branch: 'b', servers: '-', qaDir: '/q', e2eDir: '/e', plan: '-', carriedNote: '', runMark: 'qa-ab12cd',
  });
  assert.match(r, /qa-ab12cd-2/);
  assert.doesNotMatch(r, /\{\{runMark\}\}/);
});
