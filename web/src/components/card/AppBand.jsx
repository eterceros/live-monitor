import React, { useEffect, useId, useRef, useState } from 'react';
import Icon from '../Icon.jsx';
import { serviceUrl } from '../../serviceUrl.js';
import { appState } from '../../appBand.js';
import { hhmm } from '../../time.js';
import { useStrings } from '../../i18n/useStrings.js';
import { fill } from '../../i18n/index.js';
import { sayError } from '../../startRecipe.js';

/** The longest «Iniciar app» stays in «Iniciando…» without hearing back from the server. */
const SENDING_MAX_MS = 15000;

/** The headline icon of each kind: never colour alone, every state has its own glyph. */
const ICON = {
  running: 'radio', starting: 'hourglass', stopping: 'hourglass',
  error: 'alert-triangle', lost: 'help-circle', stopFailed: 'alert-triangle', stopped: 'ban',
};

/**
 * One service link: opens the app where the browser can reach it (another
 * machine's host for a remote task, see serviceUrl.js). A service that does not
 * answer yet says so with an hourglass and a ring, not only a colour.
 */
export function ServiceLink({ service, machine, className = '' }) {
  const t = useStrings().card.env;
  const url = serviceUrl(service);
  return (
    <a className={`tc-app-port ${service.healthy ? 'is-up' : 'is-pending'} ${className}`.trim()}
      href={url} target="_blank" rel="noreferrer"
      title={fill(service.healthy ? t.linkUp : t.linkPending, { label: service.label, url })}>
      {!service.healthy && <Icon name="hourglass" />}
      <span>{service.label} {machine && machine !== 'local' ? machine : ''}:{service.port}</span>
      <Icon name="external" />
    </a>
  );
}

/**
 * The app band that closes every card, shortened or lengthened (direction «A —
 * franja»). It replaces the stack box that lived in «Entorno» and shows all of
 * it: starting, running (all or some services answering), stopping, the error
 * with its cause, the servers lost in a restart, a stop that left something
 * running, and the start button with why it cannot be pressed.
 */
export default function AppBand({ task, machine, hideStopped = false, onPhone = null, onStartStack, onStopStack }) {
  const strings = useStrings();
  const { env: t, phone: tp } = strings.card;
  const whyId = useId();
  const app = appState(task);
  // «Iniciar app» pressed: held as sending until the server's push changes the
  // band (the stack appears) or the request fails, so a double click sends one
  // start. A push that never comes frees it after SENDING_MAX_MS.
  const [sending, setSending] = useState(false);
  const sendTimer = useRef(null);
  const kindNow = app?.kind ?? null;
  useEffect(() => {
    if (kindNow !== 'stopped') { setSending(false); clearTimeout(sendTimer.current); }
  }, [kindNow]);
  useEffect(() => () => clearTimeout(sendTimer.current), []);
  const start = (e) => {
    e.stopPropagation();
    if (sending) return;
    setSending(true);
    clearTimeout(sendTimer.current);
    sendTimer.current = setTimeout(() => setSending(false), SENDING_MAX_MS);
    Promise.resolve(onStartStack(task.issue)).catch(() => { clearTimeout(sendTimer.current); setSending(false); });
  };
  // Nothing to say: no worktree and nothing up, or a project with no stack. A
  // closed card of the «Completadas» strip (`hideStopped`) only shows a band
  // with servers up; lengthened, it offers «Iniciar app» like any other.
  if (!app || (hideStopped && app.kind === 'stopped')) return null;
  const { kind, services } = app;
  const why = kind === 'stopped' && app.startBlocked ? t.startBlocked[app.startBlocked] : null;
  const headline = {
    running: app.partial ? fill(t.appPartial, { up: app.up, total: services.length }) : t.appRunning,
    starting: t.appStarting,
    stopping: t.appStopping,
    error: t.appError,
    lost: t.appLost,
    stopFailed: t.appStopFailed,
    stopped: t.appStopped,
  }[kind] ?? t.appError;
  // The cause, in the band itself: ours for a failure with a code we know, else
  // the server's own words; ours too for a restart that lost the servers (the server's text names a button by
  // its old name).
  const detail = kind === 'starting' ? t.stackStarting
    : kind === 'lost' ? t.appLostDetail
      : kind === 'error' || kind === 'stopFailed' ? (sayError(strings.topbar.startRecipe, app.code, app.info) ?? app.error ?? t.stackError) : null;
  const striped = kind === 'starting' || kind === 'stopping';
  const action = kind === 'stopped' ? (
    <button type="button" className="btn btn-xs btn-app tc-app-start" disabled={Boolean(why) || sending}
      onClick={start} aria-busy={sending || undefined}
      title={why ?? t.startAppTitle} aria-label={fill(t.startAria, { issue: task.issue })}
      aria-describedby={why ? whyId : undefined}>
      <Icon name={sending ? 'hourglass' : 'play'} /> {sending ? t.startSending : t.startApp}
    </button>
  ) : app.canStop && (
    <button type="button" className="btn btn-xs btn-stop tc-app-stop"
      onClick={(e) => { e.stopPropagation(); onStopStack(task.issue); }}
      title={t.stopTitle} aria-label={fill(t.stopAria, { issue: task.issue })}>
      <Icon name="stop" /> {kind === 'running' ? t.stopShort : t.stop}
    </button>
  );
  // One root and one live region for every state, so the change from «App
  // parada» to «Levantando…» to «App en marcha» is read out, task included.
  return (
    <div className={`tc-app is-${kind}${striped ? ' tc-app-stripes' : ''}`} role="group"
      aria-label={fill(t.bandLabel, { issue: task.issue })}>
      <span className="tc-app-sr" role="status" aria-live="polite">{fill(t.bandLive, { issue: task.issue, state: headline })}</span>
      <div className="tc-app-line">
        <Icon name={ICON[kind] ?? 'alert-triangle'} />
        <span className="tc-app-msg">{headline}</span>
        {action}
      </div>
      {why && <p className="tc-app-detail tc-app-why" id={whyId}>{why}</p>}
      {detail && <p className="tc-app-detail">{detail}</p>}
      {app.withheld?.length > 0 && <p className="tc-app-detail">{fill(strings.topbar.startRecipe.withheld, { names: app.withheld.join(', ') })}</p>}
      {app.wholeEnv && <p className="tc-app-detail">{fill(strings.topbar.startRecipe.wholeEnv, { name: app.wholeEnv })}</p>}
      {services.length > 0 && (
        <div className="tc-app-ports">
          {services.map((s) => <ServiceLink key={s.label} service={s} machine={machine} />)}
          {kind === 'running' && onPhone && (
            <button type="button" className="tc-app-port tc-app-phone" title={tp.openTitle}
              aria-label={fill(task.phoneShare ? tp.openAriaOn : tp.openAria, { issue: task.issue, time: hhmm(task.phoneShare?.until) ?? '' })}
              onClick={(e) => { e.stopPropagation(); onPhone(task.issue); }}>
              <Icon name="smartphone" />
              <span>{task.phoneShare ? fill(tp.onUntil, { time: hhmm(task.phoneShare.until) }) : tp.open}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
