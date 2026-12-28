/** The start recipe as its dialog shows and edits it: no React here, so it can be tested. */
import { fill } from './i18n/index.js';

/** `{ A: '1' }` -> `A=1`, one per line. */
export const envToText = (env) => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');

/** The way back; a line with no `=` (or no name) is ignored, and nothing left is undefined. */
export function textToEnv(text) {
  const pairs = String(text).split('\n').map((line) => [line.slice(0, Math.max(line.indexOf('='), 0)).trim(), line.slice(line.indexOf('=') + 1).trim()])
    .filter(([name]) => name);
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}

/** A copy of an object with a field changed; an empty value removes it. */
export function withField(object, key, value) {
  const { [key]: _old, ...rest } = object ?? {};
  if (value === undefined || value === '') return rest;
  // In its place, so the services keep the order they start in.
  return Object.hasOwn(object ?? {}, key) ? { ...object, [key]: value } : { ...rest, [key]: value };
}

/** A copy of the recipe with one field of one service changed. */
export const withService = (stack, name, key, value) => ({
  ...stack, services: { ...stack.services, [name]: withField(stack.services[name], key, value) },
});

/** `passEnv` as it is typed; none is no field. */
export const textToNames = (text) => { const names = text.split(/[\s,;]+/).filter(Boolean); return names.length ? names : undefined; };

/** The recipe in force: the board's own as it is, any other with its hidden values. */
export const rulingRecipe = (recipe) => (recipe?.source ? recipe.stack ?? recipe.current ?? null : null);

/** The proposal's recipe, when it can be used as it is: a draft of something not understood is not offered. */
export const offered = (proposal) => (['ready', 'needs_input'].includes(proposal?.level) ? proposal.stack ?? null : null);

/** What the dialog starts from: the recipe in force, else the one the files suggest. */
export const initialRecipe = (recipe) => (recipe?.source ? rulingRecipe(recipe) : offered(recipe?.proposal));

/** Of `[{ name, filled }]`, whether the board still lacks a value. */
export const anyMissing = (names) => Boolean(names?.some((n) => !n.filled));

/** What only the person knows, the first thing not answered yet; null when nothing is. */
export const openQuestion = (proposal) => (proposal?.questions ?? []).find((q) => q.id !== 'values' || anyMissing(q.names)) ?? null;

export const usesDocker = (stack) => Object.values(stack?.services ?? {}).some((svc) => /\bdocker\b/.test(svc.command ?? ''));

/** `docker_missing` or `docker_stopped`, when what there is to start needs Docker. */
export const dockerProblem = (recipe, stack) => ((stack ? usesDocker(stack) : !recipe.source)
  ? recipe.proposal.notes?.find((n) => n.code.startsWith('docker_'))?.code ?? null : null);

/** The ports a recipe cannot change: with any, only one task at a time can run the app. */
export const fixedPortsOf = (recipe, stack) => [...new Set([
  ...Object.values(stack?.services ?? {}).flatMap((svc) => [svc.fixedPort, ...(svc.usesPorts ?? [])]).filter(Boolean),
  ...(stack && !recipe.source ? recipe.proposal.fixedPorts ?? [] : []),
])];

export const aiWorking = (ai) => ['writing', 'trying'].includes(ai?.state);
export const trialFailed = (trial) => trial?.state === 'done' && trial.ok === false && !trial.cancelled;
/** Reasons a trial failed that say nothing against the recipe: trying again is what helps. */
const NOT_THE_RECIPE = /^(trial_board_stopped|one_at_a_time|compose_(taken|runner)|port_|docker_|values_)/;

/**
 * The one thing to do now, and so the dialog's solid button; null is to close.
 * @param {object} now `{ recipe, ai, stack, changed, tried }`; `ai` is null when no AI loop is on screen
 * @returns {'stop'|'accept'|'use'|'save'|'recheck'|'answer'|'try'|'ai'|null}
 */
export function nextStep({ recipe, ai, stack, changed, tried }) {
  const { source, proposal, trial } = recipe;
  if (aiWorking(ai) || (trial && trial.state !== 'done')) return 'stop';
  if (ai) return { review: anyMissing(ai.values) ? 'answer' : 'accept', done: 'use', failed: 'ai' }[ai.state];
  if (source && changed) return 'save';
  if (tried) return source ? null : 'use';
  if (!source && proposal.level === 'none') return null;
  if (dockerProblem(recipe, stack)) return 'recheck';
  if (!source && openQuestion(proposal)) return 'answer';
  if (trialFailed(trial) && !NOT_THE_RECIPE.test(trial.errorCode ?? '')) return 'ai';
  return stack ? 'try' : source ? null : 'ai';
}

/** A service's own name, and what it is when that says more: `web · Vite`. */
export const serviceTitle = (name, label) => (label && label !== name ? `${name} · ${label}` : name);

/** A recipe as the commands it runs, in order. `key` is `install`, `build` or a service's name. */
export function commandsOf(stack) {
  const services = Object.entries(stack?.services ?? {});
  return [
    ...(stack?.installCommand ? [{ key: 'install', command: stack.installCommand }] : []),
    ...(stack?.buildCommand ? [{ key: 'build', command: stack.buildCommand }] : []),
    ...services.map(([key, svc]) => ({ key, service: serviceTitle(key, svc.label), command: svc.command ?? svc.binName ?? '', dir: svc.cwd, env: svc.env })),
  ];
}

const HIDDEN = '•••';
const shown = (v) => (Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v));
const order = (stack) => Object.keys(stack?.services ?? {}).join(', ');

/** Every field of a recipe on its own; `portRange` belongs to the machine and is not compared. */
function flat(stack) {
  const { services, portRange: _ports, ...top } = stack ?? {};
  const rows = Object.entries(top).map(([field, value]) => ({ service: null, field, value }));
  for (const [service, { env, ...fields }] of Object.entries(services ?? {})) {
    for (const [field, value] of Object.entries(fields)) rows.push({ service, field, value });
    for (const [variable, value] of Object.entries(env ?? {})) rows.push({ service, variable, value });
  }
  return new Map(rows.filter((r) => r.value !== undefined && r.value !== null && r.value !== '')
    .map((r) => [JSON.stringify([r.service, r.field, r.variable]), { ...r, value: shown(r.value) }]));
}

/**
 * What changes from one recipe to another: `{ service, field | variable, now,
 * next, hidden }`, null where it is absent. `hidden` marks a value the server
 * masked: it cannot be said to differ.
 */
export function compareRecipes(now, next) {
  const a = flat(now);
  const b = flat(next);
  const rows = [...new Set([...a.keys(), ...b.keys()])].map((key) => {
    const { value: _value, ...where } = a.get(key) ?? b.get(key);
    const pair = { now: a.get(key)?.value ?? null, next: b.get(key)?.value ?? null };
    return { ...where, ...pair, hidden: pair.now !== null && pair.next !== null && `${pair.now}${pair.next}`.includes(HIDDEN) };
  }).filter((r) => r.hidden || r.now !== r.next);
  const [was, will] = [order(now), order(next)];
  const sameServices = was.split(', ').sort().join() === will.split(', ').sort().join();
  return sameServices && was !== will ? [{ service: null, field: 'order', now: was, next: will, hidden: false }, ...rows] : rows;
}

/** The same recipe, as far as can be seen. */
export const sameRecipe = (a, b) => JSON.stringify(a) === JSON.stringify(b) || compareRecipes(a, b).length === 0;

/** A note or a reason of the server in the reader's language; `other` for one this web does not know yet. */
export const sayCode = (texts, { code, params, file }, other = null) => (texts[code]
  ? fill(texts[code], { file, ...Object.fromEntries(Object.entries(params ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])) }) : other);

/** What the person should know of a proposal, besides what the dialog shows in its own place. */
export const notesOf = (s, proposal) => (proposal.notes ?? []).map((n) => {
  const gaps = n.code === 'compose_env_copied' ? [...(n.params.left ?? []), ...(n.params.blank ?? [])] : [];
  return sayCode(s.notes, gaps.length ? { code: 'compose_env_gaps', params: { ...n.params, gaps } } : n);
}).filter(Boolean);

/** The team's file, as a person finds it in the repository. */
export const TEAM_FILE = '.board/stack.json';

/** The file a recipe in force comes from. */
export const recipeFile = (s, recipe) => (recipe.source === 'repo' ? TEAM_FILE : recipe.file ?? s.boardConfig);

/** Env to read: a value kept on the machine (`{value:NAME}`) is said to be there. */
export const envAsRead = (env, stored) => envToText(env).replace(/\{value:[^{}]+\}/g, stored);

/** A refusal or a failure in words, from its code; null when this web does not know it. */
export function sayError(s, code, info) {
  const { names, who, ...rest } = info ?? {};
  const holder = who && sayCode(s.holders, { code: who.kind, params: who });
  return sayCode(s.errors, { code: code === 'port_busy' && holder ? 'port_busy_by' : code, params: { ...rest, who: holder, list: names?.join(', ') } })
    // What a compose file asks for is said the same whether it was read or about to start.
    ?? (code?.startsWith('compose_') ? sayCode(s.reasons, { code, params: info, file: info?.file }) : null);
}

/** Why a trial failed: the board's reasons in the reader's language, else as the process said it. */
export const trialError = (s, trial) => sayError(s, trial.errorCode, trial.errorInfo) ?? trial.error;
