import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commandsOf, compareRecipes, dockerProblem, envAsRead, envToText, fixedPortsOf, initialRecipe, nextStep, notesOf, openQuestion, rulingRecipe, sameRecipe, sayCode, sayError, serviceTitle,
  textToEnv, withField, withService,
} from '../../web/src/startRecipe.js';
import { strings } from '../../web/src/i18n/index.js';

/** What the start recipe's dialog works out without React: edits, comparison, and the one thing to do next. */

const STACK = {
  installCommand: 'npm ci', installFolders: ['web', 'api'], portRange: { from: 1, to: 2 },
  services: { web: { label: 'Vite', command: 'npm run dev', cwd: 'web', env: { API_PORT: '{port:api}' } }, api: { command: 'npm start', healthAny: true } },
};
const PROPOSAL = { level: 'ready', stack: STACK, apps: [], fronts: [], questions: [], fixedPorts: [], reasons: [], notes: [], aside: [] };
const DOCKER = { services: { app: { command: 'docker compose -p {port} up -d', fixedPort: 8080 } } };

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
  assert.equal(rulingRecipe({ source: 'board', stack: STACK, current: masked }), STACK);
  assert.equal(rulingRecipe({ source: 'repo', stack: null, current: masked }), masked);
  assert.equal(rulingRecipe({ source: null, current: null }), null);
  assert.equal(initialRecipe({ source: null, stack: null, proposal: PROPOSAL }), STACK);
  assert.equal(initialRecipe({ source: 'repo', current: masked, proposal: PROPOSAL }), masked, 'never the proposal when another one rules');
  assert.equal(initialRecipe({ source: null, proposal: { ...PROPOSAL, level: 'needs_ai' } }), null, 'half a recipe is not offered');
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

test('the commands to read', () => {
  assert.deepEqual(commandsOf(STACK).map((c) => [c.key, c.service, c.command, c.dir, c.env]), [
    ['install', undefined, 'npm ci', undefined, undefined], ['web', 'web · Vite', 'npm run dev', 'web', { API_PORT: '{port:api}' }], ['api', 'api', 'npm start', undefined, undefined],
  ]);
  assert.deepEqual(commandsOf(null), []);
  assert.equal(serviceTitle('api', 'api'), 'api');
  assert.equal(envAsRead({ DB_PASS: '{value:DB_PASS}', PORT: '{port}' }, '(kept)'), 'DB_PASS=(kept)\nPORT={port}');
});

test('one thing to do next, for every state', () => {
  const step = (o = {}, p = {}, at = {}) => {
    const recipe = { source: null, trial: null, ...o, proposal: { ...PROPOSAL, ...p } };
    return nextStep({ recipe, ai: null, stack: initialRecipe(recipe), changed: false, tried: null, ...at });
  };
  const front = { id: 'front', options: [] };
  const values = (filled) => ({ id: 'values', names: [{ name: 'A', filled: true }, { name: 'B', filled }] });
  const off = { notes: [{ code: 'docker_stopped', params: {} }] };
  const failed = (errorCode = null) => ({ trial: { state: 'done', ok: false, errorCode } });
  assert.equal(step(), 'try');
  assert.equal(step({}, { level: 'needs_input', stack: null, questions: [front] }), 'answer');
  assert.equal(step({}, { level: 'collection', stack: null, questions: [front] }), 'answer');
  assert.equal(step({}, { level: 'needs_input', questions: [values(false)] }), 'answer');
  assert.equal(step({}, { questions: [values(true)] }), 'try', 'all of them are kept');
  assert.equal(step({}, { level: 'needs_ai' }), 'ai');
  assert.equal(step({}, { level: 'none', stack: null }), null);
  assert.equal(step({}, off), 'try', 'Docker is not needed');
  assert.equal(step({}, { ...off, stack: DOCKER }), 'recheck');
  assert.equal(step({}, { ...off, level: 'needs_ai', stack: null }), 'recheck');
  assert.equal(step({}, {}, { tried: { at: 'x' } }), 'use');
  assert.equal(step(failed()), 'ai');
  for (const code of ['port_busy', 'one_at_a_time', 'docker_stopped', 'trial_board_stopped', 'values_missing']) assert.equal(step(failed(code)), 'try', code);
  assert.equal(step({ trial: { state: 'done', ok: false, cancelled: true } }), 'try');
  assert.equal(step({ trial: { state: 'installing' } }), 'stop');
  const mine = { source: 'board', stack: STACK };
  assert.equal(step(mine), 'try');
  assert.equal(step(mine, {}, { tried: { at: 'x' } }), null);
  assert.equal(step(mine, {}, { changed: true }), 'save');
  assert.equal(step({ source: 'config' }, { level: 'none', stack: null }), null);
  const ai = (state, more) => step({}, { level: 'needs_ai' }, { ai: { state, ...more } });
  assert.deepEqual(['writing', 'trying', 'review', 'done', 'failed'].map((state) => ai(state)), ['stop', 'stop', 'accept', 'use', 'ai']);
  assert.equal(ai('review', { values: values(false).names }), 'answer');
});

test('what stops or limits a recipe is said: Docker, a fixed port, a question, a code nobody worded', () => {
  const s = strings().topbar.startRecipe;
  const recipe = { source: null, proposal: { ...PROPOSAL, stack: DOCKER, fixedPorts: [8080, 5432], notes: [{ code: 'docker_missing', params: {} }] } };
  assert.equal(dockerProblem(recipe, DOCKER), 'docker_missing');
  assert.equal(dockerProblem({ ...recipe, source: 'board' }, STACK), null);
  assert.deepEqual(fixedPortsOf(recipe, DOCKER), [8080, 5432]);
  assert.deepEqual(fixedPortsOf({ ...recipe, source: 'board' }, STACK), [], 'the ports of a proposal that is not in use');
  assert.equal(openQuestion({}), null);
  assert.match(sayCode(s.reasons, { code: 'backend', params: { label: 'Django', dir: 'api' } }), /Django/);
  assert.equal(sayCode(s.reasons, { code: 'new_one' }, s.reasons.unclear), s.reasons.unclear);
  assert.match(sayError(s, 'port_busy', { port: 8080, who: null }), /^Otro programa.*8080/);
  assert.match(sayError(s, 'port_busy', { port: 8080, who: { kind: 'container', name: 'db-1' } }), /el contenedor db-1/);
  assert.match(notesOf(s, { notes: [{ code: 'compose_env_copied', params: { file: '.env', example: '.env.example', left: ['DB_URL'], blank: [] } }, { code: 'new_one' }] }).join(), /^[^,]*, [^,]*\.env\.example, sin valor para: DB_URL\./);
  assert.match(sayError(s, 'one_at_a_time', { who: { kind: 'task', issue: 12 } }), /en la tarea #12\./);
  assert.match(sayError(s, 'values_missing', { names: ['A', 'B'] }), /A, B/);
  assert.equal(sayError(s, 'compose_unsafe', { service: 'db', what: 'privileged', file: 'compose.yaml' }), 'El archivo de Docker pide permisos sobre este equipo que el tablero no da (privileged): compose.yaml.');
  assert.match(sayError(s, 'compose_shared_volume', { names: ['shop'], file: 'c' }), /: shop\.$/);
  assert.match(sayError(s, 'compose_runner', { name: 'taller' }), /no en taller/);
  assert.equal(sayError(s, 'new_one'), null);
});
