import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { api } from '../api.js';
import { serviceUrl } from '../serviceUrl.js';
import { QaVideo, SpeedBar, useQaSpeed } from './EvidencePreview.jsx';
import EvidenceCarousel, { popViewerEntry, pushViewerEntry } from './EvidenceCarousel.jsx';
import { orderEvidence } from './evidenceOrder.js';
import { useStrings } from '../i18n/useStrings.js';
import { qaNoteKey, qaRunErrorOf, qaClearedForRun, qaShownFromPoll, qaStopErrorOf, STOP_ERROR_MS } from './qaNote.js';
import { fill, plural } from '../i18n/index.js';
import DialogVoice from './DialogVoice.jsx';
import ListenButton from './ListenButton.jsx';
import MaximizeButton from './MaximizeButton.jsx';
import QaProgress from './QaProgress.jsx';
import QaPhone, { PhonePair } from './QaPhone.jsx';
import { phoneAt, phoneItems } from './qaPhone.js';
import SegmentedBar from './SegmentedBar.jsx';
import { qaStepStates } from './qaProgress.js';
import { useDialog } from '../useDialog.jsx';
import RunHistory from './RunHistory.jsx';
import { DateStamp } from './Stamp.jsx';
import { parseTs } from '../time.js';
import { VoiceReplayContext } from '../voiceReplay.js';
import { scenarioBlocks, stepBlocks, verdictBlocks } from './panelSpeech.js';

/**
 * Browser QA: the plan a tester would follow, what happened at each step, and
 * the evidence — screenshots and the condensed video of every step — served
 * from wherever the task ran. The same shape as the Demo panel, because it
 * answers the same question from the other side: Demo tells you how to check
 * by hand; this shows you that it was checked.
 */
const STATUS = { pass: 'check-circle', fail: 'x-circle', unverified: 'alert-triangle' };
const StatusIcon = ({ status }) => (STATUS[status] ? <Icon name={STATUS[status]} /> : '·');
// While a pass runs, a step with no result yet says where the pass is.
const LIVE = { pending: ['circle', 'stepPending'], checking: ['loader', 'stepChecking'], visited: ['eye', 'stepVisited'] };

// Mirror of `scenariosOf` in `server/src/qa.js`. Keep the two identical: the web
// does not import from `server/src`, and a grouping that differs from the one
// the server used for the verdicts would head a scenario with the wrong steps.
// `undefined` counts as '' because plans saved before the field existed lack it
// and must keep rendering as one group per step, with no header.
function scenariosOf(steps) {
  const groups = [];
  for (const step of steps ?? []) {
    const title = step.scenario ?? '';
    const last = groups[groups.length - 1];
    if (title && last && last.title === title) last.steps.push(step);
    else groups.push({ title, steps: [step] });
  }
  return groups;
}

// A scenario's status is the worst of its steps. Missing results are not a
// pass: a half-run scenario stays neutral rather than looking green.
function scenarioStatus(steps, byStep) {
  const rs = steps.map((s) => byStep.get(s.id));
  if (rs.some((r) => r?.status === 'fail')) return 'fail';
  if (rs.some((r) => r?.status === 'unverified')) return 'unverified';
  if (rs.every((r) => r?.status === 'pass')) return 'pass';
  return 'pending';
}

/**
 * The panel has a voice of its own for its «listen» buttons (the chat's is in
 * another subtree): the same engine, and the page's one voice, so starting
 * here silences the chat and the other way round.
 */
export default function BrowserQaPanel(props) {
  return <DialogVoice stopOnEscape boardLang><QaPanelBody {...props} /></DialogVoice>;
}

function QaPanelBody({ task, onClose, onStartStack, maximized = false, onMaximize = null, onViewLog = null }) {
  const t = useStrings();
  const voice = useContext(VoiceReplayContext);
  // Another task in the panel: what was being read was the previous one's,
  // and its «stop» button is gone with it.
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  useEffect(() => () => { if (voiceRef.current?.speaking) voiceRef.current.stop(); }, [task.project, task.issue]);
  const said = `qa:${task.project}#${task.issue}:`;
  const speechLabels = { expectLabel: t.card.qa.expectLabel };
  const [info, setInfo] = useState(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState(null);

  // The `runId` hidden by a click until its pass replaces it (`qaShownFromPoll`);
  // `undefined` while nothing is hidden.
  const hiding = useRef(undefined);
  const load = () => api.qa(task.project, task.issue).then((r) => setInfo(qaShownFromPoll(r, hiding.current))).catch(() => {});
  useEffect(() => { hiding.current = undefined; load(); }, [task.issue]);
  // While it runs — from the pipeline or from the button — poll for results.
  const busy = Boolean(info?.busy) || running || task.state === 'browser_qa';
  // Just clicked and the server has not said where the pass is yet: ask often,
  // so «Stop» and the bar do not wait for the slow poll.
  // Under way, the phone replay has no progress of a pass: it says its own.
  const replay = info?.qa?.replay ?? null;
  const replaying = busy && Boolean(replay?.running);
  const starting = running && !replaying && !info?.progress;
  useEffect(() => {
    if (!busy) return undefined;
    const id = setInterval(load, starting ? 500 : 4000);
    return () => clearInterval(id);
  }, [busy, starting, task.issue]);

  const run = () => {
    setRunning(true);
    setError(null);
    setStopError(null);
    // The pass clears the earlier results on the server before it starts the
    // stack; the panel stops showing them now rather than at the next poll. A
    // refused click reloads below and gets them back, since nothing was deleted.
    setInfo((i) => (i?.qa ? { ...i, qa: qaClearedForRun(i.qa) } : i));
    // Until the server has cleared them too, the polls must not bring them
    // back: they are hidden until the pass's own `runId` arrives or the
    // request ends (refused, the reload below gets them back).
    hiding.current = info?.qa?.runId ?? null;
    const done = () => { hiding.current = undefined; };
    // A refusal says why in the person's language (its `code`); the server's
    // own line follows as the detail, since it names the machine and the cause.
    api.runQa(task.project, task.issue).then(() => { done(); return load(); })
      .catch((e) => {
        done();
        setError(qaRunErrorOf({ runError: { code: e.data?.code, message: e.message } }, t.card.qa.errors));
        load();
      })
      .finally(() => setRunning(false));
  };
  // «Stop»: asked here and not yet finished there. The server's `stopping`
  // says the same to a second tab or after a reload.
  const { ask } = useDialog();
  const [stopSent, setStopSent] = useState(false);
  const [stopError, setStopError] = useState(null);
  useEffect(() => { setStopSent(false); setStopError(null); }, [task.project, task.issue]);
  useEffect(() => { if (!busy) setStopSent(false); }, [busy]);
  // A refusal often arrives as the pass ends, so it does not follow `busy`: it
  // stays until the next Stop or Run, another task, or its time is up.
  useEffect(() => {
    if (!stopError) return undefined;
    const id = setTimeout(() => setStopError(null), STOP_ERROR_MS);
    return () => clearTimeout(id);
  }, [stopError]);
  // The task on screen now: a refusal that arrives late is not another task's.
  const shownTask = useRef(null);
  const taskKey = `${task.project}#${task.issue}`;
  shownTask.current = taskKey;
  const stopping = busy && (stopSent || Boolean(info?.stopping));
  const stop = async () => {
    const { project, issue } = task;
    // A pipeline run is the task itself, and a click's pass may have a pipeline
    // waiting on it (`stopsTask`): either way the whole task is left stopped.
    const pipeline = task.state === 'browser_qa' || Boolean(info?.stopsTask);
    setStopError(null);
    // The phone captures alone are cheap to take again: only a task left stopped is asked about.
    const go = (replaying && !pipeline) || await ask({
      title: fill(pipeline ? t.app.stopTask.title : t.card.qa.stopTitle, { issue }), icon: 'stop',
      text: replaying ? t.card.qa.phone.stopPipelineText : pipeline ? t.card.qa.stopPipelineText : t.card.qa.stopText,
      options: [{ value: true, label: t.app.stopTask.confirm, tone: 'danger', icon: 'stop' }],
      cancel: t.app.stopTask.keep,
    });
    if (!go) return;
    setStopSent(true);
    api.stopQa(project, issue).then(load).catch((e) => {
      setStopSent(false);
      if (shownTask.current === `${project}#${issue}`) setStopError(qaStopErrorOf(e, t.card.qa.errors, t.card.qa.stopFailed));
      load();
    });
  };
  // Forced from the card: the pass runs whatever the triage said about UI.
  const forced = info?.browserQa === 'on';

  const qa = info?.qa ?? null;
  // Why the last pass ended without results, kept on the task so it survives
  // a reload: the click's own error while it is fresh, else the stored one.
  const shownError = error ?? qaRunErrorOf(qa, t.card.qa.errors);
  const noteKey = qaNoteKey(qa, { forced, triageCouldTell: info?.triageCouldTell, error: shownError });
  const plan = qa?.plan ?? qa?.initial ?? null;
  const results = qa?.results ?? null;
  const byStep = new Map((results?.steps ?? []).map((s) => [s.id, s]));
  const evidence = qa?.evidence ?? [];
  const onPhone = phoneItems(replay?.result);
  // A scenario video names several steps, so it is listed under each of them.
  // Tolerates the old stored shape (`step`, no `steps`) still in tasks.json.
  const idsOf = (e) => e.steps ?? (e.step ? [e.step] : []);
  // One URL string per file and pass, kept across polls. The panel re-renders
  // every four seconds with what the poll brings, and a `src` that changed on
  // each render would reload the player and throw the position away
  // mid-playback. The pass's `runId` is in the key and in the URL: a new pass
  // rewrites the same file names, and the browser caches them for an hour.
  const runId = qa?.runId ?? null;
  const urls = useRef(new Map());
  const url = useCallback((rel) => {
    const key = `${task.issue}/${runId ?? ''}/${rel}`;
    if (!urls.current.has(key)) urls.current.set(key, api.qaEvidenceUrl(task.project, task.issue, rel, runId));
    return urls.current.get(key);
  }, [task.issue, runId]);

  const [rate, setRate] = useQaSpeed();
  // The full-screen viewer: the path it opened on, or null while closed. Back
  // on the thumbnail of the last one seen when it closes.
  const [viewing, setViewing] = useState(null);
  const body = useRef(null);
  const seen = useRef(null);
  // Another task, or the panel going away, with the viewer up: it closes and
  // takes its history entry with it, or the next Back would do nothing.
  useEffect(() => () => { setViewing(null); popViewerEntry(); }, [task.project, task.issue]);
  // A new pass empties the evidence under the viewer: it must not stay «open»
  // and come back by itself when a file of the same name arrives.
  useEffect(() => {
    if (viewing && !evidence.length && !onPhone.length) { setViewing(null); popViewerEntry(); }
  }, [viewing, evidence.length, onPhone.length]);
  const openViewer = (path) => { pushViewerEntry(); setViewing(path); };
  const closeViewer = useCallback((path) => { seen.current = path; setViewing(null); }, []);
  useEffect(() => {
    if (viewing || !seen.current) return;
    const el = [...(body.current?.querySelectorAll('[data-ev]') ?? [])].find((n) => n.dataset.ev === seen.current);
    seen.current = null;
    // «Other screenshots» is folded: nothing inside it takes the focus.
    const fold = el?.closest('details');
    if (fold) fold.open = true;
    el?.focus({ preventScroll: true });
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [viewing]);

  // The small players, by path, so the big view can take their position and
  // give it back. A scenario video belongs to every step of its scenario, so
  // the same path is mounted more than once: the registry keeps a set per
  // path, and each mounting site gets its own registrar — a ref callback is
  // handed `null` on unmount and could not otherwise say which copy left.
  // The registrar of each site is made once: a new function on every render
  // would detach and reattach the ref for nothing.
  const players = useRef(new Map());
  const registrars = useRef(new Map());
  const register = useCallback((path, owner) => {
    const key = `${owner}::${path}`;
    if (!registrars.current.has(key)) {
      let mine = null;
      registrars.current.set(key, (el) => {
        const set = players.current.get(path) ?? new Set();
        if (mine) set.delete(mine);
        mine = el;
        if (el) set.add(el);
        if (set.size) players.current.set(path, set);
        else players.current.delete(path);
      });
    }
    return registrars.current.get(key);
  }, []);
  const handover = useMemo(() => ({
    take: (path) => {
      const set = players.current.get(path);
      if (!set?.size) return 0;
      let at = 0;
      for (const el of set) {
        el.pause();                     // two players sounding at once is a bug
        at = Math.max(at, el.currentTime || 0);
      }
      return at;
    },
    give: (path, time) => {
      // Also when the big one had already ended: it comes back at its last
      // frame, not at zero. Every copy of the path gets it, so the one the
      // person reopens is where they left off whichever step they used.
      if (!Number.isFinite(time)) return;
      for (const el of players.current.get(path) ?? []) el.currentTime = time;
    },
  }), []);

  // When each file was taken (`takenAt`, absent on older runs), chat style
  // with the date on the line; a video says it is its recording time.
  const taken = (e) => (parseTs(e.takenAt)
    ? <span className="qa-taken muted">{e.kind === 'video' ? t.card.qa.recordedAt : t.card.qa.takenAt} <DateStamp ts={e.takenAt} /></span>
    : null);
  const shot = (e) => (
    <figure key={e.path} className="qa-shot-fig">
      <button type="button" className="qa-shot" title={e.name} aria-label={fill(t.card.qa.viewer.open, { name: e.name })}
        data-ev={e.path} onClick={() => openViewer(e.path)}>
        <img src={url(e.path)} alt={e.name} loading="lazy" />
      </button>
      {taken(e)}
    </figure>
  );
  const phoneImage = (e) => {
    const name = `${e.name} · ${t.card.qa.phone.phone}`;
    return (
      <button type="button" className="qa-shot" title={name} aria-label={fill(t.card.qa.viewer.open, { name })}
        data-ev={e.path} onClick={() => openViewer(e.path)}>
        <img src={url(e.path)} alt={name} loading="lazy" />
      </button>
    );
  };
  // Keyed by its path, so a poll that brings the same files reconciles onto
  // the same <video> element instead of mounting a new one at zero.
  const player = (e, caption = null, owner = 'loose') => (
    <figure key={e.path} className="qa-video">
      <div className="qa-video-frame">
        <QaVideo src={url(e.path)} rate={rate} onEl={register(e.path, owner)} controls playsInline preload="metadata" />
      </div>
      <div className="qa-video-bar">
        <button type="button" className="qa-zoom" aria-label={t.card.qa.zoomAria} data-ev={e.path}
          onClick={() => openViewer(e.path)}><Icon name="maximize"/> {t.card.qa.zoom}</button>
        {/* A video at 0,25× with no visible control is a mystery. */}
        <SpeedBar rate={rate} onRate={setRate} />
      </div>
      {caption}
      {taken(e)}
    </figure>
  );
  // «1 min from 0:12» / «30 s from 1:05»: a static stretch the video dropped.
  const cutText = (c) => {
    const long = c.seconds >= 90;
    return fill(long ? t.card.qa.cutMin : t.card.qa.cutSec, {
      n: Math.round(long ? c.seconds / 60 : c.seconds),
      from: `${Math.floor(c.from / 60)}:${String(Math.floor(c.from % 60)).padStart(2, '0')}`,
    });
  };
  const caption = (e) => (
    <figcaption>
      {e.name}
      {(qa.videos?.[e.path]?.cuts ?? []).length > 0 && (
        <span className="qa-cuts"> · {fill(t.card.qa.staticCuts, { cuts: qa.videos[e.path].cuts.map(cutText).join(', ') })}</span>
      )}
    </figcaption>
  );
  /** The evidence of a step (or of none, `id` null), each capture with the phone's beside it. */
  const captures = (list, id) => {
    const phone = phoneAt(replay?.result, id, list);
    const images = (items) => items.filter((e) => e.kind === 'image');
    const phoneVideos = (items) => items.filter((e) => e.kind === 'video').map((e) => (
      <details key={e.path} className="qa-phone-video">
        <summary>{t.card.qa.phone.video}</summary>
        {player(e, null, id ?? undefined)}
      </details>
    ));
    const at = list.find((e) => e.kind === 'image');
    // Where it stopped or left nothing is said once, beside the first capture.
    const alone = images(phone.alone);
    const besides = (e) => [...images(phone.beside(e)), ...(e === at ? alone : [])];
    const nodes = [
      ...list.map((e) => {
        if (e.kind === 'video') return [player(e, caption(e), id ?? undefined), ...phoneVideos(phone.beside(e))];
        const shots = besides(e);
        const missing = e === at ? phone.missing : null;
        return shots.length || missing ? <PhonePair key={e.path} shots={shots} missing={missing} image={phoneImage}>{shot(e)}</PhonePair> : shot(e);
      }),
      !at && (alone.length || phone.missing === 'here') ? <PhonePair key="phone" shots={alone} missing={phone.missing} image={phoneImage} /> : null,
      ...phoneVideos(phone.alone),
    ].flat().filter(Boolean);
    return nodes.length > 0 && <div className="qa-evidence">{nodes}</div>;
  };
  // Per step and per section, only while the pass runs: once it ends the
  // results take over.
  const liveOf = busy ? qaStepStates(info?.progress) : null;
  const sectionProgress = (steps) => {
    const ids = steps.map((s) => s.id);
    const seen = ids.filter((id) => liveOf(id) === 'visited').length;
    const said = fill(t.card.qa.sectionVisited, { seen, total: ids.length });
    return (
      <span className="qa-section-prog" title={said}>
        <SegmentedBar segments={ids} stateOf={(id) => ({ visited: 'done', checking: 'now' })[liveOf(id)]}
          role="progressbar" aria-label={t.card.qa.sectionAria} aria-valuemin={0} aria-valuemax={ids.length}
          aria-valuenow={seen} aria-valuetext={said} />
        <span aria-hidden="true">{fill(t.card.qa.progressSteps, { seen, total: ids.length })}</span>
      </span>
    );
  };
  const stepItem = (step) => {
    const r = byStep.get(step.id);
    const mine = evidence.filter((e) => idsOf(e).includes(step.id));
    const live = !r && liveOf ? liveOf(step.id) : null;
    return (
      <li key={step.id} className={`qa-step qa-${r?.status ?? 'pending'}${live ? ` is-${live}` : ''}`}>
        <div className="qa-step-head">
          <span className="qa-status">
            {live ? <Icon name={LIVE[live][0]} className={live === 'checking' ? 'qa-spin' : undefined} /> : <StatusIcon status={r?.status} />}
          </span>
          <code>{step.id}</code>
          <span className="qa-what">{step.what}</span>
          {step.longWait && <span className="tag">{t.card.qa.longWait}</span>}
          {live && <span className="qa-live">{t.card.qa[LIVE[live][1]]}</span>}
          <ListenButton voice={voice} id={`${said}step:${step.id}`} blocks={stepBlocks(step, r, speechLabels)}
            label={fill(t.card.qa.listenStep, { id: step.id })} className="sp-listen" />
        </div>
        <div className="qa-expect">{fill(t.card.qa.expect, { expect: step.expect })}</div>
        {r?.note && <div className="qa-note">{r.note}</div>}
        {captures(mine, step.id)}
      </li>
    );
  };
  const loose = evidence.filter((e) => !idsOf(e).length);
  const looseCount = loose.length + onPhone.filter((e) => !e.steps.length).length;
  const services = Object.values(task.stack?.services ?? {});
  const live = task.stack?.status === 'running' && services.some((s) => s.healthy);
  const verdictText = !results ? null
    : results.verdict === 'pass' ? t.card.qa.verdictPass
      : results.verdict === 'fail' ? plural(results.counts.failed, t.card.qa.verdictFail)
        : plural(results.counts.unverified, t.card.qa.verdictUnverified);

  const passing = busy && !replaying;
  const runLabel = passing ? t.card.qa.running : results ? t.card.qa.rerun : t.card.qa.run;
  const stopLabel = stopping ? t.card.qa.stopping : t.card.decision.stop;

  return (
    <section className={`subpanel subpanel-qa${maximized ? ' is-maximized' : ''}`}>
      <header>
        <h3><Icon name="compass"/> Browser QA · #{task.issue}</h3>{/* i18n-ok: Browser QA is a product name */}
        <div className="sp-actions">
          {/* On a phone the two are icons only (CSS), so the title keeps the issue number. */}
          <button type="button" className="btn btn-primary btn-sm qa-run" onClick={run} disabled={busy || !task.hasWorktree}
            aria-label={runLabel} title={live ? t.card.qa.runLive : t.card.qa.runCold}>
            {passing ? <Icon name="loader" className="qa-spin qa-narrow" /> : <Icon name={results ? 'refresh' : 'play'} />}
            <span className="qa-btn-text">{runLabel}</span>
          </button>
          {passing && (info?.stoppable || stopping) && (
            <button type="button" className="btn btn-stop btn-sm qa-stop" onClick={stop} disabled={stopping}
              aria-label={stopLabel} title={stopLabel}>
              <Icon name="stop" />
              <span className="qa-btn-text">{stopLabel}</span>
            </button>
          )}
          <MaximizeButton maximized={maximized} onToggle={onMaximize} />
          <button type="button" className="btn btn-close" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="x"/></button>
        </div>
      </header>

      <div className="subpanel-body" ref={body}>
        {info && !info.globalOn && (
          <p className="sp-note">{t.card.qa.offNote}</p>
        )}
        {!task.hasWorktree && (
          <p className="sp-note">{t.card.qa.noWorktree}</p>
        )}
        {task.hasWorktree && !live && (
          <div className="sp-note">
            <span>{t.card.qa.stackDown}</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => onStartStack(task.issue)}><Icon name="play"/> {t.card.qa.startApp}</button>
          </div>
        )}
        {shownError && !busy && (
          <p className="sp-error" role="alert">
            {shownError.text}
            {shownError.detail && <span className="muted"> · {shownError.detail}</span>}
          </p>
        )}
        {stopError && <p className="sp-error" role="alert">{stopError}</p>}
        {/* The spinner line only until the server reports where the pass is. */}
        {passing && (info?.progress
          ? <QaProgress progress={info.progress} />
          : <p className="muted"><span className="spinner" /> {t.card.qa.walking}</p>)}

        {/* «No UI» is the triage's verdict only when it knew of servers to
            run; forced, «it runs anyway» only while no error says it did not. */}
        {noteKey && <p className="muted">{t.card.qa[noteKey]}</p>}
        {!plan && qa?.ui !== false && (
          <p className="muted">{t.card.qa.noPlan}</p>
        )}

        {results && (
          <p className={`qa-verdict qa-${results.verdict}`}>
            <StatusIcon status={results.verdict} /> {verdictText}
            {qa.ranAt && <span className="muted qa-ran-at"> · <DateStamp ts={qa.ranAt} /></span>}
            <ListenButton voice={voice} id={`${said}verdict`} blocks={verdictBlocks(verdictText, results.summary)}
              label={t.card.qa.listenVerdict} className="sp-listen" />
            {results.summary && <span className="qa-summary">{results.summary}</span>}
          </p>
        )}

        {info?.phone && (results || qa?.ui !== false) && (
          <QaPhone key={taskKey} task={task} info={info} busy={busy} stopping={stopping} onStop={stop}
            onStarted={(r) => { if (shownTask.current === taskKey) setInfo(r); }} />
        )}

        {plan && (
          <ol className="qa-steps">
            {scenariosOf(plan.steps).map((group) => {
              // Untitled groups render the bare step, exactly as before.
              if (!group.title) return stepItem(group.steps[0]);
              const status = scenarioStatus(group.steps, byStep);
              return (
                <li key={group.steps[0].id} className="qa-scenario">
                  <div className="qa-scenario-head">
                    <span className={`qa-scenario-status qa-${status}`}><StatusIcon status={status} /></span>
                    <span className="qa-scenario-title">{group.title}</span>
                    {liveOf && sectionProgress(group.steps)}
                    <ListenButton voice={voice} id={`${said}scenario:${group.steps[0].id}`}
                      blocks={scenarioBlocks(group.title, group.steps, byStep, speechLabels)}
                      label={fill(t.card.qa.listenScenario, { title: group.title })} className="sp-listen" />
                  </div>
                  <ol className="qa-steps">{group.steps.map(stepItem)}</ol>
                </li>
              );
            })}
          </ol>
        )}

        {looseCount > 0 && (
          <details className="qa-loose">
            <summary>{fill(t.card.qa.otherShots, { n: looseCount })}</summary>
            {captures(loose, null)}
          </details>
        )}

        {live && (
          <p className="sp-hint">
            {t.card.qa.servers}{' '}
            {services.filter((s) => s.healthy).map((s) => (
              <a key={s.label} href={serviceUrl(s)} target="_blank" rel="noreferrer">{s.label} <Icon name="arrow-right"/> {serviceUrl(s)}</a>
            ))}
          </p>
        )}

        <RunHistory project={task.project} issue={task.issue} kind="qa" onViewLog={onViewLog} />
      </div>

      {viewing && (evidence.length > 0 || onPhone.length > 0) && (() => {
        // A phone capture is walked with the other phone ones; the verdict is not about them.
        const items = onPhone.some((e) => e.path === viewing)
          ? orderEvidence(onPhone, plan?.steps).map((e) => ({ ...e, scenario: [e.scenario, t.card.qa.phone.phone].filter(Boolean).join(' · ') }))
          : orderEvidence(evidence, plan?.steps, results?.steps);
        return (
          <EvidenceCarousel items={items} start={Math.max(0, items.findIndex((e) => e.path === viewing))} url={url}
            rate={rate} onRate={setRate} onClose={closeViewer} handover={handover} />
        );
      })()}
    </section>
  );
}
