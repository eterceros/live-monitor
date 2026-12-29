import { coldCountsOf, hasDetail, pickDetail } from './coldstore.js';
import { findItem } from './activity.js';
import { MAX_CHAT_MESSAGES } from './chats.js';

/**
 * What of a chat travels to a browser: the newest messages first, and of what
 * its turns did, only the lines. A chat of 600 messages holds some 19 MB, nearly
 * all of it tool output nobody opens, and a phone waited minutes for it.
 *
 * Nothing here changes what is stored: every function returns copies.
 *
 * A finished item travels as a cooled one does (`coldstore.js`): `cold: true`,
 * with `coldCounts` for the children it left behind. It also says `lazy: true`,
 * since its detail is still in the hot file, and `coldPaths`: the files its
 * children touched, for the browser's file links. `detailOf` answers the rest.
 */

export const CHAT_PAGE = 100;
/** Detail this short travels with its item: asking for it would cost more. */
export const INLINE_DETAIL = 100;
const MAX_PATHS = 300;

const PATH_TOOLS = new Set(['Read', 'Write', 'Edit']);
const ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const FINISHED = new Set(['done', 'error', 'stopped']);
const LIVE = new Set(['running', 'stopping']);

const finished = (item) => FINISHED.has(item.status) && (item.children ?? []).every(finished);

/** The absolute paths the items' Read/Write/Edit rows name, in the order they ran. */
function pathsOf(items, out = []) {
  for (const i of items ?? []) {
    if (PATH_TOOLS.has(i?.name) && typeof i.summary === 'string' && ABSOLUTE_RE.test(i.summary)) out.push(i.summary);
    if (i?.children) pathsOf(i.children, out);
  }
  return out;
}

/** The newest path of each file name, oldest first: all `chatPaths.js` looks up. */
function newestPaths(paths) {
  const byName = new Map();
  for (let n = paths.length - 1; n >= 0 && byName.size < MAX_PATHS; n -= 1) {
    const name = paths[n].split(/[\\/]/).pop();
    if (!byName.has(name)) byName.set(name, paths[n]);
  }
  return [...byName.values()].reverse();
}

/**
 * An item without the detail of what finished. One still going keeps its own
 * (it is what the panel shows live) and lightens what hangs under it.
 */
export function lightItem(item) {
  if (!item || typeof item !== 'object' || item.cold) return item;
  if (!finished(item)) return lightChildren(item);
  if (!hasDetail(item)) return item;
  const { output, command, text, children, ...light } = item;
  const nested = Array.isArray(children) && children.length > 0;
  const size = [output, command, text].reduce((n, v) => n + String(v ?? '').length, 0);
  if (!nested && size <= INLINE_DETAIL) return item;
  light.cold = true;
  light.lazy = true;
  if (nested) {
    light.coldCounts = coldCountsOf(item);
    const paths = newestPaths(pathsOf(children));
    if (paths.length) light.coldPaths = paths;
  }
  return light;
}

/** The item as it is, with its children lightened. */
function lightChildren(item) {
  return item?.children?.length ? { ...item, children: item.children.map(lightItem) } : item;
}

export const lightMessage = (message) => (message?.role === 'activity' && Array.isArray(message.items)
  ? { ...message, items: message.items.map(lightItem) }
  : message);

/**
 * A `chat-update` as it travels. The item that changed goes with its own
 * detail, and its children without theirs: each step of a subagent resent the
 * output of its hundred calls. The browser keeps the detail it already had.
 */
export function lightUpdate(update) {
  const { item, patch } = update;
  return {
    ...update,
    item: lightChildren(item),
    patch: Array.isArray(patch?.items) ? { ...patch, items: patch.items.map(lightItem) } : patch,
  };
}

/** The detail of one item, for whoever opens it; what hangs under it comes light. */
export const detailOf = (item) => pickDetail(lightChildren(item));

/** The item with that id anywhere in the chat's activity, or null. */
export function activityItem(chat, itemId) {
  for (const m of chat?.messages ?? []) {
    const item = m?.role === 'activity' ? findItem(m.items ?? [], (i) => i.id === itemId) : null;
    if (item) return item;
  }
  return null;
}

/** Whether a reply has something to say aloud: `splitVoice` in web/src/voice.js finds a block in it. */
export const speaks = (text) => /<voz>(?!\s*<\/voz>)\s*\S/i.test(String(text ?? ''));

/** Whether a review still waits for the person's decision. Mirrors `stillAsks` in web/src/decide.js. */
export function stillAsks(task, reviewId) {
  const cr = (task?.changeRequests ?? []).find((c) => c.reviewId === reviewId);
  return !cr || (cr.status === 'pending' && !cr.answeredAt && !cr.quiet && !cr.decidedAt && cr.reviewId !== task.activeChangeRequest);
}

/**
 * The messages before `start` the panel needs anyway, each told as the panel
 * tells it: what the chat waits on, its running plan, what still runs in the
 * background, the reviews to decide, and the newest of what it looks up from
 * the end: Claude's reply, the one it can read aloud (`lastSpokenReply`) and
 * why the turn is blocked (`blockedReason`).
 */
function pinnedBefore(chat, start, owner) {
  const { messages } = chat;
  const reply = (m) => m.role === 'assistant';
  const last = [
    reply,
    (m) => reply(m) && speaks(m.text),
    (m) => Boolean(chat.blocked && m.block) && m.block.machine === chat.blocked.machine,
  ].map((is) => messages.findLast(is));
  const out = [];
  for (let at = 0; at < start; at += 1) {
    const m = messages[at];
    if (last.includes(m)
      || (chat.pending && m.id === chat.pending.messageId)
      || (chat.plan && m.role === 'plan' && m.scope !== 'task' && m.record?.id === chat.plan.id)
      || (m.board?.kind === 'prRequest' && stillAsks(owner, m.board.reviewId))
      || (m.role === 'activity' && findItem(m.items ?? [], (i) => LIVE.has(i.status)))) {
      out.push({ at, message: lightMessage(m) });
    }
  }
  return out;
}

/**
 * One page of a chat: `{ chat, earlier: { count, pinned, paths } }`.
 *
 * - nothing asked: the newest `limit` messages;
 * - `from`: at least those, and everything since that message (a reload keeps
 *   what is on screen);
 * - `before`: the `limit` messages before that one, with nothing pinned. None
 *   when it is gone.
 *
 * `earlier.count` is how many messages come before the page. `pinned` are the
 * ones of those the panel cannot do without, each with its place (`at`);
 * `owner`, the task or holder of the chat, says which reviews are decided.
 */
export function chatPage(chat, { limit, before = null, from = null, owner = null } = {}) {
  const { messages } = chat;
  const asked = Number.parseInt(limit, 10);
  const size = Math.min(Math.max(Number.isFinite(asked) ? asked : CHAT_PAGE, 1), MAX_CHAT_MESSAGES);
  const at = (id) => messages.findIndex((m) => m.id === id);
  const end = before ? Math.max(at(before), 0) : messages.length;
  let start = Math.max(0, end - size);
  if (!before && from && at(from) >= 0) start = Math.min(start, at(from));
  const paths = [];
  for (const m of messages.slice(0, start)) if (m.role === 'activity') pathsOf(m.items, paths);
  return {
    chat: messages.slice(start, end).map(lightMessage),
    earlier: { count: start, pinned: before ? [] : pinnedBefore(chat, start, owner), paths: newestPaths(paths) },
  };
}
