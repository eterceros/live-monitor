import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectOf } from './projects.js';

/**
 * A start recipe outside the board: written to the repository for the team
 * (`.board/stack.json`, never committed here), and what of one may be shown.
 *
 * @module recipefile
 */

const HIDDEN = '•••';
const SECRET_NAME = /PASS(WORD|WD|PHRASE)?(?![A-Z])|PWD|SECRET|TOKENS?(?![A-Z])|CREDENTIAL|(API|ACCESS|PRIVATE|SIGNING|ENCRYPTION|AUTH|LICENSE|SERVICE|MASTER)_?KEY|_KEY$|^KEY$|(^|_)(SALT|PIN|AUTH|DSN)$/i;
const SECRET_VALUE = new RegExp([
  String.raw`-----BEGIN `, String.raw`\bgh[a-z]_\w{16,}`, String.raw`\bgithub_pat_\w+`, String.raw`\bglpat-[\w-]{10,}`, String.raw`\bnpm_\w{20,}`, String.raw`\bsk[-_][\w-]{12,}`,
  String.raw`\bAKIA[A-Z0-9]{16}\b`, String.raw`\bAIza[\w-]{30,}`, String.raw`\bxox[a-z]-`, String.raw`\beyJ[\w-]{8,}\.`, String.raw`\bBearer\s+\S{8,}`,
  // user:password@host
  String.raw`:\/\/[^\s/@]*:[^\s/@{$%][^\s/@]*@`,
].join('|'));
/** What a value nobody has to hide looks like: a switch, a number, a port of the board's or a local address. */
const PLAIN = /^(true|false|\d{1,6}|(https?:\/\/(127\.0\.0\.1|localhost)(:(\{port(:[^{}]+)?\}|\d+))?)?(\/[\w./-]{0,40})?|\{port(:[^{}]+)?\})$/i;
/** What even a secret's variable may hold and be harmless. A number is not: it may be a password. */
const SWITCH = /^(true|false|\{port(:[^{}]+)?\})$/i;
/** `DB_PASSWORD_FILE` says where the secret is, not what it is. */
const isSecretName = (name) => SECRET_NAME.test(name) && !/_FILE$/i.test(name);
/** A long run of letters and digits together, which no word is. */
const random = (text) => (text.match(/[A-Za-z0-9+=]{32,}/g) ?? []).some((run) => /\d/.test(run) && /[a-z]/i.test(run) && new Set(run).size > 12);
/** `NAME=x`, `--name x`, `--name=x` inside a command, when the name is a secret's. A variable of the shell is not a value. */
const namedIn = (text) => [...text.matchAll(/(?:^|\s)(?:--?)?([A-Za-z][\w-]*)(?:=|\s+)["']?([^\s"'-][^\s"']*)/g)]
  .some(([whole, name, value]) => (/=/.test(whole) || /^\s*--/.test(whole)) && isSecretName(name.replaceAll('-', '_')) && !/^[$%{]/.test(value) && !SWITCH.test(value));

const isSecret = (name, value) => value !== '' && (isSecretName(name)
  ? !SWITCH.test(value)
  : !PLAIN.test(value) && (SECRET_VALUE.test(value) || random(value) || namedIn(value)));

/** A copy of a recipe with every text passed through `use(value, name, path)`. */
function mapTexts(value, use, at = []) {
  // A number is a text here too: `"PASSWORD": 1234`.
  if (typeof value === 'string' || (typeof value === 'number' && at.at(-2) === 'env')) return use(value, at.at(-1) ?? '', at);
  if (Array.isArray(value)) return value.map((v, i) => mapTexts(v, use, [...at, String(i)]));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts(v, use, [...at, k])]));
}

/** Where a recipe holds something that looks like a secret (`services.web.env.API_KEY`): never the value. */
export function secretsIn(stack) {
  const found = [];
  mapTexts(stack, (value, name, at) => { if (isSecret(name, String(value))) found.push(at.join('.')); return value; });
  return found;
}

/** A recipe as it may be shown: what looks like a secret is hidden, and so is any variable whose value is not plainly harmless. */
export const maskRecipe = (stack) => (stack ? mapTexts(stack, (value, name, at) => (isSecret(name, String(value)) || (at.at(-2) === 'env' && !PLAIN.test(value)) ? HIDDEN : value)) : null);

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
 * lead out of the project. The ports are each board's own (`portRange` stays out).
 */
export async function saveTeamRecipe(projectId, { portRange: _ports, ...stack }, { replace = false } = {}) {
  const names = secretsIn(stack);
  if (names.length) throw refuse(400, 'team_secrets', `these values look like secrets and would be shared: ${names.join(', ')}`, { names });
  const root = await realpath(projectOf(projectId).repoPath);
  const dir = path.join(root, '.board');
  const file = path.join(dir, 'stack.json');
  const [folder, there] = [await lookAt(dir), await lookAt(file).catch(() => null)];
  if ((folder && !folder.isDirectory()) || (there && !there.isFile())) throw refuse(409, 'team_link', `${file} is a link or not a plain file: nothing was written`);
  if (there && !replace) throw refuse(409, 'team_exists', `${file} already exists`);
  await mkdir(dir, { recursive: true });
  await writeFile(file, `${JSON.stringify(stack, null, 2)}\n`, { flag: replace ? 'w' : 'wx' });
}
