// New comments on a task that is finished and waiting for approval. Pure: which
// of them are new, and the request a person is asked about. Nothing here starts
// work.
import { commentsBlock } from './issuecomments.js';

/** Hidden in what the board publishes, so it never reads its own words back as a request. */
export const BOARD_MARK = '<!-- live-monitor -->';
// The board's own mark, and the one its issue-closing comments already carried.
const ANY_BOARD_MARK = /<!--\s*(live-monitor|claude-agent:)[^>]*-->/i;

export const hasBoardMark = (body) => ANY_BOARD_MARK.test(String(body ?? ''));

export const withBoardMark = (body) => `${String(body).replace(/\s+$/, '')}\n\n${BOARD_MARK}\n`;

const keyOfItem = (c) => `${c.kind}:${c.id}`;
const stampOf = (c) => c.updatedAt ?? c.createdAt ?? '';

/** The comments a request was made of, as they are now: untouched ones, and whether any changed. */
export function itemsNow(request, items) {
  const now = new Map(items.map((c) => [keyOfItem(c), c]));
  const kept = [];
  let changed = false;
  for (const { key, stamp } of request.items ?? []) {
    const c = now.get(key);
    if (c && stampOf(c) === stamp) kept.push(c);
    else changed = true;
  }
  return { kept, changed };
}

/** `{ key: updatedAt }` for everything read so far. */
export function markSeen(seen, items) {
  const next = { ...(seen ?? {}) };
  for (const c of items) next[keyOfItem(c)] = stampOf(c);
  return next;
}

/**
 * What a person has not been asked about: written after the baseline, or edited
 * since it was seen. The board's own posts never count.
 */
export function unseen(items, seen, baseline) {
  const out = [];
  for (const c of items) {
    if (!c.body?.trim() || ANY_BOARD_MARK.test(c.body)) continue;
    const before = seen?.[keyOfItem(c)];
    if (before === undefined) {
      if (String(c.createdAt ?? '') > baseline) out.push(c);
    } else if (before !== stampOf(c)) {
      out.push({ ...c, edited: true });
    }
  }
  return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

const where = (c) => (c.path ? `On ${c.path}${c.line ? `:${c.line}` : ''}\n` : '');

/**
 * One change request for a batch of comments. `needsPerson` keeps it from ever
 * becoming the active one by itself. Its id is negative so it cannot collide
 * with a review's, and its own so an edited comment asked again is another one.
 */
export function commentRequest(comments, id) {
  const listed = comments.map((c) => ({
    ...c,
    body: `${c.edited ? '(edited after it was first read)\n' : ''}${where(c)}${c.body}`,
  }));
  return {
    reviewId: -Math.abs(id),
    source: 'comments',
    needsPerson: true,
    author: [...new Set(comments.map((c) => c.author))].join(', '),
    url: comments.at(-1).url,
    body: commentsBlock(listed).trim(),
    comments: [],
    threadIds: [],
    // What it was made of, to retire it when that is edited or deleted.
    items: comments.map((c) => ({ key: keyOfItem(c), stamp: stampOf(c) })),
    commitId: null,
    submittedAt: comments.at(-1).createdAt,
  };
}
