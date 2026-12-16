// What the dialog shows while a proposal is being made (`decide.js`): where it
// is, what the session is reading and how long it usually takes. The durations
// of the last successful ones are kept in DATA_DIR/proposaltimings.json.
import './bootsnapshot.js';   // first: the start-up snapshot comes before any write
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readJsonDurable, writeDurableSync } from './durable.js';
import { outsideRunControl } from './stop.js';

/** Test seam: the shortest time between two announcements of one proposal. */
export const progressHooks = { everyMs: 1000 };

export const DEFAULT_ESTIMATE_MS = 180_000;
const KEEP = 10;
const TARGET_MAX = 80;

export const proposalTimingsFile = () => path.join(DATA_DIR, 'proposaltimings.json');

function durations() {
  try {
    const read = readJsonDurable(proposalTimingsFile(), { generations: 0 });
    return Array.isArray(read.value) ? read.value.filter((ms) => Number.isFinite(ms) && ms >= 0).slice(-KEEP) : [];
  } catch {
    return [];
  }
}

export function recordDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  try {
    writeDurableSync(proposalTimingsFile(), JSON.stringify([...durations(), Math.round(ms)].slice(-KEEP)));
  } catch { /* a lost measurement is not worth a failed proposal */ }
}

/** The median of the last successful ones, or a default marked as rough. */
export function estimate() {
  const list = durations().sort((a, b) => a - b);
  if (!list.length) return { estimateMs: DEFAULT_ESTIMATE_MS, estimateRough: true };
  const mid = Math.floor(list.length / 2);
  return { estimateMs: Math.round(list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2), estimateRough: false };
}

/** The proposal as it is sent now: `progress.sentAt` lets a browser measure how far its clock is off. */
export function stampProposal(proposal) {
  if (proposal?.status !== 'running' || !proposal.progress) return proposal;
  return { ...proposal, progress: { ...proposal.progress, sentAt: new Date().toISOString() } };
}
export const stampRequests = (requests) => requests.map((cr) => (cr.proposal?.progress ? { ...cr, proposal: stampProposal(cr.proposal) } : cr));

/** Stages only move forward within an attempt. */
const STAGES = ['queued', 'changes', 'code', 'writing'];
const ANSWER = '<proposal';

const slashes = (v) => String(v ?? '').replace(/\\/g, '/');

/**
 * A path as the dialog may show it: relative to the worktree, and only its name
 * when it is elsewhere. Works on the text alone, as the worktree may be on
 * another machine.
 */
export function relativeTarget(value, worktree) {
  const v = slashes(value).replace(/\s+/g, ' ').trim();
  const root = slashes(worktree).replace(/\/+$/, '');
  const fold = /^[a-z]:/i.test(root) ? (s) => s.toLowerCase() : (s) => s;
  if (root && fold(v) === fold(root)) return '.';
  if (root && fold(v).startsWith(`${fold(root)}/`)) return v.slice(root.length + 1);
  if (/^([a-z]:|\/|~)/i.test(v)) return v.replace(/\/+$/, '').split('/').at(-1);
  return v.replace(/^(\.\/)+/, '');
}

/** A search expression is not a path: only the worktree's own path is taken out of it. */
function searchTarget(pattern, worktree) {
  let text = String(pattern ?? '').replace(/\s+/g, ' ').trim();
  const root = String(worktree ?? '').replace(/[\\/]+$/, '');
  if (root) {
    const anySlash = root.split(/[\\/]+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]+');
    text = text.replace(new RegExp(`${anySlash}[\\\\/]*`, 'gi'), '');
  }
  return text;
}

const clipEnd = (text) => (text.length > TARGET_MAX ? `${text.slice(0, TARGET_MAX - 1)}…` : text);
const clipStart = (text) => (text.length > TARGET_MAX ? `…${text.slice(1 - TARGET_MAX)}` : text);

/**
 * Keeps `proposal.progress`. What changes is held here and copied onto the
 * proposal only when `publish` is about to be called, at most once per window,
 * with a trailing call: nothing is ever changed without being announced.
 */
export function trackProgress(proposal, worktree, publish) {
  const now = () => new Date().toISOString();
  const startedAt = now();
  const state = {
    stage: 'queued', queueAhead: 0, startedAt, runningAt: null, at: startedAt,
    filesRead: 0, activity: null, ...estimate(),
  };
  const read = new Set();
  const reading = new Map();   // tool call id -> the file it asked for
  let timer = null;
  let stopped = false;
  let last = 0;
  let written = '';   // the end of the text being streamed, to find the answer's mark

  const copy = () => { proposal.progress = { ...state }; };
  const flush = () => {
    timer = null;
    if (stopped) return;
    last = Date.now();
    copy();
    publish();
  };
  const set = (patch) => {
    if (stopped) return;
    const back = patch.stage && STAGES.indexOf(patch.stage) < STAGES.indexOf(state.stage);
    Object.assign(state, patch, back ? { stage: state.stage } : {}, { at: now() });
    if (timer) return;
    // The store's listeners must not inherit the run control of the session.
    timer = outsideRunControl(() => setTimeout(flush, Math.max(0, last + progressHooks.everyMs - Date.now())));
    timer.unref?.();
  };
  /** Only the thread that answers says it is writing: a subagent's words are not the answer. */
  const answering = (event, text) => !event.parentId && String(text ?? '').includes(ANSWER);
  copy();

  return {
    set,
    /** Copies the current state without waiting, for the caller to announce. */
    announced() { if (!stopped) { clearTimeout(timer); timer = null; last = Date.now(); copy(); } },
    runningAt: () => state.runningAt,
    start() { set({ stage: 'changes', queueAhead: 0, runningAt: now() }); },
    /** A session begins; the second one is the only step back in the stages. */
    attempt() {
      written = '';
      if (state.stage === 'writing') state.stage = 'code';
      set({ stage: 'code', activity: null });
    },
    /** An event of the session, as `claude.js` `dispatch` makes it. */
    onEvent(event) {
      if (event?.kind === 'tool') {
        const args = event.args ?? {};
        let activity = state.activity;
        if (event.name === 'Read' && args.file_path) {
          const file = relativeTarget(args.file_path, worktree);
          reading.set(event.id, file);
          activity = { kind: 'read', target: clipStart(file) };
        } else if (event.name === 'Grep') {
          activity = { kind: 'search', target: clipEnd(searchTarget(args.pattern, worktree)) };
        } else if (event.name === 'Glob') {
          activity = { kind: 'list', target: clipStart(relativeTarget(args.pattern, worktree)) };
        }
        set({ stage: 'code', activity });
      } else if (event?.kind === 'tool_end') {
        if (event.ok !== false && reading.has(event.id)) read.add(reading.get(event.id));
        reading.delete(event.id);
        set({ filesRead: read.size });
      } else if (event?.kind === 'chunk') {
        if (event.start) written = '';
        if (!event.parentId && event.text) written = (written + event.text).slice(-2000);
        const writing = answering(event, written);
        set(writing ? { stage: 'writing' } : {});
      } else if (event?.kind === 'text') {
        set(answering(event, event.text) ? { stage: 'writing' } : {});
      } else {
        set({});
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
    },
  };
}
