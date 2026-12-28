/**
 * Which rows the strip of background work lists, and what it calls an agent's.
 * Pure, so the server's tests can run it.
 */

// Mirrors `SERVER_QUIET_MS`, `SERVER_CMD_RE`, `CLIENT_RE` and `isServerLike`
// in server/src/activity.js: the projection counts servers with that rule, and
// the strip must file the same items under «sirviendo».
const SERVER_QUIET_MS = 10 * 60 * 1000;
const SERVER_CMD_RE = /\bserve\b|server|listen|http\.server|--port|while\s+true/i;
const CLIENT_RE = /^(?:[A-Za-z_]\w*=\S+\s+)*(?:sudo\s+)?(?:curl|wget|xh|httpie|http|Invoke-WebRequest|iwr|nc|telnet)\b/i;
const LIVE = new Set(['running', 'stopping']);
const FINISHED = new Set(['done', 'error', 'stopped']);
const MIN_REMAINING_MS = 60 * 1000;

function isServerLike(item, now = Date.now()) {
  if (!item || item.kind !== 'bash' || !item.background || !LIVE.has(item.status)) return false;
  const since = Date.parse(item.outputChangedAt ?? item.startedAt ?? '');
  if (Number.isFinite(since) && now - since >= SERVER_QUIET_MS) return true;
  const command = String(item.command ?? '');
  if (CLIENT_RE.test(command.trimStart())) return false;
  return SERVER_CMD_RE.test(command) || item.port != null;
}

/** Mirrors `groupProgress` in activity.js: a wave's laggard sets the wait. */
function groupProgress(message, now) {
  const agents = (message.items ?? []).filter((i) => i.kind === 'agent');
  const finished = agents.filter((i) => FINISHED.has(i.status));
  const running = agents.filter((i) => i.status === 'running');
  const spans = finished
    .map((i) => Date.parse(i.endedAt) - Date.parse(i.startedAt))
    .filter((ms) => Number.isFinite(ms) && ms >= 0);
  const meanMs = spans.length ? spans.reduce((a, b) => a + b, 0) / spans.length : null;
  const remainingMs = meanMs != null && running.length
    ? Math.max(...running.map((i) => {
      const elapsed = now - Date.parse(i.startedAt);
      return Math.max(MIN_REMAINING_MS, meanMs - (Number.isFinite(elapsed) ? elapsed : 0));
    }))
    : null;
  return { running: running.length, remainingMs };
}

/**
 * Whether a row is a subagent's: the call that launched it, or a live row of
 * its task. A finished subagent resumed with a message is the second kind, a
 * `SendMessage` tool row. Mirrors server/src/chats.js, like the naming below.
 */
export const isAgentRow = (item) => item.kind === 'agent'
  || (item.taskType === 'local_agent' && Boolean(item.background) && LIVE.has(item.status));

/** One task is one agent, however many rows it has. */
const agentKey = (item) => item.taskId ?? item.id;

/**
 * A text field of a tool call, read from its row's summary: the call's JSON,
 * cut at 120 characters with «…». Null when the field is not there.
 */
function callField(json, key) {
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\(?:u[0-9a-fA-F]{4}|["\\\\/bfnrt]))*)(")?`).exec(json);
  if (!m) return null;
  let text;
  try { text = JSON.parse(`"${m[1]}"`); } catch { return null; }
  // No closing quote: the cut fell inside the text, maybe inside an escape.
  if (!m[2]) {
    text = text.replace(/…$/, '').replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    if (text) text += '…';
  }
  return text.trim() || null;
}

/** What to call an agent's row. A resumed one is named by the message it got. */
export function agentRowName(item) {
  const summary = String(item.summary ?? '').trim();
  if (item.kind === 'agent') return summary.replace(/^[^:]+:\s*/, '');
  if (!summary.startsWith('{')) return summary || item.name;
  return callField(summary, 'summary') ?? callField(summary, 'to') ?? item.name;
}

/**
 * Every live background item, split into what will end and what serves, and
 * how many agents of the waves still running are done. An agent with several
 * rows open gets one line: its own row, else the newest.
 */
export function collect(messages, now) {
  const working = [];
  const serving = [];
  const live = new Set();
  const all = new Set();
  const lines = new Map();
  let remainingMs = null;
  for (const m of messages) {
    if (m.role !== 'activity') continue;
    const group = groupProgress(m, now);
    if (group.running) {
      for (const i of m.items) if (i.kind === 'agent') all.add(agentKey(i));
      if (group.remainingMs != null) remainingMs = Math.max(remainingMs ?? 0, group.remainingMs);
    }
    const walk = (items) => {
      for (const i of items ?? []) {
        const agent = isAgentRow(i) && LIVE.has(i.status);
        if (agent) { live.add(agentKey(i)); all.add(agentKey(i)); }
        if (agent && i.background) {
          const line = lines.get(agentKey(i));
          if (!line) {
            const row = { messageId: m.id, item: i };
            lines.set(agentKey(i), row);
            working.push(row);
          } else if (line.item.kind !== 'agent') {
            Object.assign(line, { messageId: m.id, item: i });
          }
        } else if (LIVE.has(i.status) && i.background) {
          (isServerLike(i, now) ? serving : working).push({ messageId: m.id, item: i });
        }
        if (i.children) walk(i.children);
      }
    };
    walk(m.items);
  }
  return { working, serving, waves: { total: all.size, done: all.size - live.size, remainingMs } };
}
