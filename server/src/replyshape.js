// The shape of one drafted review reply (`cr.draftReplies[]`). A leaf module:
// the pipeline writes it, `reviewreplies.js` changes it, the store completes it.

export const EXPLANATION_MAX = 2000;

const DEFAULTS = Object.freeze({
  explanation: null, explanationStale: false, decision: null, edited: false,
  rewriting: false, rewriteError: null, previous: null, status: 'draft', url: null, error: null,
});

/** Completes a reply in place; drafts stored before these fields keep working. */
export function completeReply(reply, status = 'draft') {
  for (const [field, value] of Object.entries(DEFAULTS)) {
    if (reply[field] === undefined) reply[field] = field === 'status' ? status : value;
  }
  if (reply.original === undefined) reply.original = reply.body;
  return reply;
}

export const newReply = ({ threadId, path, line, body, explanation = null }) =>
  completeReply({ threadId, path, line, body, explanation });
