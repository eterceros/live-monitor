import React from 'react';
import Icon from './Icon.jsx';
import Markdown from './Markdown.jsx';
import RiskAlert, { DoubtNote } from './RiskAlert.jsx';
import FollowupDrafts from './FollowupDrafts.jsx';
import { autoPoints } from '../decide.js';
import { isCutShort, isDanger } from '../awaiting.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill, splitAround } from '../i18n/index.js';
import { formatDateTime } from '../i18n/format.js';

/**
 * The review itself, read in the side panel next to the chat — which is where
 * it gets worked on. The card in the board only holds the controls.
 *
 * It is also where the drafted answers are read before they are published: the
 * agent writes them, but nothing reaches the reviewer until you have seen the
 * words that will carry your name.
 */
export default function ChangeRequestPanel({ task, reviewId, onClose, onDecide, onAcceptRisk, onFollowup, onStart, onIgnore, onWaiting, onDraft, onDiscard, onPublish, onDraftAnswer, onPublishAnswer, pending = false }) {
  const t = useStrings();
  const cr = (task.changeRequests ?? []).find((c) => c.reviewId === reviewId);
  if (!cr) return null;

  const fecha = cr.submittedAt ? formatDateTime(cr.submittedAt) : '';
  const drafts = cr.draftReplies ?? [];
  const drafting = cr.status === 'drafting';
  const canAnswer = cr.source === 'comments' && cr.status === 'pending' && (!cr.risk || cr.risk.level === 'safe')
    && !cr.decidedAt && (cr.verdict?.points ?? []).some((p) => p.open && p.kind === 'question');
  const danger = isDanger(task, cr);
  const doubtful = cr.risk?.level === 'suspect' && cr.status === 'pending';

  return (
    <section className="subpanel">
      <header>
        <h3 title={fill(t.card.crPanel.title, { author: cr.author })}><Icon name="note"/> {fill(t.card.crPanel.title, { author: cr.author })}</h3>
        <div className="sp-actions">
          <a className="btn btn-sm" href={cr.url} target="_blank" rel="noreferrer"><Icon name="external"/> {t.card.crPanel.viewOnGithub}</a>
          <button type="button" className="btn btn-close" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="x"/></button>
        </div>
      </header>
      <p className="panel-sub">
        {/* `task.prNumber` is only the current cycle's PR (contract: null once
            it's merged/closed), so a change request left open across a cycle
            change would otherwise print the literal «PR #null». */}
        #{task.issue} · {task.prNumber ? `PR #${task.prNumber}` : t.card.crPanel.noPr} · {fecha}
        {cr.commitId && <> · {splitAround(t.card.crPanel.onCommit, { commit: cr.commitId.slice(0, 8) }).map((part) => (part.hole
          ? <code key={part.key}>{part.text}</code> : <React.Fragment key={part.key}>{part.text}</React.Fragment>))}</>}
      </p>

      <div className="subpanel-body">
        {danger && <RiskAlert key={cr.reviewId} task={task} cr={cr} onIgnore={onIgnore} onClose={onClose} onAccept={(id) => onAcceptRisk(id)} />}
        {doubtful && <DoubtNote cr={cr} />}
        {cr.answeredAt && <p className="muted">{t.card.crPanel.answered}</p>}
        {cr.quiet && <p className="muted">{t.card.crPanel.quiet}</p>}
        {isCutShort(cr) && <p className="muted">{t.card.crPanel.cut}</p>}
        {cr.unread && <p className="muted">{t.card.crPanel.unread}</p>}
        {cr.verdict && (
          <>
            <p className="muted">{t.card.crPanel.readBy}</p>
            <ul className="cr-points">
              {cr.verdict.points.map((p, i) => (
                // eslint-disable-next-line react/no-array-index-key
                <li key={i} className={p.open ? 'is-open' : undefined}><b>{t.card.crPanel.kind[p.kind === 'other' ? 'misc' : p.kind]}</b> {p.summary}{!p.open && p.kind !== 'ack' && <> · {t.card.cr.answered}</>}</li>
              ))}
            </ul>
          </>
        )}
        {autoPoints(cr).length > 0 && (
          <>
            <p className="muted">{cr.auto.status === 'running' ? t.card.crPanel.autoApplying : t.card.crPanel.autoApplied}</p>
            <ul className="cr-points">{autoPoints(cr).map((p) => <li key={p.id}>{p.summary}</li>)}</ul>
          </>
        )}
        {cr.decidedAt && !cr.auto && <p className="muted">{t.card.crPanel.decided}</p>}
        <FollowupDrafts key={`fu-${cr.reviewId}`} cr={cr} onFollowup={onFollowup} />
        {!danger && !cr.decidedAt && cr.status === 'pending' && cr.auto?.status !== 'running' && (
          <div className="cr-draft-actions">
            {task.activeChangeRequest === cr.reviewId ? (
              <button type="button" className="btn btn-primary btn-md" onClick={onStart}><Icon name="play"/> {t.card.cr.fix}</button>
            ) : !cr.quiet && (
              // A request that asks for nothing has nothing to decide: "Keep waiting" below brings it back.
              <button type="button" className="btn btn-primary btn-md" onClick={() => onDecide(cr.reviewId)}>{t.card.crPanel.decide}</button>
            )}
            {cr.source === 'comments' && (
              <button type="button" className="btn btn-md" onClick={() => onWaiting(cr.reviewId, Boolean(cr.answeredAt || cr.quiet))}>
                {cr.answeredAt || cr.quiet ? t.card.crPanel.keepWaiting : t.card.crPanel.markAnswered}
              </button>
            )}
            <button type="button" className="btn btn-md" title={t.card.cr.ignoreTitle} onClick={() => onIgnore(cr.reviewId)}>{t.card.cr.ignore}</button>
          </div>
        )}
        {canAnswer && (
          <div className="cr-drafts">
            {cr.answerDraft && (
              <div className="cr-draft">
                <span className="cr-comment-where">{t.card.crPanel.answerDraft}</span>
                <Markdown text={cr.answerDraft} />
              </div>
            )}
            <div className="cr-draft-actions">
              {cr.answerDraft && (
                <button type="button" className="btn btn-primary btn-md" disabled={cr.answerDrafting} onClick={() => onPublishAnswer(cr.reviewId)}>
                  <Icon name="check-circle"/> {t.card.crPanel.answerPublish}
                </button>
              )}
              <button type="button" className="btn btn-md" disabled={cr.answerDrafting} onClick={() => onDraftAnswer(cr.reviewId)}>
                {cr.answerDrafting ? <><span className="spinner" /> {t.card.cr.drafting}</>
                  : <><Icon name="pencil"/> {cr.answerDraft ? t.card.crPanel.redraft : t.card.crPanel.answerWrite}</>}
              </button>
              {cr.answerDraft && (
                <button type="button" className="btn btn-danger btn-sm" onClick={() => onDiscard(cr.reviewId)}>{t.card.crPanel.discard}</button>
              )}
            </div>
          </div>
        )}
        {(drafts.length > 0 || cr.draftSummary || drafting) && (
          <div className="cr-drafts">
            <h4>
              <Icon name="pencil"/> {t.card.crPanel.drafted}
              {drafting && <span className="spinner" />}
            </h4>
            <p className="muted">{t.card.crPanel.draftsNote}</p>
            {cr.status === 'needs_attention' && <p className="muted">{t.card.cr.notPushed}</p>}

            {drafts.map((d) => (
              <div className="cr-draft" key={d.threadId}>
                <span className="cr-comment-where">{d.path}{d.line ? `:${d.line}` : ''}</span>
                <Markdown text={d.body} />
              </div>
            ))}

            {cr.draftSummary && (
              <div className="cr-draft">
                <span className="cr-comment-where">
                  {drafts.length ? t.card.crPanel.summaryUnpublished : t.card.crPanel.prComment}
                </span>
                <Markdown text={cr.draftSummary} />
              </div>
            )}

            {(drafts.length > 0 || cr.draftSummary) && cr.status !== 'resolved' && (
              <div className="cr-draft-actions">
                <button type="button" className="btn btn-primary btn-md" disabled={cr.status !== 'fixed' || pending} onClick={() => onPublish(cr.reviewId)}>
                  <Icon name="check-circle"/> {fill(t.card.crPanel.publish, { author: cr.author })}
                </button>
                <button type="button" className="btn btn-md" onClick={() => onDraft(cr.reviewId)} disabled={drafting}><Icon name="refresh"/> {t.card.crPanel.redraft}</button>
                <button type="button" className="btn btn-danger btn-sm" onClick={() => onDiscard(cr.reviewId)} disabled={drafting}>
                  {t.card.crPanel.discard}
                </button>
              </div>
            )}
          </div>
        )}

        {cr.body ? <Markdown text={cr.body} /> : <p className="muted">{t.card.crPanel.noBody}</p>}

        {cr.source !== 'comments' && <h4 className="cr-comments-title">{fill(t.card.crPanel.inline, { n: (cr.comments ?? []).length })}</h4>}
        {cr.source !== 'comments' && (cr.comments ?? []).length === 0 && (
          <p className="muted">{t.card.crPanel.noInline}</p>
        )}
        {(cr.comments ?? []).map((c) => (
          <div className="cr-comment" key={c.id}>
            <a className="cr-comment-where" href={c.url} target="_blank" rel="noreferrer">
              {c.path}{c.line ? `:${c.line}` : ''}
            </a>
            <Markdown text={c.body} />
          </div>
        ))}
      </div>
    </section>
  );
}
