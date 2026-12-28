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

/** The recipe in force: the board's own as it is, any other with its hidden values. */
export const rulingRecipe = (recipe) => (recipe?.source ? recipe.stack ?? recipe.current ?? null : null);

/** What the dialog starts from: the recipe in force, else the one the files suggest. */
export const initialRecipe = (recipe) => (recipe?.source ? rulingRecipe(recipe) : recipe?.proposal?.stack ?? null);

/** `board` or `file` (a recipe is in force), else what the analysis says: `complete`, `partial`, `unknown` or `none`. */
export function recipeState(recipe) {
  if (recipe?.source) return recipe.source === 'board' ? 'board' : 'file';
  return recipe?.proposal?.status ?? 'none';
}

/** The things not understood, together by kind, in the order they came. */
export function groupUnknown(unknown) {
  const kinds = new Map();
  for (const u of unknown ?? []) kinds.set(u.kind, [...(kinds.get(u.kind) ?? []), u]);
  return [...kinds].map(([kind, items]) => ({ kind, items }));
}

/** A service's own name, and what it is when that says more: `web · Vite`. */
export const serviceTitle = (name, label) => (label && label !== name ? `${name} · ${label}` : name);

/** A recipe as the commands it runs, in order. `key` is `install`, `build` or a service's name. */
export function commandsOf(stack) {
  const services = Object.entries(stack?.services ?? {});
  return [
    ...(stack?.installCommand ? [{ key: 'install', command: stack.installCommand }] : []),
    ...(stack?.buildCommand ? [{ key: 'build', command: stack.buildCommand }] : []),
    ...services.map(([key, svc]) => ({ key, service: serviceTitle(key, svc.label), command: svc.command ?? svc.binName ?? '', dir: svc.cwd, env: envToText(svc.env) })),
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

/** One of the server's notes in the reader's language, else its own English `message`. */
export function recipeNoteText(t, n) {
  const template = t.topbar.startRecipe.notes[n.code];
  return template ? fill(template, n) : String(n.message ?? n.code);
}

/** An app that was understood, in words. */
export const appText = (s, a) => fill(a.role === 'front' ? s.front : s.back, { label: a.label, dir: a.dir === '.' ? s.root : a.dir });

/** The file a recipe in force comes from. */
export const recipeFile = (s, recipe) => recipe.file ?? s.boardConfig;

/**
 * The message «Terminar con IA» leaves in the chat's box: what the board knows,
 * the draft, and what the agent may and may not do.
 * @param {object} what `{ name, recipe, stack, trial }`; `stack` is the draft on screen
 */
export function aiMessage(t, { name, recipe, stack, trial }) {
  const s = t.topbar.startRecipe;
  const { proposal } = recipe;
  const list = (items) => items.map((x) => `- ${x}`).join('\n');
  const unknown = (proposal.unknown ?? []).map((u) => `${s.kinds[u.kind] ?? u.kind}: ${[u.tool, u.file].filter(Boolean).join(' · ')}${u.names?.length ? ` (${u.names.join(', ')})` : ''}`);
  const silent = trial?.state === 'done' && trial.ok === false && !trial.cancelled
    ? [trial.error, ...(trial.services ?? []).filter((x) => !x.ok).map((x) => fill(s.try.silent, { name: serviceTitle(x.name, x.label) }))].filter(Boolean) : [];
  const tail = silent.length ? (trial.services?.find((x) => !x.ok && x.log?.length)?.log ?? trial.log ?? []).slice(-12) : [];
  // The board's own recipe is whole here; what goes to a chat is the copy with its secrets hidden.
  const draft = recipe.source ? recipe.current ?? null : stack;
  return [
    fill(s.ai.intro, { name }),
    `${s.understood}:\n${list(proposal.apps.length ? proposal.apps.map((a) => appText(s, a)) : [s.ai.nothing])}`,
    unknown.length && `${s.notUnderstood}:\n${list(unknown)}`,
    proposal.notes.length && `${s.ai.notes}:\n${list(proposal.notes.map((n) => recipeNoteText(t, n)))}`,
    proposal.cut && s.cut[proposal.cut],
    recipe.source && (recipe.source === 'board' ? s.ai.boardRules : fill(s.ai.rules, { file: recipeFile(s, recipe) })),
    draft && `${s.ai.draft}\n\`\`\`json\n${JSON.stringify(draft, null, 2)}\n\`\`\``,
    silent.length && `${s.ai.failed}\n${list(silent)}`,
    tail.length && `\`\`\`\n${tail.join('\n')}\n\`\`\``,
    fill(s.ai.ask, { guide: recipe.guide, machineFile: recipe.machineFile }),
  ].filter(Boolean).join('\n\n');
}
