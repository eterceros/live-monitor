/**
 * The message of the single commit a branch becomes. An agent drafts it and a
 * person edits it; what must not depend on either (the issue reference and the
 * co-authors, once each) is put here. Pure: texts in, a text out.
 */

const TRAILER = /^(co-authored-by|signed-off-by):\s*\S/i;

export const MESSAGE_MAX = 20_000;

/** The text without its co-author lines, and those lines, each person once. */
export function splitTrailers(text) {
  const trailers = [];
  const body = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').filter((l) => {
    if (!TRAILER.test(l.trim())) return true;
    trailers.push(l.trim());
    return false;
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { body, trailers: uniqueTrailers(trailers) };
}

/** One line per kind and email (or name, when there is no email), the first one winning. */
export function uniqueTrailers(trailers) {
  const seen = new Set();
  return trailers.filter((t) => {
    const kind = t.slice(0, t.indexOf(':')).toLowerCase();
    const who = (/<([^>]*)>/.exec(t)?.[1] || t.slice(t.indexOf(':') + 1)).trim().toLowerCase();
    if (seen.has(`${kind} ${who}`)) return false;
    seen.add(`${kind} ${who}`);
    return true;
  });
}

const join = (body, trailers) => [body, trailers.join('\n')].filter(Boolean).join('\n\n');

/** What the person confirmed, with each co-author once. Nothing else of theirs is touched. */
export function tidyMessage(text) {
  const { body, trailers } = splitTrailers(text);
  return join(body, trailers);
}

/** The line that ties the branch to its issue: the one its commits already used, else `Refs #n`. */
function issueLine(messages, issue) {
  const closes = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${issue}\\b`, 'i');
  for (const m of messages) {
    const found = closes.exec(m);
    if (found) return found[0][0].toUpperCase() + found[0].slice(1);
  }
  return `Refs #${issue}`;
}

/** A draft with its issue reference and every co-author of the commits it replaces. */
export function completeMessage(text, { messages = [], issue = null, coAuthors = [] } = {}) {
  const own = splitTrailers(text);
  const inherited = messages.flatMap((m) => splitTrailers(m).trailers);
  let { body } = own;
  if (issue && !new RegExp(`#${issue}\\b`).test(body)) body = `${body}\n\n${issueLine(messages, issue)}`;
  return join(body, uniqueTrailers([...own.trailers, ...inherited, ...coAuthors.map((a) => `Co-Authored-By: ${a.name} <${a.email}>`)]));
}

/** The message with no agent: the first commit's, then the rest as they were written. */
export function combineMessages(messages, { issue = null, coAuthors = [] } = {}) {
  const bodies = messages.map((m) => splitTrailers(m).body).filter(Boolean);
  const [first = 'Update the branch', ...rest] = bodies;
  const list = rest.map((b) => {
    const [subject, ...more] = b.split('\n');
    const detail = more.join('\n').trim();
    return `- ${subject}${detail ? `\n${detail.replace(/^(?=.)/gm, '  ')}` : ''}`;
  });
  return completeMessage([first, list.join('\n')].filter(Boolean).join('\n\n'), { messages, issue, coAuthors });
}

/** The commit message inside a session's answer, or null when there is none to use. */
export function parseMessage(text) {
  const raw = String(text ?? '').trim();
  const inside = /<commit>\s*([\s\S]*?)\s*<\/commit>/i.exec(raw)?.[1];
  const clean = inside?.replace(/^```[a-z]*\n([\s\S]*?)\n```$/i, '$1').trim();
  return clean && clean.length <= MESSAGE_MAX ? clean : null;
}

/** How each file was resolved, from the session's last answer: a rebase has no merge commit to say it in. */
export const rebaseNotes = (answer) => String(answer ?? '').split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => /^- `?[^\s`]+`?: \S/.test(l))
  .slice(0, 30)
  .map((l) => (l.length > 300 ? `${l.slice(0, 299)}…` : l));
