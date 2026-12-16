/**
 * Going to a card that may not be painted yet: a project just switched to, a
 * search just cleared, a «Completadas» strip just opened or turned to another
 * page. Instead of a fixed delay, it looks for the element on every frame until
 * it appears or `timeoutMs` passes.
 *
 * `env` is for the tests: `{ find, frame, now }`.
 */
/** How long «Ir» waits for its card; a request older than this is stale. */
export const LOCATE_WAIT_MS = 2000;

/** Whether a locate request (`{ at }`) still stands at `now`. */
export const isFreshLocate = (req, now = Date.now()) => Boolean(req) && now - req.at <= LOCATE_WAIT_MS;

export function waitForElement(id, { timeoutMs = LOCATE_WAIT_MS, env } = {}) {
  const find = env?.find ?? ((x) => document.getElementById(x));
  const frame = env?.frame ?? ((cb) => requestAnimationFrame(cb));
  const now = env?.now ?? (() => Date.now());
  const start = now();
  return new Promise((resolve) => {
    const look = () => {
      const el = find(id);
      if (el) return resolve(el);
      if (now() - start >= timeoutMs) return resolve(null);
      frame(look);
      return undefined;
    };
    look();
  });
}

/**
 * Where focus goes once there: the card's app band first (its first link or
 * button), the issue link otherwise. Tried in that order, not as one selector
 * list, which would pick whichever comes first in the document.
 */
export const FOCUS_ORDER = ['.tc-app a', '.tc-app button', '.tc-issue'];
export function focusTarget(el) {
  for (const sel of FOCUS_ORDER) {
    const hit = el.querySelector(sel);
    if (hit) return hit;
  }
  return null;
}
