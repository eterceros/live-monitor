import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import { api } from '../api.js';
import { fill, plural } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/**
 * «Rebase + squash»: what is about to happen to the branch, the message of the
 * one commit it becomes, and the button that does it.
 *
 * Opening it asks the server whether it can be done at all (a refusal is shown
 * here, with nothing to confirm) and then has an agent write the message. The
 * commits' own messages stand in until that arrives, and stay if it fails. What
 * the person typed is never replaced. A published branch also needs its box
 * ticked: that is the one case where origin is rewritten.
 */
export default function RewriteDialog({ task, onClose }) {
  const t = useStrings().dialogs.rewrite;
  const [facts, setFacts] = useState(null);
  const [message, setMessage] = useState('');
  const [drafting, setDrafting] = useState(true);
  const [fellBack, setFellBack] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState(null);
  const typed = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const found = await api.rewriteCheck(task.project, task.issue);
        if (cancelled) return;
        setFacts(found);
        if (!typed.current) setMessage(found.message ?? '');
      } catch (e) {
        if (!cancelled) setFailure(e);
        return;
      }
      try {
        const draft = await api.rewriteMessage(task.project, task.issue);
        if (cancelled) return;
        if (!typed.current && draft?.message) setMessage(draft.message);
        setFellBack(draft?.written === false);
      } catch {
        if (!cancelled) setFellBack(true);
      } finally {
        if (!cancelled) setDrafting(false);
      }
    })();
    return () => { cancelled = true; };
  }, [task.project, task.issue]);

  const submit = async () => {
    setWorking(true);
    setFailure(null);
    try {
      await api.rewrite(task.project, task.issue, {
        message, head: facts.head, remoteSha: facts.remoteSha, confirmPublished: facts.published && accepted,
      });
      if (alive.current) onClose();
    } catch (e) {
      if (alive.current) setFailure(e);
    } finally {
      if (alive.current) setWorking(false);
    }
  };

  const reason = failure && (t.refused[failure.data?.code] ?? null);
  const detail = Array.isArray(failure?.data?.detail) ? failure.data.detail : [];
  const waiting = drafting && !typed.current;
  const ready = Boolean(facts) && !waiting && message.trim() !== '' && (!facts.published || accepted);

  return (
    <Dialog
      title={fill(t.title, { issue: task.issue })} icon="branch" className="pr-title-dialog rewrite-dialog"
      onDismiss={working ? null : onClose}
      footer={(
        <>
          <span className="modal-caption">{t.caption}</span>
          <span className="modal-spacer" />
          <button type="button" className="btn btn-ghost btn-md" onClick={onClose} disabled={working}>{facts ? t.cancel : t.close}</button>
          {facts && (
            <button type="button" className={`btn btn-md ${facts.published ? 'btn-danger' : 'btn-primary'}`} data-primary disabled={!ready || working} onClick={submit}>
              {working ? t.working : facts.published ? t.confirmPublished : 'Rebase + squash'}{/* i18n-ok: git verbs */}
            </button>
          )}
        </>
      )}
    >
      {!facts && !failure && <p role="status">{t.checking}</p>}
      {failure && (
        <section className="pr-title-why pr-title-refused" role="alert">
          <h4>{reason ?? fill(t.failure, { error: failure.message })}</h4>
          {detail.length > 0 && <ul className="pr-title-problems">{detail.slice(0, 8).map((d) => <li key={d}>{d}</li>)}</ul>}
          {reason && !detail.length && <p className="rewrite-raw">{failure.message}</p>}
        </section>
      )}
      {facts && (
        <>
          <ul className="rewrite-facts">
            <li>{fill(plural(facts.commits, t.commits), { base: facts.base })}</li>
            {facts.behind > 0 && <li>{fill(plural(facts.behind, t.behind), { base: facts.base })}</li>}
            {facts.conflicts?.length > 0 && <li className="rewrite-conflicts">{plural(facts.conflicts.length, t.conflicts)}</li>}
            {!facts.published && <li>{t.local}</li>}
          </ul>
          <label className="pr-title-label" htmlFor={`rewrite-message-${task.issue}`}>{t.messageLabel}</label>
          <textarea
            id={`rewrite-message-${task.issue}`} className="pr-body-input" rows={12} spellCheck={false}
            value={message} disabled={working}
            onChange={(e) => { typed.current = true; setMessage(e.target.value); }}
          />
          <p className="rewrite-note" role="status">{waiting ? t.drafting : fellBack ? t.fellBack : t.messageNote}</p>
          {facts.published && (
            <section className="pr-title-why">
              <h4>{t.publishedTitle}</h4>
              <label className="rewrite-accept">
                <input type="checkbox" checked={accepted} disabled={working} onChange={(e) => setAccepted(e.target.checked)} />
                <span>{t.publishedText}</span>
              </label>
            </section>
          )}
        </>
      )}
    </Dialog>
  );
}
