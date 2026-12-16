/**
 * One panel of the side column at a time can cover the whole screen: the chat,
 * the Browser QA or the Demo. The state is one value, `null | 'chat' | 'qa' |
 * 'demo'`, held by App and never stored: a reload starts with the normal
 * layout. Maximizing moves nothing and remounts nothing — the panel keeps its
 * DOM node and only its class changes — so a draft, a scroll position or a
 * video's place survive it.
 *
 * Pure, so the rules are tested as they are (no React, no DOM of its own).
 */
export const MAXIMIZABLE = ['chat', 'qa', 'demo'];

/** The button's toggle: the same panel restores, another one takes over. */
export function toggleMaximized(current, panel) {
  if (!MAXIMIZABLE.includes(panel)) return null;
  return current === panel ? null : panel;
}

/**
 * What stays maximized when the open panels change. `prev` and `next` map each
 * panel of the column (`chat`, `qa`, `demo`, `log`, `timeline`, `cr`) to a key
 * of what it shows, or null when closed.
 *
 * - the maximized panel closed → restore;
 * - another panel opened, or now shows something else → restore, so what was
 *   just opened is not hidden under it;
 * - the maximized panel itself showing something else (another tab of the
 *   chat) → stays: it is the same panel.
 */
export function maximizedAfter(current, prev, next) {
  if (!current) return null;
  if (next?.[current] == null) return null;
  for (const [panel, key] of Object.entries(next ?? {})) {
    if (panel === current || key == null) continue;
    if (key !== (prev?.[panel] ?? null)) return null;
  }
  return current;
}

/**
 * The things that answer Escape themselves while they are on screen: dialogs
 * (and the file viewer, which is one), the popovers, the evidence preview, the
 * chat's slash menu and a microphone that is listening. Escape restores the
 * layout only when none of them is there, and nothing is being read aloud.
 */
export const ESCAPE_OWNERS = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '.viewer-backdrop',
  '.modal-backdrop',
  '.qa-preview',
  '.ui-popover',
  '.quota-meter-pop',
  '.cp-cmd-menu',
  '.mic.listening',
];

/** Whether something else will take this Escape. `doc` is anything with `querySelector`. */
export function escapeClaimed(doc, { speaking = false } = {}) {
  if (speaking) return true;
  if (!doc?.querySelector) return false;
  return ESCAPE_OWNERS.some((sel) => doc.querySelector(sel) != null);
}

/**
 * How close to its end a scroller counts as «at the end»: the chat's own
 * threshold for following new messages (`stick` in ChatPanel.jsx).
 */
export const AT_END_PX = 80;

/** Whether a scroller sits at its end (one with nothing to scroll does not count). */
export const atEnd = (el) => el.scrollHeight > el.clientHeight
  && el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX;

/**
 * Every element under `root` that is scrolled, as `[element, top, left, end]`,
 * at the moment a panel goes big. `end` says it was at its end: it goes back
 * to the end, wherever that is by then, not to an old pixel value — a chat
 * that grew meanwhile would otherwise come back short and stop following.
 */
export function scrollSnapshot(root) {
  if (!root?.querySelectorAll) return [];
  return [...root.querySelectorAll('*')]
    .filter((el) => el.scrollTop > 0 || el.scrollLeft > 0)
    .map((el) => [el, el.scrollTop, el.scrollLeft, atEnd(el)]);
}

/** Puts one snapshot entry back: the end if it was at the end, else its pixels. */
export function restoreScroll([el, top, left, end]) {
  el.scrollTop = end ? el.scrollHeight : top;
  el.scrollLeft = left;
}

/**
 * The scroll positions to give back on restore: everything that was scrolled
 * in the column. The panel that was maximized too, unless the reader scrolled
 * it while it was big (then where they left it is theirs): a Demo whose text
 * fits when big has its scroll reset by the browser, and would come back at
 * the top. Each entry is `[element, top, left, end]`; `contains` is the
 * panel's `contains`.
 */
export function scrollsToRestore(entries, maximizedPanel, { readerScrolled = false } = {}) {
  return (entries ?? []).filter(([el]) => el && el.isConnected !== false
    && !(readerScrolled && maximizedPanel?.contains?.(el)));
}

const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']); // i18n-ok: KeyboardEvent.key

// Where a key does its own thing (Space presses a button, arrows move a
// caret or a selection) instead of scrolling.
const OWN_KEYS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY', 'VIDEO', 'AUDIO']);
const OWN_ROLES = new Set(['button', 'tab', 'option', 'menuitem', 'radio', 'checkbox', 'switch', 'slider', 'textbox', 'listbox']);

/** Whether `el` can scroll vertically: more content than box, and not clipped shut. */
export function canScroll(el) {
  if (!el || !(el.scrollHeight - el.clientHeight > 1)) return false;
  const style = typeof getComputedStyle === 'function' && el.nodeType === 1 ? getComputedStyle(el) : null;
  return !style || (style.overflowY !== 'visible' && style.overflowY !== 'hidden');
}

/** The first box from `el` up to `root` (included) that can scroll, or null. */
function scrollerOf(el, root) {
  for (let n = el; n; n = n.parentElement) {
    if (canScroll(n)) return n;
    if (n === root) break;
  }
  return null;
}

/**
 * Whether an event is the reader scrolling `root` (the big panel), as opposed
 * to the browser moving a scroll by itself (a box that grew, content that now
 * fits). The wheel, a finger, the scrolling keys where a key does not do
 * something else (Space on a button presses it), a press on a scrollbar —
 * and only over something inside `root` that can actually scroll: a wheel
 * over a panel with nothing to scroll moves nothing.
 */
export function isScrollIntent(e, root = null) {
  if (!e?.target) return false;
  const el = e.target;
  if (e.type === 'keydown') {
    if (!SCROLL_KEYS.has(e.key)) return false;
    const role = el.getAttribute?.('role');
    if (OWN_KEYS.has(el.tagName) || el.isContentEditable || (role && OWN_ROLES.has(role))) return false;
    return scrollerOf(el, root) != null;
  }
  if (e.type === 'wheel' || e.type === 'touchmove') return scrollerOf(el, root) != null;
  if (e.type === 'pointerdown') {
    // A scrollbar belongs to its box: the press lands on the box, past its content width.
    return el.clientWidth > 0 && canScroll(el) && e.offsetX >= el.clientWidth;
  }
  return false;
}
