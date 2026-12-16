import React, { useCallback, useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { api } from '../api.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import { dayLabel, fullStamp, hhmmss } from '../time.js';
import { formatMs } from '../metricsView.js';
import { outcomeTone, runDurationMs, shortCommit } from '../runLog.js';
import './runHistory.css';

/**
 * «Past runs»: the Browser QA or demo executions of one task, newest first,
 * folded by default. Each row says when it started (local date and time), how
 * long it took, how it ended (in words, the colour only repeats it), who
 * started it and on which commit, and offers that run's log.
 *
 * Metadata and logs only, on purpose: an earlier run's screenshots and
 * results are never shown here — the panel above shows the evidence of the
 * current run, and a manual run shows nothing but its own.
 *
 * Self-contained: it fetches `GET …/runs?kind=` when opened, and again while
 * open whenever a log line of a run arrives for this task (a run started,
 * ended, or is writing). Props: `project`, `issue`, `kind` ('qa' | 'demo'),
 * `onViewLog(runId)`.
 */
/** How often an open list showing a running record asks again. */
const RUNNING_POLL_MS = 15_000;

export default function RunHistory({ project, issue, kind, onViewLog }) {
  const t = useStrings();
  const w = t.card.runs;
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  const timer = useRef(null);
  // Which request may still write the list: a late answer for the previous
  // task (or an older refresh) must not overwrite the current one.
  const latest = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimeout(timer.current); };
  }, []);

  const load = useCallback(() => {
    latest.current += 1;
    const mine = latest.current;
    const current = () => alive.current && latest.current === mine;
    api.runs(project, issue, kind)
      .then((r) => { if (current()) { setRuns(Array.isArray(r?.runs) ? r.runs : []); setError(null); setNow(Date.now()); } })
      .catch((e) => { if (current()) setError(e.message); });
  }, [project, issue, kind]);

  // A different task or kind: what was loaded belongs to the other one, and
  // so does any answer still on its way.
  useEffect(() => { latest.current += 1; setRuns(null); setError(null); }, [project, issue, kind]);

  useEffect(() => {
    if (!open) return undefined;
    load();
    const onLog = (ev) => {
      const d = ev.detail;
      if (!d || d.project !== project || String(d.issue) !== String(issue) || !d.entry?.run) return;
      clearTimeout(timer.current);
      timer.current = setTimeout(load, 1000);
    };
    window.addEventListener('task-log', onLog);
    return () => { window.removeEventListener('task-log', onLog); clearTimeout(timer.current); };
  }, [open, load, project, issue]);

  // A running row's duration grows between fetches. And a record can close
  // with no log line this list hears (a board restart marks it interrupted
  // while loading, before any browser is connected): while one shows as
  // running, the list is asked again every so often.
  const anyRunning = Boolean(runs?.some((r) => r.outcome === 'running'));
  useEffect(() => {
    if (!open || !anyRunning) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(load, RUNNING_POLL_MS);
    return () => { clearInterval(id); clearInterval(poll); };
  }, [open, anyRunning, load]);

  const title = runs ? fill(w.titleCount, { n: runs.length }) : w.title;

  return (
    <section className="run-history">
      <button type="button" className="rh-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'}/>
        <Icon name="history"/>
        <span>{title}</span>
      </button>
      {open && (
        <div className="rh-body">
          {error && <p className="rh-note">{fill(w.loadFailed, { error })}</p>}
          {!error && runs === null && <p className="rh-note">{w.loading}</p>}
          {!error && runs?.length === 0 && <p className="rh-note">{w.empty}</p>}
          {runs?.length > 0 && (
            <ul className="rh-list">
              {runs.map((r) => <RunRow key={r.id} run={r} now={now} w={w} onViewLog={onViewLog}/>)}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function RunRow({ run, now, w, onViewLog }) {
  const ms = runDurationMs(run, now);
  const commit = shortCommit(run.head);
  const outcome = w.outcome[run.outcome] ?? run.outcome;
  const trigger = w.trigger[run.trigger] ?? fill(w.trigger.unknown, { trigger: run.trigger });
  const counts = run.counts ? fill(w.counts, { passed: run.counts.passed ?? 0, failed: run.counts.failed ?? 0, unverified: run.counts.unverified ?? 0 }) : null;
  const detail = [run.code, run.message].filter(Boolean).join(': ');
  return (
    <li className={`rh-row tone-${outcomeTone(run.outcome)}`}>
      <div className="rh-line">
        <span className={`rh-outcome tone-${outcomeTone(run.outcome)}`}>{outcome}</span>
        <time className="rh-when" dateTime={run.startedAt} title={fullStamp(run.startedAt) ?? undefined}>
          {dayLabel(run.startedAt)} · {hhmmss(run.startedAt)}
        </time>
        <span className="rh-dur">{run.outcome === 'running' ? `${formatMs(ms)} · ${w.stillRunning}` : formatMs(ms)}</span>
      </div>
      <div className="rh-meta">
        <span>{trigger}</span>
        {commit && <code title={run.head}>{fill(w.commit, { sha: commit })}</code>}
        {run.machine && <span>{fill(w.onMachine, { machine: run.machine })}</span>}
        {counts && <span>{counts}</span>}
      </div>
      {detail && <div className="rh-detail" title={detail}>{detail}</div>}
      {onViewLog && (
        <button type="button" className="btn btn-sm rh-log" onClick={() => onViewLog(run.id)}>
          <Icon name="scroll"/> {w.viewLog}
        </button>
      )}
    </li>
  );
}
