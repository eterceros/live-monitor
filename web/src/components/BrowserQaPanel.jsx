import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { api } from '../api.js';
import { serviceUrl } from '../serviceUrl.js';
import EvidencePreview, { QaVideo, SpeedBar, useQaSpeed } from './EvidencePreview.jsx';
import { PREVIEW_ID, useHoverPreview } from './useHoverPreview.js';
import { useStrings } from '../i18n/useStrings.js';
import { qaNoteKey, qaRunErrorOf, qaClearedForRun, qaShownFromPoll } from './qaNote.js';
import { fill, plural } from '../i18n/index.js';
import DialogVoice from './DialogVoice.jsx';
import ListenButton from './ListenButton.jsx';
import MaximizeButton from './MaximizeButton.jsx';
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
  useEffect(() => {
    if (!busy) return undefined;
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
  }, [busy, task.issue]);

  const run = () => {
    setRunning(true);
    setError(null);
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
        const known = t.card.qa.errors[e.data?.code];
        setError(known ? { text: known, detail: e.message } : { text: e.message, detail: null });
        load();
      })
      .finally(() => setRunning(false));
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

  // The lens and the speed. The preview is fed the live list, so a re-run that
  // replaces the files closes it instead of showing a file that no longer exists.
  const [rate, setRate] = useQaSpeed();
  const preview = useHoverPreview(evidence, task.issue);
  // A video's lens open when the panel goes big closes: maximized, the video
  // has no lens (see `player`). Screenshots keep theirs.
  useEffect(() => {
    if (maximized && preview.open?.kind === 'video') preview.close();
  }, [maximized, preview.open]);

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
      <a href={url(e.path)} target="_blank" rel="noreferrer" className="qa-shot" title={e.name} {...preview.bind(e)}>
        <img src={url(e.path)} alt={e.name} loading="lazy" />
      </a>
      {taken(e)}
    </figure>
  );
  // Keyed by its path, so a poll that brings the same files reconciles onto
  // the same <video> element instead of mounting a new one at zero.
  const player = (e, caption = null, owner = 'loose') => (
    <figure key={e.path} className="qa-video">
      <div className="qa-video-frame">
        <QaVideo src={url(e.path)} rate={rate} onEl={register(e.path, owner)} controls playsInline preload="metadata" />
        {/* The hot zone stops 44 px short of the bottom: the native controls
            are still the video's own, not the lens's. */}
        {/* Not while maximized: the inline video is already bigger than the
            lens would be, and the lens would reopen under the pointer right
            after Escape closed it. */}
        {!maximized && <span className="qa-hot" {...preview.bind(e)} />}
      </div>
      <div className="qa-video-bar">
        {/* Wide touch screens only (CSS): there the hot zone is click-through so
            the native play button works, and this is the way to the zoomed view.
            Outside the video, so it never clashes with iOS's own controls. */}
        {!maximized && (
          <button type="button" className="qa-zoom" aria-label={t.card.qa.zoomAria} data-qa-anchor=""
            aria-describedby={preview.open?.path === e.path ? PREVIEW_ID : undefined}
            onClick={(ev) => {
              const frame = ev.currentTarget.closest('figure')?.querySelector('.qa-video-frame');
              preview.openAt(e, frame ?? ev.currentTarget, ev.currentTarget);
            }}><Icon name="maximize"/> {t.card.qa.zoom}</button>
        )}
        {/* Also here, not only in the big view: a video at 0,25× with no
            visible control is a mystery, and this copy is the one the keyboard
            can reach — the portal lives at the end of `body`. */}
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
  const stepItem = (step) => {
    const r = byStep.get(step.id);
    const mine = evidence.filter((e) => idsOf(e).includes(step.id));
    return (
      <li key={step.id} className={`qa-step qa-${r?.status ?? 'pending'}`}>
        <div className="qa-step-head">
          <span className="qa-status"><StatusIcon status={r?.status} /></span>
          <code>{step.id}</code>
          <span className="qa-what">{step.what}</span>
          {step.longWait && <span className="tag">{t.card.qa.longWait}</span>}
          <ListenButton voice={voice} id={`${said}step:${step.id}`} blocks={stepBlocks(step, r, speechLabels)}
            label={fill(t.card.qa.listenStep, { id: step.id })} className="sp-listen" />
        </div>
        <div className="qa-expect">{fill(t.card.qa.expect, { expect: step.expect })}</div>
        {r?.note && <div className="qa-note">{r.note}</div>}
        {mine.length > 0 && (
          <div className="qa-evidence">
            {mine.map((e) => (e.kind === 'video'
              ? player(e, (
                <figcaption>
                  {e.name}
                  {(qa.videos?.[e.path]?.cuts ?? []).length > 0 && (
                    <span className="qa-cuts"> · {fill(t.card.qa.staticCuts, { cuts: qa.videos[e.path].cuts.map(cutText).join(', ') })}</span>
                  )}
                </figcaption>
              ), step.id)
              : shot(e)))}
          </div>
        )}
      </li>
    );
  };
  const services = Object.values(task.stack?.services ?? {});
  const live = task.stack?.status === 'running' && services.some((s) => s.healthy);
  const verdictText = !results ? null
    : results.verdict === 'pass' ? t.card.qa.verdictPass
      : results.verdict === 'fail' ? plural(results.counts.failed, t.card.qa.verdictFail)
        : plural(results.counts.unverified, t.card.qa.verdictUnverified);

  return (
    <section className={`subpanel subpanel-qa${maximized ? ' is-maximized' : ''}`}>
      <header>
        <h3><Icon name="compass"/> Browser QA · #{task.issue}</h3>{/* i18n-ok: Browser QA is a product name */}
        <div className="sp-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={run} disabled={busy || !task.hasWorktree}
            title={live ? t.card.qa.runLive : t.card.qa.runCold}>
            {busy ? t.card.qa.running : results ? <><Icon name="refresh"/> {t.card.qa.rerun}</> : <><Icon name="play"/> {t.card.qa.run}</>}
          </button>
          <MaximizeButton maximized={maximized} onToggle={onMaximize} />
          <button type="button" className="btn btn-close" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="x"/></button>
        </div>
      </header>

      <div className="subpanel-body">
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
        {busy && <p className="muted"><span className="spinner" /> {t.card.qa.walking}</p>}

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

        {evidence.some((e) => !idsOf(e).length) && (
          <details className="qa-loose">
            <summary>{fill(t.card.qa.otherShots, { n: evidence.filter((e) => !idsOf(e).length).length })}</summary>
            <div className="qa-evidence">
              {evidence.filter((e) => !idsOf(e).length).map((e) => (e.kind === 'video'
                ? player(e, <figcaption>{e.name}</figcaption>)
                : shot(e)))}
            </div>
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

      {preview.open && preview.anchor && (
        <EvidencePreview
          item={preview.open}
          anchor={preview.anchor}
          src={url(preview.open.path)}
          rate={rate}
          onRate={setRate}
          onClose={preview.close}
          onEnter={preview.keep}
          onLeave={preview.leave}
          handover={handover}
        />
      )}
    </section>
  );
}
