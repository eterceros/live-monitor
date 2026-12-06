import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { HEAVY_DIR, safeName } from './splitfmt.js';
import { readJsonDurable, writeDurable } from './durable.js';

/**
 * Cold storage of a project chat's old activity detail.
 *
 * A holder's data file is rewritten whole on every save, and almost all of it
 * is what old turns' tools answered: outputs, commands, a subagent's calls and
 * narrative. Nobody reads that after a day, so it moves out: the top-level item
 * of an activity tree keeps its light fields (id, kind, name, summary, status,
 * timestamps…) plus `cold: true`, and its detail goes to a file of its own that
 * is written once and read only when someone opens the item.
 *
 * One file per activity message (one turn), so a file is small to read when a
 * card is opened and is never rewritten as the chat grows:
 *
 *   <data>/taskdata/projectchats-cold/<holder key>/<chat id>/<message id>.json
 *   { "v": 1, "key", "chatId", "messageId",
 *     "items": { "<item id>": { "cooledAt": "<iso>", "detail": { output?, command?, text?, children? } } } }
 *
 * Pure helpers here; the order of the writes (cold file first, then the hot
 * item) lives in `projectchats.js`.
 */

export const COLD_SCOPE = 'projectchats-cold';
export const COLD_VERSION = 1;

/** The fields that move out. Never id/kind/name/status/summary/timestamps: the card is drawn from those. */
export const DETAIL_FIELDS = Object.freeze(['output', 'command', 'text', 'children']);

/** For an item, the end of the road. `stopping` and `running` are not. */
const FINISHED = new Set(['done', 'error', 'stopped']);

export const coldRoot = (dataDir) => path.join(dataDir, HEAVY_DIR, COLD_SCOPE);
export const coldHolderDir = (dataDir, key) => path.join(coldRoot(dataDir), safeName(key));
export const coldChatDir = (dataDir, key, chatId) => path.join(coldHolderDir(dataDir, key), safeName(chatId));
export const coldPath = (dataDir, key, chatId, messageId) => path.join(coldChatDir(dataDir, key, chatId), `${safeName(messageId)}.json`);

/** The detail fields the item has, as they are (`undefined` ones left out). */
export function pickDetail(item) {
  const out = {};
  for (const f of DETAIL_FIELDS) if (item?.[f] !== undefined) out[f] = item[f];
  return out;
}

/**
 * When the item and everything under it finished, in ms; null while any of it
 * still runs (or never said it finished). Without a single `endedAt` in the
 * subtree the turn's own stamp stands in.
 */
export function finishedAt(item, message) {
  let latest = -Infinity;
  let ok = true;
  const walk = (i) => {
    if (!ok || !i || typeof i !== 'object') return;
    if (!FINISHED.has(i.status)) { ok = false; return; }
    const t = Date.parse(i.endedAt ?? '');
    if (Number.isFinite(t) && t > latest) latest = t;
    if (Array.isArray(i.children)) i.children.forEach(walk);
  };
  walk(item);
  if (!ok) return null;
  if (latest === -Infinity) {
    const t = Date.parse(message?.ts ?? '');
    return Number.isFinite(t) ? t : null;
  }
  return latest;
}

/** A top-level item that can go cold now: not cold yet, has detail, and finished before `cutoff`. */
export function coolable(item, message, cutoff) {
  if (!item || typeof item !== 'object' || item.cold || typeof item.id !== 'string' || !item.id) return false;
  if (!DETAIL_FIELDS.some((f) => item[f] !== undefined)) return false;
  const at = finishedAt(item, message);
  return at !== null && at <= cutoff;
}

/**
 * The cold file's content. `{status: 'missing'}`, `{status: 'ok', doc}` or
 * `{status: 'failed', problems, keptAt}` (with `aside`, a damaged file is moved
 * to `keptAt` so a fresh write cannot destroy it).
 */
export function readCold(file, { aside = false } = {}) {
  if (!existsSync(file)) return { status: 'missing' };
  const r = readJsonDurable(file, { generations: 0, aside });
  if (r.status !== 'ok') return r;
  const doc = r.value;
  if (!doc || typeof doc !== 'object' || !doc.items || typeof doc.items !== 'object' || Array.isArray(doc.items)) {
    return { status: 'failed', problems: [{ file, problem: 'not a cold activity file' }], keptAt: null };
  }
  return { status: 'ok', doc };
}

/** Writes the cold file durably (temp file, fsync, rename). Resolves when it is on disk. */
export async function writeCold(file, doc) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeDurable(file, [JSON.stringify(doc)]);
}
