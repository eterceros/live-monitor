import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { sessionOptions, dispatch, stamped, resultAnswers, statsOf } from './claude.js';
import { captureTree, endCaptured } from './holders.js';
import { clampEffort, thinkingModesFor, effortOptionsFor } from './effort.js';

/**
 * A chat's live session: one `claude` process that stays up between prompts.
 *
 * It used to be one process per prompt, resumed from the transcript on disk.
 * That has two costs that grow with the conversation. Every prompt re-reads
 * the whole transcript before answering — the one for #942 is 12.9 MB, so that
 * chat starts slower with every message. And a one-shot process kills the
 * commands it sent to the background when its turn ends: a build launched
 * with `run_in_background` from a chat did not survive the reply.
 *
 * Driving the SDK with streaming input (`prompt` as an async iterable) keeps
 * the process alive: each pushed message is a turn, each turn ends with its
 * own `result`, and what runs in the background reports back between turns.
 *
 * Measured while building this: the CLI also starts turns *on its own* — when
 * a background command finishes it wakes the model to react — so results
 * cannot be matched to prompts by order. Each prompt carries a uuid and the
 * frames of the turn that answers it echo that uuid back; that is what a
 * result is matched against.
 *
 * The process still goes away when nobody is talking to it — after `idleMs`
 * of quiet — and the next prompt resumes the same transcript. The thread
 * survives; only the process is recycled. Quiet means quiet on both sides:
 * the timer counts from the last frame the process sent, not from the end of
 * our last prompt, and it does not run at all while the process has a turn
 * of its own going or a subagent / background command still out. On #937 it
 * counted from a prompt that a foreign result had closed in zero seconds,
 * and fifteen minutes later it killed two subagents in mid-implementation.
 */

export const DEFAULT_IDLE_MS = 15 * 60_000;

/** Seams: a test with a made-up pid must never end a real process. */
export const sessionHooks = { captureTree, endCaptured, graceMs: 1_000 };

const ending = new Set();   // process trees of closed sessions still on their way out

/**
 * Closes a local session without orphaning what it started: the tree is read
 * while the CLI is alive, the CLI is let go, and what is still there is ended.
 */
async function endTree(pid, shut) {
  let tree = [];
  try { tree = await sessionHooks.captureTree(pid); } catch (e) { console.warn(`[session] reading the process tree of ${pid}: ${e.message}`); }
  shut();
  if (!tree.length) return;
  await new Promise((r) => setTimeout(r, sessionHooks.graceMs));
  try { await sessionHooks.endCaptured(tree); } catch (e) { console.warn(`[session] ending the processes of ${pid}: ${e.message}`); }
}

/** A push queue the SDK can pull from. Ending it is how the process is told to exit. */
function inputQueue() {
  const items = [];
  let waiter = null;
  let ended = false;
  const wake = () => { const w = waiter; waiter = null; w?.(); };
  return {
    push(message) { if (!ended) { items.push(message); wake(); } },
    end() { ended = true; wake(); },
    async* [Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) { yield items.shift(); continue; }
        if (ended) return;
        await new Promise((resolve) => { waiter = resolve; });
      }
    },
  };
}

/** The ends a `task_updated` can tell, in the words of a `task_notification`. */
const TASK_ENDS = { completed: 'completed', failed: 'failed', killed: 'stopped' };

const lostEvent = (id, { run, status }) => ({ kind: 'task_lost', taskId: id, runId: run ?? null, status });

/**
 * The subagents and commands still out in one process, ambient ones aside.
 *
 * `background_tasks_changed` is a level: it replaces what is known, so a task
 * that left without a notification does not count forever. But it lists only
 * background tasks, and its order against `task_started` is unspecified, so a
 * task no level has listed yet is not dropped for being absent from one; it
 * waits for its own notification, or for `prune`.
 *
 * A resumed task keeps its id and gets a new run. Run ids sort in the order the
 * runs opened (plain string comparison), which is how a late frame is told.
 *
 * `update` returns what the chat's rows have to know and no other frame says:
 * - `task_lost`: a level listed the task, a later one does not, and no
 *   notification came. `status` is the end a `task_updated` told, if any. The
 *   notification may still arrive after it, and then it is the one to believe.
 * - `task_back`: a level lists that same run again.
 *
 * A paused task leaves the level and is not over: it is lost only if an end is
 * told, or if it leaves again after the level listed it running.
 */
class LiveTasks {
  #out = new Map();     // task id → { listed, foreground }
  #runs = new Map();    // task id → its latest run; outlives the task, so late frames are still known
  #level = null;        // how many tasks the last level listed; null before the first one
  #listed = new Map();  // task id → { run, status, paused, away }: in the last level, or paused and out of it
  #ended = new Map();   // task id → the last run a notification closed
  #lost = new Map();    // task id → { run, status }: told as lost, and nothing newer since
  get size() { return this.#out.size; }

  clear() {
    this.#out.clear();
    this.#runs.clear();
    this.#listed.clear();
    this.#ended.clear();
    this.#lost.clear();
    this.#level = null;
  }

  update(message) {
    if (message.type !== 'system') return [];
    if (message.subtype === 'background_tasks_changed') {
      const rows = message.tasks ?? [];
      const told = this.#compare(rows);
      this.#replace(rows);
      return told;
    }
    if (message.subtype === 'task_updated') this.#patch(message);
    else if (message.subtype === 'task_started' && !message.ambient) return this.#start(message);
    else if (message.subtype === 'task_notification' && !message.ambient) {
      this.#end(message);
      if (!this.#late(message)) {
        this.#remember(message);
        this.#out.delete(message.task_id);
      }
    }
    return [];
  }

  /**
   * Call when no turn is running. A foreground task blocks the agent that
   * started it, so with no turn and no background task none can be running:
   * its notification was lost.
   */
  prune() {
    if (this.#level !== 0) return;
    const left = [...this.#out.values()];
    if (left.every((t) => t.foreground)) this.#out.clear();
  }

  #late({ task_id: id, run_id: run }) {
    return Boolean(run) && this.#runs.has(id) && run < this.#runs.get(id);
  }

  #remember({ task_id: id, run_id: run }) {
    if (run) this.#runs.set(id, run);
  }

  #start(message) {
    const { task_id: id, run_id: run } = message;
    if (this.#late(message)) return [];
    const foreground = message.is_backgrounded === false;
    if (run && run === this.#runs.get(id)) {                 // a level listed it first, or it is already over
      // Lost before its start came: only now does its row know the task.
      const lost = this.#lost.get(id);
      return lost?.run === run ? [lostEvent(id, lost)] : [];
    }
    if (!run && this.#out.get(id)?.listed && !foreground) return [];
    this.#remember(message);
    this.#out.set(id, { listed: false, foreground });
    this.#lost.delete(id);
    // With no run ids the listed one cannot be told from this one, which is in no level yet.
    if (!run) this.#listed.delete(id);
    return [];
  }

  /** A notification: that run is told, whether or not a newer one has started. */
  #end({ task_id: id, run_id: run }) {
    if (run) this.#ended.set(id, run);
    for (const known of [this.#listed, this.#lost]) {
      const t = known.get(id);
      if (t && (!run || !t.run || t.run <= run)) known.delete(id);
    }
  }

  #patch({ task_id: id, run_id: run, patch }) {
    const task = this.#listed.get(id);
    if (!task || !patch?.status || (run && task.run && run !== task.run)) return;
    task.paused = patch.status === 'paused';
    task.status = TASK_ENDS[patch.status] ?? null;
  }

  /** What a new level says about the tasks earlier ones listed. */
  #compare(rows) {
    const told = [];
    const present = new Set(rows.map((t) => t?.task_id));   // ambient and late rows too: listed is listed
    for (const [id, task] of this.#listed) {
      if (present.has(id)) continue;
      if (!task.status && (task.paused || task.away)) { task.away = true; continue; }
      this.#listed.delete(id);
      this.#lost.set(id, task);
      told.push(lostEvent(id, task));
    }
    for (const t of rows) {
      if (!t?.task_id || this.#late(t)) continue;
      const { task_id: id, run_id: run } = t;
      if (run && run === this.#ended.get(id)) continue;     // a level from before its notification
      const lost = this.#lost.get(id);
      this.#lost.delete(id);
      if (lost && lost.run === run) told.push({ kind: 'task_back', taskId: id, runId: run ?? null });
      const known = this.#listed.get(id);
      if (known && known.run === run) known.away = false;
      else this.#listed.set(id, { run, status: null, paused: false, away: false });
    }
    return told;
  }

  #replace(rows) {
    const current = rows.filter((t) => t?.task_id && !this.#late(t));
    const active = current.filter((t) => !t.ambient);
    const ids = new Set(active.map((t) => t.task_id));
    for (const [id, task] of this.#out) if (task.listed && !ids.has(id)) this.#out.delete(id);
    for (const t of current) {
      this.#remember(t);
      if (t.ambient) this.#out.delete(t.task_id);
      else this.#out.set(t.task_id, { listed: true, foreground: false });
    }
    this.#level = active.length;
  }
}

export class ChatSession {
  #input = null;
  #query = null;
  #turn = null;         // { uuid, resolve, ctx, active } while a prompt is being answered
  #idle = null;
  #alive = false;
  #selfTurn = false;    // a turn the process started on its own is running
  #tasks = new LiveTasks();   // subagents and background commands still out
  #forkPending;
  // True from the moment a process is opened on an existing id until its first turn starts.
  #resumePending = false;
  #hooks;
  #canUseTool;
  #planModeInstructions;
  #settings;
  #tuning;              // effort, thinking, fastMode, fallbackModel, settingSources, available, onWarning, boardPlugins, design
  #queryFn;
  #runningEffort = null;    // the effort level the live process is running with (null: none sent)
  #runningThinking = null;  // the thinking the live process was OPENED with (null: none sent)
  #reopenPending = false;   // close the process once nothing of ours is in flight
  #pid = null;              // the local CLI's pid; a runner looks after its own
  #closed = new WeakSet();  // queries closed by us, whose late frames are nobody's

  /**
   * `resume` is where the conversation left off, `forkSession` makes the first
   * process branch it instead of appending to it. `onEvent` receives the same
   * events `runClaude` emits, plus `turn_start`/`turn_end` for every turn the
   * process runs — including the ones it starts by itself — and
   * `task_lost`/`task_back` (see `LiveTasks`).
   */
  constructor({
    machine = null, cwd, model, resume = null, forkSession = false, hooks = null,
    idleMs = DEFAULT_IDLE_MS, onEvent = null, queryFn = query, mcpServers = null,
    permissionMode = 'bypassPermissions', canUseTool = null, planModeInstructions = null, settings = null,
    effort, thinking, fastMode, fallbackModel, settingSources, available, onWarning, boardPlugins, design,
  }) {
    this.#tuning = { effort, thinking, fastMode, fallbackModel, settingSources, available, onWarning, boardPlugins, design };
    this.machine = machine;
    this.cwd = cwd;
    this.model = model;
    this.sessionId = resume;
    this.idleMs = idleMs;
    this.onEvent = onEvent;
    // `plan` keeps the process read-only until a plan is approved; the
    // switch changes it live, and a recycled process is born in it.
    this.permissionMode = permissionMode;
    this.#forkPending = Boolean(resume && forkSession);
    this.#hooks = hooks;
    this.#canUseTool = canUseTool;
    this.#planModeInstructions = planModeInstructions;
    this.#settings = settings;
    this.#queryFn = queryFn;
    this.mcpServers = mcpServers;
  }

  /** Resolves once every closed session's processes are gone. */
  static settled() { return Promise.all(ending); }

  /** True while a process is up. */
  get alive() { return this.#alive; }

  /** The effort level the live process runs with, or null (none sent, or no process). */
  get runningEffort() { return this.#alive ? this.#runningEffort : null; }

  /** The thinking the live process was opened with, or null (none sent, or no process). */
  get runningThinking() { return this.#alive ? this.#runningThinking : null; }

  /** True while a prompt of ours is being answered. */
  get busy() { return this.#turn !== null; }

  /** True while a turn the process started on its own is running. */
  get selfTurn() { return this.#selfTurn; }

  /** True while the process has work going that no prompt of ours is waiting on. */
  get working() { return this.#selfTurn || this.#tasks.size > 0; }

  /**
   * Sends one prompt and resolves with that turn's outcome, shaped like
   * `runClaude`'s. One turn at a time: the caller decides what a prompt that
   * arrives mid-turn means (for chats: it is handed over through a hook).
   */
  send(text) {
    if (this.#turn) return Promise.reject(new Error('This session is already answering a prompt'));
    if (!this.#alive) this.#open();
    this.#stopIdle();
    // Only the first turn of a process opened on an id is an SDK resume; later turns of the live process are not.
    const resumed = this.#resumePending;
    this.#resumePending = false;

    return new Promise((resolve) => {
      const uuid = randomUUID();
      const ctx = {
        onEvent: (ev) => this.onEvent?.(ev),
        machine: this.machine?.name ?? 'local',
        toolCounts: Object.create(null),
        sessionId: this.sessionId,
        resultText: '',
        ok: false,
        quota: false,
        requestedModel: this.model,
      };
      this.#turn = { uuid, resolve, ctx, active: false, startedMs: Date.now(), resumed, resumedFrom: this.sessionId ?? null };
      this.#input.push({
        type: 'user',
        uuid,
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        session_id: this.sessionId ?? '',
      });
    });
  }

  /**
   * The slash commands this session's CLI offers (`SlashCommand[]`: name,
   * description, argumentHint, aliases, builtin). A control request, not a
   * prompt: no turn, no cost. With no process up one is opened for it — the
   * next `send` reuses it — and the idle timer is armed so a list asked for
   * and never followed by a prompt does not leave a process behind for good.
   */
  async commands() {
    if (!this.#alive) this.#open();
    const q = this.#query;
    try {
      return await q.supportedCommands();
    } finally {
      this.#armIdle();
    }
  }

  /** Cuts the turn in flight. The process stays up for the next prompt. */
  async interrupt() {
    if (!this.#alive || !this.#query) throw new Error('There is no turn in progress');
    await this.#query.interrupt();
  }

  /** Changes the model from the next reply on, without restarting anything. */
  async setModel(model) {
    this.model = model;
    if (this.#alive && this.#query) await this.#query.setModel(model);
  }

  /**
   * Changes model, effort and thinking from the next reply on, hot where the
   * CLI allows it. The model switches in place (`setModel`) and the effort
   * level is re-applied (`applyFlagSettings`) only when the level the new model
   * will honour differs from the one the process runs with. Thinking is a
   * process option: when the thinking the process was OPENED with is not among
   * the new model's modes, the process is closed (now if nothing of ours is in
   * flight, else once it is) and the next `send` reopens it resuming the same
   * transcript with the new thinking. A key left `undefined` keeps its value.
   *
   * A thinking change that the running process does not have also reopens it.
   *
   * Resolves `{ reopened, effort, reason }`: whether the process was (or will be)
   * recycled, the effort level in force (null when none is sent), and why
   * (`'model'` the opened thinking clashes with the model, `'thinking'` the
   * requested thinking differs from the running one, null when not reopened).
   */
  async retune({ model, effort, thinking } = {}) {
    if (model !== undefined) this.model = model;
    const next = { ...this.#tuning };
    if (effort !== undefined) next.effort = effort;
    const prevThinking = this.#tuning.thinking;
    if (thinking !== undefined) next.thinking = thinking;
    this.#tuning = next;
    const available = next.available ?? [];
    const level = clampEffort(this.model, next.effort, available) ?? null;
    if (!this.#alive || !this.#query) return { reopened: false, effort: level, reason: null };

    if (model !== undefined) await this.#query.setModel(model);
    if (level !== this.#runningEffort) {
      await this.#query.applyFlagSettings?.({ effortLevel: level });
      this.#runningEffort = level;
    }

    const opened = this.#runningThinking?.type;
    const clash = Boolean(opened) && !thinkingModesFor(this.model, available).includes(opened);
    // A thinking change the process does not run yet also needs a new process:
    // thinking is an open-time option and cannot be switched live.
    const changed = thinking !== undefined && JSON.stringify(thinking ?? null) !== JSON.stringify(prevThinking ?? null);
    let differs = false;
    if (changed && !clash) {
      const wanted = effortOptionsFor({ model: this.model, thinking: next.thinking, available }).options.thinking ?? null;
      differs = JSON.stringify(wanted) !== JSON.stringify(this.#runningThinking ?? null);
    }
    const reopen = clash || differs;
    if (reopen) {
      this.#reopenPending = true;
      this.#reopenIfQuiet();
    }
    return { reopened: reopen, effort: level, reason: clash ? 'model' : differs ? 'thinking' : null };
  }

  /** Effort only; the same path as `retune`. */
  setEffort(effort) {
    return this.retune({ effort });
  }

  /** Applies a pending reopen as soon as no prompt of ours and no process work is out. */
  #reopenIfQuiet() {
    if (!this.#reopenPending || !this.#alive || this.busy || this.working) return;
    this.close();
  }

  /**
   * Switches between reading-only (`plan`) and working (`bypassPermissions`)
   * in place: a running turn changes behaviour at its next tool call, and the
   * next process is born in the new mode.
   */
  async setPermissionMode(mode) {
    this.permissionMode = mode;
    if (this.#alive && this.#query) await this.#query.setPermissionMode(mode);
  }

  /** Ends the process. The transcript on disk is what the next `send` resumes. */
  close() {
    this.#stopIdle();
    this.#reopenPending = false;
    if (!this.#alive) return;
    this.#alive = false;
    const input = this.#input;
    const q = this.#query;
    const pid = this.#pid;
    this.#pid = null;
    if (q) this.#closed.add(q);
    const shut = () => {
      input?.end();
      try { q?.close?.(); } catch { /* already gone */ }
    };
    if (pid) {
      const done = endTree(pid, shut);
      ending.add(done);
      done.finally(() => ending.delete(done));
    } else shut();
    // A turn in flight cannot finish any more; say so instead of hanging it.
    this.#settle('la sesión se cerró con el turno a medias');
    this.#selfTurn = false;
    this.#tasks.clear();
    this.#announceClosed();
  }

  /**
   * Once per process, whichever way it went — closed for idling, or died.
   * Whatever was still running in it (a background build, a subagent) can no
   * longer report, and the listener has trees to mark accordingly.
   */
  #announcedClosed = false;
  #announceClosed() {
    if (this.#announcedClosed) return;
    this.#announcedClosed = true;
    this.onEvent?.({ kind: 'session_closed' });
  }

  #open() {
    this.#announcedClosed = false;   // a new process gets its own farewell
    this.#resumePending = Boolean(this.sessionId);
    this.#input = inputQueue();
    const options = sessionOptions({
      machine: this.machine, cwd: this.cwd, model: this.model, resume: this.sessionId,
      forkSession: this.#forkPending, hooks: this.#hooks, mcpServers: this.mcpServers,
      permissionMode: this.permissionMode, canUseTool: this.#canUseTool,
      planModeInstructions: this.#planModeInstructions, settings: this.#settings,
      ...this.#tuning,
    });
    // The fork is a property of the first process: once it has its own id,
    // every later process resumes that id plain.
    this.#forkPending = false;
    this.#runningEffort = options.effort ?? null;
    this.#runningThinking = options.thinking ?? null;
    this.#pid = null;
    // Not in `sdk.d.ts` (see `runClaude`); only a CLI spawned here reports it.
    options.onProcessSpawned = (pid) => { this.#pid = pid; };
    this.#query = this.#queryFn({ prompt: this.#input, options });
    this.#alive = true;
    this.#pump(this.#query);
  }

  async #pump(q) {
    // Between turns nothing of ours is in flight, yet the process still talks:
    // background work reporting, and the turns it starts by itself to react to
    // it. Those go to the same listener, credited to no prompt.
    const idle = { onEvent: (ev) => this.onEvent?.(ev), machine: this.machine?.name ?? 'local', toolCounts: Object.create(null), requestedModel: this.model };
    try {
      for await (const message of q) {
        if (this.#closed.has(q)) continue;
        const turn = this.#turn;
        if (turn && stamped(message, turn.uuid)) turn.active = true;
        const mine = message.type === 'result'
          ? Boolean(turn) && this.#answers(message, turn)
          : Boolean(turn?.active);
        const ctx = mine ? turn.ctx : idle;

        dispatch(message, ctx);
        if (ctx.sessionId) this.sessionId = ctx.sessionId;

        if (message.type === 'system' && message.subtype === 'init') {
          this.#selfTurn = !turn;
          this.onEvent?.({ kind: 'turn_start', own: Boolean(turn) });
        } else if (message.type === 'result') {
          this.#selfTurn = false;
          this.onEvent?.({ kind: 'turn_end', own: mine });
          if (mine) this.#finish();
        }
        for (const ev of this.#tasks.update(message)) this.onEvent?.(ev);
        if (!this.#turn && !this.#selfTurn) this.#tasks.prune();
        // Every frame is a sign of life; only real quiet counts towards idling.
        this.#armIdle();
        this.#reopenIfQuiet();
      }
    } catch (e) {
      if (!this.#closed.has(q)) this.#settle(e.message);
    } finally {
      // `close` already said goodbye, and a newer process may own the turn now.
      if (this.#closed.has(q)) return;
      if (this.#query === q) {
        this.#pid = null;
        this.#alive = false;
        this.#query = null;
        this.#selfTurn = false;
        this.#tasks.clear();
      }
      this.#settle('el proceso de la sesión terminó sin responder');
      this.#announceClosed();
    }
  }

  /**
   * Whether a result closes our turn. The rule itself lives in `claude.js`
   * (`resultAnswers`): the phases need the same seal, and one rule read two
   * ways is how the two drift apart.
   */
  #answers(result, turn) {
    return resultAnswers(result, turn.uuid);
  }

  #finish() {
    const turn = this.#turn;
    if (!turn) return;
    this.#turn = null;
    const { ctx } = turn;
    turn.resolve({
      ok: ctx.ok, quota: Boolean(ctx.quota), sessionId: this.sessionId, resultText: ctx.resultText, toolCounts: ctx.toolCounts,
      stats: this.#statsOf(turn),
    });
    this.#armIdle();
  }

  /** Timing and cost of one turn. Never throws: a stats bug must not lose the turn's answer. */
  #statsOf(turn) {
    try {
      return statsOf(turn.ctx, { ms: Date.now() - turn.startedMs, resumed: turn.resumed, resumedFrom: turn.resumedFrom });
    } catch {
      return null;
    }
  }

  /** Resolves a turn that will never get its `result`. No-op when there is none. */
  #settle(error) {
    const turn = this.#turn;
    if (!turn) return;
    this.#turn = null;
    this.onEvent?.({ kind: 'error', error });
    turn.resolve({ ok: false, quota: Boolean(turn.ctx.quota), sessionId: this.sessionId, resultText: '', toolCounts: turn.ctx.toolCounts, error, stats: this.#statsOf(turn) });
  }

  /**
   * (Re)starts the quiet timer, unless there is nothing quiet about the
   * process: a prompt of ours pending, a turn of its own, or a task still out.
   */
  #armIdle() {
    this.#stopIdle();
    if (!this.idleMs || !this.#alive) return;
    if (this.#turn || this.working) return;
    this.#idle = setTimeout(() => this.close(), this.idleMs);
    this.#idle.unref?.();
  }

  #stopIdle() {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
  }
}
