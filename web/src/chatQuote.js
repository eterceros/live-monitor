/**
 * «Responder» on a message: the message travels as a Markdown quote at the
 * head of what you send, so Claude reads exactly what you point at, and the
 * chat shows it back as a quote inside your bubble.
 *
 *   > Claude · 10:03:
 *   > the first lines of the message…
 *
 *   what you wrote
 *
 * The excerpt is short on purpose: Claude has the whole conversation, the
 * quote only has to say which message.
 */

/** How much of the quoted message travels. */
export const QUOTE_MAX = 400;

/** «HH:MM» of a message's timestamp, or '' when it has none. */
export const timeOf = (ts) => {
  const d = ts ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toTimeString().slice(0, 5) : '';
};

/** The excerpt of a message for a quote: whitespace collapsed, cut at QUOTE_MAX with «…». */
export function excerptOf(text) {
  // Markdown marks read as noise in one line: bold/italic/code marks, list bullets and heading hashes go.
  const plain = String(text ?? '')
    .replace(/^\s*(?:[-*+]|\d+\.|#{1,6})\s+/gm, '')
    .replace(/(\*\*|__|`)/g, '');
  const flat = plain.replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1).trimEnd()}…` : flat;
}

/**
 * `body` with the quote of `{ who, time, text }` before it. An empty excerpt
 * quotes nothing.
 */
export function withQuote(quote, body) {
  const excerpt = excerptOf(quote?.text);
  if (!excerpt) return body;
  const head = [quote.who, quote.time].filter(Boolean).join(' · ');
  return `> ${head}:\n> ${excerpt}\n\n${body}`;
}

/**
 * The reverse, for showing a message you sent: its leading quote (if it starts
 * with one in the shape `withQuote` writes) and the rest. Anything else is
 * left as it is, so a `>` you typed yourself is never taken apart.
 *
 * @returns {{ quote: { head: string, text: string } | null, rest: string }}
 */
export function splitQuote(text) {
  const m = /^> ([^\n]*):\n> ([^\n]*)\n\n([\s\S]*)$/.exec(String(text ?? ''));
  if (!m) return { quote: null, rest: String(text ?? '') };
  return { quote: { head: m[1], text: m[2] }, rest: m[3] };
}
