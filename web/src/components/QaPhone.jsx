import React, { useEffect, useId, useState } from 'react';
import Icon from './Icon.jsx';
import SegmentedBar from './SegmentedBar.jsx';
import { DateStamp } from './Stamp.jsx';
import { api } from '../api.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill, plural } from '../i18n/index.js';

/**
 * The phone captures of a Browser QA that passed: what there is, why there
 * cannot be any, and the button that takes them or stops them. The captures
 * themselves are drawn beside each step's own.
 *
 * @param {object} props
 * @param {object} props.info the answer of `GET …/qa`
 * @param {boolean} props.busy a Browser QA pass or a phone replay is under way
 * @param {boolean} props.stopping
 * @param {(info: object) => void} props.onStarted
 * @param {() => void} props.onStop
 */
export default function QaPhone({ task, info, busy, stopping, onStarted, onStop }) {
  const t = useStrings();
  const w = t.card.qa.phone;
  const id = useId();
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState(null);
  const { auto, blocked, codeChanged, testedCommit, appRunning } = info.phone;
  const { running = null, result = null, error = null } = info.qa?.replay ?? {};

  // A refusal speaks of the moment of the click: it goes when that changes.
  const active = Boolean(running);
  useEffect(() => setRefused(null), [active, busy]);

  const take = () => {
    setSending(true);
    setRefused(null);
    api.runQaPhone(task.project, task.issue).then(onStarted)
      .catch((e) => setRefused(w.blocked[e.data?.code] ?? w.failed))
      .finally(() => setSending(false));
  };

  // Why it cannot be asked for now, or null.
  const reason = running ? null
    : busy ? (auto ? w.waitAuto : w.blocked.qa_busy)
      : blocked === 'qa_not_passed' && !info.qa?.results ? (auto ? w.neverAuto : w.never)
        : blocked && (w.blocked[blocked] ?? w.failed);
  const { stepsDone: done = 0, stepsTotal: total = 0 } = running ?? result ?? {};
  const all = done === total;
  // The person's own stop is news, not an error.
  const stopped = !refused && error?.code === 'stopped';
  const failure = refused ?? (error && (w.errors[error.code] ?? w.failed));
  const technical = (detail) => detail && (
    <details className="qa-phone-detail"><summary>{w.detail}</summary><code>{detail}</code></details>
  );
  const label = running ? (stopping ? t.card.qa.stopping : t.card.decision.stop) : result ? w.again : w.run;
  // A click under way keeps the button focusable: disabled, it would drop the focus.
  const waiting = sending || stopping || (running && !info.stoppable);

  return (
    <div className="qa-phone">
      <div className="qa-phone-text" id={id}>
        {/* Start and end are announced; not each step. */}
        <div role="status">
          {running && <p><b>{total > 0 && all ? w.closing : w.running}</b></p>}
          {!running && result && (
            <p className={`qa-phone-${result.status}`}>
              <Icon name={result.status === 'complete' ? 'check-circle' : 'alert-triangle'} />{' '}
              <b>{total === 0 ? w.phone : result.status === 'complete' && all ? plural(total, w.complete)
                : fill(result.stoppedAt ? w.stoppedAt : w.some, { n: done, total, step: result.stoppedAt })}</b>
              {result.at && <span className="muted"> · <DateStamp ts={result.at} /></span>}
            </p>
          )}
          {!running && result?.status === 'partial' && <p>{w.why[result.code] ?? w.why.replay_failed} {w.partialNote}</p>}
          {reason && <p>{reason}</p>}
          {!running && !result && !reason && !failure && <p>{appRunning ? w.none : w.noneAppDown}</p>}
        </div>
        {running && total > 0 && (
          <div className="qa-phone-prog">
            <SegmentedBar segments={Array.from({ length: total }, (_, i) => i)} current={done} role="progressbar" aria-label={w.progressAria}
              aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-valuetext={fill(w.progressText, { seen: done, total })} />
            <span aria-hidden="true">{fill(t.card.qa.progressSteps, { seen: done, total })}</span>
          </div>
        )}
        {!running && result && technical(result.detail)}
        {!running && failure && <p className={stopped ? undefined : 'sp-error'} role={stopped ? 'status' : 'alert'}>{failure}{!refused && result && ` ${w.earlier}`}</p>}
        {!running && !refused && technical(error?.detail)}
        {!running && codeChanged && testedCommit && (
          <p className="qa-phone-partial">{fill(w.codeChanged, { sha: testedCommit.slice(0, 7) })}</p>
        )}
      </div>
      <button type="button" className={`btn btn-sm${running ? ' btn-stop' : ''}`} title={running ? undefined : w.title} aria-describedby={id}
        disabled={Boolean(reason)} aria-disabled={waiting || undefined} onClick={waiting ? undefined : running ? onStop : take}>
        <Icon name={sending ? 'loader' : running ? 'stop' : 'image'} className={sending ? 'qa-spin' : undefined} /> {label}
      </button>
    </div>
  );
}

/** A desktop capture (`children`) with what the phone showed at the same place; without one, the phone's alone. */
export function PhonePair({ children = null, shots, missing, image }) {
  const w = useStrings().card.qa.phone;
  return (
    <div className={`qa-pair${children ? '' : ' is-alone'}`}>
      {children && <div className="qa-pair-cell"><span className="qa-pair-cap">{w.desktop}</span>{children}</div>}
      <div className="qa-pair-cell qa-pair-phone">
        <span className="qa-pair-cap">{w.phone}</span>
        {shots.map((s) => <div key={s.path} className="qa-pair-shot">{image(s)}</div>)}
        {missing === 'none' && <p className="qa-pair-none">{w.noShot}</p>}
        {missing === 'here' && <span className="qa-phone-partial"><Icon name="alert-triangle" /> {w.stoppedHere}</span>}
      </div>
    </div>
  );
}
