import React, { useEffect, useMemo, useState } from 'react';
import { formatMs } from '../metricsView.js';
import { fill } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/** The card's top strip split by phase. Decorative: `EtaText` says the same in words. */
export function PhaseStrip({ eta }) {
  return (
    <span className="tc-phases" aria-hidden="true">
      {eta.phases.map((p, i) => (
        <i key={p} className={i < eta.current ? 'is-done' : i === eta.current ? 'is-now' : undefined} />
      ))}
    </span>
  );
}

export function EtaText({ eta }) {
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
  const title = eta.current < 0
    ? names.worktree
    : fill(t.board.card.etaTitle, { phase: names[eta.phases[eta.current]], n: eta.current + 1, total: eta.phases.length });
  return (
    <span className="tc-eta" title={title}>
      {left && fill(t.board.card.etaLeft, { time: left })}
      {over && <>{left && ' · '}{t.board.card.etaOver}</>}
      <span className="sr-only"> {title}</span>
    </span>
  );
}
