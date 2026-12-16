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

/** «2 en marcha · 1 levantando», for the list's head and the cell's name. Failures are AppNotices.jsx's. */
function summaryText(s, t) {
  return [
    s.running > 0 && plural(s.running, t.countRunning),
    s.starting > 0 && plural(s.starting, t.countStarting),
    s.stopping > 0 && plural(s.stopping, t.countStopping),
  ].filter(Boolean).join(' · ');
}

function AppRow({ task, app, activeProject, projectName, onGo, onStop }) {
  const strings = useStrings();
  const t = strings.kpi.apps;
  const { kind } = app;
  const other = task.project !== activeProject;
  // Why it failed. A lost app gets our words: the server's text names an old button.
  const reason = !isFailed(kind) ? null : kind === 'lost' ? strings.card.env.appLostDetail : app.error;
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
          <span>· {machine}</span>
          {other && <span className="kpi-app-project">{projectName(task.project)}</span>}
          {kind === 'running' && app.services.map((s) => <ServiceLink key={s.label} service={s} machine={machine} />)}
          {/* Last and on a line of its own: a long cause wraps there and moves nothing else. */}
          {reason && <span className="kpi-app-error">{reason}</span>}
        </span>
      </span>
      <span className="kpi-app-actions">
        <button type="button" className="btn btn-xs kpi-app-go" onClick={() => onGo(task)}
          title={fill(t.goTitle, { issue: task.issue })} aria-label={fill(t.goTitle, { issue: task.issue })}>
          <Icon name="locate" /> {t.go}
        </button>
        {app.canStop && (
          <button type="button" className="btn btn-xs btn-stop kpi-app-stop" onClick={() => onStop(task)}
            aria-label={fill(t.stopAria, { issue: task.issue })}>
            <Icon name="stop" /> {t.stop}
          </button>
        )}
      </span>
    </li>
  );
}

/**
 * «N apps en marcha», next to «espera tu decisión»: how many task apps of the
 * project being viewed are up, a couple of their ports, and what is starting.
 * Failures are not said here but in their own row (AppNotices.jsx). A click opens the list, with «Ir» (the card, flashed) and «Parar» per
 * app. Other projects' apps never count in the cell: it only
 * says how many there are, and the list has them under «Otros proyectos».
 */
export default function AppsCell({ allTasks, activeProject, projectName, onGoToApp, onStopApp }) {
  const t = useStrings().kpi.apps;
  const pop = usePopover();
  const ownTasks = allTasks.filter((task) => task.project === activeProject);
  const s = appSummary(ownTasks);
  const others = appSummary(allTasks.filter((task) => task.project !== activeProject)).items;
  const elsewhere = others.length > 0 ? fill(t.elsewhere, { n: others.length }) : null;
  // A narrow strip has no room for the sentence: the count of the others, never red.
  const elsewhereShort = elsewhere && <span className="kpi-apps-short kpi-apps-elsewhere-n">+{others.length}</span>;
  // Quiet when the project has apps to start; nothing at all when none could run.
  const anyStartable = ownTasks.some((task) => task.hasWorktree && task.hasStack !== false);
  if (s.items.length === 0 && !elsewhere && !anyStartable) return null;
  const empty = (
    <>
      <span className="kpi-apps-icon" aria-hidden="true"><Icon name="radio" size={20} /></span>
      <span className="kpi-apps-col">
        <span className="kpi-apps-long">{t.none}</span>
        <span className="kpi-apps-short">{t.noneShort}</span>
        {elsewhere && <span className="kpi-apps-elsewhere">{elsewhere}</span>}
        {elsewhereShort}
      </span>
    </>
  );
  if (s.items.length === 0 && !elsewhere) return <div className="kpi-cell kpi-apps is-none">{empty}</div>;
  const summary = summaryText(s, t);
  // Nothing up or on the way here: the empty state, which still opens the list.
  const quiet = !summary;
  const name = [summary || t.none, elsewhere].filter(Boolean).join(' · ');
  const shown = s.items.filter((x) => x.app.kind === 'running').slice(0, PORTS_SHOWN);
  const rest = [
    s.starting > 0 && plural(s.starting, t.countStarting),
    s.stopping > 0 && plural(s.stopping, t.countStopping),
  ].filter(Boolean);
  const go = (task) => { pop.close(); onGoToApp(task); };
  const rows = (items) => (
    <ul className="kpi-apps-list">
      {items.map(({ task, app }) => (
        <AppRow key={`${task.project}#${task.issue}`} task={task} app={app} activeProject={activeProject}
          projectName={projectName} onGo={go} onStop={onStopApp} />
      ))}
    </ul>
  );
  return (
    <>
      <button type="button" className={`kpi-apps${quiet ? ' is-none has-others' : ''}${pop.open ? ' is-open' : ''}`} aria-haspopup="dialog"
        aria-label={fill(t.aria, { summary: name })} title={name} {...pop.triggerProps}>
        {quiet ? empty : (
          <>
            <span className="kpi-apps-icon" aria-hidden="true"><Icon name="radio" size={20} /></span>
            <span className="kpi-apps-col">
              <span className="kpi-apps-main">
                <b className="kpi-apps-n">{s.running}</b>
                <span className="kpi-apps-long">{s.running === 1 ? t.runningSingle : t.runningMulti}</span>
                {/* A narrow strip (kpi.css container query) keeps the count and a short word. */}
                <span className="kpi-apps-short">{t.runningShort}</span>
                {elsewhereShort}
                <Icon name="chevron-down" size={16} />
              </span>
              <span className="kpi-apps-sub">
                {shown.map(({ task, app }) => {
                  // The port of a service that answers: never one still silent while another serves.
                  const port = answeringPort(app);
                  return <span key={`${task.project}#${task.issue}`} className="kpi-apps-port">#{task.issue}{port ? ` :${port}` : ''}</span>;
                })}
                {rest.map((x) => <span key={x}>· {x}</span>)}
              </span>
              {/* A line of its own: in the sub line, which clips, the ports pushed it out of sight. */}
              {elsewhere && <span className="kpi-apps-elsewhere">{elsewhere}</span>}
            </span>
          </>
        )}
      </button>
      <Popover pop={pop} placement="bottom-start" label={t.listTitle} className="kpi-apps-pop">
        <div className="kpi-apps-head"><b>{t.listTitle}</b> {summary || t.none}</div>
        {s.items.length > 0 && rows(s.items)}
        {others.length > 0 && (
          <>
            <h3 className="kpi-apps-other">{t.otherProjects}</h3>
            {rows(others)}
          </>
        )}
      </Popover>
    </>
  );
}
