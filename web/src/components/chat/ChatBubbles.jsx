import React, { useContext, useState } from 'react';
import { api } from '../../api.js';
import Icon from '../Icon.jsx';
import Markdown from '../Markdown.jsx';
import { splitVoice } from '../../voice.js';
import { isCutShort } from '../../awaiting.js';
import { splitQuote, timeOf } from '../../chatQuote.js';
import { probablyAsks } from '../../pendingHint.js';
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
/** Claude's official mark (Simple Icons, `claude`), filled with the current colour; the icon set has none. */
const CLAUDE_MARK = 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z';
function ClaudeMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor"><path d={CLAUDE_MARK} /></svg>
  );
}

const WHO_ICON = { you: 'user', claude: 'brain', board: 'grid' };
function Who({ name, ts, from, children = null }) {
  return <span className={`cb-who cb-who--${from}`}><span className="cb-who-av" aria-hidden="true">{from === 'claude' ? <ClaudeMark /> : <Icon name={WHO_ICON[from]} />}</span>{name}<Stamp ts={ts} className="cb-time" />{children}</span>;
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
    <div className="cb-msg cb-msg--board">
      <Who name={t.chat.bubbles.board} from="board" ts={m.ts} />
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
    } else if (m.status === 'skipped' && m.via === 'chat') {
      // Released by a message typed in the chat: «answered» only when Claude
      // said so (the mark), otherwise the neutral fact.
      statusText = m.answeredViaChat ? t.chat.bubbles.qStatus.answeredChat : t.chat.bubbles.qStatus.releasedChat;
    } else if (m.status === 'answered' && n === 1) {
      statusText = t.chat.bubbles.qAnswered;
    }
  } else {
    statusText = PLAN_STATES.includes(m.status) ? t.chat.bubbles.pStatus[m.status] : m.status;
  }

  return (
    <div className={`cb-msg cb-msg--${m.source === 'board' ? 'board' : 'claude'}`}>
      <Who name={m.source === 'board' ? t.chat.bubbles.board : 'Claude'} from={m.source === 'board' ? 'board' : 'claude'} ts={m.ts} />{/* i18n-ok: a product name */}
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
        {isQ && m.status === 'skipped' && m.via === 'chat' && m.questions.map((q) => <div className="cb-line cb-line--quiet" key={q.question}><b>{q.header}</b> · {q.question}</div>)}
        {isQ && m.status === 'skipped' && m.via === 'chat' && m.answeredViaChat && m.chatText && <div className="cb-line cb-line--answer"><Icon name="check" className="cb-ok" /><span>«{m.chatText}»</span></div>}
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
    <div className="cb-msg cb-msg--board">
      <Who name={t.chat.bubbles.board} from="board" ts={m.ts} />
      <BoardCard tone={!ok ? 'fail' : waiting > 0 && onDecide ? 'wait' : 'rest'} className="cb-board-text">
        <div className="cb-head"><Icon name="pull-request" /><span className="cb-title">{fill(ok ? bt.prAutoOk : bt.prAutoFailed, { author, n: pr })}</span></div>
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
        {waiting > 0 && onDecide && <button type="button" className="btn btn-amber btn-sm" onClick={() => onDecide(reviewId)}>{bt.prRequestDecide}</button>}
      </BoardCard>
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
    <div className="cb-msg cb-msg--board">
      <Who name={asks && onDecide ? t.chat.asker.board : t.chat.bubbles.board} from="board" ts={m.ts} />
      <BoardCard tone={asks && onDecide ? 'wait' : 'rest'} className="cb-board-text">
        <div className="cb-head"><Icon name="pull-request" /><span className="cb-title">{fill(t.chat.bubbles.prRequest, { author: m.board.author, n: m.board.pr })}</span></div>
        {cr?.quiet && <p className="muted">{t.chat.bubbles.prRequestQuiet}</p>}
        {cut && <p className="muted">{t.chat.bubbles.prRequestCut}</p>}
        {asks && onDecide && <button type="button" className="btn btn-amber btn-sm" onClick={() => onDecide(m.board.reviewId)}>{t.chat.bubbles.prRequestDecide}</button>}
      </BoardCard>
    </div>
  );
}

/** The first words of a text, enough for Claude to tell which of its messages is meant. */
const firstWords = (text, n = 8) => String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').slice(0, n).join(' ');

/**
 * The foot of one of Claude's messages: «Responder» asks Claude, in a dialog,
 * for what is left pending (amber when the message probably waits for you,
 * grey when not) and «Citar» puts the message in the box as a quote. Both are
 * always there, side by side on the right; colour is not the only difference,
 * the icon, the weight and the title change too.
 */
function MessageFoot({ onAsk, onQuote, hot, busy }) {
  const t = useStrings();
  const b = t.chat.bubbles;
  return (
    <div className="cb-foot">
      {onAsk && (
        <button type="button" className={`cb-btn cb-ask${hot ? ' cb-btn--hot' : ''}`} disabled={busy}
          title={busy ? b.askBusy : hot ? b.askHotTitle : b.askTitle} onClick={onAsk}>
          <Icon name={hot ? 'help-circle' : 'reply'} /> {b.ask}
        </button>
      )}
      {onQuote && (
        <button type="button" className="cb-btn cb-quote-btn" title={b.quoteTitle} onClick={onQuote}><Icon name="message" /> {b.quote}</button>
      )}
    </div>
  );
}

/**
 * One of your messages or Claude's, with its attachments and delivery note.
 * `onReply` quotes it; `onAsk(about)` asks Claude for what is pending (`about`
 * is empty on the last message, and the time and first words on an older one);
 * `last` says it is Claude's last message and `idle` that the chat is free: only then can «Responder»
 * turn amber, and only if the phrase rule (`pendingHint.js`) finds something pending. `askBusy` turns it off while Claude works.
 */
export function MessageBubble({ m, onReply = null, onAsk = null, last = false, idle = false, askBusy = false }) {
  const t = useStrings();
  const replay = useContext(VoiceReplayContext);
  const mine = m.role === 'user';
  // Claude's `<voz>` summaries (see voice.js) come out of the text and are shown apart.
  const voice = m.role === 'assistant' ? splitVoice(m.text) : null;
  const who = mine ? t.chat.bubbles.you : 'Claude'; // i18n-ok: a product name
  // What a reply quotes: what is on screen, without the spoken summaries, and without the quote you put at its head.
  // A message that is only `<voz>` has nothing written: what it said aloud is what there is to quote.
  const quoted = voice ? (voice.text || voice.spoken.join('\n\n')) : splitQuote(m.text).rest;
  const quoteIt = onReply && quoted?.trim() ? () => onReply({ id: m.id, who, ts: m.ts, text: quoted }) : null;
  return (
    <div className={`cb-msg cb-msg--${mine ? 'user' : 'claude'}`}>
      <Who name={who} from={mine ? 'you' : 'claude'} ts={m.ts}>
        {mine && quoteIt && (
          <button type="button" className="btn btn-xs cb-reply" title={t.chat.bubbles.quoteTitle}
            onClick={quoteIt}><Icon name="message" /> {t.chat.bubbles.quote}</button>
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
      {!mine && (onAsk || quoteIt) && (
        <MessageFoot
          hot={last && idle && probablyAsks(voice ? [voice.text, ...voice.spoken] : m.text)} busy={askBusy} onQuote={quoteIt}
          onAsk={onAsk ? () => onAsk(last ? '' : `${timeOf(m.ts)} ${firstWords(quoted)}`.trim()) : null}
        />
      )}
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
    <div className={`cb-msg cb-msg--${planning ? 'board' : 'claude'}`}>
      <Who name={planning ? t.chat.bubbles.board : 'Claude'} from={planning ? 'board' : 'claude'} />{/* i18n-ok: a product name */}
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
    <div className="cb-msg cb-msg--board">
      <Who name={t.chat.bubbles.board} from="board" ts={blocked.at} />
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
