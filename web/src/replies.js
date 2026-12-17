/**
 * The rules of the «Review replies» window, kept out of the component so Node
 * can test them: what state each drafted reply is in, what a click on Publish
 * would do, and the word-by-word difference between two versions of a reply.
 * Old drafts carry only `threadId`, `path`, `line` and `body`.
 */

/** 'posted' | 'failed' | 'publish' | 'skip' | 'undecided'. */
export function replyState(d) {
  if (d.status === 'posted') return 'posted';
  if (d.decision === 'skip') return 'skip';
  if (d.status === 'failed') return 'failed';
  return d.decision === 'publish' ? 'publish' : 'undecided';
}

/** `publish` is what the next click would post: the approved ones, failed ones included. */
export function countReplies(drafts) {
  const out = { total: drafts.length, publish: 0, skip: 0, undecided: 0, posted: 0, failed: 0 };
  for (const d of drafts) {
    const state = replyState(d);
    if (state === 'failed') {
      out.failed += 1;
      if (d.decision === 'publish') out.publish += 1;
    } else out[state] += 1;
  }
  return out;
}

/** The reviewer's comment a reply answers. */
export const commentOf = (cr, threadId) => (cr.comments ?? []).find((c) => c.threadId === threadId) ?? null;

/** Threads with no reply drafted: the server's list, or worked out from the comments. */
export function unansweredOf(cr) {
  if (cr.unanswered) return cr.unanswered;
  const drafts = cr.draftReplies ?? [];
  if (!drafts.length) return [];
  const answered = new Set(drafts.map((d) => d.threadId));
  return (cr.comments ?? []).filter((c) => c.threadId && !answered.has(c.threadId));
}

/** How many replies the panel and the card announce: a lone PR comment counts as one. */
export const replyCount = (cr) => (cr.draftReplies ?? []).length || (cr.draftSummary ? 1 : 0);

/** Whether the panel and the card offer the window: also to read what a resolved request published. */
export const hasReplies = (cr) => replyCount(cr) > 0 && cr.status !== 'superseded';

/** The replies of a resolved request that never reached GitHub: still answerable. */
export const lateReplies = (cr) => (cr.status === 'resolved' ? (cr.draftReplies ?? []).filter((d) => d.status !== 'posted') : []);

/** Resolved with everything published: the window only shows it. */
export const repliesClosed = (cr) => cr.status === 'resolved' && !lateReplies(cr).length;

/** Only a real review, from someone who can be asked, gets a re-request. */
export const canRequestReview = (cr) => cr.source !== 'comments' && !cr.outsider;

/**
 * Why Publish is off, or null. Only approved replies are posted; with none, the
 * request is still not closed until every reply was decided on. A resolved one
 * publishes only what was approved since.
 */
export function publishBlock(cr, drafts, { unsaved = 0 } = {}) {
  const counts = countReplies(drafts);
  const late = cr.status === 'resolved';
  if (late && counts.posted === counts.total) return 'done';
  if (!late && cr.status !== 'fixed') return 'notPushed';
  if (unsaved > 0) return 'unsaved';
  if (drafts.some((d) => d.rewriting)) return 'rewriting';
  if (late && !counts.publish) return 'noneApproved';
  if (!counts.publish && (counts.undecided > 0 || counts.failed > 0)) return 'undecided';
  return null;
}

const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const DIFF_LIMIT = 4e6;

/** `[{ type: 'same'|'del'|'ins', text }]`, by words. */
export function wordDiff(before, after) {
  const a = String(before ?? '').match(TOKEN) ?? [];
  const b = String(after ?? '').match(TOKEN) ?? [];
  const out = [];
  const push = (type, text) => {
    const last = out[out.length - 1];
    if (last?.type === type) last.text += text;
    else out.push({ type, text });
  };
  if (a.length * b.length > DIFF_LIMIT) {
    if (a.length) push('del', a.join(''));
    if (b.length) push('ins', b.join(''));
    return out;
  }
  // Longest common subsequence, filled from the end so it is read forwards.
  const width = b.length + 1;
  const len = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      len[i * width + j] = a[i] === b[j] ? len[(i + 1) * width + j + 1] + 1
        : Math.max(len[(i + 1) * width + j], len[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push('same', a[i]); i += 1; j += 1; }
    else if (i < a.length && (j >= b.length || len[(i + 1) * width + j] >= len[i * width + j + 1])) { push('del', a[i]); i += 1; }
    else { push('ins', b[j]); j += 1; }
  }
  return out;
}
