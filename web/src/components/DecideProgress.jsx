import React, { useEffect, useMemo, useRef, useState } from 'react';
import SegmentedBar from './SegmentedBar.jsx';
import Icon from './Icon.jsx';
import { proposalProgressView, wholeTime } from './decideProgress.js';
import { boardSkew } from '../boardClock.js';
import { fill, plural } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';

/**
 * A proposal being prepared. Give it `key={progress.startedAt}`: a new run
 * starts its percentage and its clock from nothing.
 */
export default function DecideProgress({ progress, busy, onRestart }) {
  const t = useStrings();
  const d = t.dialogs.decide.progress;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const firstAt = useRef(progress.at);
  const seenAt = useMemo(() => Date.now(), [progress.at]);
  const floor = useRef(0);
  const elapsedFloor = useRef(0);
  const view = proposalProgressView(progress, {
    now: Math.max(now, seenAt), seenAt, fresh: progress.at !== firstAt.current, floor: floor.current,
    elapsedFloor: elapsedFloor.current, skew: boardSkew(),
  });
  floor.current = view.percent ?? floor.current;
  elapsedFloor.current = view.elapsedMs ?? elapsedFloor.current;

  const stage = d.stages[view.stages[view.current]];
  const ahead = view.queueAhead > 0 ? plural(view.queueAhead, d.ahead) : null;
  const said = [stage, ahead].filter(Boolean).join(' · ');
  const activity = view.activity && d.activity[view.activity.kind];

  return (
    <div className="decide-progress">
      <div className={`tc-prog ${view.over ? 'is-over' : ''}`}>
        <div className="tc-prog-row">
          {/* Only the stage is announced: the rest changes every second. */}
          <span className="tc-prog-phase" role="status">
            <b>{stage}</b>
            {ahead && ` · ${ahead}`}
          </span>
          <span className="tc-prog-time">
            {view.elapsedMs != null && <small>{fill(d.elapsed, { time: wholeTime(view.elapsedMs) })}</small>}
          </span>
        </div>
        <SegmentedBar segments={view.stages} current={view.current} role="progressbar" aria-label={d.aria}
          aria-valuemin={1} aria-valuemax={view.stages.length} aria-valuenow={view.current + 1} aria-valuetext={said} />
        {view.percent != null && (
          <div className="tc-prog-row">
            <span className="tc-prog-phase">{fill(d.percent, { n: view.percent })}</span>
            <span className="tc-prog-time">
              {view.over ? <small>{d.over}</small> : <b>{fill(d.left, { time: wholeTime(view.leftMs) })}</b>}
            </span>
          </div>
        )}
      </div>
      {view.rough && <p className="decide-progress-line">{d.rough}</p>}
      {activity && <p className="decide-progress-line decide-progress-activity">{fill(activity, { target: view.activity.target })}</p>}
      {view.filesRead > 0 && <p className="decide-progress-line">{plural(view.filesRead, d.filesRead)}</p>}
      <p className="decide-progress-line">{d.canClose}</p>
      {view.stalled && (
        <div className="decide-progress-stall">
          <p role="alert"><Icon name="alert-triangle" /> {d.stalled}</p>
          <button type="button" className="btn btn-md" disabled={busy} onClick={onRestart}>{d.restart}</button>
        </div>
      )}
    </div>
  );
}
