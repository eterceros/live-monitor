import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.jsx';
import { useStrings } from '../i18n/useStrings.js';

// Open dialogs, oldest first: the keys belong to the topmost one only.
const openDialogs = [];

/** How long after opening an Enter is still taken for the one that opened it. */
const OPENING_MS = 300;
// What Enter already activates by itself.
const OWN_ENTER = 'button, a[href], select, summary, [role="button"], [role="tab"], [role="radio"], [role="checkbox"], [role="menuitem"], input[type="button"], input[type="submit"]';  // i18n-ok: a CSS selector
const TABBABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';  // i18n-ok: a CSS selector

// The file viewer can open over a dialog; then the keys are its own.
const coveredByViewer = (box) => {
  const viewer = document.querySelector('.viewer-backdrop');
  return Boolean(viewer) && !(viewer.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING);
};

function trapTab(e, box) {
  const items = [...box.querySelectorAll(TABBABLE)].filter((n) => !n.disabled && n.tabIndex >= 0 && n.getClientRects().length > 0);
  const first = items[0];
  const last = items[items.length - 1];
  const at = document.activeElement;
  const outside = !box.contains(at);
  let to = null;
  if (!first) to = box;
  else if (e.shiftKey && (outside || at === first || at === box)) to = last;
  else if (!e.shiftKey && (outside || at === last)) to = first;
  if (!to) return;
  e.preventDefault();
  to.focus();
}

/**
 * The board's window: a backdrop and a box, with Esc and the backdrop
 * closing it when `onDismiss` is given. `icon` is an Icon.jsx name; anything
 * else (a literal emoji) is drawn as text. Every dialog the board shows — a
 * question from Claude, a plan to approve, a confirmation that used to be the
 * browser's own — sits on this so they all read the same.
 *
 * Optional extras, all off by default:
 *  - `tone="danger"`: red icon slab and a red 3px strip on top (a risky step).
 *  - `role="alertdialog"`: for a dialog that interrupts with a risk.
 *  - `header`: a node that replaces the default title row; the close button is
 *    still drawn unless `onDismiss` is null.
 *  - `dismissLabel`: the close button's label and tooltip.
 *  - `hint`: a node at the left of the footer, e.g. `<Kbd>Esc</Kbd> closes`.
 *
 * Keys: Enter clicks the button marked `data-primary` (Ctrl/Cmd+Enter from a
 * textarea), unless the focused control has its own Enter. Focus starts on
 * whatever the dialog autofocuses, else on that button, stays inside, and goes
 * back to the opener on close.
 *  - `passive`: for a dialog that can appear unasked. Nothing is focused for
 *    it and plain Enter never reaches its primary button.
 */
export default function Dialog({
  title, icon = null, onDismiss = null, wide = false, children, footer = null, className = '',
  tone = 'default', role = 'dialog', header = null, dismissLabel: dismissOpt = null, hint = null, passive = false,
}) {
  const t = useStrings();
  const dismissLabel = dismissOpt ?? t.app.dialog.closeEsc;
  const box = useRef(null);
  const titleId = useId();
  const token = useRef({});
  // Read while rendering: an `autoFocus` inside has already moved it by the first effect.
  const [opener] = useState(() => document.activeElement);
  // The keys are taken in layout effects, in the same step that draws the dialog.
  // A plain effect runs later when the dialog opens after a server's reply and
  // not from a click: on screen, it lost the Escape typed in between.
  useLayoutEffect(() => {
    const mine = token.current;
    openDialogs.push(mine);
    return () => { const i = openDialogs.indexOf(mine); if (i >= 0) openDialogs.splice(i, 1); };
  }, []);
  useLayoutEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || !onDismiss) return;
      if (openDialogs[openDialogs.length - 1] !== token.current) return;
      onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);
  useLayoutEffect(() => {
    // A held or composing Enter, or one right on top of the opening, is stopped
    // before any control or handler sees it, so the press that opened the dialog
    // (or its double) cannot also answer it.
    const openedAt = performance.now();
    const guard = (e) => {
      if (e.key !== 'Enter' /* i18n-ok: a key name */ || openDialogs[openDialogs.length - 1] !== token.current) return;
      const composing = e.isComposing || e.keyCode === 229;
      const early = performance.now() - openedAt < OPENING_MS;
      if (!composing && !early && (!e.repeat || e.target.tagName === 'TEXTAREA')) return;
      if (!composing) e.preventDefault();
      e.stopPropagation();
    };
    const onKey = (e) => {
      const el = box.current;
      if (!el || e.defaultPrevented || openDialogs[openDialogs.length - 1] !== token.current || coveredByViewer(el)) return;
      if (e.key === 'Tab') { trapTab(e, el); return; } // i18n-ok: a key name
      if (e.key !== 'Enter' /* i18n-ok: a key name */ || e.shiftKey || e.altKey) return;
      const at = e.target;
      if (at !== document.body && !el.contains(at)) return;
      if (at.closest?.(OWN_ENTER)) return;
      const chord = e.ctrlKey || e.metaKey;
      if (!chord && (passive || at.tagName === 'TEXTAREA')) return;
      // A dialog that appeared on its own takes a chord only from inside its own
      // fields: the one typed to send a chat message must not approve a plan.
      if (passive && (at === el || at === document.body)) return;
      const primary = el.querySelector('[data-primary]');
      if (!primary || primary.disabled) return;
      e.preventDefault();
      primary.click();
    };
    window.addEventListener('keydown', guard, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', guard, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [passive]);
  useEffect(() => {
    const el = box.current;
    if (!el.contains(document.activeElement)) {
      const primary = passive ? null : el.querySelector('[data-primary]:not(:disabled)');
      (primary ?? el).focus({ preventScroll: true });
    }
    return () => {
      const at = document.activeElement;
      if (opener?.isConnected && (at === document.body || el.contains(at))) opener.focus?.({ preventScroll: true });
    };
  }, []);
  // A focused button that goes away or is disabled drops focus to <body>: take it back.
  useEffect(() => {
    if (document.activeElement === document.body && openDialogs[openDialogs.length - 1] === token.current) box.current?.focus({ preventScroll: true });
  });

  const danger = tone === 'danger';
  const close = onDismiss && (
    <button type="button" className="btn btn-close dlg-close" onClick={onDismiss} title={dismissLabel} aria-label={dismissLabel}>
      <Icon name="x" />
    </button>
  );

  // Rendered at <body>, never where it is declared. A dialog opened from the
  // chat panel sat inside `.subpanel-chat`, whose `container-type` (for the
  // tab strip's narrow layout) contains fixed-position descendants: the
  // backdrop and the whole board stopped painting and taking clicks, and the
  // screen went flat dark. No ancestor can do that to a portal.
  return createPortal((
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && onDismiss) onDismiss(); }}>
      <div className={`modal ${wide ? 'modal-wide' : ''} ${danger ? 'dlg-danger' : ''} ${passive ? 'dlg-passive' : ''} ${className}`.trim()} tabIndex={-1}
        role={role} aria-modal="true" aria-labelledby={header ? undefined : titleId} aria-label={header ? title : undefined} ref={box}>
        {header ? (
          <header className="modal-head dlg-head dlg-head-custom">{header}{close}</header>
        ) : (
          <header className="modal-head dlg-head">
            {icon && <span className="modal-icon dlg-icon" aria-hidden="true"><Icon name={icon} /></span>}
            <h2 id={titleId} className="dlg-title">{title}</h2>
            {close}
          </header>
        )}
        <div className="modal-body">{children}</div>
        {(footer || hint) && (
          <footer className="modal-foot">
            {hint && <span className="dlg-hint">{hint}</span>}
            {footer}
          </footer>
        )}
      </div>
    </div>
  ), document.body);
}
