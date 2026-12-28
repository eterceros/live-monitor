import React, { useState } from 'react';
import Dialog from './Dialog.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { plural } from '../i18n/index.js';

const keyOf = (task) => `${task.project}#${task.issue}`;

/**
 * Turning «Lista en local» off with tasks waiting unpublished. Every task is
 * ticked; the ones left out stay where they are, with their button. Cancelling
 * leaves the setting on. `onConfirm` gets the keys the settings route expects.
 */
export default function LocalReadyDialog({ tasks, onConfirm, onClose }) {
  const t = useStrings();
  const l = t.dialogs.localReady;
  const [out, setOut] = useState(() => new Set());
  const [tests, setTests] = useState('first');
  const [busy, setBusy] = useState(false);
  const chosen = tasks.filter((task) => !out.has(keyOf(task)));
  const stale = chosen.some((task) => task.stale);
  const manyProjects = new Set(tasks.map((task) => task.project)).size > 1;

  const toggle = (key) => setOut((was) => {
    const next = new Set(was);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const confirm = async () => {
    setBusy(true);
    try {
      // Without `stale` too: tests may turn out stale once the board measures again.
      await onConfirm({ publishLocalReady: chosen.map(({ project, issue }) => ({ project, issue })), localReadyTests: tests });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={l.title} icon="check" className="local-ready-dialog" onDismiss={busy ? null : onClose}
      footer={(
        <>
          <button type="button" className="btn btn-md" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <span className="modal-spacer" />
          <button type="button" className="btn btn-primary btn-md" data-primary disabled={busy} onClick={confirm}>
            {chosen.length ? plural(chosen.length, l.confirm) : l.confirmNone}
          </button>
        </>
      )}>
      <p className="lo-note">{l.note}</p>
      <ul className="lo-list">
        {tasks.map((task) => (
          <li key={keyOf(task)} className="lo-item">
            <label className="lo-understood lo-main-row">
              <input type="checkbox" checked={!out.has(keyOf(task))} disabled={busy} onChange={() => toggle(keyOf(task))} />
              <span className="lo-main">
                <span className="lo-name">#{task.issue} {task.title}</span>
                {(manyProjects || task.stale) && (
                  <span className="lo-meta">{[manyProjects && task.project, task.stale && l.stale].filter(Boolean).join(' \u00b7 ')}</span>
                )}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {stale && (
        <fieldset className="local-ready-tests" disabled={busy}>
          <legend className="lo-group">{l.testsTitle}</legend>
          {['first', 'now'].map((value) => (
            <label key={value} className="lo-understood">
              <input type="radio" name="local-ready-tests" checked={tests === value} onChange={() => setTests(value)} />
              {value === 'first' ? l.testsFirst : l.testsNow}
            </label>
          ))}
        </fieldset>
      )}
    </Dialog>
  );
}
