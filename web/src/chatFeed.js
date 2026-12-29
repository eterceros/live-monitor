/**
 * The messages of the chat on screen: the GETs that load them, a page at a
 * time, and the live events laid over them. Pure of React and of the DOM, so
 * the server's tests can run it.
 */
import { applyUpdate, keepDetails } from './activityMerge.js';
import { NO_ANSWER_MS, STALL_MS } from './loadGuard.js';

// The server's own cap (`MAX_CHAT_MESSAGES` in server/src/chats.js). It drops
// the oldest message without an event, and never sends the close of its rows.
export const MAX_CHAT_MESSAGES = 600;
export const RETRY_MS = 1000;
export const RETRY_MAX_MS = 30 * 1000;

/**
 * What the panel shows. The first `pins.length` of `messages` are older ones it
 * needs anyway (what it waits on, what still runs): there may be others missing
 * between them, and between them and the rest. `pins` holds their places.
 *
 * `count`: messages before the first one that is not pinned. `paths`: the files
 * those touched. `loaded`: whether some answer has landed.
 */
export const EMPTY_CHAT = Object.freeze({
  messages: [], pins: [], count: 0, paths: [], loaded: false, loadingEarlier: false,
});

/** Adds a message, or replaces the one with its id; the oldest leave past the cap. */
export function addMessage(messages, message, cap = MAX_CHAT_MESSAGES) {
  const at = messages.findIndex((m) => m.id === message.id);
  if (at >= 0) return [...messages.slice(0, at), message, ...messages.slice(at + 1)];
  return [...messages, message].slice(-cap);
}

/** How many earlier messages are left to load. */
export const missing = (chat) => chat.count - chat.pins.length;

/** The oldest message with nothing missing after it: where the next page ends. */
export const firstOf = (chat) => chat.messages[chat.pins.length]?.id ?? null;

function withMessage(chat, message) {
  const { pins, count } = chat;
  const held = chat.messages.length - pins.length;
  const messages = addMessage(chat.messages, message, Infinity);
  if (messages.length === chat.messages.length || count + held < MAX_CHAT_MESSAGES) return { ...chat, messages };
  // The server dropped its oldest: one of those not loaded, maybe a pinned one.
  if (!count) return { ...chat, messages: messages.slice(1) };
  const gone = pins[0] === 0;
  return {
    ...chat,
    messages: gone ? messages.slice(1) : messages,
    pins: pins.slice(gone ? 1 : 0).map((at) => at - 1),
    count: count - 1,
  };
}

function withUpdate(chat, update) {
  const messages = applyUpdate(chat.messages, update);
  if (messages === chat.messages) return chat;
  const at = messages.length < chat.messages.length ? chat.messages.findIndex((m) => m.id === update.messageId) : -1;
  if (at < 0 || at >= chat.pins.length) return { ...chat, messages };
  const pins = [...chat.pins.slice(0, at), ...chat.pins.slice(at + 1).map((p) => p - 1)];
  return { ...chat, messages, pins, count: chat.count - 1 };
}

const emptied = (chat) => ({ ...EMPTY_CHAT, loaded: chat.loaded });

/** The newest messages as they came, keeping the detail already here. */
function fromAnswer(answer, chat) {
  const { count = 0, pinned = [], paths = [] } = answer.earlier ?? {};
  return {
    ...chat,
    messages: keepDetails([...pinned.map((p) => p.message), ...(answer.chat ?? [])], chat.messages),
    pins: pinned.map((p) => p.at),
    count,
    paths,
    loaded: true,
  };
}

/** An earlier page put in its place. A pinned message in it is already here, and newer. */
function withEarlier(chat, answer, missed) {
  const { count = 0, paths = [] } = answer.earlier ?? {};
  const pinned = chat.messages.slice(0, chat.pins.length);
  const live = new Map(pinned.map((m) => [m.id, m]));
  const page = missed.reduce((list, update) => applyUpdate(list, update), answer.chat ?? []).map((m) => live.get(m.id) ?? m);
  const inPage = new Set(page.map((m) => m.id));
  return {
    ...chat,
    messages: [...pinned.filter((m) => !inPage.has(m.id)), ...page, ...chat.messages.slice(chat.pins.length)],
    pins: chat.pins.filter((_, n) => !inPage.has(pinned[n].id)),
    count,
    paths,
  };
}

const LIVE = new Set(['running', 'stopping']);

/**
 * `fetchPage({ from, before, signal, onProgress })` resolves to a page of the
 * chat (`api.chat`); `onChange(chat, { prepended })` gets what to show.
 *
 * An answer may have been written before an event that got here first, so what
 * arrives while a GET is out is shown at once and applied again over its
 * answer. Only one GET for the newest messages is out at a time, and a failed
 * one is asked for again.
 */
export function createChatFeed({ fetchPage, onChange }) {
  let chat = EMPTY_CHAT;
  let stopped = false;
  let head = null; // the GET of the newest messages: { ctl, askedAt, movedAt, during, removed }
  let again = false; // events may have been missed since it was asked for: ask once more after it
  let page = null; // the GET of an earlier page: { ctl, before, missed }
  let wantPage = false; // asked for, waiting for `head`
  let failures = 0;
  let retryTimer = null;
  let stallTimer = null;
  const needed = new Set(); // messages not loaded already asked for: once each, the server may no longer have them

  const show = (next, how = {}) => {
    const loadingEarlier = Boolean(page || wantPage);
    if (next === chat && next.loadingEarlier === loadingEarlier) return;
    chat = { ...next, loadingEarlier };
    onChange(chat, how);
  };
  const apply = (change) => {
    head?.during.push(change);
    show(change(chat));
  };

  const dropPage = () => { page?.ctl.abort(); page = null; };

  const askPage = () => {
    wantPage = false;
    const before = firstOf(chat);
    if (!before || missing(chat) <= 0) { show(chat); return; }
    const mine = { ctl: new AbortController(), before, missed: [] };
    page = mine;
    show(chat);
    fetchPage({ before, signal: mine.ctl.signal }).then((answer) => {
      if (mine !== page) return;
      page = null;
      if (firstOf(chat) === before) show(withEarlier(chat, answer, mine.missed), { prepended: true });
      else show(chat);
    }, () => {
      if (mine !== page) return;
      page = null; // the button is back: the person asks again
      show(chat);
    });
  };

  const ask = () => {
    clearTimeout(retryTimer);
    clearTimeout(stallTimer);
    retryTimer = null;
    head?.ctl.abort();
    again = false;
    // Written before what may have been missed: it is asked for again after this one.
    if (page) { dropPage(); wantPage = true; }
    const mine = { ctl: new AbortController(), askedAt: Date.now(), movedAt: null, during: [], removed: [] };
    head = mine;
    fetchPage({
      from: firstOf(chat), signal: mine.ctl.signal, onProgress: () => { mine.movedAt = Date.now(); },
    }).then((answer) => {
      if (mine !== head) return;
      head = null;
      failures = 0;
      const next = fromAnswer(answer, chat);
      // Removed, and not in the page: whether `count` still has it depends on when it was written.
      if (missing(next) > 0 && mine.removed.some((id) => !next.messages.some((m) => m.id === id))) again = true;
      show(mine.during.reduce((now, change) => change(now), next));
      if (again) ask();
      else if (wantPage) askPage();
    }, () => {
      if (mine !== head) return;
      head = null;
      clearTimeout(stallTimer);
      retryTimer = setTimeout(ask, Math.min(RETRY_MS * 2 ** failures, RETRY_MAX_MS));
      failures += 1;
    });
  };

  /** Starts over a GET that stopped moving: its connection may have died with the socket. */
  const watch = () => {
    clearTimeout(stallTimer);
    if (!head) return;
    const left = (head.movedAt ? head.movedAt + STALL_MS : head.askedAt + NO_ANSWER_MS) - Date.now();
    if (left <= 0) ask();
    else stallTimer = setTimeout(watch, left);
  };

  /** Asks again for a message that is not loaded, once: it may be gone from the server too. */
  const askFor = (id) => {
    if (stopped || head || retryTimer || needed.has(id) || missing(chat) <= 0 || chat.messages.some((m) => m.id === id)) return;
    needed.add(id);
    ask();
  };

  return {
    /**
     * Loads the chat: on opening it and on every reconnection. One still
     * arriving is left to finish, or a weak link would never end one; what was
     * missed meanwhile comes with the next.
     */
    load() {
      if (stopped) return;
      failures = 0;
      if (!head) { ask(); return; }
      again = true;
      watch();
    },
    /** The page before the oldest message shown. */
    loadEarlier() {
      if (stopped || page || wantPage || missing(chat) <= 0) return;
      if (head || retryTimer) { wantPage = true; show(chat); } else askPage();
    },
    /** Something on screen depends on this message: if it was not loaded, the server pins it. */
    need: askFor,
    message(message) { apply((now) => withMessage(now, message)); },
    update(update) {
      const { messageId, patch, item } = update;
      page?.missed.push(update);
      const loaded = chat.messages.some((m) => m.id === messageId);
      apply((now) => withUpdate(now, update));
      if (patch?.removed && head) head.removed.push(messageId);
      // Of a message not loaded: a row that runs again belongs in the background
      // strip, and one removed changes how many are left and their places.
      if (!loaded && (patch?.removed || LIVE.has(item?.status))) askFor(messageId);
    },
    reset() {
      dropPage();
      wantPage = false;
      needed.clear();
      apply(emptied);
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(stallTimer);
      head?.ctl.abort();
      head = null;
      dropPage();
    },
  };
}
