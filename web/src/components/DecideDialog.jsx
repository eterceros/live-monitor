import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Icon from './Icon.jsx';
import DecideProgress from './DecideProgress.jsx';
import ViewSwitch, { useViewMode } from './ViewSwitch.jsx';
import { api } from '../api.js';
import { CHOICES, acceptAll, askedPoints, optionsFor, pageCount, pageOf, summaryOf } from '../decide.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill, locale, plural } from '../i18n/index.js';


/**
 * «The board proposes and asks»: one card per point of a review, with the
 * proposal's pick first, one point per screen or all in one document, and a
 * summary before anything happens. Closing it decides nothing.
 */
export default function DecideDialog({ task, reviewId, onClose }) {
  const t = useStrings();
  const d = t.dialogs.decide;
  const cr = (task.changeRequests ?? []).find((c) => c.reviewId === reviewId);
  const proposal = cr?.proposal ?? null;
  const [picked, setPicked] = useState({});
  const [page, setPage] = useState(0);
  const [mode, setMode] = useViewMode();
  const [summary, setSummary] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const asked = useRef(false);
  const wasRunning = useRef(false);
  const firstPoint = useRef(null);
  const moved = useRef(false);
  const flagged = Boolean(cr?.risk && cr.risk.level !== 'safe' && !cr.riskAccepted);

  const propose = (acceptRisk = false, restart = false) => {
    setError(null);
    const body = { language: locale(), acceptRisk, ...(restart && { restart }) };
    return api.proposeCr(task.project, task.issue, reviewId, body).catch((e) => setError(e.message));
  };
  const startOver = async () => {
    setBusy(true);
    await propose(false, true);
    setBusy(false);
  };
  // No points yet, or written in another language: asked for once.
  useEffect(() => {
    // A board restart drops a proposal being made: an open dialog asks again.
    // Only then: asking again for one that finished in another language would
    // have two open dialogs re-requesting from each other without end.
    if (wasRunning.current && !proposal) asked.current = false;
    wasRunning.current = proposal?.status === 'running';
    if (asked.current || !cr || cr.status !== 'pending' || cr.decidedAt || flagged || cr.auto?.status === 'running' || cr.auto?.status === 'done') return;
    if (!proposal || (proposal.status === 'ready' && proposal.language !== locale())) {
      asked.current = true;
      propose();
    }
  }, [proposal?.status, proposal?.language, flagged]);
  // New points (proposed again): earlier picks belong to the old ones.
  useEffect(() => { setPicked({}); setPage(0); setSummary(false); }, [proposal?.status, proposal?.language]);

  // The button that turned the page may now be disabled or gone: focus the new point.
  useEffect(() => {
    if (moved.current) firstPoint.current?.focus();
    moved.current = false;
  }, [page]);
  const goTo = (i) => { moved.current = true; setPage(i); };

  if (!cr) return null;
  const points = proposal?.status === 'ready' ? askedPoints(cr) : [];
  const decided = Boolean(cr.decidedAt);

  const run = async (fn) => {
    setBusy(true);
    setError(null);
    try { await fn(); onClose(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const start = () => run(() => api.decideCr(task.project, task.issue, reviewId, picked));
  const attendAll = () => run(() => api.setActiveCr(task.project, task.issue, reviewId, true));

  // One point per screen, or every point in one.
  const per = mode === 'all' ? Math.max(points.length, 1) : 1;
  const pages = pageCount(points, per);
  const at = Math.min(page, Math.max(pages - 1, 0));
  const shown = pageOf(points, at, per);
  const pageDone = shown.every((p) => picked[p.id]);
  const allDone = points.length > 0 && points.every((p) => picked[p.id]);
  const counts = summaryOf(points, picked);

  let footer = (
    <>
      <span className="modal-spacer" />
      <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{t.common.close}</button>
    </>
  );
  let body;

  if (flagged) {
    body = <p className="dlg-c-note">{d.flagged}</p>;
    footer = (
      <>
        <span className="modal-spacer" />
        <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{t.common.close}</button>
        <button type="button" className="btn btn-danger btn-md" onClick={() => { asked.current = true; propose(true); }}>{d.acceptRisk}</button>
      </>
    );
  } else if (decided) {
    body = <p className="dlg-c-note">{d.decided}</p>;
  } else if (cr.auto?.status === 'running') {
    body = <p className="dlg-c-note"><span className="spinner" aria-hidden="true" /> {d.applying}</p>;
  } else if (proposal?.status === 'running' && proposal.progress) {
    const { progress } = proposal;
    body = <DecideProgress key={progress.startedAt} progress={progress} busy={busy} onRestart={startOver} />;
  } else if (!proposal || proposal.status === 'running') {
    body = <p className="dlg-c-note"><span className="spinner" aria-hidden="true" /> {d.preparing}</p>;
  } else if (proposal.status === 'failed') {
    body = <p className="dlg-c-note">{proposal.error === 'noWorktree' ? d.noWorktree : d.failed}</p>;
    footer = (
      <>
        <button type="button" className="btn btn-md" disabled={busy} onClick={attendAll} title={d.attendAllTitle}>{d.attendAll}</button>
        <span className="modal-spacer" />
        <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{t.common.close}</button>
        <button type="button" className="btn btn-primary btn-md" onClick={() => propose()}>{t.common.retry}</button>
      </>
    );
  } else if (!points.length) {
    body = <p className="dlg-c-note">{d.nothing}</p>;
  } else if (summary) {
    body = (
      <>
        <p className="dlg-c-note">{d.summaryNote}</p>
        <ul className="decide-summary">
          {CHOICES.map((choice) => (
            <li key={choice}>
              <b>{plural(counts[choice].length, d.counts[choice])}</b>
              {counts[choice].length > 0 && <ul>{counts[choice].map((p) => <li key={p.id}>{p.summary}</li>)}</ul>}
            </li>
          ))}
        </ul>
      </>
    );
    footer = (
      <>
        <button type="button" className="btn btn-ghost btn-md" disabled={busy} onClick={() => setSummary(false)}>{d.back}</button>
        <span className="modal-spacer" />
        <button type="button" className="btn btn-primary btn-md" disabled={busy || !allDone} onClick={start}>{d.start}</button>
      </>
    );
  } else {
    body = (
      <>
        <div className="reply-toolbar">
          <ViewSwitch mode={mode} onChange={(m) => { setMode(m); setPage(0); }} />
          {pages > 1 && <span className="q-count">{fill(d.page, { n: at + 1, total: pages })}</span>}
        </div>
        <p className="dlg-c-note">{d.intro}</p>
        {pages > 1 && (
          <nav className="reply-steps" aria-label={t.dialogs.replies.steps}>
            {points.map((p, i) => (
              <button type="button" key={p.id} className={`reply-dot ${picked[p.id] ? 'is-publish' : ''}`} aria-current={i === at ? 'step' : undefined}
                aria-label={`${i + 1}. ${p.summary}`} title={`${i + 1}. ${p.summary}`} onClick={() => goTo(i)}><span aria-hidden="true" /></button>
            ))}
          </nav>
        )}
        {shown.map((p, i) => (
          <fieldset className="decide-point" key={p.id} tabIndex={-1} ref={i === 0 ? firstPoint : undefined}>
            <legend>{at * per + i + 1}. {p.summary}</legend>
            {p.reason && <p className="muted">{p.reason}</p>}
            {p.quote && <details><summary>{d.original}</summary><blockquote>{p.quote}</blockquote></details>}
            <div className="decide-options" role="radiogroup" aria-label={p.summary}>
              {optionsFor(p).map((choice) => (
                <button type="button" key={choice} role="radio" aria-checked={picked[p.id] === choice}
                  className={`option-card ${picked[p.id] === choice ? 'is-on' : ''} ${choice === p.suggestion ? 'is-recommended' : ''}`}
                  onClick={() => setPicked((prev) => ({ ...prev, [p.id]: choice }))}>
                  <span className="option-label">
                    {d.choice[choice]}
                    {choice === p.suggestion && <span className="option-reco">{t.chat.question.recommended}</span>}
                  </span>
                </button>
              ))}
            </div>
          </fieldset>
        ))}
      </>
    );
    footer = (
      <>
        <button type="button" className="btn btn-md" onClick={() => { setPicked(acceptAll(points)); setSummary(true); }}>
          <Icon name="check-circle" /> {d.acceptAll}
        </button>
        <span className="modal-spacer" />
        {at > 0 && <button type="button" className="btn btn-ghost btn-md" onClick={() => goTo(at - 1)}>{t.chat.question.previous}</button>}
        {at < pages - 1
          ? <button type="button" className="btn btn-primary btn-md" disabled={!pageDone} onClick={() => goTo(at + 1)}>{t.chat.question.next} <Icon name="chevron-right" /></button>
          : <button type="button" className="btn btn-primary btn-md" disabled={!allDone} onClick={() => setSummary(true)}>{d.review}</button>}
      </>
    );
  }

  return (
    <Dialog title={fill(d.title, { author: cr.author, n: task.prNumber })} icon="help-circle" onDismiss={busy ? null : onClose} wide className="qdialog decide-dialog" passive footer={footer}>
      {body}
      {error && <p className="dlg-c-error" role="alert"><Icon name="alert-triangle" /> {error}</p>}
    </Dialog>
  );
}
