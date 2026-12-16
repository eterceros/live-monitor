import React, { useEffect, useMemo, useState } from 'react';
import SegmentedBar from './SegmentedBar.jsx';
import { qaProgressView } from './qaProgress.js';
import { formatMs } from '../metricsView.js';
import { fill } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/** A running Browser QA pass: the stage and the steps in words, the times, and a bar with one segment per stage. */
export default function QaProgress({ progress }) {
  const t = useStrings();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const seenAt = useMemo(() => Date.now(), [progress]);
  const { stages, current, steps, elapsedMs, leftMs } = qaProgressView(progress, { now: Math.max(now, seenAt), seenAt });
  const stage = t.card.qa.stages[progress.stage] ?? progress.stage;
  const stepsText = steps ? fill(t.card.qa.progressSteps, steps) : null;
  const said = [stage, stepsText].filter(Boolean).join(' · ');
  return (
    <div className="tc-prog qa-prog">
      <div className="tc-prog-row">
        <span className="tc-prog-phase" role="status">
          <b>{stage}</b>
          {stepsText && ` · ${stepsText}`}
        </span>
        <span className="tc-prog-time">
          {elapsedMs != null && <small>{fill(t.card.qa.elapsed, { time: formatMs(elapsedMs) })}</small>}
          {leftMs != null && <b>{fill(t.card.qa.timeLeft, { time: formatMs(leftMs) })}</b>}
        </span>
      </div>
      <SegmentedBar segments={stages} current={current} role="progressbar" aria-label={t.card.qa.progressAria}
        aria-valuemin={1} aria-valuemax={stages.length} aria-valuenow={current + 1} aria-valuetext={said} />
    </div>
  );
}
