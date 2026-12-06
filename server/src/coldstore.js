import path from 'node:path';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { HEAVY_DIR, safeName } from './splitfmt.js';
import { inspectJson, quarantine, writeDurable } from './durable.js';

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
 * The hot item also gets `coldCounts` (`coldCountsOf`), so the folded line of
 * the turn reads the same with the children gone.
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

/** Whether the item has detail worth moving: a non-empty output/command/text, or children. */
export function hasDetail(item) {
  if (!item || typeof item !== 'object') return false;
  for (const f of ['output', 'command', 'text']) {
    const v = item[f];
    if (v !== undefined && v !== null && v !== '') return true;
  }
  const c = item.children;
  return c !== undefined && c !== null && !(Array.isArray(c) && c.length === 0);
}

/**
 * A top-level item that can go cold now: not cold yet, has detail, and both
 * finished and (if it was warmed back) warmed before `cutoff`. The warm stamp
 * keeps an agent someone just opened hot for another day instead of re-cooling
 * it within the hour, and keeps a backfill that is still reading its
 * transcript from having the item stripped under it.
 */
export function coolable(item, message, cutoff) {
  if (!item || typeof item !== 'object' || item.cold || typeof item.id !== 'string' || !item.id) return false;
  if (!hasDetail(item)) return false;
  const at = finishedAt(item, message);
  if (at === null) return false;
  const warmed = Date.parse(item.warmedAt ?? '');
  return Math.max(at, Number.isFinite(warmed) ? warmed : -Infinity) <= cutoff;
}

/**
 * What the stripped `children` counted, for the web's folded line
 * (`summarize`/`coldCounts` in `web/src/components/ActivityGroup.jsx`): every
 * item under `children`, recursively, never the item itself. `tools` counts
 * every descendant (subagents too) plus the calls descendant agents had already
 * hidden (`hiddenChildren`); the item's own `hiddenChildren` stays on it and is
 * not counted here.
 */
export function coldCountsOf(item) {
  const n = { tools: 0, agents: 0, failed: 0, lastEndedAt: null };
  let last = -Infinity;
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const i of list) {
      if (!i || typeof i !== 'object') continue;
      n.tools += 1;
      if (i.kind === 'agent') {
        n.agents += 1;
        n.tools += Number.isFinite(i.hiddenChildren) ? i.hiddenChildren : 0;
      }
      if (i.status === 'error') n.failed += 1;
      const t = Date.parse(i.endedAt ?? '');
      if (Number.isFinite(t) && t > last) { last = t; n.lastEndedAt = i.endedAt; }
      walk(i.children);
    }
  };
  walk(item?.children);
  return n;
}

const validateCold = (doc) => {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.items || typeof doc.items !== 'object' || Array.isArray(doc.items)) {
    throw new Error('not a cold activity file');
  }
};

/**
 * The cold file's content:
 * - `{status: 'missing'}`;
 * - `{status: 'ok', doc}`;
 * - `{status: 'busy', problems}`: it could not be read right now (EBUSY/EPERM
 *   from a scanner, or any other error opening it). Nothing is moved: the caller
 *   skips this round, never writes over it;
 * - `{status: 'failed', problems, keptAt}`: it was read and is damaged (empty,
 *   zeros, not JSON, wrong shape). With `aside` it is moved to `keptAt` so a
 *   fresh write cannot destroy it; `keptAt` null then means it could NOT be
 *   moved, and nothing may be written under its name.
 */
export function readCold(file, { aside = false } = {}) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return { status: 'missing' };
    return { status: 'busy', problems: [{ file, problem: `could not be read (${e.message})` }] };
  }
  const r = inspectJson(buf, validateCold);
  if (r.problem) {
    const keptAt = aside ? quarantine(file) : null;
    return { status: 'failed', problems: [{ file, problem: r.problem }], keptAt };
  }
  return { status: 'ok', doc: r.value };
}

/**
 * Writes the cold file durably (temp file, fsync, rename). `doc` (or its text)
 * is serialized NOW, before the first await: what lands is what the caller had
 * when it called, whatever changes in memory meanwhile. Resolves when it is on disk.
 */
export function writeCold(file, doc) {
  const text = typeof doc === 'string' ? doc : JSON.stringify(doc);
  return (async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeDurable(file, [text]);
  })();
}
