import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { api } from '../api.js';
import Markdown from './Markdown.jsx';
import { serviceUrl } from '../serviceUrl.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import DialogVoice from './DialogVoice.jsx';
import ListenButton from './ListenButton.jsx';
import MaximizeButton from './MaximizeButton.jsx';
import RunHistory from './RunHistory.jsx';
import { DateStamp } from './Stamp.jsx';
import { VoiceReplayContext } from '../voiceReplay.js';
import { demoBlocks, demoSections, sectionBlocks } from './panelSpeech.js';

/**
 * Manual-validation steps, shown under the chat so both are visible at once.
 * Its «listen» buttons have a voice of their own (`DialogVoice`), the page's
 * one voice: starting here silences the chat and the other way round.
 */
export default function DemoPanel(props) {
  return <DialogVoice stopOnEscape boardLang><DemoPanelBody {...props} /></DialogVoice>;
}

function DemoPanelBody({ task, onClose, onStartStack, maximized = false, onMaximize = null, onViewLog = null }) {
  const t = useStrings();
  const voice = useContext(VoiceReplayContext);
  // Another task in the panel: what was being read was the previous one's,
  // and its «stop» button is gone with it.
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  useEffect(() => () => { if (voiceRef.current?.speaking) voiceRef.current.stop(); }, [task.project, task.issue]);
  const [steps, setSteps] = useState(null);
  // When the steps on screen were written (`demoStepsAt`); older tasks have none.
  const [writtenAt, setWrittenAt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.demo(task.project, task.issue).then((r) => { setSteps(r.demoSteps); setWrittenAt(r.demoStepsAt ?? null); setBusy(r.busy); }).catch(() => {});
  }, [task.issue]);

  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => {
      api.demo(task.project, task.issue).then((r) => {
        if (r.demoSteps) { setSteps(r.demoSteps); setWrittenAt(r.demoStepsAt ?? null); }
        setBusy(r.busy);
      }).catch(() => {}); // asked again in 3 s
    }, 3000);
    return () => clearInterval(id);
  }, [busy, task.issue]);

  const generate = () => {
    setBusy(true);
    setError(null);
    api.generateDemo(task.project, task.issue)
      .then((r) => { setSteps(r.demoSteps); setWrittenAt(r.demoStepsAt ?? null); })
      .catch((e) => setError(e.message))
      .finally(() => setBusy(false));
  };

  // The demo phase is off for this task: the run ends at the PR and nothing
  // is written by itself. «Generar» stays live — a click is explicit. The
  // server resolves it (own choice, else the project's); the raw mode only
  // covers a payload that predates `demoWanted`.
  const demoOff = task.demoWanted === false || (task.demoWanted === undefined && task.demo === 'off');

  const services = Object.values(task.stack?.services ?? {});
  const live = task.stack?.status === 'running' && services.some((s) => s.healthy);
  const starting = task.stack?.status === 'starting';

  // The model is told to write absolute URLs when the servers are up, but a
  // leftover placeholder from an earlier run still resolves to the live port.
  const resolved = live
    ? services.reduce(
      (text, s) => text.replaceAll(`<${s.label}_URL>`, serviceUrl(s)).replaceAll(`{${s.label}}`, serviceUrl(s)),
      steps ?? '',
    )
    : steps;
  // Section by section (`## `), so each one can be listened to alone; the
  // markdown of each is rendered as it was rendered whole.
  const sections = useMemo(() => demoSections(resolved), [resolved]);
  const said = `demo:${task.project}#${task.issue}:`;

  return (
    <section className={`subpanel subpanel-demo${maximized ? ' is-maximized' : ''}`}>
      <header>
        <h3><Icon name="film"/> {fill(t.card.demo.title, { issue: task.issue })}</h3>
        <div className="sp-actions">
          <button type="button" className="btn btn-sm" onClick={generate} disabled={busy || !task.hasWorktree}>
            {steps ? <><Icon name="refresh"/> {t.card.demo.regenerate}</> : t.card.demo.generate}
          </button>
          <MaximizeButton maximized={maximized} onToggle={onMaximize} />
          <button type="button" className="btn btn-close" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="x"/></button>
        </div>
      </header>

      <div className="subpanel-body">
        {!task.hasWorktree && (
          <p className="sp-note">{t.card.demo.noWorktree}</p>
        )}

        {demoOff && (
          <p className="sp-note">{t.card.demo.off}</p>
        )}

        {live ? (
          <p className="sp-hint">
            {t.card.demo.servers}{' '}
            {services.filter((s) => s.healthy).map((s) => (
              <a key={s.label} href={serviceUrl(s)} target="_blank" rel="noreferrer">{s.label} <Icon name="arrow-right"/> {serviceUrl(s)}</a>
            ))}
          </p>
        ) : task.hasWorktree && (
          <div className="sp-note">
            <span>
              {starting ? t.card.demo.starting : t.card.demo.noServers}
            </span>
            {!starting && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => onStartStack(task.issue)}><Icon name="play"/> {t.card.demo.startApp}</button>
            )}
          </div>
        )}

        {error && <p className="sp-error">{error}</p>}
        {busy && <p className="muted">{t.card.demo.generating}</p>}
        {!busy && !steps && task.hasWorktree && (
          <p className="muted">
            {demoOff ? t.card.demo.noStepsOff : t.card.demo.noSteps}
          </p>
        )}
        {resolved && (
          <div className="demo-steps">
            <div className="demo-steps-head">
              {writtenAt && <span className="muted demo-written">{t.card.demo.writtenAt} <DateStamp ts={writtenAt} /></span>}
              <span className="demo-spacer" />
              <ListenButton voice={voice} id={`${said}all`} blocks={demoBlocks(resolved)}
                label={t.card.demo.listenAll} className="sp-listen" />
            </div>
            {sections.map((section, i) => (
              <div className="demo-section" key={`${i}:${section.title}`}>
                <ListenButton voice={voice} id={`${said}s${i}`} blocks={sectionBlocks(section)}
                  label={section.title ? fill(t.card.demo.listenSection, { title: section.title }) : t.card.demo.listenIntro}
                  className="sp-listen demo-section-listen" />
                <Markdown text={section.text} />
              </div>
            ))}
          </div>
        )}

        <RunHistory project={task.project} issue={task.issue} kind="demo" onViewLog={onViewLog} />
      </div>
    </section>
  );
}
