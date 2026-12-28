import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { machineStackFile } from './repo-stack.js';

/**
 * The values only the person knows (or lets the board generate) of a project's
 * start recipe. They live in one file beside the machine's own recipes, outside
 * every repository; a recipe names them as `{value:NAME}` inside `env`, and only
 * the engine (`stack.js`) puts them in, when it launches something.
 *
 * They are never answered to the browser, logged or written for the team: use
 * {@link valueNames} to tell which exist and {@link maskValues} on any text a
 * command of the project printed. Like the recipes there, the file stays when a
 * project is taken off the board: bringing it back finds it.
 *
 * @module recipevalues
 */

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_VALUES = 100;
const MAX_CHARS = 8000;
const HIDDEN = '•••';

/** Project id -> its file as last found: what stops a trial still needs it once the project is gone. */
const files = new Map();

export function valuesFile(projectId) {
  let file = null;
  try { file = machineStackFile(projectId)?.replace(/\.json$/, '.values.json') ?? null; } catch { /* no longer registered */ }
  if (file) files.set(projectId, file);
  return file ?? files.get(projectId) ?? null;
}

/** `{ NAME: value }`, empty when there are none. An unreadable file throws, without its content. */
export function readValues(projectId) {
  const file = valuesFile(projectId);
  if (!file) return {};
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  let all = null;
  // The parser's own message quotes the text it could not read.
  try { all = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* told below */ }
  if (!all || typeof all !== 'object' || Array.isArray(all)) throw new Error(`${file} is not a JSON object of values`);
  return Object.fromEntries(Object.entries(all).filter(([name, value]) => NAME.test(name) && typeof value === 'string'));
}

/** The names that have a value. */
export const valueNames = (projectId) => Object.keys(readValues(projectId));

/**
 * Keeps the values a person wrote (`values`) and new random ones (`generate`).
 * An empty value forgets the name. The rest of the file stays as it was. One that
 * is there is not generated again without `replace`: a database keeps the password
 * it was made with, and with another one it no longer opens.
 */
export function saveValues(projectId, { values = {}, generate = [], replace = false } = {}) {
  const refuse = (message) => { throw Object.assign(new Error(message), { status: 400, code: 'bad_values' }); };
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Array.isArray(generate)) refuse('expected { values: { NAME: text }, generate: [NAME] }');
  const all = new Map(Object.entries(readValues(projectId)));
  for (const name of [...Object.keys(values), ...generate]) if (typeof name !== 'string' || !NAME.test(name)) refuse('a name is not that of an environment variable');
  for (const [name, value] of Object.entries(values)) {
    // One line, because the logs that hide it are read line by line.
    if (typeof value !== 'string' || value.length > MAX_CHARS || /[\0\r\n]/.test(value)) refuse(`the value of ${name} has to be one line of text`);
    if (value) all.set(name, value); else all.delete(name);
  }
  // Letters and digits only: safe inside a connection address and in any shell.
  for (const name of generate) if (replace === true || !all.has(name)) all.set(name, randomBytes(24).toString('hex'));
  if (all.size > MAX_VALUES) refuse('too many values');
  write(valuesFile(projectId), `${JSON.stringify(Object.fromEntries(all), null, 2)}\n`);
}

/**
 * Whole or not at all, and no copy of the old ones left. Closed to other people
 * by its mode; on Windows by the home folder it is in, which only its owner opens.
 */
function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The names a recipe asks for, wherever it does. */
export const valuesAsked = (stack) => [...new Set([...JSON.stringify(stack ?? {}).matchAll(/\{value:([^{}"]+)\}/g)].map((m) => m[1]))];

const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What hides the project's values in texts, read once: `(text) => text`. A value
 * is looked for as it is, inside JSON and inside an address; a very short one
 * only where it stands alone, or it would eat the words around it.
 */
export function maskValues(projectId) {
  let values;
  try { values = Object.values(readValues(projectId)); } catch { values = []; }
  const forms = [...new Set(values.filter(Boolean).flatMap((v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)]))].sort((a, b) => b.length - a.length);
  if (!forms.length) return (text) => text;
  const any = new RegExp(forms.map((v) => (v.length < 5 ? `(?<![A-Za-z0-9])${escaped(v)}(?![A-Za-z0-9])` : escaped(v))).join('|'), 'g');
  return (text) => String(text ?? '').replace(any, HIDDEN);
}
