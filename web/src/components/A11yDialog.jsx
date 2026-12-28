import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Icon from './Icon.jsx';
import { DateStamp } from './Stamp.jsx';
import { api } from '../api.js';
import { a11yErrorOf, familyOf, pageNotes, pagesOf } from '../a11yView.js';
import { fill, locale, plural } from '../i18n/index.js';
import { useStrings } from '../i18n/useStrings.js';
import './a11y.css';

const POLL_MS = 1500;
// Causes shown open: the worst ones; the rest open with a click.
const OPEN_CAUSES = 3;

const sizesText = (t, sizes) => sizes.map((s) => t.sizes[s] ?? s).join(', ');

/** Another cause has the same plain title: the rule's own words tell them apart. */
const hasTwin = (cause, all) => all.some((o) => o !== cause && familyOf(o.rule) === familyOf(cause.rule));

function Swatch({ colour }) {
  return <span className="a11y-swatch" style={{ background: colour }} aria-hidden="true" />;
}

function Place({ place, detail, t, shotUrl }) {
  return (
    <li className="a11y-place">
      <p className="a11y-place-head">
        <code>{place.page}</code> <span className="muted">({sizesText(t, place.sizes)})</span>
        {place.status && <span className={`a11y-chip is-${place.status}`}>{t.status[place.status]}</span>}
      </p>
      <code className="a11y-selector">{place.selector}</code>
      {place.shot && (
        <img className="a11y-shot" src={shotUrl(place.shot)} loading="lazy"
          alt={fill(t.shotAlt, { selector: place.selector, page: place.page })} />
      )}
      {detail && place.messages?.length > 0 && (
        <details className="a11y-saw">
          <summary>{t.saw}</summary>
          <ul className="a11y-messages">{place.messages.map((m) => <li key={m}>{m}</li>)}</ul>
        </details>
      )}
    </li>
  );
}

/** One cause: what is wrong, why it matters, how to fix it and where. */
function Cause({ cause, helps, open, twin, t, shotUrl }) {
  const family = t.family[familyOf(cause.rule)];
  // With no translation of the rule, its English text is better than nothing.
  const asks = (helps?.[cause.rule]?.[locale()] ?? helps?.[cause.rule]?.en ?? '').replace(/\.$/, '');
  const impact = cause.impact ?? 'unknown';
  // The places with a capture first: they are the quickest to recognise.
  const places = [...cause.places].sort((a, b) => Number(Boolean(b.shot)) - Number(Boolean(a.shot)));
  const [first, ...others] = places;
  const beyond = cause.total - cause.places.length;
  const c = cause.contrast;
  return (
    <details className={`a11y-cause is-${impact}`} open={open}>
      <summary>
        <span className="a11y-cause-title">{family.title}</span>
        {cause.fresh === cause.total && <span className="a11y-chip is-new">{t.status.new}</span>}
        {twin && asks && <span className="a11y-cause-asks">{asks}</span>}
        <span className="a11y-cause-meta">
          <span className="a11y-impact">{t.impact[impact]}</span> · {plural(cause.total, t.places)}
        </span>
      </summary>
      {c?.ratio && c.needed && (
        <p className="a11y-contrast"><Swatch colour={c.fg} /><Swatch colour={c.bg} /> {fill(t.contrast, { fg: c.fg, bg: c.bg, ratio: c.ratio, needed: c.needed })}</p>
      )}
      <dl>
        <div><dt>{t.why}</dt><dd>{family.why}</dd></div>
        <div><dt>{t.fix}</dt><dd>{family.fix}</dd></div>
        <div>
          <dt>{t.rule}</dt>
          <dd>
            {asks && <>{asks}. </>}
            <span className="muted">{cause.bestPractice ? t.bestPractice : cause.criteria.length > 0 && fill(t.criterion, { list: cause.criteria.join(', ') })}</span>{' '}
            <a href={cause.helpUrl} target="_blank" rel="noreferrer">{fill(t.ruleLink, { rule: cause.rule })}</a>
          </dd>
        </div>
        <div>
          <dt>{t.where}</dt>
          <dd>
            <ul className="a11y-places"><Place place={first} detail={!c} t={t} shotUrl={shotUrl} /></ul>
            {others.length > 0 && (
              <details className="a11y-others">
                <summary>{plural(cause.total - 1, t.otherPlaces)}</summary>
                <ul className="a11y-places">{others.map((p) => <Place key={`${p.page} ${p.selector}`} place={p} detail={!c} t={t} shotUrl={shotUrl} />)}</ul>
                {beyond > 0 && <p className="muted">{plural(beyond, t.more)}</p>}
              </details>
            )}
          </dd>
        </div>
      </dl>
    </details>
  );
}

function Comparison({ report, t }) {
  const cmp = report.comparison;
  if (!cmp) return <p className="muted">{t.firstTime}</p>;
  if (!cmp.pages.length) return <p className="muted">{t.comparedNone}</p>;
  return (
    <>
      <p>{fill(t.compared, { fresh: cmp.new, solved: cmp.solved, same: cmp.same })}</p>
      <p className="muted">{fill(t.comparedOn, { pages: cmp.pages.join(', ') })} <DateStamp ts={cmp.at} /></p>
      {report.solved.length > 0 && (
        <details>
          <summary>{t.solvedTitle}</summary>
          <ul>
            {report.solved.map((s) => (
              <li key={s.rule}>
                {t.family[familyOf(s.rule)].title}, {plural(s.total, t.places)}
                <ul>{s.places.map((p) => <li key={`${p.page} ${p.selector}`}><code>{p.page}</code> <code className="a11y-selector">{p.selector}</code></li>)}</ul>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function Report({ report, t, shotUrl }) {
  const notes = pageNotes(report.pages);
  const skipped = notes.filter((n) => n.kind === 'skipped');
  const others = notes.filter((n) => n.kind !== 'skipped');
  const checked = report.pages.some((p) => p.outcome === 'ok');
  return (
    <>
      <section className="a11y-block">
        <h3>{t.resultTitle}</h3>
        <p>
          {!checked ? t.nothingChecked : report.causes.length
            ? <strong>{plural(report.causes.length, t.causes)}</strong> : t.none}
          {' '}<span className="muted">{t.checkedAt}: <DateStamp ts={report.at} /></span>
        </p>
        {skipped.length > 0 && (
          <div className="a11y-skipped">
            <h4>{t.notChecked}</h4>
            <ul>
              {skipped.map((n) => (
                <li key={`${n.page} ${n.outcome}`}><code>{n.page}</code> ({sizesText(t, n.sizes)}): {fill(t.outcome[n.outcome], { detail: n.detail })}.</li>
              ))}
            </ul>
          </div>
        )}
        {others.map((n) => <p key={`${n.page} ${n.kind}`} className="muted">{fill(t[n.kind], { page: n.page, landed: n.detail })}</p>)}
        {report.causes.map((cause, i) => (
          <Cause key={`${report.id} ${cause.key}`} cause={cause} helps={report.helps} open={i < OPEN_CAUSES}
            twin={hasTwin(cause, report.causes)} t={t} shotUrl={shotUrl} />
        ))}
      </section>
      {checked && (
        <section className="a11y-block">
          <h3>{t.compareTitle}</h3>
          <Comparison report={report} t={t} />
        </section>
      )}
      {report.review.length > 0 && (
        <details className="a11y-block">
          <summary>{plural(report.review.length, t.reviewTitle)}</summary>
          <p>{t.reviewIntro}</p>
          {report.review.map((cause) => <Cause key={cause.key} cause={cause} helps={report.helps} open={false} twin={hasTwin(cause, report.review)} t={t} shotUrl={shotUrl} />)}
        </details>
      )}
    </>
  );
}

/**
 * The accessibility check of the running application: axe-core in a real
 * browser, with no AI (`server/src/a11y.js`). The person says which pages; the
 * check runs on the server and goes on with this window closed.
 */
export default function A11yDialog({ task, onStartStack, onClose }) {
  const strs = useStrings();
  const t = strs.a11y;
  const { project, issue } = task;
  const [info, setInfo] = useState(null);
  const [text, setText] = useState(null); // null until the server says what was checked last
  const [error, setError] = useState(null);
  const [sending, setSending] = useState(false);
  const alive = useRef(true);
  const fieldId = useId();

  const load = useCallback(() => api.a11y(project, issue)
    .then((r) => {
      if (!alive.current) return;
      setInfo(r);
      setText((now) => now ?? (r.pages.length ? r.pages : ['/']).join('\n'));
    })
    .catch((e) => { if (alive.current) setError({ message: e.message }); }), [project, issue]);
  useEffect(() => {
    alive.current = true;
    load();
    return () => { alive.current = false; };
  }, [load]);
  const busy = sending || Boolean(info?.busy);
  useEffect(() => {
    if (!info?.busy) return undefined;
    const id = setInterval(load, POLL_MS);
    return () => clearInterval(id);
  }, [info?.busy, load]);

  const live = task.stack?.status === 'running' && Object.values(task.stack.services ?? {}).some((s) => s.healthy);
  // The app came up while this was open: ask which service the paths belong to.
  useEffect(() => { if (live) load(); }, [live, load]);

  const run = () => {
    setSending(true);
    setError(null);
    api.runA11y(project, issue, { pages: pagesOf(text), language: locale() })
      .then((r) => { if (alive.current) setInfo(r); })
      .catch((e) => { if (alive.current) setError({ code: e.data?.code, detail: e.data?.detail, message: e.message }); })
      .finally(() => { if (alive.current) setSending(false); });
  };

  const report = info?.report ?? null;
  const shown = busy ? null : a11yErrorOf(error ?? info?.error, t.errors);
  const progress = info?.progress;
  const status = busy ? (progress?.done ? fill(t.progress, progress) : t.starting) : '';
  const shotUrl = (name) => api.a11yShotUrl(project, issue, report.id, name);

  return (
    <Dialog
      title={fill(t.title, { issue })} icon="accessibility" wide className="a11y-dialog" onDismiss={onClose}
      footer={(
        <>
          <span className="modal-spacer" />
          <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{strs.common.close}</button>
          <button type="button" className="btn btn-primary btn-md" data-primary onClick={run} disabled={busy || !live || text === null}>
            {busy ? t.running : report ? t.rerun : t.run}
          </button>
        </>
      )}
    >
      <p>{t.intro}</p>
      {!live && (
        <div className="a11y-down">
          <span>{t.appDown}</span>
          {task.hasWorktree && task.stack?.status !== 'starting' && (
            <button type="button" className="btn btn-sm" onClick={() => onStartStack(issue)}><Icon name="play" /> {strs.card.env.startApp}</button>
          )}
        </div>
      )}
      <label htmlFor={fieldId} className="a11y-label">{t.pagesLabel}</label>
      <textarea id={fieldId} className="a11y-pages" rows={4} spellCheck={false} value={text ?? ''} disabled={busy || text === null}
        aria-describedby={`${fieldId}-hint`} onChange={(e) => setText(e.target.value)} />
      <div id={`${fieldId}-hint`} className="a11y-hint">
        <p>{info?.main ? fill(t.pagesHint, { service: info.main }) : t.pagesHintDown}</p>
        <p>{t.loginNote}</p>
      </div>
      {info?.qaPages.length > 0 && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setText(info.qaPages.join('\n'))}>
          <Icon name="compass" /> {plural(info.qaPages.length, t.useQa)}
        </button>
      )}
      <p role="status" className="a11y-status">{status}</p>
      {shown && <p className="a11y-error" role="alert">{shown.text}{shown.detail && <span className="muted"> · {shown.detail}</span>}</p>}
      {info?.unreadable && <p className="muted">{t.unreadable}</p>}
      {report && !busy && <Report report={report} t={t} shotUrl={shotUrl} />}
      <section className="a11y-block">
        <h3>{t.limitsTitle}</h3>
        <ul>{t.limits.map((l) => <li key={l}>{l}</li>)}</ul>
        <p>{t.limitsNote}</p>
        <h3>{t.aiTitle}</h3>
        <p>{t.ai}</p>
        {info?.axe && <p className="muted">{fill(t.credit, { version: info.axe })}</p>}
      </section>
    </Dialog>
  );
}
