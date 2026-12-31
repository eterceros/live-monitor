// The lock a person puts on one artifact: 🔒 in its title.
//
// The mark travels with the artifact, so every board that runs this code sees it;
// nothing outside a board honours it. The gate (artifactgate.js) cannot call the
// connector itself, so it judges from what the session's own reads and publishes
// returned: this module remembers that, per session. No store, no config.

export const LOCK_MARK = '🔒';

// How long a title seen unlocked is trusted: a lock put on from another chat or
// board after this session looked is noticed once it runs out.
export const FRESH_MS = 120_000;

// The connector tools whose answer starts with the server's own JSON about the
// artifact. Not `read_file`: its blocks are the artifact's content, which anyone
// who wrote it could make look like a title.
const REPORTS = /^mcp__claude[-_]artifacts__(get_artifact|list_artifacts|read_artifact|read_shared_artifact|publish_version|publish_files|edit_version|create_from_type)$/;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** One artifact is named by its UUID or by its link, which carries a shorter id. */
export function canvasKey(v) {
  const s = String(v ?? '').trim();
  return UUID.exec(s)?.[0]?.toLowerCase() ?? /\/artifact\/([A-Za-z0-9_-]+)/.exec(s)?.[1] ?? s;
}

/** The JSON object a text starts with, or null. Publish results follow it with prose. */
function leadingObject(text) {
  if (!text.startsWith('{')) return null;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i += 1;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth += 1;
    else if (c === '}' && (depth -= 1) === 0) {
      try { return JSON.parse(text.slice(0, i + 1)); } catch { return null; }
    }
  }
  return null;
}

/** The server's report inside a tool response: the first block that is a JSON object. */
function reportOf(response) {
  const blocks = Array.isArray(response) ? response : response?.content ?? [response];
  for (const block of Array.isArray(blocks) ? blocks : [blocks]) {
    const found = leadingObject(String((typeof block === 'string' ? block : block?.text) ?? '').trimStart());
    if (found) return found;
  }
  return null;
}

/** What one session knows about the locks of the artifacts it has seen. */
export function createLockBook({ now = Date.now } = {}) {
  const seen = new Map();   // key → { locked, title, at }
  return {
    observe(tool, response) {
      if (!REPORTS.test(String(tool ?? ''))) return;
      const report = reportOf(response);
      for (const entry of Array.isArray(report?.artifacts) ? report.artifacts : [report]) {
        if (typeof entry?.title !== 'string') continue;
        // `read_artifact` wraps the title in its «untrusted» tag: not for showing.
        const title = entry.title.replace(/<\/?untrusted-document-[0-9a-f]+>/g, '').trim();
        const known = { locked: title.includes(LOCK_MARK), title, at: now() };
        for (const name of [entry.slug, entry.url]) if (name) seen.set(canvasKey(name), known);
      }
    },
    /** The title last seen, for a question a person can recognise; or null. */
    title: (target) => seen.get(canvasKey(target))?.title ?? null,
    /** 'locked', 'open', or 'unread' (never seen, or seen open too long ago). */
    state(target) {
      const known = seen.get(canvasKey(target));
      if (!known) return 'unread';
      if (known.locked) return 'locked';
      return now() - known.at > FRESH_MS ? 'unread' : 'open';
    },
  };
}
