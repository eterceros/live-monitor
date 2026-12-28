/**
 * The messages of the chat on screen: the GET that loads them, and the live
 * events laid over it. Pure of React and of the DOM, so the server's tests can
 * run it.
 */
import { applyUpdate } from './activityMerge.js';

// The server's own cap (`MAX_CHAT_MESSAGES` in server/src/chats.js). It drops
// the oldest message without an event, and never sends the close of its rows.
export const MAX_CHAT_MESSAGES = 600;
export const RETRY_MS = 1000;
export const RETRY_MAX_MS = 30 * 1000;

/** Adds a message, or replaces the one with its id; the oldest leave past the cap. */
export function addMessage(messages, message) {
  const at = messages.findIndex((m) => m.id === message.id);
  if (at >= 0) return [...messages.slice(0, at), message, ...messages.slice(at + 1)];
  return [...messages, message].slice(-MAX_CHAT_MESSAGES);
}

/**
 * `fetchMessages()` resolves to the chat's messages; `onChange(messages)` gets
 * what to show.
 *
 * An answer may have been written before an event that got here first, so what
 * arrives while a GET is out is shown at once and applied again over its
 * answer. Only the latest GET counts, and a failed one is asked for again.
 */
export function createChatFeed({ fetchMessages, onChange }) {
  let messages = [];
  let latest = 0; // which GET counts; none does once stopped
  let during = null; // the events since that GET was asked for; null, none is out
  let failures = 0;
  let retryTimer = null;

  const show = (next) => {
    if (next === messages) return;
    messages = next;
    onChange(messages);
  };
  const apply = (change) => {
    during?.push(change);
    show(change(messages));
  };

  const ask = () => {
    clearTimeout(retryTimer);
    latest += 1;
    const mine = latest;
    during = [];
    fetchMessages().then((loaded) => {
      if (mine !== latest) return;
      const missed = during;
      during = null;
      failures = 0;
      show(missed.reduce((list, change) => change(list), loaded));
    }, () => {
      if (mine !== latest) return;
      during = null;
      retryTimer = setTimeout(ask, Math.min(RETRY_MS * 2 ** failures, RETRY_MAX_MS));
      failures += 1;
    });
  };

  return {
    /** Loads the chat, now: on opening it and on every reconnection. */
    load() { failures = 0; ask(); },
    message(message) { apply((list) => addMessage(list, message)); },
    update(update) { apply((list) => applyUpdate(list, update)); },
    reset() { apply(() => []); },
    stop() { latest += 1; during = null; clearTimeout(retryTimer); },
  };
}
