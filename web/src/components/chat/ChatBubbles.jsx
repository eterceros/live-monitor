import React, { useContext, useState } from 'react';
import { api } from '../../api.js';
import Icon from '../Icon.jsx';
import Markdown from '../Markdown.jsx';
import { splitVoice } from '../../voice.js';
import { isCutShort } from '../../awaiting.js';
import { splitQuote } from '../../chatQuote.js';
import { VoiceReplayContext } from '../../voiceReplay.js';
import Stamp from '../Stamp.jsx';
import LiveDot from '../ui/LiveDot.jsx';
import { laneSummary } from '../PlanReview.jsx';
import { useDialog } from '../../useDialog.jsx';
import { useStrings } from '../../i18n/useStrings.js';
import { fill, plural } from '../../i18n/index.js';
import { useProjectMachines } from '../InstallDepsDialog.jsx';
import { blockedAction, blockedReason } from '../../projectMachines.js';
import { isPublishQuestion, publishTarget, PUBLISH_COPY } from '../../publishQuestion.js';

// Bubbles of the chat thread (redesign C): you in a `--surface-3` bubble, Claude
// as bare text on the column, and the board's own questions and plans as quiet
// cards that turn amber while they wait for you. Cyan is for what is live only.

/** The icon of how a message typed mid-turn reached the model; its words are `t.chat.bubbles.delivery`. */
const DELIVERY_ICON = { pending: 'hourglass', inline: 'forward', next: 'skip', discarded: 'ban' };

/** The states of a plan in the thread; a task plan adds `planning` and `failed`, since the board plans it before it is ever pending. */
const PLAN_STATES = ['pending', 'approved', 'revise', 'expired', 'stopped'];

const join = (v) => (Array.isArray(v) ? v.join(', ') : v);

/** The «who · time» line over a bubble. */
function Who({ name, ts, children = null }) {
  return <span className="cb-who">{name}<Stamp ts={ts} className="cb-time" />{children}</span>;
}

/** Your text, with the quote «Responder» put at its head shown as a quote. */
function UserText({ text }) {
  const { quote, rest } = splitQuote(text);
  if (!quote) return text;
  return (
    <>
      <span className="cb-quote"><span className="cb-quote-who">{quote.head}</span>{quote.text}</span>
      {rest}
    </>
  );
}

/** The board's card: neutral at rest, amber with a stripe while it waits for you. */
function BoardCard({ tone, className = '', children }) {
  return <div className={`cb-board cb-board--${tone} ${className}`.trim()}>{children}</div>;
}

/**
 * The board's plan for the task itself (`scope: 'task'`), one bubble per
 * version. It never goes through `chat.pending`: «Revisar» opens the task's
 * plan dialog, and only while that very version is the one waiting.
 */
export function TaskPlanBubble({ message: m, task, onReview }) {
  const t = useStrings();
  const n = m.tasks?.length ?? 0;
  const live = m.status === 'pending' && task.state === 'plan_ready' && Boolean(task.workPlan)
    && (task.workPlan.version == null || task.workPlan.version === m.version);
  // A pending bubble can outlive its wait (the task stopped, moved or failed
  // without a decision): it then says so, and offers nothing to click.
  const stale = m.status === 'pending' && !live;
  const statusText = stale ? t.chat.bubbles.stale : t.chat.bubbles.pStatus[m.status] ?? m.status;
  const tone = live ? 'wait' : m.status === 'failed' ? 'fail' : 'rest';
  return (
    <div className="cb-msg">
      <Who name={t.chat.bubbles.board} ts={m.ts} />
      <BoardCard tone={tone} className={`task-plan is-${m.status}`}>
        <div className="cb-head">
          <Icon name="clipboard" />
          <span className="cb-title"><b>Plan v{m.version}</b>{/* i18n-ok: «Plan» is the same word in es, en, fr and de */} · <span className="cb-status">{statusText}</span></span>
          {live && onReview && (
            <button type="button" className="btn btn-amber btn-sm cb-action" onClick={onReview}>{t.chat.bubbles.review}</button>
          )}
        </div>
        {m.status === 'planning' && (
          <div className="task-plan-planning">
            <LiveDot />
            <span className="task-plan-progress" title={m.progress ?? ''}>{m.progress || t.chat.bubbles.starting}</span>
          </div>
        )}
        {m.status === 'pending' && (
          <div className="cb-line">
            <span>{plural(n, t.chat.bubbles.tasks)}</span>
            {m.waves?.length > 0 && <>· <span className="task-plan-lanes" title={t.chat.bubbles.lanesTitle}>{laneSummary(m.waves)}</span></>}
          </div>
        )}
        {m.status === 'approved' && m.progress && <div className="cb-progress">{m.progress}</div>}
        {m.changes?.length > 0 && <PlanChanges changes={m.changes} />}
        {m.status === 'failed' && m.error && <div className="task-plan-error">{m.error}</div>}
      </BoardCard>
    </div>
  );
}

/**
 * The changes made to a running plan, one line each: which task, what changed,
 * why, and who approved it — the board approves the first ones by itself, and
 * this is where you see that it did.
 */
function PlanChanges({ changes }) {
  const t = useStrings();
  const b = t.chat.bubbles;
  const check = (c) => (c ? `\`${c}\`` : b.planNoCheck);
  return (
    <div className="task-plan-changes">
      <div className="task-plan-changes-head">{b.planChanges}</div>
      <ul>
        {changes.map((c, i) => {
          const parts = [];
          if ((c.before?.check ?? null) !== (c.after?.check ?? null)) {
            parts.push(fill(b.planCheck, { before: check(c.before?.check ?? null), after: check(c.after?.check ?? null) }));
          }
          if (c.added?.length) parts.push(fill(b.planAdded, { ids: c.added.join(', ') }));
          return (
            <li key={`${c.at ?? ''}-${i}`} className={`task-plan-change is-${c.approvedBy === 'board' ? 'board' : 'person'}`}>
              <b>{c.taskId}</b>{parts.length ? ` · ${parts.join(' · ')}` : ''}
              {c.reason && <span className="task-plan-change-why"> — {c.reason}</span>}
              <span className="task-plan-change-who"> ({c.approvedBy === 'board' ? b.byBoard : b.byPerson})</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** A question or a plan in the thread: its state, and its answers once given. */
export function PendingBubble({ message: m, pending, onOpen }) {
  const t = useStrings();
  const isQ = m.role === 'question';
  const live = Boolean(pending && pending.messageId === m.id);
  const n = isQ ? m.questions?.length ?? 0 : m.tasks?.length ?? 0;
  const waiting = m.status === 'pending';
  const publish = isQ && isPublishQuestion(m.questions);
  const target = publish ? publishTarget(m.questions) : null;

  let statusText;
  if (isQ) {
    statusText = t.chat.bubbles.qStatus[m.status] ?? m.status;
    if (publish) {
      // The publish question has its own wording: «no se publicó» is the fact that matters.
      if (m.status === 'expired') statusText = PUBLISH_COPY.unanswered;
      else if (m.status === 'answered') statusText = PUBLISH_COPY.answered;
    } else if (m.status === 'answered' && n === 1) {
      statusText = t.chat.bubbles.qAnswered;
    }
  } else {
    statusText = PLAN_STATES.includes(m.status) ? t.chat.bubbles.pStatus[m.status] : m.status;
  }

  return (
    <div className="cb-msg">
      <Who name={m.source === 'board' ? t.chat.bubbles.board : 'Claude'} ts={m.ts} />{/* i18n-ok: a product name */}
      <BoardCard tone={live ? 'wait' : 'rest'} className={`bubble-${m.role}`}>
        <div className="cb-head">
          <Icon name={isQ ? 'help-circle' : 'clipboard'} />
          <span className="cb-title">
            {isQ ? <b>{plural(n, t.chat.bubbles.questions)}</b> : <b>{plural(n, t.chat.bubbles.planTasks)}</b>}
            {' · '}<span className="cb-status">{statusText}</span>
          </span>
          {live && <button type="button" className="btn btn-amber btn-sm cb-action" onClick={onOpen}>{isQ ? t.chat.bubbles.answer : t.chat.bubbles.review}</button>}
        </div>
        {publish && (waiting || m.status === 'expired') && target && (
          <div className="cb-line">
            <Icon name="alert-triangle" className="cb-warn" />
            <span className="cb-ellipsis"><b>Artifact</b> · {target.action}{target.title ? ` «${target.title}»` : ''}</span>{/* i18n-ok: the tool's name */}
          </div>
        )}
        {isQ && m.status === 'answered' && m.answers && m.questions.map((q) => (
          <div className="cb-line cb-line--answer" key={q.question}>
            <Icon name="check" className="cb-ok" />
            <span><b>{q.header}</b> → {join(m.answers[q.question])}</span>
          </div>
        ))}
        {isQ && m.status === 'answered' && m.attachments?.length > 0 && (
          <div className="cb-attached">{m.attachments.map((a) => <span key={a}><Icon name="paperclip" /> {a}</span>)}</div>
        )}
        {isQ && waiting && !live && !publish && <div className="cb-line cb-line--quiet">{m.questions.map((q) => q.header).join(' · ')}</div>}
        {!isQ && m.progress && <div className="cb-progress">{m.progress}</div>}
        {!isQ && m.status === 'revise' && m.feedback && <div className="cb-line cb-line--quiet">«{m.feedback}»</div>}
      </BoardCard>
    </div>
  );
}

/** The board saying what it applied without asking, and what still waits. */
export function AutoAppliedBubble({ m, onDecide = null }) {
  const t = useStrings();
  const bt = t.chat.bubbles;
  const { author, pr, ok, why, detail, done = [], waiting = 0, reviewId, branch, prUrl, evidence } = m.board;
  const repoUrl = typeof prUrl === 'string' ? prUrl.replace(/\/pull\/\d+.*$/, '') : null;
  const moreFiles = (evidence?.filesTotal ?? 0) - (evidence?.files?.length ?? 0);
  return (
    <div className="cb-msg">
      <Who name={t.chat.asker.board} ts={m.ts} />
      <div className="cb-claude bubble-md">
        <p>{fill(ok ? bt.prAutoOk : bt.prAutoFailed, { author, n: pr })}</p>
        {why && <p>{fill(bt.prAutoWhy, { why })}</p>}
        {detail && <details><summary>{bt.prAutoOutput}</summary><pre>{detail}</pre></details>}
        {ok && <ul>{done.map((summary, i) => <li key={i}>{summary}</li>)}</ul>}
        {evidence?.commits?.length > 0 && (
          <>
            <p><b>{bt.prAutoCommits}</b></p>
            <ul>
              {evidence.commits.map((c) => (
                <li key={c.sha}>
                  <code>{c.sha.slice(0, 7)}</code> {c.subject}
                  {repoUrl && <> <a href={`${repoUrl}/commit/${c.sha}`} target="_blank" rel="noreferrer" aria-label={c.sha.slice(0, 7)}>↗</a></>}
                </li>
              ))}
            </ul>
          </>
        )}
        {evidence?.files?.length > 0 && (
          <>
            <p><b>{bt.prAutoFiles}</b></p>
            <ul>
              {evidence.files.map((f) => <li key={f.path}><code>{f.path}</code> +{f.added ?? '?'} −{f.removed ?? '?'}</li>)}
              {moreFiles > 0 && <li>{fill(bt.prAutoMoreFiles, { n: moreFiles })}</li>}
            </ul>
          </>
        )}
        {evidence?.command && <p>{fill(bt.prAutoVerified, { command: evidence.command })}</p>}
        <p>{ok ? fill(bt.prAutoGithubOk, { branch: branch ?? '' }) : bt.prAutoGithubNone}</p>
        {waiting > 0 && <p>{plural(waiting, bt.prAutoWaiting)}</p>}
        {waiting > 0 && onDecide && <button type="button" className="btn btn-primary btn-sm" onClick={() => onDecide(reviewId)}>{bt.prRequestDecide}</button>}
      </div>
    </div>
  );
}

/** The board saying that a PR got comments: worded here, in the reader's language. */
export function ReviewWaitingBubble({ m, task = null, onDecide = null }) {
  const t = useStrings();
  // Chat is history, so the message stays; whether it still asks for a decision is read from the request as it is now.
  const cr = (task?.changeRequests ?? []).find((c) => c.reviewId === m.board.reviewId);
  const asks = !cr || (cr.status === 'pending' && !cr.answeredAt && !cr.quiet && !cr.decidedAt && cr.reviewId !== task?.activeChangeRequest);
  const cut = isCutShort(cr);
  return (
    <div className="cb-msg">
      <Who name={t.chat.asker.board} ts={m.ts} />
      <div className="cb-claude bubble-md">
        <p>{fill(t.chat.bubbles.prRequest, { author: m.board.author, n: m.board.pr })}</p>
        {cr?.quiet && <p className="muted">{t.chat.bubbles.prRequestQuiet}</p>}
        {cut && <p className="muted">{t.chat.bubbles.prRequestCut}</p>}
        {asks && onDecide && <button type="button" className="btn btn-primary btn-sm" onClick={() => onDecide(m.board.reviewId)}>{t.chat.bubbles.prRequestDecide}</button>}
      </div>
    </div>
  );
}

/** One of your messages or Claude's, with its attachments and delivery note. */
export function MessageBubble({ m, onReply = null }) {
  const t = useStrings();
  const replay = useContext(VoiceReplayContext);
  const mine = m.role === 'user';
  // Claude's `<voz>` summaries (see voice.js) come out of the text and are shown apart.
  const voice = m.role === 'assistant' ? splitVoice(m.text) : null;
  const who = mine ? t.chat.bubbles.you : 'Claude'; // i18n-ok: a product name
  // What a reply quotes: what is on screen, without the spoken summaries, and without the quote you put at its head.
  const quoted = voice ? voice.text : splitQuote(m.text).rest;
  return (
    <div className={`cb-msg${mine ? ' cb-msg--user' : ''}`}>
      <Who name={who} ts={m.ts}>
        {onReply && quoted?.trim() && (
          <button type="button" className="btn btn-xs cb-reply" title={t.chat.bubbles.replyTitle}
            onClick={() => onReply({ id: m.id, who, ts: m.ts, text: quoted })}><Icon name="reply" /> {t.chat.bubbles.reply}</button>
        )}
      </Who>
      {/* Claude writes Markdown, and printed raw it read as stray
          asterisks and backticks. You do not: a `*` you typed stays
          a `*`. So only its messages are rendered. A `boardOnly` one
          is yours too, sent to the board's planner, not to Claude. */}
      <div
        className={`${mine ? 'cb-user' : 'cb-claude bubble-md'}${m.boardOnly ? ' cb-board-only' : ''}`}
        title={m.boardOnly ? t.chat.bubbles.boardOnlyTitle : undefined}
      >
        {voice?.spoken.map((s, i) => {
          // The button reads this block again; while it is the one being read, it stops it.
          const id = `${m.id}:${i}`;
          const reading = replay?.speaking && replay.replayId === id;
          return (
            <div key={i} className="cb-voice" role="note">
              <span className="cb-voice-tag"><Icon name="volume" /> {t.chat.bubbles.spoken}</span> {s}
              {replay?.supported && (
                <button type="button" className={`btn btn-icon btn-sm cb-voice-play${reading ? ' on' : ''}`}
                  aria-pressed={reading} aria-label={reading ? t.chat.bubbles.replayStop : t.chat.bubbles.replay}
                  title={reading ? t.chat.bubbles.replayStop : t.chat.bubbles.replay}
                  onClick={() => (reading ? replay.stop() : replay.replay(id, [s]))}><Icon name={reading ? 'stop' : 'play'} /></button>
              )}
            </div>
          );
        })}
        {voice ? (voice.text ? <Markdown text={voice.text} /> : null) : <UserText text={m.text} />}
        {m.attachments?.length > 0 && (
          <div className="cb-attached">{m.attachments.map((a) => <span key={a}><Icon name="paperclip" /> {a}</span>)}</div>
        )}
        {m.delivery && DELIVERY_ICON[m.delivery] && <div className="cb-delivery"><Icon name={DELIVERY_ICON[m.delivery]} /> {t.chat.bubbles.delivery[m.delivery]}</div>}
      </div>
    </div>
  );
}

/** The «thinking» bubble of a busy chat, with its stop button. */
export function ThinkingBubble({ task, chat, pending, onAnswer }) {
  const t = useStrings();
  const { notice } = useDialog();
  const say = (e) => notice(typeof e === 'string' ? e : e.message);
  const planning = Boolean(chat.plan && ['running', 'asking'].includes(chat.plan.status));
  return (
    <div className="cb-msg">
      <Who name={planning ? t.chat.bubbles.board : 'Claude'} />{/* i18n-ok: a product name */}
      <div className="cb-thinking" role="status">
        <LiveDot />
        <span className="cb-activity">{chat.activity ?? t.chat.bubbles.thinking}</span>
        {pending && <button type="button" className="btn btn-amber btn-sm" onClick={onAnswer}>{t.chat.bubbles.answer}</button>}
        {planning ? (
          <button type="button" className="btn btn-danger btn-sm cb-stop" onClick={() => api.stopPlan(task, chat.id).catch(say)}><Icon name="stop" /> {t.chat.bubbles.stopPlan}</button>
        ) : (
          <button type="button" className="btn btn-danger btn-sm cb-stop" onClick={() => api.stopChat(task, chat.id).catch(say)}><Icon name="stop" /> {t.chat.bubbles.stop}</button>
        )}
      </div>
    </div>
  );
}

/**
 * A project chat whose turn did not start because its runner may not take the
 * project (`chat.blocked`). «Authorise…» opens the machines table; the waiting
 * message goes on by itself only for the chat it was confirmed from, so any
 * other chat blocked on the same pair finds «Authorised: continue» here. A
 * continuation that failed for another reason says why and offers «Retry».
 * «Discard» drops the waiting message.
 */
export function BlockedBubble({ blocked, messages, onAuthorise }) {
  const t = useStrings();
  const { notice } = useDialog();
  const { rows } = useProjectMachines(blocked.project);
  const [sending, setSending] = useState(false);
  const { machine } = blocked;
  const action = blockedAction(rows, blocked);
  let said = fill(action === 'authorise' ? t.chat.panel.blockedText : t.chat.panel.blockedReady, { machine });
  if (blocked.code !== 'not_authorised') said = fill(t.chat.panel.blockedFailed, { error: blockedReason(blocked, messages) });
  const ref = { key: blocked.key, chatId: blocked.chatId };

  const act = async (request) => {
    setSending(true);
    try {
      await request(ref);
    } catch (e) {
      // A continuation the server accepts and then refuses comes back as a new `chat.blocked`.
      const code = e.data?.code;
      // `not_blocked`: already resolved elsewhere, and the chat's next state takes this card away.
      if (code === 'busy') notice(fill(t.chat.panel.blockedBusy, { reason: e.message }));
      else if (code !== 'not_blocked') notice(e.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="cb-msg">
      <Who name={t.chat.bubbles.board} ts={blocked.at} />
      <BoardCard tone="wait" className="cb-blocked">
        <div className="cb-head" role="status">
          <Icon name="key" />
          <span className="cb-title">{said}</span>
        </div>
        <div className="cb-blocked-actions">
          {action !== 'authorise' ? (
            <button type="button" className="btn btn-amber btn-sm" disabled={sending} onClick={() => act(api.resumeBlockedChat)}>
              {action === 'retry' ? t.common.retry : t.chat.panel.blockedContinue}
            </button>
          ) : (
            <button
              type="button" className="btn btn-amber btn-sm" disabled={sending || !onAuthorise}
              onClick={() => onAuthorise(blocked.project, machine, () => act(api.resumeBlockedChat))}
            >
              {t.common.authorise}
            </button>
          )}
          <button type="button" className="btn btn-sm" disabled={sending} onClick={() => act(api.discardBlockedChat)}>
            {t.chat.panel.blockedDiscard}
          </button>
        </div>
      </BoardCard>
    </div>
  );
}

/** The day label that opens the first message of each day. */
export function DayDivider({ label }) {
  // `day-divider` stays: the sticky band in styles.css (`.messages > .day-divider`) hangs on it.
  return <div className="day-divider cb-day"><span>{label}</span></div>;
}
