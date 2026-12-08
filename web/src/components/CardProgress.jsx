import React, { useEffect, useMemo, useState } from 'react';
import { formatMs } from '../metricsView.js';
import { fill } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/** A running task's progress: the phase and the time left in words, over a bar with one segment per phase. */
export default function CardProgress({ eta }) {
  const t = useStrings();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  // Aged from when it arrived, on this clock: the board's may not agree with it.
  const seen = useMemo(() => Date.now(), [eta.at]);
  // A figure that runs out between updates is no longer a figure.
  const ms = eta.remainingMs == null ? null : eta.remainingMs - Math.max(0, now - seen);
  const over = eta.over || (ms != null && ms <= 0);
  const left = ms > 0 ? formatMs(Math.max(1, Math.round(ms / 60_000)) * 60_000) : null;
  const names = t.kpi.median.phaseNames;
  const phase = eta.current < 0 ? names.worktree : names[eta.phases[eta.current]];
  // A change request already has its PR: what is left there is not "until the PR".
  const toPr = eta.phases.includes('pr');
  const title = eta.current < 0
    ? phase
    : fill(toPr ? t.board.card.etaTitle : t.board.card.etaTitleNoPr, { phase, n: eta.current + 1, total: eta.phases.length });
  return (
    <div className={over ? 'tc-prog is-over' : 'tc-prog'} title={title}>
      <div className="tc-prog-row">
        <span className="tc-prog-phase">
          <b>{phase}</b>
          {eta.current >= 0 && ` · ${fill(t.board.card.etaStep, { n: eta.current + 1, total: eta.phases.length })}`}
        </span>
        {(left || over) && (
          <span className="tc-prog-time">
            {over
              ? <em>{t.board.card.etaOver}</em>
              : <small>{toPr ? t.board.card.etaToPr : t.board.card.etaToEnd}</small>}
            {left && <b>≈ {left}</b>}
          </span>
        )}
      </div>
      <span className="tc-prog-bar" aria-hidden="true">
        {eta.phases.map((p, i) => (
          <i key={p} className={i < eta.current ? 'is-done' : i === eta.current ? 'is-now' : undefined} />
        ))}
      </span>
    </div>
  );
}
