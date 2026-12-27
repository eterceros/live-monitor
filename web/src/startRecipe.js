/** The start recipe as the form edits it: no React here, so it can be tested. */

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

/** What the form starts from: the recipe in use, else the one the files suggest. */
export const initialRecipe = (recipe) => recipe?.stack ?? recipe?.proposal?.stack ?? null;

/** `ready` (in use), `external` (a file or the board's configuration), `proposal` (complete, waits for a person), `draft` (something is missing) or `none`. */
export function recipeState(recipe) {
  if (recipe?.source === 'board') return 'ready';
  if (recipe?.source) return 'external';
  if (!recipe?.proposal || recipe.proposal.status === 'none') return 'none';
  return recipe.proposal.status === 'ready' ? 'proposal' : 'draft';
}
