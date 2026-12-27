import React from 'react';
import Dialog from './Dialog.jsx';
import Icon from './Icon.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';

/** A finished task still being fetched whole (hydrate.js), or why it could not be. */
export function TaskWaitNote({ error = null, onRetry }) {
  const t = useStrings();
  if (!error) return <p className="sp-note" role="status"><span className="spinner" aria-hidden="true" /> {t.app.hydrate.loading}</p>;
  return (
    <p className="sp-note" role="alert">
      <Icon name="alert-triangle" /> {fill(t.app.hydrate.failed, { error: t.app.hydrate.reasons[error] ?? error })}{' '}
      <button type="button" className="btn btn-sm" onClick={onRetry}><Icon name="refresh" /> {t.common.retry}</button>
    </p>
  );
}

/** In the place of a side panel. `tabs` is the chat's strip, so another tab can still be picked. */
export function TaskWaitPanel({ task, tabs = null, maximized = false, onClose, ...note }) {
  const t = useStrings();
  return (
    <section className={`subpanel${maximized ? ' is-maximized' : ''}`}>
      {tabs}
      <header>
        <h3>#{task.issue}</h3>
        <button type="button" className="btn btn-close" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="x"/></button>
      </header>
      <div className="subpanel-body"><TaskWaitNote {...note} /></div>
    </section>
  );
}

/** In the place of a dialog. */
export function TaskWaitDialog({ task, onClose, ...note }) {
  return <Dialog title={`#${task.issue}`} onDismiss={onClose}><TaskWaitNote {...note} /></Dialog>;
}
