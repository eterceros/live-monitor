import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  aiMessage, commandsOf, compareRecipes, envToText, groupUnknown, initialRecipe, recipeState, rulingRecipe, sameRecipe, serviceTitle,
  textToEnv, withField, withService,
} from '../../web/src/startRecipe.js';
import { applyLocale, LOCALES, resetLocaleState, strings } from '../../web/src/i18n/index.js';
import { joinDraft } from '../../web/src/storage.js';

/** What the start recipe's dialog works out without React: edits, comparison, and the message for the project's chat. */

const STACK = {
  installCommand: 'npm ci', installFolders: ['web', 'api'], portRange: { from: 1, to: 2 },
  services: { web: { label: 'Vite', command: 'npm run dev', cwd: 'web', env: { API_PORT: '{port:api}' } }, api: { command: 'npm start', healthAny: true } },
};
const PROPOSAL = {
  status: 'partial', stack: STACK, apps: [{ role: 'front', label: 'Vite', dir: '.' }], fronts: [], front: '.', cut: null,
  notes: [{ level: 'warning', code: 'not_in_the_catalog', message: 'As the server says it.' }],
  unknown: [{ kind: 'env', file: 'api/.env.example', names: ['DB_URL', 'JWT_SECRET'] }, { kind: 'python', tool: 'Django', file: 'api/manage.py' }, { kind: 'env', file: '.env.example', names: ['A'] }],
};

test('the form edits a recipe without losing what it does not show', () => {
  assert.equal(envToText({ A: '1', B: 'x=y' }), 'A=1\nB=x=y');
  assert.deepEqual(textToEnv(' A = 1\nB=x=y\n\nhalf\n=no'), { A: '1', B: 'x=y' });
  assert.equal(textToEnv(''), undefined);
  assert.deepEqual(withField({ a: 1, b: 2 }, 'a', ''), { b: 2 });
  const stack = { portRange: 1, services: { web: { command: 'x', healthPath: '/' }, api: { command: 'y', healthAny: true } } };
  const next = withService(withService(stack, 'web', 'command', 'z'), 'api', 'env', { A: '1' });
  assert.deepEqual(next, { portRange: 1, services: { web: { command: 'z', healthPath: '/' }, api: { command: 'y', healthAny: true, env: { A: '1' } } } });
  assert.deepEqual(Object.keys(next.services), ['web', 'api'], 'the start order stays');
  assert.equal(stack.services.web.command, 'x');
});

test('which recipe rules, and what the dialog starts from', () => {
  const masked = { services: { web: { command: 'x', env: { KEY: '•••' } } } };
  assert.equal(recipeState({ source: 'board' }), 'board');
  for (const source of ['machine', 'repo', 'config']) assert.equal(recipeState({ source }), 'file');
  for (const status of ['complete', 'partial', 'unknown', 'none']) assert.equal(recipeState({ source: null, proposal: { status } }), status);
  assert.equal(rulingRecipe({ source: 'board', stack: STACK, current: masked }), STACK);
  assert.equal(rulingRecipe({ source: 'repo', stack: null, current: masked }), masked);
  assert.equal(rulingRecipe({ source: null, current: null }), null);
  assert.equal(initialRecipe({ source: null, stack: null, proposal: PROPOSAL }), STACK);
  assert.equal(initialRecipe({ source: 'repo', current: masked, proposal: PROPOSAL }), masked, 'never the proposal when another one rules');
});

test('two recipes are compared field by field; a hidden value is not said to differ', () => {
  const now = { installCommand: 'npm ci', installFolders: ['web', 'api'], portRange: { from: 9, to: 10 }, buildCommand: 'npm run build',
    services: { api: { command: 'npm start', healthAny: true }, web: { label: 'Vite', command: 'vite', cwd: 'web', env: { API_PORT: '•••', TOKEN: '•••' } } } };
  assert.deepEqual(compareRecipes(now, STACK).map(({ service, field, variable, now: a, next, hidden }) => [service, field ?? variable, a, next, hidden]), [
    [null, 'order', 'api, web', 'web, api', false],
    [null, 'buildCommand', 'npm run build', null, false],
    ['web', 'command', 'vite', 'npm run dev', false],
    ['web', 'API_PORT', '•••', '{port:api}', true],
    ['web', 'TOKEN', '•••', null, false],
  ]);
  assert.deepEqual(compareRecipes(STACK, { ...STACK, portRange: undefined }), [], 'the ports are this machine\'s');
  assert.equal(sameRecipe(STACK, structuredClone(STACK)), true);
  assert.equal(sameRecipe(STACK, withField(STACK, 'installCommand', 'npm i')), false);
  assert.equal(sameRecipe(null, STACK), false);
  assert.equal(compareRecipes({ services: { web: { command: 'x' } } }, { services: { api: { command: 'x' } } }).some((r) => r.field === 'order'), false);
});

test('the commands to read, and the things not understood by kind', () => {
  assert.deepEqual(commandsOf(STACK).map((c) => [c.key, c.service, c.command, c.dir, c.env]), [
    ['install', undefined, 'npm ci', undefined, undefined], ['web', 'web · Vite', 'npm run dev', 'web', 'API_PORT={port:api}'], ['api', 'api', 'npm start', undefined, ''],
  ]);
  assert.deepEqual(commandsOf(null), []);
  assert.equal(serviceTitle('api', 'api'), 'api');
  assert.deepEqual(groupUnknown(PROPOSAL.unknown).map((g) => [g.kind, g.items.length]), [['env', 2], ['python', 1]]);
  assert.deepEqual(groupUnknown(undefined), []);
});

test('the message for the chat carries the findings, the draft and the limits, in every language', () => {
  const recipe = { source: null, proposal: PROPOSAL, guide: 'C:/board/docs/project-stack.md', machineFile: '~/stacks/ana/shop.json' };
  const trial = { state: 'done', ok: false, services: [{ name: 'web', ok: true, log: [] }, { name: 'api', ok: false, log: ['ECONNREFUSED'] }] };
  try {
    for (const l of LOCALES) {
      applyLocale(l);
      const text = aiMessage(strings(), { name: 'Shop', recipe, stack: STACK, trial });
      for (const part of ['Shop', 'Vite', 'Django · api/manage.py', 'DB_URL, JWT_SECRET', 'As the server says it.', '"command": "npm run dev"', 'ECONNREFUSED', recipe.guide, recipe.machineFile]) {
        assert.ok(text.includes(part), `${l}: ${part}`);
      }
      assert.doesNotMatch(text.replaceAll('{port:api}', ''), /\{\w+\}|undefined|null/, `${l}: no hole left`);
      const own = aiMessage(strings(), { name: 'Shop', stack: STACK, trial: null,
        recipe: { ...recipe, source: 'board', stack: { services: { web: { env: { KEY: 'hush' } } } }, current: { services: { web: { env: { KEY: '•••' } } } } } });
      assert.doesNotMatch(own, /hush/, 'a recipe in force goes with its secrets hidden');
      assert.ok(own.includes(strings().topbar.startRecipe.ai.boardRules));
    }
  } finally {
    resetLocaleState();
  }
});

test('a text left in a chat\'s box goes after what was there, once', () => {
  assert.equal(joinDraft(undefined, 'new'), 'new');
  assert.equal(joinDraft('  ', 'new'), 'new');
  assert.equal(joinDraft('mine \n', 'new'), 'mine\n\nnew');
  assert.equal(joinDraft('mine\n\nnew', 'new'), 'mine\n\nnew');
});
