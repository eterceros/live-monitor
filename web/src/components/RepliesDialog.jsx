import React, { useEffect, useId, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Icon from './Icon.jsx';
import Markdown from './Markdown.jsx';
import MicButton from './MicButton.jsx';
import GithubText from './GithubText.jsx';
import ViewSwitch, { useViewMode } from './ViewSwitch.jsx';
import { api } from '../api.js';
import { useDialog } from '../useDialog.jsx';
import { useDictation, dictationSupport, useStopDictationOnEscape, typingKey } from '../useDictation.js';
import { useAutoGrow } from '../useAutoGrow.js';
import { clear, read, write } from '../storage.js';
import {
  canRequestReview, commentOf, countReplies, publishBlock, repliesClosed, replyState, unansweredOf, wordDiff,
} from '../replies.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill, locale, plural } from '../i18n/index.js';

const EXPLAIN_KEY = 'hfsmon-replies-explain';
const where = (x) => `${x.path ?? ''}${x.line ? `:${x.line}` : ''}`;

/** A text box that grows with what is typed; Ctrl/Cmd+Enter runs `onSubmit`. */
function Box({ value, onChange, onSubmit, onKeyDown, ...rest }) {
  const ref = useAutoGrow({ value });
  return (
    <textarea {...rest} ref={ref} className="option-input" value={value} onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onSubmit(); } // i18n-ok: a key name
      }} />
  );
}

function ThreadLink({ item, comment }) {
  const t = useStrings().dialogs.replies;
  const url = comment?.url ?? item.url;
  return url
    ? <a className="cr-comment-where" href={url} target="_blank" rel="noreferrer" title={t.openThread}>{where(item)} <Icon name="external" /></a>
    : <span className="cr-comment-where">{where(item)}</span>;
}

/**
 * The drafted answers to a review, to be read one at a time (or in one
 * document) before they are published: the reviewer's comment beside the reply
 * exactly as it will appear, each one approved, edited, asked for again or
 * skipped, and a summary with the only button that publishes. Closing it
 * publishes nothing.
 */
export default function RepliesDialog({ task, reviewId, pending = false, onClose, onPublish, onRedraft, onDiscard }) {
  const strings = useStrings();
  const t = strings.dialogs.replies;
  const { ask } = useDialog();
  const titleId = useId();
  const cr = (task.changeRequests ?? []).find((c) => c.reviewId === reviewId);
  const [mode, setMode] = useViewMode();
  const [explain, setExplain] = useState(() => read(EXPLAIN_KEY, true) !== false);
  // What a successful POST changed, shown until the task's broadcast says it.
  const [local, setLocal] = useState({});
  const [edits, setEdits] = useState({});       // threadId -> the text being edited
  const [feedback, setFeedback] = useState({}); // threadId -> the box for another version (absent: closed)
  const [changes, setChanges] = useState({});   // threadId -> show the difference
  const [busy, setBusy] = useState({});
  const [errors, setErrors] = useState({});
  // Unticked is remembered for this change request, so reopening does not ask again by surprise.
  const reviewKey = `hfsmon-replies-noreview:${task.project}#${task.issue}:${reviewId}`;
  const [requestReview, setRequestReview] = useState(() => read(reviewKey, true) !== false);
  const chooseReview = (on) => { setRequestReview(on); if (on) clear(reviewKey); else write(reviewKey, false); };
  // A late publish asks for no review unless ticked there and then.
  const [lateReview, setLateReview] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const signatures = {};
  const drafts = (cr?.draftReplies ?? []).map((d) => {
    signatures[d.threadId] = JSON.stringify(d);
    const mine = local[d.threadId];
    return mine && mine.signature === signatures[d.threadId] ? { ...d, ...mine.patch } : d;
  });
  const counts = countReplies(drafts);

  const [step, setStep] = useState(() => {
    if (cr && repliesClosed(cr)) return 0;
    const first = drafts.findIndex((d) => (cr?.status === 'resolved' ? d.status !== 'posted' : replyState(d) === 'undecided'));
    return first >= 0 ? first : drafts.length;
  });
  const at = Math.min(step, drafts.length);
  const onSummary = at === drafts.length;

  const micFor = useRef(null);
  const dictation = useDictation({ onText: (text) => setFeedback((f) => ({ ...f, [micFor.current]: text })) });
  const micSupport = dictationSupport();
  useStopDictationOnEscape(dictation);

  // A new step is announced by moving the focus to its heading.
  const heading = useRef(null);
  const moved = useRef(false);
  useEffect(() => {
    dictation.abort();
    if (moved.current) heading.current?.focus();
    moved.current = false;
  }, [at, mode]);
  const go = (i) => { moved.current = true; setStep(i); };
  // A refused publish is brought into view: in «All» the summary may be off screen.
  const failure = useRef(null);
  useEffect(() => { failure.current?.scrollIntoView({ block: 'nearest' }); }, [errors.publish]);

  if (!cr) return null;

  const unanswered = unansweredOf(cr);
  const reviewable = canRequestReview(cr);
  const dirty = drafts.filter((d) => edits[d.threadId] !== undefined && edits[d.threadId] !== d.body);
  const summaryOnly = !drafts.length && Boolean(cr.draftSummary);
  const block = publishBlock(cr, drafts, { unsaved: dirty.length });
  const locked = publishing || pending;
  const done = block === 'done';
  // Resolved with replies still unposted: they can be answered, the rest is over.
  const late = cr.status === 'resolved' && !done;
  const wantsReview = late ? lateReview : requestReview;
  const stateLabel = (d) => t.state[replyState(d)];

  const without = (setter, key) => setter((prev) => { const { [key]: _gone, ...rest } = prev; return rest; });

  const run = async (threadId, fn) => {
    setBusy((b) => ({ ...b, [threadId]: true }));
    without(setErrors, threadId);
    try { await fn(); return true; } catch (e) {
      // With reasons listed, the headline is ours, in the board's language: the server's repeats them in English.
      const problems = e.data?.problems ?? [];
      setErrors((all) => ({ ...all, [threadId]: { message: problems.length ? t.rejected : e.message, problems } }));
      return false;
    } finally { without(setBusy, threadId); }
  };

  const save = (d, patch) => {
    const signature = signatures[d.threadId];
    const { expected: _sent, ...changed } = patch;
    return run(d.threadId, async () => {
      try {
        await api.saveCrReply(task.project, task.issue, reviewId, d.threadId, patch);
      } catch (e) {
        if (e.data?.code !== 'reply_changed') throw e;
        // The new text arrives with the broadcast; what was shown here is not it.
        without(setLocal, d.threadId);
        throw new Error(t.changed);
      }
      setLocal((all) => {
        const prev = all[d.threadId]?.signature === signature ? all[d.threadId].patch : {};
        // As the server does it: a new text is approved with it, and a failed reply starts over.
        const edited = changed.body !== undefined ? { edited: true, decision: 'publish', rewriting: false, rewriteError: null } : {};
        const retried = d.status === 'failed' ? { status: 'draft', error: null } : {};
        return { ...all, [d.threadId]: { signature, patch: { ...prev, ...edited, ...retried, ...changed } } };
      });
    });
  };
  const saveEdit = async (d) => {
    const body = edits[d.threadId];
    if (body === undefined || !body.trim()) return;
    if (body === d.body || await save(d, { body })) without(setEdits, d.threadId);
  };
  const decide = async (d, decision, index) => {
    const body = edits[d.threadId];
    const changed = decision === 'publish' && body !== undefined && body !== d.body;
    if (changed && !body.trim()) return;
    // Approving names the text on screen, so the server can refuse if it is no longer that one.
    if (!await save(d, { decision, ...(changed && { body }), ...(decision === 'publish' && { expected: d.body }) })) return;
    without(setEdits, d.threadId);
    without(setFeedback, d.threadId);
    if (mode === 'one') go(index + 1);
  };
  const rewrite = (d) => {
    const text = feedback[d.threadId]?.trim();
    if (!text) return;
    dictation.abort();
    run(d.threadId, async () => {
      await api.rewriteCrReply(task.project, task.issue, reviewId, d.threadId, { feedback: text, language: locale() });
      without(setFeedback, d.threadId);
    });
  };
  const refreshExplanation = (d) => run(d.threadId, () => api.explainCrReply(task.project, task.issue, reviewId, d.threadId, { language: locale() }));

  const publish = async () => {
    setPublishing(true);
    without(setErrors, 'publish');
    try { await onPublish(reviewable && wantsReview); } catch (e) {
      setErrors((all) => ({ ...all, publish: { message: e.message, problems: [] } }));
    } finally { setPublishing(false); }
  };
  const redraft = async () => {
    if (drafts.some((d) => d.decision || d.edited) || dirty.length) {
      const yes = await ask({
        title: t.redraftTitle, icon: 'refresh', text: t.redraftText,
        options: [{ value: true, label: t.redraftAll, tone: 'warn' }],
      });
      if (!yes) return;
    }
    setEdits({}); setFeedback({}); setLocal({}); setErrors({}); setStep(0);
    onRedraft();
  };
  const discard = async () => {
    const yes = await ask({
      title: t.discardTitle, icon: 'trash', text: t.discardText,
      options: [{ value: true, label: t.discardAll, tone: 'danger' }],
    });
    if (yes) { await onDiscard(); onClose(); }
  };
  const close = async () => {
    dictation.abort();
    if (dirty.length) {
      const yes = await ask({
        title: t.unsavedTitle, icon: 'alert-triangle', text: t.unsavedText,
        options: [{ value: true, label: t.unsavedConfirm, tone: 'danger' }],
        cancel: t.keepEditing,
      });
      if (!yes) return;
    }
    onClose();
  };

  const showError = (key) => errors[key] && (
    <div className="dlg-c-error" role="alert">
      <Icon name="alert-triangle" />
      <div>
        {errors[key].message}
        {errors[key].problems.length > 0 && <ul>{errors[key].problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      </div>
    </div>
  );

  const actions = (d, index) => {
    const state = replyState(d);
    const off = locked || busy[d.threadId] || d.rewriting || state === 'posted';
    return (
      <>
        <button type="button" className={`btn btn-md ${state === 'skip' ? 'is-on' : ''}`} aria-pressed={state === 'skip'}
          disabled={off} title={t.skipTitle} onClick={() => decide(d, 'skip', index)}>{t.skip}</button>
        <button type="button" className="btn btn-primary btn-md" aria-pressed={state === 'publish'}
          disabled={off} title={t.publishThisTitle} onClick={() => decide(d, 'publish', index)}>
          <Icon name="check" /> {state === 'publish' ? t.approved : t.publishThis}
        </button>
      </>
    );
  };

  const card = (d, index) => {
    const id = d.threadId;
    const state = replyState(d);
    const comment = commentOf(cr, id);
    const editing = edits[id] !== undefined;
    const asking = feedback[id] !== undefined;
    const off = locked || busy[id] || d.rewriting || state === 'posted';
    const stale = d.explanationStale || (cr.explanationLang && cr.explanationLang !== locale());
    const open = state !== 'posted' && !done;
    // A posted or closed one always shows the final text.
    const comparing = open && changes[id] && d.previous;
    return (
      <article className={`reply-card is-${state}`} key={id} aria-labelledby={`${titleId}-${index}`}>
        <header className="reply-head">
          <h3 id={`${titleId}-${index}`} tabIndex={-1} ref={index === at ? heading : undefined}>
            {fill(t.position, { n: index + 1, total: drafts.length })}
          </h3>
          <ThreadLink item={d} comment={comment} />
          <span className={`reply-state is-${state}`}>{stateLabel(d)}</span>
          {d.edited && <span className="muted">{t.edited}</span>}
        </header>
        <div className="reply-cols">
          <section className="reply-comment">
            <h4>{fill(t.reviewerSaid, { author: cr.author })}</h4>
            {comment?.body ? <Markdown text={comment.body} /> : <p className="muted">{t.noComment}</p>}
          </section>
          <section className="reply-answer">
            <h4>{t.yourReply}</h4>
            {editing && open ? (
              <>
                <Box value={edits[id]} onChange={(v) => setEdits((e) => ({ ...e, [id]: v }))} onSubmit={() => saveEdit(d)}
                  aria-label={fill(t.editLabel, { where: where(d) })} lang="en" rows={4} autoFocus />
                <div className="reply-tools">
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy[id] || !edits[id].trim()} onClick={() => saveEdit(d)}>{t.save}</button>
                  <button type="button" className="btn btn-sm" onClick={() => without(setEdits, id)}>{strings.common.cancel}</button>
                </div>
              </>
            ) : comparing ? (
              <div className="reply-diff" lang="en">
                {wordDiff(d.previous, d.body).map((part, i) => (part.type === 'same'
                  // eslint-disable-next-line react/no-array-index-key
                  ? <span key={i}>{part.text}</span> : React.createElement(part.type, { key: i }, part.text)))}
              </div>
            ) : <GithubText text={d.body} />}
            {d.rewriting && <p className="muted" role="status"><span className="spinner" aria-hidden="true" /> {t.rewriting}</p>}
            {d.rewriteError && <p className="dlg-c-error" role="alert"><Icon name="alert-triangle" /> {d.rewriteError}</p>}
            {d.error && state === 'failed' && <p className="dlg-c-error" role="alert"><Icon name="alert-triangle" /> {fill(t.failedBecause, { error: d.error })}</p>}
            {showError(id)}
            {!editing && open && (
              <div className="reply-tools">
                {/* Allowed during a rewrite: saving your own text cancels it. */}
                <button type="button" className="btn btn-sm" disabled={locked || busy[id]} onClick={() => setEdits((e) => ({ ...e, [id]: d.body }))}>
                  <Icon name="pencil" /> {t.edit}
                </button>
                <button type="button" className="btn btn-sm" disabled={off} aria-expanded={asking}
                  onClick={() => {
                    if (!asking) { setFeedback((f) => ({ ...f, [id]: '' })); return; }
                    dictation.abort();
                    without(setFeedback, id);
                  }}>
                  <Icon name="refresh" /> {t.another}
                </button>
                {d.previous && (
                  <button type="button" className="btn btn-sm" aria-pressed={Boolean(changes[id])} onClick={() => setChanges((c) => ({ ...c, [id]: !c[id] }))}>
                    {changes[id] ? t.hideChanges : t.showChanges}
                  </button>
                )}
              </div>
            )}
            {asking && open && !d.rewriting && (
              <div className="reply-feedback">
                <div className="option-other-row">
                  <Box value={feedback[id]} rows={2} autoFocus aria-label={t.feedbackLabel}
                    placeholder={dictation.listening && micFor.current === id ? strings.chat.listening : t.feedbackPlaceholder}
                    onChange={(v) => setFeedback((f) => ({ ...f, [id]: v }))} onSubmit={() => rewrite(d)}
                    onKeyDown={(e) => { if (dictation.listening && typingKey(e)) dictation.abort(); }} />
                  <MicButton className="mic-inline" listening={dictation.listening && micFor.current === id} hearing={dictation.hearing} support={micSupport}
                    onToggle={() => {
                      if (micFor.current !== id) dictation.abort();
                      micFor.current = id;
                      dictation.toggle(feedback[id]);
                    }} />
                </div>
                {!micSupport.ok && <p className="muted">{micSupport.reason}</p>}
                {dictation.error && micFor.current === id && <p className="dictation-error" role="alert">{dictation.error}</p>}
                {dictation.notice && micFor.current === id && <p className="dictation-error dictation-notice" role="status">{dictation.notice}</p>}
                <div className="reply-tools">
                  <button type="button" className="btn btn-primary btn-sm" disabled={off || !feedback[id].trim()} onClick={() => rewrite(d)}>{t.send}</button>
                </div>
              </div>
            )}
            {explain && d.explanation && (
              <aside className="reply-explain">
                <h4>{t.explanation} <span className="reply-private">{t.notPublished}</span></h4>
                <p lang={cr.explanationLang ?? undefined}>{d.explanation}</p>
                {stale && (open || cr.status !== 'resolved') && (
                  <p className="reply-stale">
                    {t.stale}
                    <button type="button" className="btn btn-sm" disabled={busy[id]} onClick={() => refreshExplanation(d)}>
                      <Icon name="refresh" /> {t.refresh}
                    </button>
                  </p>
                )}
              </aside>
            )}
          </section>
        </div>
        {mode === 'all' && open && <div className="reply-decide">{actions(d, index)}</div>}
      </article>
    );
  };

  const summary = (
    <section className="reply-summary" aria-labelledby={`${titleId}-summary`}>
      <h3 id={`${titleId}-summary`} tabIndex={-1} ref={onSummary && mode === 'one' ? heading : undefined}>{t.summary}</h3>
      {summaryOnly ? (
        <>
          <p>{t.prComment}</p>
          <GithubText text={cr.draftSummary} />
        </>
      ) : done ? (
        <ul className="reply-counts">
          <li>{plural(counts.posted, t.counts.posted)}</li>
        </ul>
      ) : (
        <ul className="reply-counts">
          <li>{plural(counts.publish, t.counts.publish)}</li>
          <li>{plural(counts.skip, t.counts.skip)}</li>
          <li>{plural(counts.undecided, t.counts.undecided)}</li>
          {counts.posted > 0 && <li>{plural(counts.posted, t.counts.posted)}</li>}
        </ul>
      )}
      {drafts.some((d) => replyState(d) === 'failed') && (
        <>
          <h4>{t.failedTitle}</h4>
          <ul className="reply-list">
            {drafts.filter((d) => replyState(d) === 'failed').map((d) => (
              <li key={d.threadId}><ThreadLink item={d} comment={commentOf(cr, d.threadId)} /> <span className="reply-error">{d.error}</span></li>
            ))}
          </ul>
        </>
      )}
      {unanswered.length > 0 && (
        <>
          <h4>{t.unanswered}</h4>
          <ul className="reply-list">
            {unanswered.map((u) => (
              <li key={u.threadId}><ThreadLink item={u} comment={commentOf(cr, u.threadId)} /> {u.body}</li>
            ))}
          </ul>
        </>
      )}
      {reviewable && !done && (
        <label className="dlg-c-check">
          <input type="checkbox" checked={wantsReview} disabled={locked}
            onChange={(e) => (late ? setLateReview : chooseReview)(e.target.checked)} />
          {fill(t.requestReview, { author: cr.author })}
        </label>
      )}
      {done && <p role="status"><Icon name="check-circle" /> {t.done}</p>}
      {block && block !== 'done' && <p className="muted" id={`${titleId}-why`}>{t.blocked[block]}</p>}
      <div ref={failure}>{showError('publish')}</div>
    </section>
  );

  const publishLabel = summaryOnly ? t.publishComment
    : counts.publish > 0 ? plural(counts.publish, t.publishN)
      : late ? t.publishLate : reviewable && requestReview ? t.requestOnly : t.finish;
  const publishButton = done
    ? <button type="button" className="btn btn-primary btn-md" onClick={onClose}>{strings.common.close}</button>
    : (
      <button type="button" className="btn btn-primary btn-md reply-publish" disabled={Boolean(block) || locked}
        aria-describedby={block ? `${titleId}-why` : undefined} onClick={publish}>
        {locked ? <span className="spinner" aria-hidden="true" /> : <Icon name="check-circle" />} {publishLabel}
      </button>
    );

  const drafting = cr.status === 'drafting';
  const empty = !drafts.length && !cr.draftSummary;
  let footer = null;
  if (!drafting && !empty) {
    footer = mode === 'all' || summaryOnly ? <><span className="modal-spacer" />{publishButton}</> : (
      <>
        <button type="button" className="btn btn-ghost btn-md" disabled={at === 0} onClick={() => go(at - 1)}>{strings.chat.question.previous}</button>
        <span className="modal-spacer" />
        {onSummary ? publishButton : (
          <>
            {!done && replyState(drafts[at]) !== 'posted' && actions(drafts[at], at)}
            <button type="button" className="btn btn-ghost btn-md" onClick={() => go(at + 1)}>{strings.chat.question.next} <Icon name="chevron-right" /></button>
          </>
        )}
      </>
    );
  }

  return (
    <Dialog title={task.prNumber ? fill(t.title, { n: task.prNumber }) : t.titleNoPr} icon="note" onDismiss={locked ? null : close}
      wide className="qdialog replies-dialog" passive footer={footer}>
      <div className="reply-toolbar">
        {!summaryOnly && <ViewSwitch mode={mode} onChange={(m) => { moved.current = true; setMode(m); }} />}
        {drafts.some((d) => d.explanation) && (
          <label className="dlg-c-check">
            <input type="checkbox" checked={explain} onChange={(e) => { setExplain(e.target.checked); write(EXPLAIN_KEY, e.target.checked); }} />
            {t.showExplanation}
          </label>
        )}
        <span className="modal-spacer" />
        {!done && !late && (
          <>
            <button type="button" className="btn btn-sm" disabled={drafting || locked} onClick={redraft}><Icon name="refresh" /> {t.redraftAll}</button>
            <button type="button" className="btn btn-danger btn-sm" disabled={drafting || locked} onClick={discard}>{t.discardAll}</button>
          </>
        )}
      </div>
      {!drafting && mode === 'one' && drafts.length > 0 && (
        <nav className="reply-steps" aria-label={t.steps}>
          {drafts.map((d, i) => {
            const label = `${fill(t.step, { n: i + 1, where: where(d) })}: ${stateLabel(d)}`;
            return (
              <button type="button" key={d.threadId} className={`reply-dot is-${replyState(d)}`} aria-current={i === at ? 'step' : undefined}
                aria-label={label} title={label} onClick={() => go(i)}><span aria-hidden="true" /></button>
            );
          })}
          <button type="button" className="reply-dot is-summary" aria-current={onSummary ? 'step' : undefined}
            aria-label={t.summary} title={t.summary} onClick={() => go(drafts.length)}><Icon name="check-circle" /></button>
        </nav>
      )}
      {late && <p className="dlg-c-note">{t.lateNote}</p>}
      {cr.status === 'needs_attention' && <p className="dlg-c-note">{strings.card.cr.notPushed}</p>}
      {drafting ? <p className="dlg-c-note" role="status"><span className="spinner" aria-hidden="true" /> {strings.card.cr.drafting}</p>
        : empty ? <p className="dlg-c-note">{t.none}</p>
          : mode === 'all' && !summaryOnly ? <>{drafts.map(card)}{summary}</>
            : onSummary ? summary : card(drafts[at], at)}
    </Dialog>
  );
}
