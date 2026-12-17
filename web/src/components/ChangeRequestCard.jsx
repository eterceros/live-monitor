import React from 'react';
import Icon from './Icon.jsx';
import { DangerBadge } from './RiskAlert.jsx';
import { isDanger } from '../awaiting.js';
import { askedPoints, autoPoints } from '../decide.js';
import StateButton from './ui/StateButton.jsx';
import { hasReplies, lateReplies, repliesClosed, replyCount, replyState } from '../replies.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill, plural } from '../i18n/index.js';

// The status words live in the catalog (card.cr.status); only the tone is here.
const TONE = {
  pending: 'warn',
  triaging: 'busy',
  fixing: 'busy',
  testing: 'busy',
  drafting: 'busy',
  fixed: 'ok',
  needs_attention: 'warn',
  resolved: 'done',
  superseded: 'done',
};

const BUSY = ['triaging', 'fixing', 'testing', 'drafting'];

/**
 * A change request as a card inside the task's card: the controls only. The
 * review text itself opens in the side panel, because no real review fits
 * legibly in a 304px card.
 */
export default function ChangeRequestCard({ task, cr, onOpen, onToggleActive, onDraft, onReview, onStart, onIgnore, finished = false }) {
  const t = useStrings();
  const active = task.activeChangeRequest === cr.reviewId;
  const info = { label: t.card.cr.status[cr.status] ?? cr.status, tone: TONE[cr.status] ?? 'idle' };
  const busy = BUSY.includes(cr.status);
  const drafts = (cr.draftReplies ?? []).length;
  const answerable = ['fixed', 'needs_attention'].includes(cr.status);
  const late = lateReplies(cr).length;
  const failed = (cr.draftReplies ?? []).filter((d) => replyState(d) === 'failed').length;

  const danger = isDanger(task, cr);
  const doubtful = cr.risk?.level === 'suspect' && cr.status === 'pending' && !active;

  const toggleTitle = busy ? t.card.cr.toggleBusy : (active ? t.card.cr.toggleActive : t.card.cr.toggleInactive);

  if (danger) {
    return (
      <div className="tcc-cr tcc-cr-danger">
        <button type="button" className="tcc-cr-open" onClick={() => onOpen(cr.reviewId)} title={t.card.cr.openTitle}>
          <span className="tcc-cr-author"><Icon name="note" /> <span className="risk-who">@{cr.author}</span> <DangerBadge /></span>
          <span className="tcc-cr-status">{t.card.risk.held}</span>
        </button>
        <div className="tcc-cr-actions">
          <span className="tcc-cr-active"><Icon name="circle-minus" /> {t.card.risk.noStart}</span>
          <button type="button" className="btn btn-ghost btn-sm" title={t.card.cr.ignoreTitle}
            onClick={() => onIgnore(cr.reviewId)}>
            {t.card.cr.ignore}
          </button>
          <button type="button" className="btn btn-danger btn-sm" onClick={() => onOpen(cr.reviewId)}>
            <Icon name="octagon-alert" /> {t.card.risk.review}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`tcc-cr tcc-cr-${info.tone} ${active ? 'is-active' : 'is-idle'}`}>
      <button type="button" className="tcc-cr-open" onClick={() => onOpen(cr.reviewId)}
        title={t.card.cr.openTitle}>
        <span className="tcc-cr-author"><Icon name="note" /> @{cr.author}</span>
        <span className={`tcc-cr-status tcc-cr-status-${info.tone}`}>
          {busy && <span className="spinner" />}{info.label}
        </span>
        {cr.answeredAt && cr.status === 'pending' && !active && (
          <span className="tcc-cr-status tcc-cr-status-done">{t.card.cr.answered}</span>
        )}
        {cr.status === 'pending' && !active && cr.quiet && (
          <span className="tcc-cr-status tcc-cr-status-done">{t.card.cr.thanks}</span>
        )}
        {cr.status === 'pending' && !active && !cr.answeredAt && !cr.quiet && cr.verdict?.open > 0 && (
          <span className="tcc-cr-status tcc-cr-status-warn">{plural(cr.verdict.open, t.card.cr.open)}</span>
        )}
        {cr.source === 'comments' && !cr.quiet && !cr.answeredAt && !cr.verdict?.open && cr.status === 'pending' && !active && (
          <span className="tcc-cr-status tcc-cr-status-warn" title={t.card.cr.askTitle}>{t.card.cr.ask}</span>
        )}
        {doubtful && (
          <span className="tcc-cr-status tcc-cr-status-warn">{t.card.risk.doubtful}</span>
        )}
        {cr.outsider && !active && (
          <span className="tcc-cr-status tcc-cr-status-warn" title={t.card.cr.outsiderTitle}>{t.card.cr.outsider}</span>
        )}
        {autoPoints(cr).length > 0 && (
          <span className="tcc-cr-status tcc-cr-status-done">
            {plural(autoPoints(cr).length, cr.auto.status === 'running' ? t.card.cr.autoApplying : t.card.cr.autoApplied)}
            {!cr.decidedAt && askedPoints(cr).length > 0 && <> · {plural(askedPoints(cr).length, t.card.cr.autoWaiting)}</>}
          </span>
        )}
        <span className="tcc-cr-count">
          {cr.source !== 'comments' && plural((cr.comments ?? []).length, t.card.cr.comments)}
          {drafts > 0 && <> · {plural(drafts, t.card.cr.drafted)}</>}
          {late > 0 && <> · {plural(late, t.card.cr.unanswered)}</>}
          {failed > 0 && <> · <span className="reply-error">{plural(failed, t.card.cr.failed)}</span></>}
        </span>
      </button>

      <div className="tcc-cr-actions">
        {/* A button, not a switch: the state is written out and the button says
            what a click does. Busy locks it, as the old switch was. */}
        {/* A finished task only offers its unanswered replies: nothing to activate. */}
        {!finished && (
          <>
            <span className="tcc-cr-active" title={toggleTitle}>
              <Icon name={active ? 'check-circle' : 'circle-minus'} /> {active ? t.card.cr.active : t.card.cr.inactive}
            </span>
            <StateButton on={active} name={fill(t.card.cr.stateName, { author: cr.author })} disabled={busy} title={toggleTitle}
              onToggle={() => onToggleActive(cr.reviewId, !active)} />
          </>
        )}

        {/* Two steps on purpose: the agent writes the answers, you read them in
            the side panel, and only then do they reach the reviewer. */}
        {/* A manual task starts nothing by itself, so its change request needs
            a hand. Without this the card would sit pending for ever. */}
        {(cr.source === 'comments' || cr.outsider || doubtful) && ['pending', 'needs_attention', 'fixed'].includes(cr.status) && (
          <button type="button" className="btn btn-ghost btn-sm" title={t.card.cr.ignoreTitle}
            onClick={() => onIgnore(cr.reviewId)}>
            {t.card.cr.ignore}
          </button>
        )}
        {/* «Fix» starts the active request, so only that card may offer it. */}
        {cr.status === 'pending' ? active && (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onStart()}
            title={t.card.cr.startTitle}>
            <Icon name="play" /> {t.card.cr.fix}
          </button>
        ) : !hasReplies(cr) ? !['resolved', 'superseded'].includes(cr.status) && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!answerable || busy}
            title={answerable
              ? plural((cr.comments ?? []).length, t.card.cr.draftTitle)
              : t.card.cr.notPushed}
            onClick={() => onDraft(cr.reviewId)}
          >{cr.status === 'drafting' ? t.card.cr.drafting : <><Icon name="pencil" /> {t.card.cr.draft}</>}</button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            title={repliesClosed(cr) ? undefined : t.card.cr.readTitle}
            onClick={() => onReview(cr.reviewId)}
          ><Icon name="check-circle" /> {fill(repliesClosed(cr) ? t.card.cr.view : t.card.cr.review, { n: late || replyCount(cr) })}</button>
        )}
      </div>
    </div>
  );
}
