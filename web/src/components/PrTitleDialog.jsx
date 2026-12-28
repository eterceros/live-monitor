import React, { useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import { api } from '../api.js';
import { fill } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/** GitHub's cap on a PR title, the same one the server's control enforces. */
export const PR_TITLE_MAX = 256;

/** A body as it is compared and sent: one kind of line ending, ends trimmed. */
const cleanBody = (body) => String(body ?? '').replace(/\r\n?/g, '\n').trim();

/**
 * The PR that could not be published, for its title, its body or anything gh
 * said. The run stopped
 * at the very last step with everything else already paid for — fix, tests and
 * Browser QA — so this asks for the one thing that was wrong: the text.
 *
 * The proposal the server refused comes prefilled and focused, with the
 * reasons above it, and the counter says how far over the cap it is. A refusal
 * from the server is shown here, next to the text that caused it, instead of
 * closing on a generic notice: the whole point is to fix it without leaving.
 *
 * The body comes from `GET …/pr/draft` (it never travels with the task) and is
 * editable below the title. It is sent only if the person changed it: left as
 * it loaded, or never loaded, the title goes alone and the server keeps the
 * body it would use.
 *
 * `onStaleTests` asks what to do when the tests of a task in «Lista en local»
 * are not from what would be published; it resolves to `'now'`, `'first'` or null.
 */
export default function PrTitleDialog({ task, onClose, onStaleTests = null }) {
  const t = useStrings().dialogs.prTitle;
  const park = task.prPark ?? {};
  const [title, setTitle] = useState(() => park.proposal ?? '');
  const [posting, setPosting] = useState(false);
  const [refused, setRefused] = useState(null);     // `problems` from a 400
  const [failure, setFailure] = useState(null);     // anything else
  const [body, setBody] = useState('');
  const [bodyLoading, setBodyLoading] = useState(true);
  const [bodyError, setBodyError] = useState(null);
  const typed = useRef(false);                      // the person edited the body
  const loaded = useRef(null);                      // the body as the server gave it
  const alive = useRef(true);
  React.useEffect(() => () => { alive.current = false; }, []);

  React.useEffect(() => {
    let cancelled = false;
    setBodyLoading(true);
    api.prDraft(task.project, task.issue).then((draft) => {
      if (cancelled) return;
      loaded.current = cleanBody(draft?.body);
      if (!typed.current) setBody(String(draft?.body ?? ''));
    }, (e) => {
      if (!cancelled) setBodyError(e?.message ?? String(e));
    }).finally(() => { if (!cancelled) setBodyLoading(false); });
    return () => { cancelled = true; };
  }, [task.project, task.issue]);

  // What will actually be sent, and therefore the only text worth measuring:
  // the control counts what it receives. A proposal padded with spaces — or
  // with the newline the textarea takes from an Enter — must not read as over
  // the cap and lock the one dialog whose job is getting out of a dead end.
  const text = title.trim().replace(/\s+/g, ' ');
  const n = text.length;
  const over = n > PR_TITLE_MAX;
  const empty = n === 0;

  const submit = async () => {
    // The body keeps its lines: only the ends are trimmed. One typed after a
    // failed load has nothing to be compared with, so it is sent.
    const bodyText = cleanBody(body);
    const sendBody = typed.current && bodyText && bodyText !== loaded.current ? bodyText : undefined;
    setPosting(true);
    setRefused(null);
    setFailure(null);
    try {
      try {
        await api.publishPr(task.project, task.issue, text, sendBody);
      } catch (e) {
        if (e.data?.code !== 'TESTS_STALE' || !onStaleTests) throw e;
        const tests = await onStaleTests();
        if (!tests) return;
        await api.publishPr(task.project, task.issue, text, sendBody, tests);
      }
      if (alive.current) onClose();
    } catch (e) {
      if (!alive.current) return;
      if (Array.isArray(e.data?.problems) && e.data.problems.length) setRefused(e.data.problems);
      else setFailure(e.message);
    } finally {
      if (alive.current) setPosting(false);
    }
  };

  const problems = park.problems ?? [];
  // A park saved before `what` existed was always about the title.
  const why = park.what === 'body' ? t.notPublishedBody
    : park.what === 'other' ? t.notPublishedOther
      : t.notPublished;

  return (
    <Dialog
      title={fill(t.title, { issue: task.issue })} icon="note" className="pr-title-dialog"
      onDismiss={posting ? null : onClose}
      footer={(
        <>
          <span className="modal-caption">{t.caption}</span>
          <span className="modal-spacer" />
          <button className="btn btn-ghost btn-md" onClick={onClose} disabled={posting}>{t.leave}</button>
          <button className="btn btn-primary btn-md" data-primary disabled={empty || over || posting} onClick={submit}>
            {posting ? t.publishing : t.publish}
          </button>
        </>
      )}
    >
      {problems.length > 0 && (
        <section className="pr-title-why">
          <h4>{why}</h4>
          <ul className="pr-title-problems">
            {problems.map((p, i) => <li key={i}>{p}</li>)}
          </ul>
        </section>
      )}

      <label className="pr-title-label" htmlFor={`pr-title-${task.issue}`}>{t.titleLabel}</label>
      <textarea
        id={`pr-title-${task.issue}`}
        className={`pr-title-input ${over ? 'is-over' : ''}`}
        autoFocus={park.what !== 'body'} rows={4} spellCheck={false}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={t.placeholder}
      />
      <p className={`pr-title-count ${over ? 'is-over' : ''}`} aria-live="polite">
        {over ? fill(t.counterOver, { n, max: PR_TITLE_MAX, extra: n - PR_TITLE_MAX }) : `${n}/${PR_TITLE_MAX}`}
      </p>

      <label className="pr-title-label pr-body-label" htmlFor={`pr-body-${task.issue}`}>{t.bodyLabel}</label>
      {bodyError && <p className="pr-title-failure">{fill(t.bodyLoadFailed, { error: bodyError })}</p>}
      <textarea
        id={`pr-body-${task.issue}`}
        className="pr-body-input"
        autoFocus={park.what === 'body'} rows={12} spellCheck={false}
        value={body}
        onChange={(e) => { typed.current = true; setBody(e.target.value); }}
        placeholder={bodyLoading ? t.loadingBody : fill(t.bodyPlaceholder, { issue: task.issue })}
      />

      {refused && (
        <section className="pr-title-why pr-title-refused">
          <h4>{t.refusedAgain}</h4>
          <ul className="pr-title-problems">
            {refused.map((p, i) => <li key={i}>{p}</li>)}
          </ul>
        </section>
      )}
      {failure && <p className="pr-title-failure">{fill(t.failure, { error: failure })}</p>}
    </Dialog>
  );
}
