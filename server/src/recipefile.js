import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectOf } from './projects.js';
import { redact } from './secrets.js';

/**
 * A start recipe outside the board: written to the repository for the team
 * (`.board/stack.json`, never committed here), and what of one may be shown.
 *
 * @module recipefile
 */

const HIDDEN = '•••';
const SECRET_NAME = /PASS(WORD|WD|PHRASE)?(?![A-Z])|PWD|SECRET|TOKENS?(?![A-Z])|CREDENTIAL|(API|ACCESS|PRIVATE|SIGNING|ENCRYPTION|AUTH|LICENSE|SERVICE|MASTER)_?KEY|_KEY$|^KEY$|(^|_)(SALT|PIN|AUTH|DSN)$/i;
/** What a value nobody has to hide looks like: a switch, a number, a port of the board's or a local address. */
const PLAIN = /^(true|false|none|development|production|test|\d{1,6}|(https?:\/\/(127\.0\.0\.1|localhost)(:(\{port(:[^{}]+)?\}|\d+))?)?(\/[\w./-]{0,40})?|\{(port(:[^{}]+)?|value:\w+)\})$/i;
/** What even a secret's variable may hold and be harmless. A number is not: it may be a password. */
const SWITCH = /^(true|false|\{(port(:[^{}]+)?|value:\w+)\})$/i;
/** `user:{value:NAME}@` in an address names the secret, it does not hold it. */
const named = (text) => text.replace(/:\/\/[\w.-]*:\{value:\w+\}@/g, '://');
/** `DB_PASSWORD_FILE` says where the secret is, not what it is. */
const isSecretName = (name) => SECRET_NAME.test(name) && !/_FILE$/i.test(name);
/** A long run of letters and digits together, which no word is. */
const random = (text) => (text.match(/[A-Za-z0-9+=]{32,}/g) ?? []).some((run) => /\d/.test(run) && /[a-z]/i.test(run) && new Set(run).size > 12);
/** `NAME=x`, `--name x`, `--name=x` inside a command, when the name is a secret's. A variable of the shell is not a value. */
const namedIn = (text) => [...text.matchAll(/(?:^|\s)(?:--?)?([A-Za-z][\w-]*)(?:=|\s+)["']?([^\s"'-][^\s"']*)/g)]
  .some(([whole, name, value]) => (/=/.test(whole) || /^\s*--/.test(whole)) && isSecretName(name.replaceAll('-', '_')) && !/^[$%{]/.test(value) && !SWITCH.test(value));

const isSecret = (name, value) => value !== '' && (isSecretName(name)
  ? !SWITCH.test(value)
  : !PLAIN.test(value) && (redact(named(value)) !== named(value) || random(value) || namedIn(value)));

/** A copy of a recipe with every text passed through `use(value, name, path)`. */
function mapTexts(value, use, at = []) {
  // A number is a text here too: `"PASSWORD": 1234`.
  if (typeof value === 'string' || (typeof value === 'number' && at.at(-2) === 'env')) return use(value, at.at(-1) ?? '', at);
  if (Array.isArray(value)) return value.map((v, i) => mapTexts(v, use, [...at, String(i)]));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts(v, use, [...at, k])]));
}

const placesOf = (stack, wanted) => {
  const found = [];
  mapTexts(stack, (value, name, at) => { if (wanted(value, name, at)) found.push(at.join('.')); return value; });
  return found;
};
/** Not shown: what looks like a secret, and any variable whose value is not plainly harmless. */
const isHidden = (value, name, at) => isSecret(name, String(value)) || (at.at(-2) === 'env' && !PLAIN.test(value));

/** Where a recipe holds something that looks like a secret (`services.web.env.API_KEY`): never the value. */
export const secretsIn = (stack) => placesOf(stack, (value, name) => isSecret(name, String(value)));

/** A recipe as it may be shown. `secrets`: hides only what looks like one, for a recipe the person has to read before accepting it. */
export const maskRecipe = (stack, { secrets = false } = {}) => {
  const hide = secrets ? (value, name) => isSecret(name, String(value)) : isHidden;
  return stack ? mapTexts(stack, (...text) => (hide(...text) ? HIDDEN : text[0])) : null;
};
/** The commands of a recipe that would be shown as «•••»: nobody can accept what they cannot read. */
export const unreadable = (stack, { secrets = false } = {}) => placesOf(stack, (value, name, at) => /^(install|build|stop)?command$/i.test(name) && at.at(-2) !== 'env' && (secrets ? isSecret(name, String(value)) : isHidden(value, name, at)));
/** An environment file with its values hidden as a recipe's are. */
export const hideEnvText = (text, { secrets = false } = {}) => text.replace(/^(\s*(?:export\s+)?([\w.-]+)\s*=[ \t]*)(.*)$/gm, (line, head, name, value) => {
  const bare = value.trim().replace(/^(["'])(.*)\1$/, '$2');
  return isSecret(name, bare) || (!secrets && bare && !PLAIN.test(bare)) ? `${head}${HIDDEN}` : line;
});
/** Every text of a recipe, as `[value, path]`. */
export function textsOf(stack) {
  const all = [];
  mapTexts(stack, (value, _name, at) => { all.push([String(value), at.join('.')]); return value; });
  return all;
}

const refuse = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const lookAt = (file) => lstat(file).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });

/** The team's recipe file of a project: `{ file, exists }`. */
export async function teamFile(projectId) {
  const file = path.join(projectOf(projectId).repoPath, '.board', 'stack.json');
  return { file, exists: Boolean(await lookAt(file).catch(() => true)) };
}

/**
 * Writes a recipe to the team's file, for a person to review and commit.
 * Refuses secrets, a file that is there unless `replace`, and a link: it could
 * lead out of the project. The ports are each board's own (`portRange` stays out),
 * and so is the leave to use a variable of this machine (`passEnv`).
 * `unseen`: the recipe was not sent by the person, who saw it masked. What the
 * mask hides is then refused too: nobody shares a value they were not shown.
 */
export async function saveTeamRecipe(projectId, { portRange: _ports, passEnv: _mine, ...stack }, { replace = false, unseen = false } = {}) {
  const names = secretsIn(stack);
  if (names.length) throw refuse(400, 'team_secrets', `these values look like secrets and would be shared: ${names.join(', ')}`, { names });
  const hidden = unseen ? placesOf(stack, isHidden) : [];
  if (hidden.length) throw refuse(400, 'team_hidden', `the board does not show these values, so it does not share them: ${hidden.join(', ')}`, { names: hidden });
  const root = await realpath(projectOf(projectId).repoPath);
  const dir = path.join(root, '.board');
  const file = path.join(dir, 'stack.json');
  const [folder, there] = [await lookAt(dir), await lookAt(file).catch(() => null)];
  if ((folder && !folder.isDirectory()) || (there && !there.isFile())) throw refuse(409, 'team_link', `${file} is a link or not a plain file: nothing was written`);
  if (there && !replace) throw refuse(409, 'team_exists', `${file} already exists`);
  await mkdir(dir, { recursive: true });
  await writeFile(file, `${JSON.stringify(stack, null, 2)}\n`, { flag: replace ? 'w' : 'wx' });
}
