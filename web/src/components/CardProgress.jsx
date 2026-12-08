import React, { useEffect, useState } from 'react';
import { formatMs } from '../metricsView.js';
import { fill } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/** Minutes left as of `now`, never under one: the server's figure ages between updates. */
function timeLeft(eta, now) {
  if (eta.remainingMs == null) return null;
  const ms = Math.max(60_000, eta.remainingMs - (now - Date.parse(eta.at)));
  return formatMs(Math.round(ms / 60_000) * 60_000);
}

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
  const left = timeLeft(eta, now);
  const name = t.kpi.median.phaseNames[eta.phases[eta.current]] ?? t.kpi.median.phaseNames.worktree;
  const title = fill(t.board.card.etaTitle, { phase: name, n: eta.current + 1, total: eta.phases.length });
  return (
    <span className="tc-eta" title={title}>
      {left && fill(t.board.card.etaLeft, { time: left })}
      {eta.over && <> · {t.board.card.etaOver}</>}
      <span className="sr-only"> {title}</span>
    </span>
  );
}
