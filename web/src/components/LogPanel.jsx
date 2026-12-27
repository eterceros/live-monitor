import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { api } from '../api.js';
import { sameTask } from '../taskKey.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import { dayDividers, dayLabel, fullStamp, hhmmss } from '../time.js';
import { linesOfRun, runLogTrimmed } from '../runLog.js';
import './logPanel.css';

/**
 * The task's log, in the reader's local date and time (a divider opens each
 * day; the full stamp is the tooltip of each time).
 *
 * `runId` (optional) narrows it to the lines one Browser QA or demo run wrote
 * (`entry.run`, see `server/src/runs.js`), with «show all» to see the whole
 * log again (`onShowAll` is told, so the parent can drop the filter too). The
 * log keeps only its most recent lines: when that cap dropped the start of the
 * run, the panel says so instead of passing a partial run off as whole.
 */
export default function LogPanel({ task, onClose, runId = null, onShowAll }) {
  const t = useStrings();
  const w = t.card.logRun;
  const [log, setLog] = useState([]);
  const [run, setRun] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const scrollRef = useRef(null);

  useEffect(() => {
    api.log(task.project, task.issue).then((r) => setLog(r.log)).catch(() => {});
    // By task, not by issue: two projects can both have a #12.
    const onLog = (ev) => {
      if (sameTask(ev.detail, task)) setLog((prev) => [...prev, ev.detail.entry]);
    };
    window.addEventListener('task-log', onLog);
    return () => window.removeEventListener('task-log', onLog);
  }, [task.project, task.issue]);

  // Another run asked for: the filter applies again, and its record is read
  // for the start time (the trim check and the banner).
  useEffect(() => {
    setShowAll(false);
    setRun(null);
    if (!runId) return undefined;
    let alive = true;
    api.runs(task.project, task.issue)
      .then((r) => { if (alive) setRun((r?.runs ?? []).find((x) => x.id === runId) ?? null); })
      .catch(() => {});
    return () => { alive = false; };
  }, [runId, task.project, task.issue]);

  const filtering = Boolean(runId) && !showAll;
  const shown = filtering ? linesOfRun(log, runId) : log;
  const trimmed = filtering && runLogTrimmed(log, run);
  const dividers = dayDividers(shown);

  useEffect(() => {
    scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight);
  }, [shown.length, filtering]);

  const when = run ? `${dayLabel(run.startedAt)} · ${hhmmss(run.startedAt)}` : runId;

  return (
    <section className="subpanel subpanel-log">
      <header>
        <h3><Icon name="scroll"/> #{task.issue} · {task.state}</h3>
        <button type="button" className="btn btn-close" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="x"/></button>
      </header>
      {filtering && (
        <div className="log-run-banner" role="status">
          <span>{fill(w.onlyRun, { when })}</span>
          <button type="button" className="btn btn-xs" onClick={() => { setShowAll(true); onShowAll?.(); }}>{w.showAll}</button>
        </div>
      )}
      {trimmed && <p className="log-run-note"><Icon name="alert-triangle"/> {w.trimmed}</p>}
      <div className="log sp-log" ref={scrollRef}>
        {filtering && shown.length === 0 && <p className="log-run-note">{w.noLines}</p>}
        {shown.map((e, i) => (
          <React.Fragment key={i}>
            {dividers[i] && <div className="log-day">{dividers[i].label}</div>}
            <div className="log-line">
              <time className="ts" dateTime={e.ts} title={fullStamp(e.ts) ?? undefined}>{hhmmss(e.ts) ?? e.ts}</time>
              <span className={`phase phase-${e.phase}`}>{e.phase}</span>
              <span className="text">{e.line}</span>
            </div>
          </React.Fragment>
        ))}
      </div>
    </section>
  );
}
