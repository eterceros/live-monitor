import React from 'react';
import Icon from '../Icon.jsx';
import Popover, { usePopover } from '../ui/Popover.jsx';
import { ServiceLink } from '../card/AppBand.jsx';
import { appSummary, answeringPort, isFailed } from '../../appBand.js';
import { fill, plural } from '../../i18n/index.js';
import { useStrings } from '../../i18n/useStrings.js';

/** The state glyph of a row: icon and shape, never the fill alone. */
const GLYPH = {
  running: 'radio', starting: 'hourglass', stopping: 'hourglass',
  error: 'alert-triangle', lost: 'help-circle', stopFailed: 'alert-triangle',
};
/** How many port chips the cell itself shows; the list has them all. */
const PORTS_SHOWN = 2;

/** «2 en marcha · 1 levantando · 1 falló», for the list's head and the cell's name. */
function summaryText(s, t) {
  return [
    s.running > 0 && plural(s.running, t.countRunning),
    s.starting > 0 && plural(s.starting, t.countStarting),
    s.stopping > 0 && plural(s.stopping, t.countStopping),
    s.failed > 0 && plural(s.failed, t.countFailed),
  ].filter(Boolean).join(' · ');
}

function AppRow({ task, app, activeProject, projectName, onGo, onStop }) {
  const t = useStrings().kpi.apps;
  const { kind } = app;
  const machine = task.machine ?? 'local';
  return (
    <li className="kpi-app-row">
      <span className={`kpi-app-glyph is-${kind}${kind === 'starting' || kind === 'stopping' ? ' tc-app-stripes' : ''}`} aria-hidden="true">
        <Icon name={GLYPH[kind] ?? 'alert-triangle'} />
      </span>
      <span className="kpi-app-main">
        <span className="kpi-app-title" title={task.title}><b>#{task.issue}</b> {task.title}</span>
        <span className="kpi-app-meta">
          <span className={`kpi-app-word${kind === 'running' ? ' is-running' : isFailed(kind) ? ' is-failed' : ''}`}>
            {kind === 'running' && app.partial ? fill(t.wordPartial, { up: app.up, total: app.services.length }) : t.word[kind] ?? t.word.error}
          </span>
          <span>· {machine}{task.project !== activeProject ? ` · ${projectName(task.project)}` : ''}</span>
          {kind === 'running' && app.services.map((s) => <ServiceLink key={s.label} service={s} machine={machine} />)}
          {/* Last and on a line of its own: a long cause wraps there and moves nothing else. */}
          {isFailed(kind) && app.error && kind !== 'lost' && <span className="kpi-app-error">{app.error}</span>}
        </span>
      </span>
      <span className="kpi-app-actions">
        <button type="button" className="btn btn-xs kpi-app-go" onClick={() => onGo(task)}
          title={fill(t.goTitle, { issue: task.issue })} aria-label={fill(t.goTitle, { issue: task.issue })}>
          <Icon name="locate" /> {t.go}
        </button>
        {app.canStop && (
          <button type="button" className={`btn btn-xs kpi-app-stop${isFailed(kind) ? ' btn-danger' : ''}`} onClick={() => onStop(task)}
            aria-label={fill(t.stopAria, { issue: task.issue })}>
            <Icon name="stop" /> {t.stop}
          </button>
        )}
      </span>
    </li>
  );
}

/**
 * «N apps en marcha», next to «espera tu decisión»: how many task apps are up
 * on the whole board, a couple of their ports, and what is starting or failed.
 * A click opens the list, with «Ir» (the card, flashed) and «Parar» per app.
 * Counts every project, like «esperan»; the rows name a project that is not
 * the active one.
 */
export default function AppsCell({ allTasks, activeProject, projectName, onGoToApp, onStopApp }) {
  const t = useStrings().kpi.apps;
  const pop = usePopover();
  const s = appSummary(allTasks);
  if (s.items.length === 0) {
    // Quiet when the board has apps to start; nothing at all when none could run.
    const anyStartable = allTasks.some((task) => task.hasWorktree && task.hasStack !== false);
    return anyStartable ? (
      <div className="kpi-cell kpi-apps is-none">
        <span className="kpi-apps-icon" aria-hidden="true"><Icon name="radio" size={20} /></span>
        <span className="kpi-apps-long">{t.none}</span>
        <span className="kpi-apps-short">{t.noneShort}</span>
      </div>
    ) : null;
  }
  const summary = summaryText(s, t);
  const shown = s.items.filter((x) => x.app.kind === 'running').slice(0, PORTS_SHOWN);
  const rest = [
    s.starting > 0 && plural(s.starting, t.countStarting),
    s.stopping > 0 && plural(s.stopping, t.countStopping),
  ].filter(Boolean);
  const go = (task) => { pop.close(); onGoToApp(task); };
  return (
    <>
      <button type="button" className={`kpi-apps${pop.open ? ' is-open' : ''}`} aria-haspopup="dialog"
        aria-label={fill(t.aria, { summary })} title={summary} {...pop.triggerProps}>
        <span className="kpi-apps-icon" aria-hidden="true"><Icon name="radio" size={20} /></span>
        <span className="kpi-apps-col">
          <span className="kpi-apps-main">
            <b className="kpi-apps-n">{s.running}</b>
            <span className="kpi-apps-long">{s.running === 1 ? t.runningSingle : t.runningMulti}</span>
            {/* A narrow strip (kpi.css container query) keeps the count, a short word and the failures. */}
            <span className="kpi-apps-short">{t.runningShort}</span>
            {s.failed > 0 && (
              <span className="kpi-apps-short kpi-apps-failed"><Icon name="alert-triangle" size={12} />{s.failed}</span>
            )}
            <Icon name="chevron-down" size={16} />
          </span>
          <span className="kpi-apps-sub">
            {shown.map(({ task, app }) => {
              // The port of a service that answers: never one still silent while another serves.
              const port = answeringPort(app);
              return <span key={`${task.project}#${task.issue}`} className="kpi-apps-port">#{task.issue}{port ? ` :${port}` : ''}</span>;
            })}
            {rest.map((x) => <span key={x}>· {x}</span>)}
            {s.failed > 0 && (
              <span className="kpi-apps-failed"><Icon name="alert-triangle" size={12} />{plural(s.failed, t.countFailed)}</span>
            )}
          </span>
        </span>
      </button>
      <Popover pop={pop} placement="bottom-start" label={t.listTitle} className="kpi-apps-pop">
        <div className="kpi-apps-head"><b>{t.listTitle}</b> {summary}</div>
        <ul className="kpi-apps-list">
          {s.items.map(({ task, app }) => (
            <AppRow key={`${task.project}#${task.issue}`} task={task} app={app} activeProject={activeProject}
              projectName={projectName} onGo={go} onStop={onStopApp} />
          ))}
        </ul>
      </Popover>
    </>
  );
}
