// How the board's state reaches this browser. The snapshot comes over HTTP on
// every (re)connection and the socket only brings what changes: on a phone, a
// large first WebSocket message could stay stuck while a GET loaded in seconds.
// The request starts once the socket is open, so no change falls between them;
// what the socket brings meanwhile waits and is replayed on top.

import { taskKey } from './taskKey.js';
import { noteSnapshot, noteTask, resetSeq } from './taskSeq.js';

export const SLOW_MS = 8 * 1000; // a download this long is worth a line on screen
export const EARLY_MS = 5 * 1000; // the socket has not opened: load without it
export const IDLE_MS = 60 * 1000; // a download without one new byte for this long is dead
// A download begun before this connection holds back the one that counts. It is
// kept while it moves (a weak link must be able to finish one), not otherwise:
export const STALL_MS = 5 * 1000; // this long without a new byte
export const NO_ANSWER_MS = 10 * 1000; // or without any answer at all
export const SILENCE_MS = 70 * 1000; // the board ticks every 25 s
export const WAKE_SILENCE_MS = 35 * 1000; // same, when the tab comes back to the front
const CHECK_MS = 5 * 1000;
const RETRY_MAX_MS = 60 * 1000;
const REOPEN_MS = 2 * 1000;
const REOPEN_MAX_MS = 10 * 1000;
const SILENCE_MAX_MS = 10 * 60 * 1000;

// State, where only the last message counts: held back until the snapshot lands.
// The rest (chat, log…) are events other panels listen to, and go straight on.
const STATE = new Set(['task', 'project-chat', 'settings', 'poll', 'upgrade', 'quota', 'usage', 'data-health']);
const stateKey = (msg) => {
  if (msg.type === 'task') return `task ${taskKey(msg.task)}`;
  if (msg.type === 'project-chat' && msg.holder) return `holder ${taskKey(msg.holder)}`;
  return msg.type;
};

/**
 * Runs `work(signal, moved)`, giving up only after `idleMs` without a call to
 * `moved`, never for being slow: the error then carries `timeout: true`.
 */
export async function whileMoving(work, { signal, idleMs = IDLE_MS, onProgress = () => {} } = {}) {
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort);
  let timer;
  let idle = false;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => { idle = true; abort(); }, idleMs); };
  try {
    wait();
    return await work(ctl.signal, () => { wait(); onProgress(); });
  } catch (e) {
    throw idle ? Object.assign(e, { timeout: true }) : e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    // A refused answer still has a body to let go of; harmless once it was read.
    abort();
  }
}

/** The body of an answer as text; `moved()` is called with each piece. */
export async function readText(res, moved) {
  const reader = res.body?.getReader?.();
  if (!reader) return res.text();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    moved();
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * GET the snapshot. Throws on anything that is not one (a 401, a proxy's
 * page), with the `status` of the answer: without it, there was no whole answer.
 */
export function fetchSnapshot(url, headers, opts) {
  return whileMoving(async (signal, moved) => {
    const res = await fetch(url, { headers, cache: 'no-store', signal });
    const refuse = (message) => Object.assign(new Error(message), { status: res.status });
    if (!res.ok) throw refuse(`HTTP ${res.status}`);
    moved();
    const text = await readText(res, moved);
    let data;
    try { data = JSON.parse(text); } catch (e) { throw refuse(e.message); }
    if (!Array.isArray(data?.tasks)) throw refuse('not a snapshot'); // i18n-ok: console diagnostic
    return data;
  }, opts);
}

/**
 * Keeps one socket open and the board loaded.
 * `connect()` returns a new WebSocket; `load(signal, onProgress)` resolves
 * to a snapshot.
 * `handlers`: one per message type, plus `onStatus(up)` and
 * `onLoadState('slow' | 'ok' | 'failed')`, which also tells of the reload after
 * a reconnection: until it lands, what is on screen may be out of date.
 */
export function createBoardLink({ connect, load, handlers, onOpen, onData }) {
  let socket = null;
  let stopped = false;
  let conn = 0; // which connection this is
  let up = false;
  let synced = false; // a snapshot from this connection is on screen
  let loaded = false; // some snapshot is on screen
  let early = false;
  let waiting = new Map(); // state messages held back until `synced`

  let fetching = null; // the AbortController of the request in flight
  let fetchingFrom = null; // the connection it was asked for on; null, without one
  let askedAt = 0;
  let movedAt = null; // when its last bytes came; null, no answer yet
  let retryTimer = null;
  let failures = 0;
  let slowTimer = null;

  let reopenTimer = null;
  let drops = 0;
  let lastHeard = 0;
  let heard = false; // this socket has said something
  let silent = 0; // sockets in a row that never did
  let ticks = true; // an older board sends none, so its silence means nothing

  const dispatch = (msg) => {
    if (msg.type === 'task' && !noteTask(taskKey(msg.task), msg.seq)) return;
    handlers[msg.type]?.(msg);
  };

  const show = (msg) => {
    loaded = true;
    failures = 0;
    clearTimeout(slowTimer);
    clearTimeout(retryTimer);
    retryTimer = null;
    handlers.snapshot?.(msg);
    handlers.onLoadState?.('ok');
  };

  const sync = (msg) => {
    if (!synced) resetSeq();
    if (!noteSnapshot(msg.seq)) return;
    synced = true;
    show(msg);
    const held = waiting;
    waiting = new Map();
    for (const m of held.values()) dispatch(m);
  };

  // --- the snapshot, over HTTP ---

  const pump = () => {
    if (stopped || fetching || retryTimer) return;
    if (up ? synced : loaded || !early) return;
    const ctl = new AbortController();
    const from = up ? conn : null;
    fetching = ctl;
    fetchingFrom = from;
    askedAt = Date.now();
    movedAt = null;
    clearTimeout(slowTimer);
    slowTimer = setTimeout(() => handlers.onLoadState?.('slow'), SLOW_MS);
    load(ctl.signal, () => { if (fetching === ctl) movedAt = Date.now(); }).then((data) => {
      if (stopped || fetching !== ctl) return;
      fetching = null;
      const msg = { ...data, type: 'snapshot' };
      if (up && from === conn) {
        // Already synced: the board sent a snapshot over the socket meanwhile,
        // and what followed it there may be newer than this answer.
        if (!synced) sync(msg);
      } else if (!synced) {
        // Asked for before this connection: worth showing, but changes may be
        // missing, so `pump` asks again.
        resetSeq();
        noteSnapshot(msg.seq);
        show(msg);
      }
      pump();
    }, (e) => {
      if (stopped || fetching !== ctl) return;
      fetching = null;
      clearTimeout(slowTimer);
      if (up && synced) return;
      // The board answered, and refused: that holds whatever became of the
      // socket meanwhile (without the token it opens and closes at once).
      const refused = e.status !== undefined;
      if (!up && loaded && !refused) return;
      // It died with the connection it came from: this one has not been tried.
      if (up && from !== conn) {
        if (refused) handlers.onLoadState?.('failed');
        pump();
        return;
      }
      console.warn('board snapshot:', e.message); // i18n-ok: console diagnostic
      handlers.onLoadState?.('failed');
      retryTimer = setTimeout(retryNow, Math.min(REOPEN_MS * 2 ** failures, RETRY_MAX_MS));
      failures += 1;
    });
  };
  // Lets go of a download from before this connection once it no longer moves.
  const dropStalled = () => {
    if (!up || !fetching || fetchingFrom === conn) return;
    const now = Date.now();
    if (movedAt === null ? now - askedAt < NO_ANSWER_MS : now - movedAt < STALL_MS) return;
    const old = fetching;
    fetching = null;
    old.abort();
    pump();
  };
  const retryNow = () => { clearTimeout(retryTimer); retryTimer = null; pump(); };

  // --- the socket ---

  const lost = () => {
    up = false;
    synced = false;
    socket = null;
    handlers.onStatus?.(false);
  };

  const open = () => {
    clearTimeout(reopenTimer);
    reopenTimer = null;
    const ws = connect();
    socket = ws;
    lastHeard = Date.now();
    heard = false;
    ws.onopen = () => {
      if (ws !== socket) return;
      conn += 1;
      up = true;
      synced = false;
      waiting = new Map();
      lastHeard = Date.now();
      handlers.onStatus?.(true);
      onOpen?.();
      dropStalled();
      // Back in touch: whatever made the last request fail may be over.
      if (retryTimer) retryNow(); else pump();
    };
    ws.onmessage = (ev) => {
      if (ws !== socket) return;
      lastHeard = Date.now();
      onData?.(ev.data);
      const msg = JSON.parse(ev.data);
      if (msg.type === 'tick') ticks = true;
      // Asked for no snapshot and one came first: a board from before ticks.
      else if (!heard && msg.type === 'snapshot') ticks = false;
      heard = true;
      silent = 0;
      drops = 0;
      if (msg.type === 'snapshot') sync(msg);
      else if (!synced && STATE.has(msg.type)) {
        const key = stateKey(msg);
        waiting.delete(key); // the last one, in the order they came
        waiting.set(key, msg);
      } else dispatch(msg);
    };
    ws.onclose = () => {
      if (ws !== socket) return;
      lost();
      if (stopped) return;
      reopenTimer = setTimeout(open, Math.min(REOPEN_MS * 2 ** drops, REOPEN_MAX_MS));
      drops += 1;
    };
  };

  // A dead connection can take minutes to report its own close: do not wait for it.
  const checkSilence = (limit) => {
    if (!socket || !ticks || Date.now() - lastHeard <= limit) return;
    const dead = socket;
    if (!heard) silent += 1;
    lost();
    dead.close();
    open();
  };
  // Longer each time nothing at all arrived, in case a slow download was cut.
  const watchdog = setInterval(() => {
    checkSilence(Math.min(SILENCE_MS * 2 ** silent, SILENCE_MAX_MS));
    dropStalled();
  }, CHECK_MS);

  const onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    if (reopenTimer) open(); else checkSilence(WAKE_SILENCE_MS);
    if (retryTimer) retryNow();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

  const earlyTimer = setTimeout(() => { early = true; pump(); }, EARLY_MS);
  open();

  return {
    get socket() { return socket; },
    close() {
      stopped = true;
      for (const timer of [retryTimer, slowTimer, reopenTimer, earlyTimer]) clearTimeout(timer);
      clearInterval(watchdog);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      fetching?.abort();
      socket?.close();
    },
  };
}
