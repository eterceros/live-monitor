import React, { useEffect, useState } from 'react';
import Icon from '../Icon.jsx';
import { appNotices, pruneDismissed } from '../../appBand.js';
import { read, write } from '../../storage.js';
import { fill } from '../../i18n/index.js';
import { sayError } from '../../startRecipe.js';
import { useStrings } from '../../i18n/useStrings.js';

const KEY = 'hfsmon-app-dismissed';
const stored = () => {
  const all = read(KEY, {});
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
};

/**
 * The failed apps of the project being viewed, one compact row each under the
 * KPI strip: what happened, stop again, and «Descartar». Dismissing only hides
 * the notice in this browser; the card's band still shows the error.
 */
export default function AppNotices({ tasks, activeProject, onStop }) {
  const strings = useStrings();
  const t = strings.kpi.appNotices;
  const env = strings.card.env;
  const [open, setOpen] = useState({});
  const [dismissed, setDismissed] = useState(stored);
  useEffect(() => {
    const next = pruneDismissed(dismissed, tasks);
    if (next === dismissed) return;
    write(KEY, next);
    setDismissed(next);
  }, [tasks, dismissed]);
  const notices = appNotices(tasks, activeProject, dismissed);
  if (notices.length === 0) return null;
  const dismiss = (list) => {
    const next = { ...dismissed, ...Object.fromEntries(list.map((n) => [n.key, n.signature])) };
    write(KEY, next);
    setDismissed(next);
  };
  // A lost app gets our words: the server's text names a button by its old name.
  const reasonOf = (n) => (n.kind === 'lost' ? env.appLostDetail : sayError(strings.topbar.startRecipe, n.code, n.info) ?? n.error ?? env.stackError);
  return (
    <section className="kpi-notices" aria-label={t.label}>
      <ul>
        {notices.map((n) => (
          <li key={n.key} className="kpi-notice">
            <Icon name={n.kind === 'lost' ? 'help-circle' : 'alert-triangle'} />
            <span className="kpi-notice-text">{fill(t[n.kind] ?? t.error, { issue: n.task.issue })}</span>
            <button type="button" className="kpi-notice-reason" aria-expanded={Boolean(open[n.key])}
              onClick={() => setOpen((o) => ({ ...o, [n.key]: !o[n.key] }))}>
              {reasonOf(n)}
            </button>
            <span className="kpi-notice-actions">
              <button type="button" className="btn btn-xs btn-stop" onClick={() => onStop(n.task)}
                aria-label={fill(n.kind === 'stopFailed' ? t.retryStopAria : t.stopStackAria, { issue: n.task.issue })}>
                <Icon name="stop" /> {n.kind === 'stopFailed' ? t.retryStop : t.stopStack}
              </button>
              <button type="button" className="btn btn-xs" onClick={() => dismiss([n])}
                aria-label={fill(t.dismissAria, { issue: n.task.issue })}>
                {t.dismiss}
              </button>
            </span>
          </li>
        ))}
      </ul>
      {notices.length > 1 && (
        <div className="kpi-notices-all">
          <button type="button" className="btn btn-xs" onClick={() => dismiss(notices)}>{t.dismissAll}</button>
        </div>
      )}
    </section>
  );
}
