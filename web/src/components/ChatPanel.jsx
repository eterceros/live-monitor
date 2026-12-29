import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import {
  cacheIsWarm, modelCommandArgument, resolveModelName, thinkingFits, thinkingForMode,
  thinkingModeOf, thinkingModesOfModel, thinkingOptions,
} from '../modelRules.js';
import { sameTask } from '../taskKey.js';
import { latestPhaseModel, modelEffortLabel, taskMeta } from '../status.js';
import { useDictation, dictationSupport, useStopDictationOnEscape, typingKey } from '../useDictation.js';
import { mic } from '../mic.js';
import { useSpeech, speechSupport, primeSpeech } from '../useSpeech.js';
import { useHandsFree } from '../useHandsFree.js';
import { VoiceReplayContext, lastSpokenReply } from '../voiceReplay.js';
import { detailCommand, splitVoice } from '../voice.js';
import { onVoicePrefsChange, readVoiceHandsFree, readVoiceOn, writeVoiceOn } from '../voicePrefs.js';
import { useComposerHeight } from '../useComposerHeight.js';
import { useAttachments } from '../useAttachments.js';
import { createChatFeed, EMPTY_CHAT, missing } from '../chatFeed.js';
import { withQuote, timeOf, excerptOf } from '../chatQuote.js';
import Icon from './Icon.jsx';
import MaximizeButton from './MaximizeButton.jsx';
import Pill from './ui/Pill.jsx';
import Chip from './ui/Chip.jsx';
import LiveDot from './ui/LiveDot.jsx';
import Popover, { usePopover } from './ui/Popover.jsx';
import ActivityGroup from './ActivityGroup.jsx';
import MicButton from './MicButton.jsx';
import MicStandby from './MicStandby.jsx';
import CreateTaskDialog from './CreateTaskDialog.jsx';
import QuestionDialog from './QuestionDialog.jsx';
import BackgroundStrip, { runCount } from './BackgroundStrip.jsx';
import PlanReview from './PlanReview.jsx';
import LoginCard from './LoginCard.jsx';
import { useDialog } from '../useDialog.jsx';
import StopButton from './card/StopButton.jsx';
import { ago, dayDividers } from '../time.js';
import { readDrafts, saveDraft } from '../storage.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill, plural, splitAround } from '../i18n/index.js';
import { TaskPlanBubble, PendingBubble, MessageBubble, ReviewWaitingBubble, AutoAppliedBubble, ThinkingBubble, BlockedBubble, DayDivider } from './chat/ChatBubbles.jsx';
import CommandMenu from './chat/CommandMenu.jsx';
import { commandQuery, filterCommands, commandText, isClearCommand, typedInFull } from '../chatCommands.js';
import { ChatPathsContext } from '../viewer/context.js';
import { collectPaths, fallbackFor, signatureOf } from '../viewer/chatPaths.js';
import './planBubble.css';

// How long the typing has to stop before the draft is mirrored to the
// browser. Dictation calls `setText` on every interim result, and each write
// is a parse, a sort and a stringify of every draft there is.
const DRAFT_DEBOUNCE = 400;
// How long «Deshacer» stays offered after the ✕ emptied the box.
const CLEAR_UNDO_MS = 8000;

// The tone of a flow state (status.js) as the pill names it.
const PILL_TONE = { busy: 'live', error: 'danger', done: 'ok', ok: 'ok', warn: 'warn', idle: 'idle' };

/**
 * Superuser mode for one chat. The server turns it off at `until`; the button
 * goes off at that moment too, without waiting for the next update.
 */
function SuperuserButton({ until, t, onToggle }) {
  const end = until ? Date.parse(until) : NaN;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!Number.isFinite(end) || end <= Date.now()) return undefined;
    const id = setTimeout(() => setNow(Date.now()), Math.min(end - Date.now() + 250, 2 ** 31 - 1));
    return () => clearTimeout(id);
  }, [end]);
  const on = Number.isFinite(end) && end > Math.max(now, Date.now());
  return (
    <button
      type="button"
      className={`btn cp-plan-mode cp-superuser ${on ? 'is-on' : ''}`}
      aria-pressed={on}
      title={t.chat.panel.superuserTitle}
      onClick={() => onToggle(!on)}
    >
      <Icon name="key" /> <span>{t.chat.panel.superuser}</span>
      <span className="cp-plan-state">· {on
        ? fill(t.chat.panel.superuserUntil, { time: new Date(end).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })
        : t.chat.panel.planModeOff}</span>
    </button>
  );
}

export default function ChatPanel({
  task, chatId, onSelectChat, onClose, onSend, onCreateWorktree,
  onReviewTaskPlan = null,   // opens the task's own plan dialog, from the board's plan bubble
  onDecideRequest = null,    // opens the point-by-point decision of a review
  onRenewLogin = null,       // opens the renew-login dialog for a machine, from the auth card
  onAuthorise = null,        // (project, machine, then): opens the machines table, and runs `then` once the machine is allowed
  onStopTask = null,         // «Detener» the task's pipeline run (asks first); never for a project chat
  models = { list: [], fallback: 'opus' },
  tabs = null,   // the strip of task tabs, drawn above everything else
  maximized = false,   // covering the whole screen (App holds which panel is)
  onMaximize = null,   // its toggle; the strip carries the button, the header only when there is no strip
}) {
  const t = useStrings();
  // A project chat's holder summary stands in for a task here: no issue, no
  // plan and no demo, and its worktree is made on first use.
  const isProject = task.kind === 'project';
  const ownerLabel = isProject ? t.chat.project : `#${task.issue}`;
  const all = task.chats ?? [];
  // Tabs are the open ones; the closed ones live behind the history button, with everything
  // they had, until you bring them back or delete them for good.
  const chats = all.filter((c) => !c.closedAt);
  const closed = all.filter((c) => c.closedAt).sort((a, b) => (a.closedAt < b.closedAt ? 1 : -1));
  const chat = chats.find((c) => c.id === chatId) ?? chats[0] ?? null;
  // Closed chats and the model picker hang off the header as popovers.
  const histPop = usePopover();
  const modelPop = usePopover();
  const { ask, notice } = useDialog();
  const CONFIRM_MODEL_SWITCH = {
    title: t.chat.panel.modelSwitch.title, icon: 'brain', text: t.chat.panel.modelSwitch.text,
    options: [{ value: true, label: t.chat.panel.modelSwitch.confirm }], cancel: t.chat.panel.modelSwitch.cancel,
  };
  const say = (e) => notice(typeof e === 'string' ? e : e.message);
  // The dialog for what this chat waits on, dismissable on this device: the
  // bubble's «Responder» brings it back. Reconnect re-derives it from the
  // task's `pending` and the reloaded message.
  const [dismissedId, setDismissedId] = useState(null);
  const [planOpen, setPlanOpen] = useState(false);
  const [answering, setAnswering] = useState(false);
  // «Crear tarea» open (holders only), and the tab being renamed: { id, value }.
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(null);
  const renameRef = useRef(null);
  // What each family resolves to today, so the picker can say «Opus (claude-opus-4-1)».
  const [resolved, setResolved] = useState({});
  // What effort each model accepts (the board's tuning snapshot): the effort
  // select offers only those, and none when the model takes none.
  const [tuningModels, setTuningModels] = useState([]);
  useEffect(() => {
    api.tuning().then((t) => setTuningModels(t.models ?? [])).catch(() => {});
  }, [task.issue]);
  useEffect(() => {
    api.models().then((r) => setResolved(Object.fromEntries((r.models ?? []).map((m) => [m.alias, m.resolved])))).catch(() => {});
  }, [task.issue]);

  const chatModel = chat?.model ?? models.fallback;
  const effortsOf = (id) => tuningModels.find((m) => m.id === id)?.efforts ?? [];
  const chatEfforts = effortsOf(chatModel);
  // An effort the model does not accept is shown as stored, never as «auto»:
  // the server lowers it and says to what (`effectiveEffort`).
  const chatEffort = chat?.effort ?? 'auto';
  const chatLowered = chat?.effort && chat.effectiveEffort && chat.effectiveEffort !== chat.effort ? chat.effectiveEffort : null;
  const chatModes = thinkingModesOfModel({ models: tuningModels }, chatModel);
  // '' = inherits the role «chat»; 'auto' = send nothing.
  const chatThinkingValue = chat?.thinking == null ? '' : thinkingModeOf(chat.thinking);
  const warm = cacheIsWarm(chat);
  // Every change goes through here and carries the chat's current model. A model
  // switch asks first while the cache is warm: the new model rereads the whole
  // conversation without it. A thinking that no longer fits goes back to inherited.
  const changeChat = async (fields) => {
    const model = fields.model !== undefined ? fields.model : chat?.model ?? null;
    if (fields.model !== undefined && warm && (fields.model ?? models.fallback) !== chatModel) {
      const go = await ask(CONFIRM_MODEL_SWITCH);
      if (!go) return;
    }
    const body = { ...fields, model };
    if (fields.model !== undefined && fields.thinking === undefined && chat?.thinking != null
      && !thinkingFits(chat.thinking, thinkingModesOfModel({ models: tuningModels }, model ?? models.fallback))) {
      body.thinking = null;
    }
    api.setModel(task, chat?.id, body).catch(say);
  };
  const phaseModel = isProject ? null : latestPhaseModel(task);

  // Nothing left in the history: do not keep the popover «open» for the next one that closes.
  useEffect(() => { if (!closed.length) histPop.close(); }, [closed.length]);

  const closeTab = (c) => {
    if (c.busy) { say(t.chat.panel.closeBusy); return; }
    // Closing the tab you are on lands you on the one before it.
    const at = chats.findIndex((x) => x.id === c.id);
    const fallback = chats[at - 1] ?? chats[at + 1] ?? chats[0];
    api.closeChat(task, c.id)
      .then(() => { if (c.id === chat?.id && fallback) onSelectChat(fallback.id); })
      .catch(say);
  };
  const reopen = (c) => api.reopenChat(task, c.id)
    .then(() => { histPop.close(); onSelectChat(c.id); })
    .catch(say);
  const remove = async (c) => {
    const go = await ask({
      title: fill(t.chat.panel.deleteTitle, { title: c.title }), icon: 'trash',
      text: plural(c.messageCount, t.chat.panel.deleteText),
      options: [{ value: true, label: t.common.delete, tone: 'danger' }], cancel: t.chat.panel.keep,
    });
    if (go) api.deleteChat(task, c.id).catch(say);
  };
  // «Vaciar» and a typed `/clear`: the same question, then the server empties
  // the messages and lets the session go. A task's Main also loses the session
  // the board's phases resume, and the question says so.
  const isTaskMain = (c) => !isProject && all[0]?.id === c?.id;
  const emptyChat = async (c) => {
    if (!c) return false;
    if (c.busy) { say(t.chat.panel.clearChatBusy); return false; }
    const go = await ask({
      title: fill(t.chat.panel.clearChatTitle, { title: c.title }), icon: 'trash',
      text: [plural(c.messageCount ?? 0, t.chat.panel.clearChatText), isTaskMain(c) ? t.chat.panel.clearChatMain : null].filter(Boolean).join(' '),
      options: [{ value: true, label: t.chat.panel.clearChat, tone: 'danger' }], cancel: t.chat.panel.keep,
    });
    if (!go) return false;
    try {
      await api.clearChat(task, c.id);
      return true;
    } catch (e) {
      say(e);
      return false;
    }
  };
  // Rename a conversation: double-click its name, Enter or leaving the box
  // saves, Esc cancels. Blur follows Enter and Esc, so `renameRef` says once.
  const startRename = (c) => { renameRef.current = c.id; setRenaming({ id: c.id, value: c.title }); };
  const endRename = (save) => {
    const cur = renaming;
    if (renameRef.current == null || !cur) return;
    renameRef.current = null;
    setRenaming(null);
    if (!save) return;
    const title = cur.value.replace(/\s+/g, ' ').trim();
    if (!title || title === all.find((x) => x.id === cur.id)?.title) return;
    api.renameChat(task, cur.id, title).catch(say);
  };
  // The messages loaded so far and what is known of the earlier ones (chatFeed.js).
  const [thread, setThread] = useState(EMPTY_CHAT);
  const { messages } = thread;
  const feedRef = useRef(null);
  // The full paths this chat's own Read/Write/Edit rows name: a fallback for a bare file name.
  // The context value is keyed on their content, so streaming tokens do not re-render every chip.
  const chatPaths = useMemo(() => collectPaths(messages, thread.paths), [messages, thread.paths]);
  const chatPathsKey = signatureOf(chatPaths);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chatPathsValue = useMemo(() => ({ fallbackFor: (ref) => fallbackFor(chatPaths, ref) }), [chatPathsKey]);

  // What this chat waits on, and the message holding its payload. After
  // `messages`: reading it above its declaration blanked the whole board.
  const pending = chat?.pending ?? null;
  // The board's task-plan bubbles (`scope: 'task'`) are never this chat's
  // pending plan nor its running one: they have their own dialog in App.
  const pendingMessage = pending ? messages.find((m) => m.id === pending.messageId && m.scope !== 'task') ?? null : null;
  // It can become pending while its message is not loaded. The message of a new
  // one arrives just after, so it gets a moment before it is asked for.
  const pendingId = pending && !pendingMessage ? pending.messageId : null;
  useEffect(() => {
    if (!pendingId || !thread.loaded) return undefined;
    const timer = setTimeout(() => feedRef.current?.need(pendingId), 1500);
    return () => clearTimeout(timer);
  }, [pendingId, thread.loaded]);   // not on every event of the thread: that would put it off for ever
  const planMessage = chat?.plan ? messages.find((m) => m.role === 'plan' && m.scope !== 'task' && m.record?.id === chat.plan.id) ?? null : null;
  const answer = async (body) => {
    if (!pending) return;
    setAnswering(true);
    try {
      await api.answer(task, chat.id, { id: pending.id, ...body });
      setDismissedId(null);
    } catch (e) {
      if (e.status === 409) notice({ title: t.chat.panel.answeredTitle, text: t.chat.panel.answeredText });
      else say(e);
    } finally {
      setAnswering(false);
    }
  };
  const showQuestion = pending?.kind === 'question' && pendingMessage && dismissedId !== pending.id;
  const showPlanReview = pending?.kind === 'plan' && pendingMessage && dismissedId !== pending.id;
  // One draft per conversation: switching tabs, closing the panel and
  // reloading all used to eat what you were halfway through typing.
  //
  // The map in state is the truth, and `localStorage` is its mirror. That
  // order matters twice: the updater stays pure (StrictMode runs it twice),
  // and a browser with storage turned off — private mode, blocked site data
  // — still keeps every tab's draft for as long as the panel lives, which is
  // what the in-memory map did before it learned to persist.
  const [drafts, setDrafts] = useState(readDrafts);
  const text = drafts[chat?.id] ?? '';
  const setText = (value) => setDrafts((d) => {
    const id = chat?.id;
    if (!id) return d;
    const next = typeof value === 'function' ? value(d[id] ?? '') : value;
    return next === (d[id] ?? '') ? d : { ...d, [id]: next };
  });
  // What the mirror already holds, and what it still owes: leaving the
  // conversation, or the page, has to write the owed draft instead of
  // dropping it along with the timer that was going to.
  const mirrored = useRef(drafts);
  const owed = useRef(null);
  const flushDraft = () => {
    if (!owed.current) return;
    const { id, text: draft } = owed.current;
    owed.current = null;
    mirrored.current = { ...mirrored.current, [id]: draft };
    saveDraft(id, draft);
  };
  useEffect(() => {
    const id = chat?.id;
    if (!id || (mirrored.current[id] ?? '') === text) return undefined;
    owed.current = { id, text };
    const timer = setTimeout(flushDraft, DRAFT_DEBOUNCE);
    return () => clearTimeout(timer);
  }, [chat?.id, text]);
  // Changing tab or unmounting: the cleanup is the flush itself.
  useEffect(() => flushDraft, [chat?.id]);
  useEffect(() => {
    // A reload two keystrokes after typing must not lose them either.
    window.addEventListener('pagehide', flushDraft);
    return () => window.removeEventListener('pagehide', flushDraft);
  }, []);
  // { name, size, dataBase64 }: picked, pasted or dropped, sent with the next message.
  const attachments = useAttachments({ onProblem: (text) => say(text) });
  const { files, setFiles, addFiles } = attachments;
  // «Borrado · Deshacer»: what the ✕ emptied, kept for a few seconds so a click
  // by mistake does not cost a long dictation.
  const [cleared, setCleared] = useState(null);   // { text, files }
  const clearTimer = useRef(null);
  const dropUndo = () => { clearTimeout(clearTimer.current); setCleared(null); };
  const clearComposer = () => {
    // First the microphone: a recogniser that is still listening would write
    // the old text back with its next result.
    dictation.abort();
    if (!text && !files.length) return;
    setCleared({ text, files });
    clearTimeout(clearTimer.current);
    clearTimer.current = setTimeout(() => setCleared(null), CLEAR_UNDO_MS);
    setText('');
    setFiles([]);
  };
  const undoClear = () => {
    if (!cleared) return;
    setText(cleared.text);
    setFiles(cleared.files);
    dropUndo();
  };
  // Typing something new makes the old text a thing nobody asked to get back, and so does leaving the chat.
  useEffect(() => { if (cleared && text) dropUndo(); }, [text]);
  useEffect(() => () => clearTimeout(clearTimer.current), []);
  useEffect(() => { dropUndo(); }, [chat?.id]);
  // «Responder»: the message the next one answers, `{ id, who, ts, text }`, shown above the box.
  const [quote, setQuote] = useState(null);
  useEffect(() => { setQuote(null); }, [chat?.id]);
  const [sending, setSending] = useState(false);
  const [dropping, setDropping] = useState(false);
  // Questions that arrived while this chat was open, by message id: only those are read aloud.
  const heardLive = useRef(new Set());
  const scrollRef = useRef(null);
  const fileInput = useRef(null);
  const dictation = useDictation({ onText: setText });
  const micSupport = dictationSupport();
  // Whether the microphone took part in the message being written (see `send`).
  const usedMic = useRef(false);
  if (dictation.listening) usedMic.current = true;
  // Dictating, the first Escape stops the microphone and keeps what was heard
  // (the dialogs do the same); the next one is free for the voice or the panel.
  useStopDictationOnEscape(dictation);
  // The voice of this chat, a choice of this browser (see voicePrefs.js): the
  // chat reads aloud the `<voz>` summaries of its replies, and what is sent
  // while it is on carries the voice rule for that turn.
  // A spoken «más detalle» while the chat talks is sent as it is, in voice mode.
  const speech = useSpeech({
    onCommand: (words) => { if (chat && ready) onSend(chat.id, words, [], { voice: voiceOnRef.current && speechSupport() }); },
  });
  const voiceSupported = speechSupport();
  const [voiceOn, setVoiceOn] = useState(() => readVoiceOn(chat?.id));
  const voiceOnRef = useRef(voiceOn);
  voiceOnRef.current = voiceOn;
  const speechRef = useRef(speech);
  speechRef.current = speech;
  const [handsFreePref, setHandsFreePref] = useState(readVoiceHandsFree);
  const noteReplyRef = useRef(() => {});   // the hands-free loop hears that a reply came (set once the loop exists, below)
  useEffect(() => {
    setVoiceOn(readVoiceOn(chat?.id));
    setHandsFreePref(readVoiceHandsFree());
    return onVoicePrefsChange(() => { setVoiceOn(readVoiceOn(chat?.id)); setHandsFreePref(readVoiceHandsFree()); });
  }, [chat?.id]);
  // A voice must not carry over to the next tab, nor outlive the panel.
  useEffect(() => () => speechRef.current.stop(), [chat?.id]);
  const toggleVoice = () => {
    const on = !voiceOn;
    writeVoiceOn(chat?.id, on);
    setVoiceOn(on);
    if (!on) speech.stop();
    else primeSpeech();   // this tap is what lets a phone speak later, when the reply arrives
  };
  // Esc silences it at once, from wherever the focus is.
  useEffect(() => {
    if (!speech.speaking) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') speechRef.current.stop(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [speech.speaking]);
  // The composer follows its text until you drag its grip. It measures itself
  // against the thread, so it reuses `scrollRef` instead of a second ref.
  const composer = useComposerHeight({ value: text, messagesRef: scrollRef });
  // The keys are said in the footer row (hidden on a phone, where the box is
  // two lines tall and a long hint clipped mid-sentence), not in the placeholder.
  const promptHint = t.chat.panel.placeholderPrompt;
  const promptId = useId();

  // The slash-command menu. It follows the box while the box holds `/` and a
  // name being typed, or opens from its button; Esc puts it away until the
  // text changes. The list is the server's, per chat, asked again on every
  // opening (a skill may have appeared) and shown from the last answer meanwhile.
  const menuId = useId();
  const [menuForced, setMenuForced] = useState(false);
  const [menuDismissed, setMenuDismissed] = useState(null);   // the text Esc was pressed on
  const [menuActive, setMenuActive] = useState(0);
  const cmdCache = useRef(new Map());   // chat id -> { commands, complete }
  const [cmds, setCmds] = useState({ list: [], complete: true, loading: false });
  const typedQuery = commandQuery(text);
  // `ready` is declared further down; this is the same test.
  const menuOpen = Boolean(chat && (isProject || task.hasWorktree) && (menuForced || (typedQuery !== null && menuDismissed !== text)));
  const menuItems = menuOpen ? filterCommands(cmds.list, typedQuery ?? '') : [];
  const openMenu = () => { setMenuDismissed(null); setMenuForced(true); };
  const closeMenu = () => { setMenuForced(false); setMenuDismissed(text); };
  const pickCommand = (row) => {
    if (!row) return;
    setText((cur) => commandText(row, cur));
    setMenuForced(false);
    composer.textareaRef.current?.focus();
  };
  useEffect(() => { setMenuActive(0); }, [typedQuery, menuOpen]);
  useEffect(() => { setMenuForced(false); setMenuDismissed(null); }, [chat?.id]);
  useEffect(() => {
    if (!menuOpen || !chat) return undefined;
    let live = true;
    const id = chat.id;
    const cached = cmdCache.current.get(id);
    setCmds({ list: cached?.commands ?? [], complete: cached?.complete ?? true, loading: !cached });
    api.chatCommands(task, id)
      .then((r) => {
        const got = { commands: r.commands ?? [], complete: r.complete !== false };
        cmdCache.current.set(id, got);
        if (live) setCmds({ list: got.commands, complete: got.complete, loading: false });
      })
      .catch(() => { if (live) setCmds((c) => ({ ...c, loading: false, complete: false })); });
    return () => { live = false; };
  }, [menuOpen, chat?.id]);

  // La voz escribe en la pestaña que estaba activa al empezar; si cambias,
  // dejaría de caer donde miras. Se aborta, no se para: `onText` es el
  // `setText` de la pestaña anterior, y una parada educada aún entrega un
  // último resultado, que caería en el borrador equivocado.
  useEffect(() => () => dictation.abort(), [chat?.id]);

  // How far from its end the thread was when earlier messages came in above:
  // what is being read stays where it is.
  const fromEnd = useRef(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (fromEnd.current !== null && el) el.scrollTop = el.scrollHeight - fromEnd.current;
    fromEnd.current = null;
  }, [thread]);
  const loadEarlier = () => {
    stick.current = false;   // someone reading back does not want the end
    feedRef.current?.loadEarlier();
  };

  useEffect(() => {
    if (!chat) return undefined;
    setThread(EMPTY_CHAT);
    const feed = createChatFeed({
      fetchPage: (opts) => api.chat(task, chat.id, opts),
      onChange: (next, { prepended } = {}) => {
        const el = scrollRef.current;
        if (prepended && el) fromEnd.current = el.scrollHeight - el.scrollTop;
        setThread(next);
      },
    });
    feedRef.current = feed;
    feed.load();
    const mine = (ev) => sameTask(ev.detail, task) && ev.detail.chatId === chat.id;
    const onChat = (ev) => {
      // Filtrar por chat además de por tarea: sin esto, lo que responde una
      // pestaña aparece en la que estés mirando.
      if (!mine(ev)) return;
      feed.message(ev.detail.message);
      // Only a message that arrives now is read: loading a chat never speaks its history.
      const said = ev.detail.message;
      // A question that arrives now (not one found on loading) is read as its dialog opens.
      if (said?.role === 'question') heardLive.current.add(said.id);
      if (voiceOnRef.current && said?.role === 'assistant') {
        noteReplyRef.current();
        const { spoken } = splitVoice(said.text);
        // Not over a dictation, here or in a dialog: the reply stays to be replayed.
        if (spoken.length) speechRef.current.speak(spoken, { unasked: true });
      }
    };
    const onUpdate = (ev) => {
      if (mine(ev)) feed.update(ev.detail);
    };
    // Emptied (`/clear`, «Vaciar»), here or on another device.
    const onReset = (ev) => {
      if (mine(ev)) feed.reset();
    };
    window.addEventListener('task-chat', onChat);
    window.addEventListener('task-chat-update', onUpdate);
    window.addEventListener('task-chat-reset', onReset);
    window.addEventListener('board-connected', feed.load);
    return () => {
      feed.stop();
      window.removeEventListener('task-chat', onChat);
      window.removeEventListener('task-chat-update', onUpdate);
      window.removeEventListener('task-chat-reset', onReset);
      window.removeEventListener('board-connected', feed.load);
    };
  }, [task.project, task.issue, task.machine, chat?.id]);

  // Follow the end only while you are at the end: a tool event lands every
  // few seconds during a turn, and yanking the view down each time would make
  // reading anything above impossible.
  const stick = useRef(true);
  // Mirrors `stick` for rendering: the arrow-down button shows only away from the end.
  const [atEnd, setAtEnd] = useState(true);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAtEnd(stick.current);
  };
  useEffect(() => {
    if (stick.current) scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight);
    onScroll();
  }, [messages, chat?.busy, chat?.blocked?.at]);
  // A thread that changes size — its panel maximized or restored, another
  // panel of the column taking or giving back room — stays at its end if it
  // was there: the size changes without a scroll event, and a stale `stick`
  // over a view no longer at the end would stop following new messages.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, [chat?.id]);
  const toEnd = () => {
    stick.current = true;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  };

  // A holder's worktree is ensured by the server when a turn starts.
  const ready = isProject || task.hasWorktree;
  const canAttach = ready;
  // Derived on every render, never remembered: `applyUpdate` can delete the
  // message that opened a day, and a cached divider would stay behind it.
  const dividers = dayDividers(messages);

  // The last of Claude's own messages: the only one «Responder» may paint amber.
  const lastClaudeId = [...messages].reverse().find((m) => m.role === 'assistant')?.id ?? null;
  // «Responder» on a message of Claude's: it asks Claude, through the usual way of sending, to ask what is
  // pending in a dialog (`/pendientes`, which the server turns into that request). With a dialog already
  // open it opens it again instead. `about` names the message when it is not the last.
  const askPending = (about) => {
    if (!chat || !ready) return;
    if (pending) { setDismissedId(null); return; }
    if (chat.busy) return;
    onSend(chat.id, about ? `/pendientes ${about}` : '/pendientes', [], { voice: voiceOn && voiceSupported });
  };

  const send = async () => {
    const body = text.trim();
    if ((!body && !files.length) || !ready || sending || !chat) return;
    // Sent by hand, the microphone is done: a recogniser still listening would
    // write the sent text back into the box with its next result. (The
    // hands-free loop only sends once its dictation has ended.)
    const dictated = usedMic.current || mic.dictating();
    usedMic.current = false;
    dictation.abort();
    // Sent from a tap or a key: the moment a phone lets the page speak — but
    // not for a message the microphone took part in (stopped by hand, by the
    // hands-free loop or by this very send): the silent word is kept out of
    // the microphone's way (see primeSpeech).
    if (voiceOn && voiceSupported && !dictated) primeSpeech();
    // `/clear` is not a message: it asks, and the server empties the chat.
    if (isClearCommand(body) && !files.length) {
      if (await emptyChat(chat)) setText('');
      return;
    }
    // A typed `/model <name>` is answered by the server, but the cache warning
    // belongs here: resolve the name as the server does and ask only when it
    // lands on a different model. An unresolvable name goes through as typed.
    const wanted = modelCommandArgument(body);
    if (wanted && warm) {
      const { match } = resolveModelName(models.list, wanted);
      if (match && match.id !== chatModel && !(await ask(CONFIRM_MODEL_SWITCH))) return;
    }
    setSending(true);
    try {
      const uploaded = await attachments.upload(task);
      // A command (`/…`) goes as typed: a quote before it would stop it being one. The quote then waits for the next message.
      const said = body || t.chat.panel.defaultPrompt;
      const quoting = quote && !said.startsWith('/');
      onSend(chat.id, quoting ? withQuote({ who: quote.who, time: timeOf(quote.ts), text: quote.text }, said) : said, uploaded, { voice: voiceOn && voiceSupported });
      if (quoting) setQuote(null);
      setText('');
      setFiles([]);
    } catch (e) {
      say(fill(t.chat.panel.attachFailed, { error: e.message }));
    } finally {
      setSending(false);
    }
  };

  // What the header says besides the number and the branch.
  const stateMeta = isProject ? null : taskMeta(task);
  const planCount = (() => {
    if (isProject) return null;
    if (chat?.plan) return { done: chat.plan.done, total: chat.plan.total, scope: 'chat' };
    const list = task.workPlan?.tasks;
    if (!Array.isArray(list)) return null;
    return {
      done: list.filter((t) => t.status === 'done').length,
      total: list.filter((t) => t.status !== 'skipped').length,
      scope: 'task',
    };
  })();
  // Dictating «más detalle» and nothing else: when the dictation ends the box is
  // sent by itself, so the answer can be asked for without reaching for Enviar.
  // Anything but a whole command is left for you to send.
  const wasListening = useRef(false);
  useEffect(() => {
    // Not in the hands-free loop: it sends what it heard by itself.
    if (wasListening.current && !dictation.listening && handsFree.phase === 'off' && detailCommand(text) && ready && !sending && !files.length) send();
    wasListening.current = dictation.listening;
  }, [dictation.listening]);
  const canSend = Boolean((text.trim() || files.length) && ready && !sending);
  // Hands-free: tap the microphone once and the chat listens, sends at your pause, reads its reply and listens again.
  const handsFree = useHandsFree({
    enabled: handsFreePref && voiceOn && voiceSupported && micSupport.ok,
    dictation, text, canSend, send, speaking: speech.speaking, busy: Boolean(chat?.busy),
  });
  noteReplyRef.current = handsFree.noteReply;
  // Listening again to a summary, from a bubble or from the composer: it cuts the loop and the dictation (the microphone would hear it) and works with the speaker off, since pressing it is the order.
  const [replayId, setReplayId] = useState(null);
  useEffect(() => { if (!speech.speaking) setReplayId(null); }, [speech.speaking]);
  const replay = (id, blocks) => {
    handsFree.end();
    dictation.abort();
    speech.stop();
    setReplayId(id);
    speech.speak(blocks);
  };
  const stopSpeaking = () => { handsFree.end(); speech.stop(); };
  // What the question dialog says by itself as it opens: queued after whatever
  // the chat is saying (the reply that asked comes first), and nothing is cut —
  // not the hands-free loop, not a dictation (then it says nothing at all).
  const announce = (id, blocks) => {
    if (dictation.listening || mic.dictating()) return;
    setReplayId(id);
    speech.speak(blocks, { unasked: true });
  };
  const replayValue = {
    supported: voiceSupported, speaking: speech.speaking, replayId, replay, stop: stopSpeaking,
    announce, quiet: speech.stop,
  };
  const lastSpoken = voiceSupported ? lastSpokenReply(messages, splitVoice) : null;
  // A disabled button says why, as the artboard's «Escribe algo para enviar».
  const sendTitle = canSend ? undefined : !ready ? t.chat.panel.sendNoWorktree : t.chat.panel.sendEmpty;
  const busyChats = chats.filter((c) => c.busy).length;
  const modelLabel = modelEffortLabel(models.list.find((m) => m.id === chatModel)?.label ?? chatModel, chatEffort);

  return (
    <ChatPathsContext.Provider value={chatPathsValue}>
    <VoiceReplayContext.Provider value={replayValue}>
    <section
      className={`subpanel subpanel-chat ${dropping ? 'dropping' : ''}${maximized ? ' is-maximized' : ''}`}
      onDragOver={(e) => { if (!e.currentTarget.contains(e.target)) return; e.preventDefault(); if (canAttach) setDropping(true); }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        // A dialog is a portal: React bubbles its drops up here, but a file
        // dropped on a question goes with the answer, not with the next message.
        if (!e.currentTarget.contains(e.target)) return;
        e.preventDefault();
        setDropping(false);
        if (canAttach && e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
      }}
    >
      {tabs}
      <header className="cp-head">
        <div className="cp-head-top">
          {isProject
            ? (
              <>
                <h2 className="cp-title" title={task.worktreePath ?? undefined}><Icon name="message" /> <span>{t.chat.project} ·</span></h2>
                <code className="cp-branch" title={task.baseBranch}>{task.baseBranch}</code>
              </>
            )
            : (
              <>
                <h2 className="cp-title"><Icon name="message" /> <span>#{task.issue}</span></h2>
                <code className="cp-branch" title={task.branch}>{task.branch}</code>
              </>
            )}
          <span className="cp-spacer" />
          {isProject && (
            <button
              type="button"
              className="btn-create-task btn btn-sm cp-create"
              disabled={!chat || chat.busy || !chat.messageCount}
              title={!chat?.messageCount
                ? t.chat.panel.createTaskSpeakFirst
                : chat.busy ? t.chat.panel.createTaskBusy : t.chat.panel.createTaskTitle}
              onClick={() => setCreating(true)}
            ><Icon name="pin" /> {t.chat.panel.createTask}</button>
          )}
          <button
            type="button"
            className="btn btn-icon btn-sm cp-clear-chat"
            aria-label={t.chat.panel.clearChat}
            title={chat?.busy ? t.chat.panel.clearChatBusy : t.chat.panel.clearChatHint}
            disabled={!chat || chat.busy || !chat.messageCount}
            onClick={() => emptyChat(chat)}
          >
            <Icon name="trash" />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm cp-history-btn"
            aria-haspopup="dialog"
            aria-label={closed.length ? plural(closed.length, t.chat.panel.historyAria) : t.chat.panel.historyNone}
            title={closed.length ? plural(closed.length, t.chat.panel.historyTitle) : t.chat.panel.historyNone}
            disabled={!closed.length}
            {...histPop.triggerProps}
          >
            <Icon name="history" />
            {closed.length > 0 && <span className="cp-badge" aria-hidden="true">{closed.length}</span>}
          </button>
          {/* Hidden by CSS while the tab strip is drawn above: it has its own. */}
          <MaximizeButton maximized={maximized} onToggle={onMaximize} className="cp-max" />
          <button type="button" className="btn btn-close" aria-label={t.chat.panel.closePanel} title={t.chat.panel.closePanel} onClick={onClose}><Icon name="x" /></button>
        </div>
        <div className="cp-head-meta">
          {isProject
            ? (
              <Pill tone={chat?.busy ? 'live' : 'project'} live={Boolean(chat?.busy)} icon="message" title={t.chat.panel.projectPillTitle}>
                {chat?.busy ? t.chat.panel.projectWorking : t.chat.panel.projectChat}
              </Pill>
            )
            : (
              <>
                <Pill tone={PILL_TONE[stateMeta.tone] ?? 'neutral'} live={stateMeta.tone === 'busy'} icon={stateMeta.icon} title={stateMeta.hint || undefined}>
                  {stateMeta.label}
                </Pill>
                <StopButton task={task} busy={stateMeta.tone === 'busy'} onStopTask={onStopTask} className="cp-stop" />
              </>
            )}
          {planCount && (
            <span className="cp-meta-text" title={fill(planCount.scope === 'chat' ? t.chat.panel.planOfChat : t.chat.panel.planOfTask, planCount)}>
              <Icon name="clipboard" /> {fill(t.chat.panel.planCount, planCount)}
            </span>
          )}
          {task.machine && <Chip icon="map-pin" title={t.chat.panel.machineTitle}>{task.machine}</Chip>}
          {task.design === true && (
            <Chip
              icon="palette" tone="violet"
              title={t.chat.panel.designTitle}
            >{t.chat.panel.designChip}</Chip>
          )}
          <span className="cp-spacer" />
          {/* Model and effort are this chat's, behind one button: the three
              selects only matter while you change them. */}
          {models.list.length > 0 && (
            <button
              type="button"
              className="btn cp-model-btn"
              aria-haspopup="dialog"
              title={t.chat.panel.modelButtonTitle}
              {...modelPop.triggerProps}
            >
              <Icon name="brain" /><span className="cp-model-label">{modelLabel}</span><Icon name="chevron-down" />
            </button>
          )}
        </div>
      </header>

      {closed.length > 0 && (
        <Popover pop={histPop} placement="bottom-end" label={t.chat.panel.historyHeading} className="cp-pop cp-history">
          <p className="cp-pop-title">{t.chat.panel.historyHeading}</p>
          {closed.map((c) => (
            <div key={c.id} className="cp-history-row">
              <span className="cp-history-name" title={c.title}>{c.title}</span>
              <span className="cp-history-meta">{ago(c.closedAt)} · {plural(c.messageCount, t.chat.panel.messageCount)}</span>
              <span className="cp-history-actions">
                <button type="button" className="reopen btn btn-sm" onClick={() => reopen(c)}>{t.chat.panel.reopen}</button>
                <button type="button" className="delete btn btn-danger btn-sm" title={t.chat.panel.deleteForever} onClick={() => remove(c)}>{t.common.delete}</button>
              </span>
            </div>
          ))}
        </Popover>
      )}

      {models.list.length > 0 && (
        <Popover pop={modelPop} placement="bottom-end" label={t.chat.panel.modelPopoverLabel} className="cp-pop cp-model-pop">
          <label className="cp-field">
            <span>{t.chat.panel.fieldModel}</span>
            <select
              className="cp-select"
              value={chatModel}
              title={t.chat.panel.modelTitle}
              onChange={(e) => changeChat({ model: e.target.value })}
            >
              {models.list.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}{resolved[m.id] ? ` (${resolved[m.id]})` : ''}{m.hint ? ` — ${m.hint}` : ''}
                </option>
              ))}
            </select>
          </label>
          {chatEfforts.length > 0 && (
            <label className="cp-field">
              <span>{t.chat.panel.fieldEffort}</span>
              <select
                className="cp-select"
                value={chatEffort}
                title={t.chat.panel.effortTitle}
                onChange={(e) => changeChat({ effort: e.target.value })}
              >
                <option value="auto">auto</option>{/* i18n-ok: «auto» is the stored value */}
                {chat?.effort && !chatEfforts.includes(chat.effort) && <option value={chat.effort}>{chat.effort}</option>}
                {chatEfforts.map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
              {chatLowered && <span className="cp-field-note" title={fill(t.chat.panel.effortLoweredTitle, { effort: chat.effort })}>{fill(t.chat.panel.effortLowered, { effort: chatLowered })}</span>}
            </label>
          )}
          {chatModes.length > 0 && (
            <label className="cp-field">
              <span>{t.chat.panel.fieldThinking}</span>
              <select
                className="cp-select"
                value={chatThinkingValue}
                title={t.chat.panel.thinkingTitle}
                onChange={(e) => {
                  const v = e.target.value;
                  // Inherit (null), or a mode; the budget of «presupuesto» comes from the role «chat».
                  changeChat({ thinking: v === '' ? null : v === 'auto' ? 'auto' : v === 'enabled' ? { type: 'enabled' } : thinkingForMode(v) });
                }}
              >
                <option value="">{t.chat.panel.thinkingInherit}</option>
                {thinkingOptions(chatModes).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
          )}
          {phaseModel && (
            <div className="cp-field cp-field-phase">
              <span>{t.chat.panel.fieldPhase}</span>
              <Chip icon="settings" title={t.chat.panel.phaseTitle}>{phaseModel.label}</Chip>
            </div>
          )}
        </Popover>
      )}

      <nav className="cp-tabs" aria-label={fill(t.chat.panel.tabsAria, { owner: ownerLabel })}>
        {chats.map((c, i) => {
          // Before the title, not after: a long title clips from the right.
          const run = runCount(c.running);
          return (
            <span key={c.id} className={`chat-tab ${c.id === chat?.id ? 'is-active' : ''}`}>
              {renaming?.id === c.id ? (
                <input
                  className="chat-tab-rename"
                  value={renaming.value}
                  maxLength={80}
                  autoFocus
                  aria-label={t.chat.panel.renameLabel}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setRenaming({ id: c.id, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') { e.preventDefault(); endRename(true); } // i18n-ok: KeyboardEvent.key
                    else if (e.key === 'Escape') { e.preventDefault(); endRename(false); }
                  }}
                  onBlur={() => endRename(true)}
                />
              ) : (
                <button
                  type="button"
                  className="chat-tab-label"
                  aria-current={c.id === chat?.id ? 'page' : undefined}
                  title={c.pending ? fill(t.chat.panel.tabWaiting, { title: c.title }) : c.busy ? fill(t.chat.panel.tabBusy, { title: c.title, activity: c.activity ?? '' }) : c.title}
                  onClick={() => onSelectChat(c.id)}
                >
                  {c.busy && <LiveDot size={6} />}
                  {run.n > 0 && <span className="run-count" title={run.title}><Icon name="refresh" /> {run.n}</span>}
                  <span className="chat-tab-name" data-label={c.title}
                    onDoubleClick={(e) => { e.preventDefault(); startRename(c); }}>{c.title}</span>
                  {c.pending && <span className="ask-dot"><Icon name="help-circle" /><span className="cp-sr">{t.chat.panel.tabWaitingSr}</span></span>}
                </button>
              )}
              {/* The principal has no close button: the board talks through it. */}
              {i > 0 && chats.length > 1 && (
                <button
                  type="button"
                  className={`chat-tab-close btn btn-close ${c.busy ? 'is-busy' : ''}`}
                  title={c.busy ? t.chat.panel.tabCloseBusy : t.chat.panel.tabClose}
                  aria-label={c.busy ? t.chat.panel.tabCloseBusy : t.chat.panel.tabClose}
                  onClick={(e) => { e.stopPropagation(); closeTab(c); }}
                ><Icon name="x" /></button>
              )}
            </span>
          );
        })}
        <button type="button" className="chat-tab chat-add" title={t.chat.panel.newChat}
          aria-label={t.chat.panel.newChat}
          onClick={() => onSelectChat('+nuevo')}><Icon name="plus" /></button>
        {chat?.messageCount > 0 && (
          <button type="button" className="chat-tab chat-add" title={t.chat.panel.branchChat}
            aria-label={t.chat.panel.branchChat}
            onClick={() => onSelectChat(`+rama:${chat.id}`)}><Icon name="branch" /></button>
        )}
        <span className="cp-spacer" />
        {chat?.plan && (
          <button type="button" className="btn btn-sm cp-plan-open" onClick={() => setPlanOpen(true)} title={t.chat.panel.planOpenTitle}>
            <Icon name="clipboard" /> Plan {chat.plan.done}/{chat.plan.total}{/* i18n-ok: «Plan» is the same word in es, en, fr and de */}
          </button>
        )}
        {chat && (
          <button
            type="button"
            className={`btn cp-plan-mode ${chat.planMode ? 'is-on' : ''}`}
            aria-pressed={chat.planMode === true}
            title={t.chat.panel.planModeTitle}
            onClick={() => api.setPlanMode(task, chat.id, !chat.planMode).catch(say)}
          >
            <Icon name="note" /> <span>{t.chat.panel.planMode}</span> <span className="cp-plan-state">· {chat.planMode ? t.chat.panel.planModeOn : t.chat.panel.planModeOff}</span>
          </button>
        )}
        {chat && (
          <SuperuserButton
            until={chat.superuserUntil}
            t={t}
            onToggle={(on) => api.setSuperuser(task, chat.id, on).catch(say)}
          />
        )}
      </nav>

      {busyChats > 1 && (
        <p className="cp-parallel" role="note">
          <Icon name="alert-triangle" /> {fill(t.chat.panel.parallel, { n: busyChats })}
        </p>
      )}
      {!ready && !isProject && (
        <div className="cp-no-worktree">
          <Icon name="tree" />
          <span>{t.chat.panel.noWorktree}</span>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onCreateWorktree(task.issue)}><Icon name="tree" /> {t.chat.panel.createWorktree}</button>
        </div>
      )}

      <div
        className="messages cp-messages"
        ref={scrollRef}
        onScroll={onScroll}
        role="log"
        aria-label={fill(t.chat.panel.logAria, { title: chat?.title ?? '', owner: ownerLabel })}
      >
        {chat && !thread.loaded && <p className="cp-empty" role="status">{t.chat.panel.loading}</p>}
        {messages.length === 0 && (!chat || thread.loaded) && (
          <p className="cp-empty">
            {isProject
              ? splitAround(t.chat.panel.emptyProject, { icon: '' }).map((part) => (
                part.hole ? <Icon key={part.key} name="pin" /> : <React.Fragment key={part.key}>{part.text}</React.Fragment>
              ))
              : t.chat.panel.emptyTask}
          </p>
        )}
        {messages.flatMap((m, i) => [
          // After the pinned ones, where the messages not loaded yet belong.
          i === thread.pins.length && missing(thread) > 0 && (
            <button key="earlier" type="button" className="btn btn-sm cp-earlier" disabled={thread.loadingEarlier} onClick={loadEarlier}>
              {thread.loadingEarlier ? t.chat.panel.loadingEarlier : plural(missing(thread), t.chat.panel.loadEarlier)}
            </button>
          ),
          // Siblings in the same flat list, never a wrapper: a Fragment that
          // appears and disappears with the divider changes the element type,
          // and React would throw away an open activity tree with its state.
          // Keyed by the message it opens, not by its day: two stamps out of
          // order would name the same day twice and collide.
          dividers[i] && <DayDivider key={`day-${m.id ?? i}`} label={dividers[i].label} />,
          (m.role === 'activity'
          ? <ActivityGroup key={m.id ?? i} activity={m} owner={task} chatId={chat?.id} />
          : m.role === 'plan' && m.scope === 'task'
            ? <TaskPlanBubble key={m.id ?? i} message={m} task={task} onReview={onReviewTaskPlan} />
          : m.role === 'auth'
            ? <LoginCard key={m.id ?? i} machine={m.machine ?? task.machine} onRenew={onRenewLogin} />
          : m.role === 'question' || m.role === 'plan'
            ? <PendingBubble key={m.id ?? i} message={m} pending={pending} onOpen={() => setDismissedId(null)} />
            : m.board?.kind === 'prRequest'
            ? <ReviewWaitingBubble key={m.id ?? i} m={m} task={task} onDecide={onDecideRequest} />
            : m.board?.kind === 'prAutoApplied'
            ? <AutoAppliedBubble key={m.id ?? i} m={m} onDecide={onDecideRequest} />
            : <MessageBubble
              key={m.id ?? i} m={m}
              onReply={ready ? (q) => { setQuote(q); composer.textareaRef.current?.focus(); } : null}
              onAsk={ready ? askPending : null} last={m.id === lastClaudeId} idle={!chat?.busy && !chat?.blocked && !pending}
              askBusy={Boolean(chat?.busy) && !pending}
            />),
        ])}
        {chat?.busy && <ThinkingBubble task={task} chat={chat} pending={pending} onAnswer={() => setDismissedId(null)} />}
        {chat?.blocked && !chat.busy && (
          <BlockedBubble key={`${chat.id}-${chat.blocked.at}`} blocked={chat.blocked} messages={messages} onAuthorise={onAuthorise} />
        )}
      </div>
      {!atEnd && (
        <div className="to-end-anchor">
          <button className="to-end btn btn-icon btn-sm" title={t.chat.panel.toEnd} aria-label={t.chat.panel.toEnd} onClick={toEnd}><Icon name="arrow-down" /></button>
        </div>
      )}

      <BackgroundStrip messages={messages} owner={task} chatId={chat?.id} />

      {showQuestion && (
        <QuestionDialog
          questions={pendingMessage.questions}
          source={pendingMessage.source ?? 'claude'}
          who={`${ownerLabel} · ${chat.title}`}
          preview={pendingMessage.preview ?? null}
          submitting={answering}
          attachOwner={task}
          autoRead={voiceOn && voiceSupported && heardLive.current.has(pendingMessage.id)}
          onSubmit={(answers, attached) => answer({ answers, ...(attached?.length ? { attachments: attached } : {}) })}
          onSkip={() => answer({ decision: 'skip' })}
          onDismiss={() => setDismissedId(pending.id)}
        />
      )}
      {showPlanReview && (
        <PlanReview
          plan={{ text: pendingMessage.plan, tasks: pendingMessage.tasks, waves: pendingMessage.waves, selected: pendingMessage.tasks.map((t) => t.id) }}
          who={`${ownerLabel} · ${chat.title}`}
          mode="review"
          busy={answering}
          onApprove={(selected) => answer({ decision: 'approve', selected })}
          onRevise={(feedback) => answer({ decision: 'revise', feedback })}
          onDismiss={() => setDismissedId(pending.id)}
        />
      )}
      {planOpen && chat?.plan && planMessage?.record && (
        <PlanReview
          plan={planMessage.record}
          who={`${ownerLabel} · ${chat.title}`}
          mode="progress"
          onStop={() => api.stopPlan(task, chat.id).catch(say)}
          onContinue={() => api.continuePlan(task, chat.id).catch(say)}
          onDismiss={() => setPlanOpen(false)}
        />
      )}

      {quote && (
        <div className="cp-quote" role="note">
          <span className="cp-quote-text">
            <span className="cp-quote-who"><Icon name="reply" /> {fill(t.chat.panel.replyingTo, { who: quote.who })}{timeOf(quote.ts) ? ` · ${timeOf(quote.ts)}` : ''}</span>
            <span className="cp-quote-excerpt">{excerptOf(quote.text)}</span>
          </span>
          <button type="button" className="btn btn-close btn-xs" aria-label={t.chat.panel.removeQuote} title={t.chat.panel.removeQuote}
            onClick={() => setQuote(null)}><Icon name="x" /></button>
        </div>
      )}

      {files.length > 0 && (
        <div className="cp-files">
          {files.map((f, i) => (
            <span className="cp-file" key={i}>
              <Icon name="paperclip" /> <span className="cp-file-name">{f.name}</span> <em>{Math.round(f.size / 1024)} KB</em>
              <button type="button" className="btn btn-close btn-xs" aria-label={t.chat.panel.removeFile} title={t.chat.panel.removeFile} onClick={() => attachments.remove(i)}><Icon name="x" /></button>
            </span>
          ))}
        </div>
      )}

      {/* A phone has no tooltips, so an unusable mic has to say why on screen. */}
      {ready && !micSupport.ok && <p className="dictation-error"><Icon name="mic" /> {micSupport.reason}</p>}
      {dictation.error && <p className="dictation-error" role="alert">{dictation.error}</p>}
      {dictation.notice && <p className="dictation-error dictation-notice" role="status">{dictation.notice}</p>}
      <MicStandby listening={dictation.listening} />

      <div className="cp-composer">
        {/* The grip goes inside the box it resizes, hanging from its top edge. */}
        <div className="cp-box">
          {ready && (
            <div
              className={`composer-grip ${composer.pinned ? 'is-pinned' : ''}`}
              role="separator"
              aria-label={t.chat.panel.gripLabel}
              title={t.chat.panel.gripTitle}
              onPointerDown={composer.startResize}
              onDoubleClick={composer.reset}
            />
          )}
          <label htmlFor={promptId} className="cp-sr">{fill(t.chat.panel.promptLabel, { chat: chat?.title ?? t.chat.panel.promptChatFallback, owner: ownerLabel })}</label>
          {menuOpen && (
            <CommandMenu
              id={menuId}
              items={menuItems}
              active={Math.min(menuActive, Math.max(0, menuItems.length - 1))}
              loading={cmds.loading}
              complete={cmds.complete}
              onHover={setMenuActive}
              onPick={pickCommand}
            />
          )}
          <textarea
            id={promptId}
            className="cp-input"
            ref={composer.textareaRef}
            value={text}
            disabled={!ready}
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            aria-activedescendant={menuOpen && menuItems.length ? `${menuId}-${Math.min(menuActive, menuItems.length - 1)}` : undefined}
            placeholder={!ready
              ? t.chat.panel.placeholderNoWorktree
              : dictation.listening
                ? t.chat.listening
                : pending
                  ? (pending.source === 'board' || pending.kind !== 'question') ? t.chat.panel.placeholderPendingBoard : t.chat.panel.placeholderPending
                  : chat?.blocked
                    ? t.chat.panel.placeholderBlocked
                  : chat?.plan && ['running', 'asking'].includes(chat.plan.status)
                    ? t.chat.panel.placeholderPlanRunning
                    : chat?.busy
                      ? t.chat.panel.placeholderBusy
                      : chat?.planMode
                        ? t.chat.panel.placeholderPlanMode
                        : promptHint}
            onChange={(e) => setText(e.target.value)}
            onPaste={attachments.onPaste}
            onKeyDown={(e) => {
              // Typing over a dictation: the microphone steps aside (nothing else is
              // written), or its next result would put its words over what was typed.
              if (dictation.listening && typingKey(e)) {
                handsFree.end();
                dictation.abort();
              }
              // The command menu, while it is open, has the arrows, Enter, Tab and Esc.
              if (menuOpen && !e.nativeEvent.isComposing) {
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; } // i18n-ok: KeyboardEvent.key
                if (menuItems.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { // i18n-ok: KeyboardEvent.key
                  e.preventDefault();
                  const step = e.key === 'ArrowDown' ? 1 : -1; // i18n-ok: KeyboardEvent.key
                  setMenuActive((i) => (i + step + menuItems.length) % menuItems.length);
                  return;
                }
                if (menuItems.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) { // i18n-ok: KeyboardEvent.key
                  const row = menuItems[Math.min(menuActive, menuItems.length - 1)];
                  // The whole command is already typed: Enter sends it (falls through), it does not complete it again.
                  if (!(e.key === 'Enter' && typedInFull(row, text))) { // i18n-ok: KeyboardEvent.key
                    e.preventDefault();
                    pickCommand(row);
                    return;
                  }
                }
              }
              if (e.key !== 'Enter') return; // i18n-ok: KeyboardEvent.key
              // Dictation and an IME confirm their candidate with Enter: that
              // one is not a send, it is the text landing in the box.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              // Shift+Enter still breaks the line; Ctrl/⌘+Enter also sends.
              if (e.shiftKey && !e.ctrlKey && !e.metaKey) return;
              e.preventDefault();
              send();
            }}
          />
          {(text || files.length > 0 || dictation.listening) && (
            <button type="button" className="btn btn-icon btn-sm cp-clear" disabled={!ready}
              aria-label={t.chat.panel.clearDraft} title={t.chat.panel.clearDraftTitle}
              onClick={clearComposer}><Icon name="x" /></button>
          )}
          {cleared && (
            <div className="cp-undo" role="status">
              <span>{t.chat.panel.cleared}</span>
              <button type="button" className="btn btn-xs" onClick={undoClear}>{t.chat.panel.undo}</button>
            </div>
          )}
          <div className="cp-tools">
            <button type="button" className="btn btn-icon btn-sm cp-tool" disabled={!ready} title={t.chat.panel.attach} aria-label={t.chat.panel.attach}
              onClick={() => fileInput.current?.click()}><Icon name="paperclip" /></button>
            {/* Keeps the focus in the box (mousedown): the keys of the menu are the box's. */}
            <button type="button" className={`btn btn-icon btn-sm cp-tool cp-cmd-btn${menuOpen ? ' is-on' : ''}`} disabled={!ready}
              title={t.chat.panel.commandsTitle} aria-label={t.chat.panel.commands}
              aria-haspopup="listbox" aria-expanded={menuOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { if (menuOpen) closeMenu(); else openMenu(); composer.textareaRef.current?.focus(); }}><Icon name="slash" /></button>
            <input ref={fileInput} type="file" multiple hidden
              onChange={(e) => { addFiles([...e.target.files]); e.target.value = ''; }} />
            <MicButton
              className="cp-tool"
              listening={dictation.listening}
              hearing={dictation.hearing}
              support={micSupport}
              disabled={!ready}
              onToggle={() => {
                if (dictation.listening) handsFree.end();
                else if (handsFreePref && voiceOn && voiceSupported) handsFree.begin();
                dictation.toggle(text);
              }}
            />
            {voiceSupported && (
              <button type="button" className={`btn btn-icon btn-sm cp-tool speaker${voiceOn ? ' on' : ''}${speech.speaking ? ' speaking' : ''}`} disabled={!ready}
                aria-pressed={voiceOn} aria-label={voiceOn ? t.chat.panel.voiceOff : t.chat.panel.voiceOn}
                title={voiceOn ? t.chat.panel.voiceOffTitle : t.chat.panel.voiceOnTitle}
                onClick={toggleVoice}><Icon name={voiceOn ? 'volume' : 'volume-off'} /></button>
            )}
            {speech.speaking && (
              <button type="button" className="btn btn-icon btn-sm cp-tool speaker-stop"
                aria-label={t.chat.panel.voiceStop} title={t.chat.panel.voiceStopTitle}
                onClick={stopSpeaking}><Icon name="stop" /></button>
            )}
            {lastSpoken && !speech.speaking && (
              <button type="button" className="btn btn-icon btn-sm cp-tool speaker-replay" disabled={!ready}
                aria-label={t.chat.panel.voiceReplay} title={t.chat.panel.voiceReplayTitle}
                onClick={() => replay(lastSpoken.id, lastSpoken.spoken)}><Icon name="repeat" /></button>
            )}
            <span className="cp-hint">{t.chat.panel.keysHint}</span>
            <button type="button" className="btn btn-primary cp-send" onClick={send} disabled={!canSend} title={sendTitle}>
              {sending ? t.chat.panel.uploading : <><Icon name="arrow-up" /> <span>{t.chat.panel.send}</span></>}
            </button>
          </div>
        </div>
      </div>
      {creating && chat && (
        <CreateTaskDialog owner={task} chatId={chat.id} onClose={() => setCreating(false)} />
      )}
    </section>
    </VoiceReplayContext.Provider>
    </ChatPathsContext.Provider>
  );
}
