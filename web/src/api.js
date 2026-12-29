import { authHeaders, withToken } from './token.js';
import { viewMessage, shouldSend } from './viewReport.js';
import { noteBoardTime } from './boardClock.js';
import { createBoardLink, fetchSnapshot, readText, whileMoving } from './loadGuard.js';

// The view this browser last wanted the server to know, and the last one that
// went out on the current socket (reset on every reconnect, so it is resent).
let wantedView = null;
let sentView = null;
let liveSocket = null;

function flushView() {
  if (!wantedView || liveSocket?.readyState !== WebSocket.OPEN) return;
  if (!shouldSend(sentView, wantedView)) return;
  sentView = wantedView;
  liveSocket.send(JSON.stringify(wantedView));
}

/**
 * Tell the server which project is on screen and whether the tab is visible.
 * Sends at once when the socket is open; `open` sends it again after a reconnect.
 */
export function reportView(project, visible = typeof document === 'undefined' || document.visibilityState === 'visible') {
  wantedView = viewMessage(project, visible);
  flushView();
}

// The language this browser reads in: what the board writes its proposals in.
let wantedLanguage = null;
function flushLanguage() {
  if (wantedLanguage && liveSocket?.readyState === WebSocket.OPEN) liveSocket.send(JSON.stringify({ type: 'language', language: wantedLanguage }));
}
export function reportLanguage(language) {
  wantedLanguage = language;
  flushLanguage();
}

/** One handler per message type, plus `onStatus(up)` and `onLoadState('slow' | 'ok' | 'failed')`. */
export function connectWs(handlers) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const link = createBoardLink({
    handlers,
    // `snap=0`: the snapshot comes over HTTP, the socket only brings changes.
    connect: () => {
      liveSocket = new WebSocket(withToken(`${proto}://${location.host}/ws?snap=0`));
      sentView = null;
      return liveSocket;
    },
    load: (signal, onProgress) => fetchSnapshot('/api/tasks', authHeaders(), { signal, onProgress }),
    onOpen: () => { flushView(); flushLanguage(); },
    onData: (data) => noteBoardTime(data, Date.now()),
  });

  return {
    // `project` and `issue` travel as two fields, never as a composite key:
    // the server composes the key itself (`keys.js`, WebSocket section).
    // `owner` is a task, or a project-chat holder summary: a holder has no
    // issue, it travels as `owner: 'project'` plus its machine.
    sendChat(owner, chatId, text, attachments = [], { voice = false } = {}) {
      const { socket } = link;
      if (socket?.readyState !== WebSocket.OPEN) return;
      const msg = owner.kind === 'project'
        ? { type: 'chat', project: owner.project, owner: 'project', machine: owner.machine, chatId, text, attachments }
        : { type: 'chat', project: owner.project, issue: owner.issue, chatId, text, attachments };
      // Voice mode is this browser's choice: the board only adds the rule to a message that says so.
      if (voice) msg.voice = true;
      socket.send(JSON.stringify(msg));
    },
    close: () => link.close(),
  };
}

/** Client-side ceilings, so a hung request can never keep a spinner on forever. */
export const POLL_TIMEOUT_MS = 15 * 1000; // the server answers 202 at once; the cycle runs on in the background
export const GIT_TIMEOUT_MS = 2 * 60 * 1000;

async function send(url, body, method = 'POST', timeoutMs = 0) {
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(url, {
      method,
      signal: ctl?.signal,
      headers: { ...authHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (e?.name === 'AbortError') { const te = new Error('timeout'); te.timeout = true; throw te; }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // The payload travels with the error: a refusal can carry what the caller
    // needs to ask a follow-up question, like which files are uncommitted.
    const e = new Error(data.error ?? res.statusText);
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

/**
 * A GET that fails the way `send` fails: an `Error` carrying `.status` and
 * `.data`, so the caller can tell a refusal (403 from a phone) from a real
 * breakage without parsing the message. An answer cut half way, or a proxy's
 * page, fails too: the callers read fields a `{}` would not have.
 */
async function get(url) {
  const res = await fetch(url, { headers: authHeaders() });
  const data = await res.json().catch((e) => { if (res.ok) throw e; return {}; });
  if (!res.ok) {
    const e = new Error(data.error ?? res.statusText);
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

/**
 * `get` for an answer that can take long on a weak link: it can be abandoned
 * (`signal`), says when bytes arrive (`onProgress`) and gives up only when they stop.
 */
function getMoving(url, opts) {
  return whileMoving(async (signal, moved) => {
    const res = await fetch(url, { headers: authHeaders(), signal });
    moved();
    const text = await readText(res, moved);
    let data = {};
    try { data = JSON.parse(text); } catch (e) { if (res.ok) throw e; }
    if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
    return data;
  }, opts);
}

/**
 * A task's URL prefix. The composite key `<project>#<issue>` never travels in
 * a URL — `#` starts the fragment — so the two halves are separate segments.
 */
const T = (project, issue) => `/api/projects/${encodeURIComponent(project)}/tasks/${issue}`;
const SR = (project) => `/api/projects/${encodeURIComponent(project)}/start-recipe`;

/**
 * The URL prefix of a chat's owner: a task, or a project-chat holder summary
 * (`kind: 'project'`, no issue). Every chat call below takes the owner.
 */
const B = (owner) => (owner.kind === 'project'
  ? `/api/projects/${encodeURIComponent(owner.project)}/project-chats/${encodeURIComponent(owner.machine)}`
  : T(owner.project, owner.issue));

const LG = (machine) => `/api/machines/${encodeURIComponent(machine)}`;

// GET without a body, POST with one; the ticket (when there is one) goes in a header.
async function loginCall(url, ticket, body) {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...authHeaders(),
      ...(ticket ? { 'x-login-ticket': ticket } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
  return data;
}

export const api = {
  tasks: () => get('/api/tasks'),
  // The registry behind the project selector. The snapshot already carries it;
  // this is for a refresh after an import.
  projects: () => get('/api/projects'),
  // Importing a project: the checkout path is the only thing the board cannot
  // deduce. Anything else sent is an answer to something it could not deduce.
  createProject: (body) => send('/api/projects', body),
  // Restricted: the project stays registered but is hidden from the picker's
  // default list. Removing it only unregisters; its data stays on disk.
  setProjectRestricted: (id, restricted) => send(`/api/projects/${encodeURIComponent(id)}/restricted`, { restricted: !!restricted }),
  leftovers: () => get('/api/leftovers'),
  leftoverSize: (id) => send('/api/leftovers/size', { id }),
  deleteLeftover: (id, force) => send('/api/leftovers/delete', { id, force }),
  removeProject: (id) => send(`/api/projects/${encodeURIComponent(id)}`, undefined, 'DELETE'),
  // How the board starts a project's app: the recipe in force and the one its
  // files suggest. `stack: null` removes the project's own.
  // `query`: the answers to the analysis' questions (`front`, `compose`, `lockfile`), or `last` for
  // the last look at the files. `replace` allows writing over another recipe. `what` is a recipe
  // (`{ stack }`), or one the server keeps by the `{ hash }` it was shown with.
  startRecipe: (id, query = {}) => get(`${SR(id)}?${new URLSearchParams(query)}`),
  saveStartRecipe: (id, what, replace = false) => send(SR(id), { ...what, replace }),
  saveTeamRecipe: (id, what, replace = false) => send(`${SR(id)}/team`, { ...what, replace }),
  // `{ values: { NAME: text }, generate: [NAME], replace }`: kept on the machine, and never sent back.
  saveRecipeValues: (id, body) => send(`${SR(id)}/values`, body),
  // One trial, asked for only after the person accepted it.
  tryStartRecipe: (id, what) => send(`${SR(id)}/try`, { ...what, accept: true }),
  startTrial: (id) => get(`${SR(id)}/try`),
  cancelStartTrial: (id) => send(`${SR(id)}/try`, undefined, 'DELETE'),
  // The AI writes the recipe and the board tries it, up to three times.
  startRecipeAi: (id, what = {}) => send(`${SR(id)}/ai`, { ...what, accept: true }),
  recipeAi: (id) => get(`${SR(id)}/ai`),
  acceptRecipeAi: (id, hash) => send(`${SR(id)}/ai/accept`, { hash }),
  cancelRecipeAi: (id) => send(`${SR(id)}/ai`, undefined, 'DELETE'),
  // The GitHub accounts `gh` has a session for, and the one a project works
  // as (`null`: the active account). The answer may carry `warnings`.
  ghAccounts: (repoPath = null) => get(`/api/gh-accounts${repoPath ? `?repoPath=${encodeURIComponent(repoPath)}` : ''}`),
  setProjectGhAccount: (id, ghUser, assignee) => send(`/api/projects/${encodeURIComponent(id)}/gh-account`, {
    ghUser, ...(assignee ? { assignee } : {}),
  }),
  // Walking the board machine's disk to find that checkout. Without a path it
  // answers the roots; every entry carries its own absolute path, so nobody
  // here ever joins a name to a folder. Only loopback may ask: from a phone it
  // refuses with 403, and the dialog simply does not offer the browser.
  browse: (path = null) => get(`/api/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  log: (project, issue) => get(`${T(project, issue)}/log`),
  // The newest messages of a chat (`paged`: `{ chat, earlier: { count, pinned, paths } }`):
  // everything since the message `from`, or the page before the message `before`.
  chat: (owner, chatId, { from, before, signal, onProgress } = {}) => {
    const query = Object.entries({ chatId, paged: 1, from, before }).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    return getMoving(`${B(owner)}/chat${query ? `?${query}` : ''}`, { signal, onProgress });
  },
  createChat: (owner, forkFrom = null) => send(`${B(owner)}/chats`, { forkFrom }),
  closeChat: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/close`),
  reopenChat: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/reopen`),
  deleteChat: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/delete`),
  // Empties a conversation, messages and the model's context: `{ cleared, messages }`.
  clearChat: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/clear`),
  // The slash commands the chat can type: `{ commands: [{ name, description, argumentHint, aliases, source }], complete }`.
  chatCommands: (owner, chatId) => get(`${B(owner)}/chats/${chatId}/commands`),
  stopChat: (owner, chatId) => send(`${B(owner)}/chat/stop`, { chatId }),
  // Model, effort and thinking are per chat. `fields` carries only the keys to
  // write (always the current `model` among them): a key left out keeps its value.
  setModel: (owner, chatId, fields) => send(`${B(owner)}/model`, { chatId, ...fields }),
  // A subagent's calls from its transcript: fill the tree, or load the earlier ones.
  backfillAgent: (owner, chatId, toolUseId) => send(`${B(owner)}/chats/${chatId}/agents/${encodeURIComponent(toolUseId)}/backfill`),
  agentCalls: (owner, chatId, toolUseId) => fetch(`${B(owner)}/chats/${chatId}/agents/${encodeURIComponent(toolUseId)}/calls`, { headers: authHeaders() })
    .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error ?? r.statusText); return d; }),
  // The detail the server kept: a finished activity item arrives `cold: true`
  // without its output, command, children or text, and this brings them.
  // `{ detail }`; 404 when it is gone.
  activityDetail: (owner, chatId, itemId) => get(
    `${B(owner)}/chats/${encodeURIComponent(chatId)}/activity/${encodeURIComponent(itemId)}/detail`,
  ),
  // A background task of that chat, stopped the only way the board can: by
  // asking the session for a TaskStop.
  stopBackground: (owner, chatId, itemId) => send(`${B(owner)}/chats/${chatId}/background/${encodeURIComponent(itemId)}/stop`),
  // Renaming a conversation, for both owners: `{ id, title }`.
  renameChat: (owner, chatId, title) => send(`${B(owner)}/chats/${chatId}/rename`, { title }),
  // A project chat's holder, and «📌 Crear tarea»: the draft (English title and
  // body, written from the conversation) and the issue created from the edited one.
  holder: (project, machine) => get(`/api/projects/${encodeURIComponent(project)}/project-chats/${encodeURIComponent(machine)}`),
  draftIssue: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/draft-issue`),
  createIssue: (owner, chatId, { title, body }) => send(`${B(owner)}/chats/${chatId}/create-issue`, { title, body }),
  // What a chat is waiting on: a question (answers | skip) or a plan (approve + selected | revise + feedback).
  answer: (owner, chatId, body) => send(`${B(owner)}/chats/${chatId}/answer`, body),
  setPlanMode: (owner, chatId, on) => send(`${B(owner)}/chats/${chatId}/plan-mode`, { on }),
  setSuperuser: (owner, chatId, on) => send(`${B(owner)}/chats/${chatId}/superuser`, { on }),
  stopPlan: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/plan/stop`),
  continuePlan: (owner, chatId) => send(`${B(owner)}/chats/${chatId}/plan/continue`),
  // What a task (a pipeline session, or the board) is waiting on.
  answerTask: (project, issue, body) => send(`${T(project, issue)}/answer`, body),
  setApprovePlan: (project, issue, mode) => send(`${T(project, issue)}/approve-plan`, { mode }),
  // «Cerrar huecos»: 'auto' | 'on' | 'off', like the plan switch.
  setFixGaps: (project, issue, mode) => send(`${T(project, issue)}/fix-gaps`, { mode }),
  setFullTests: (project, issue, mode) => send(`${T(project, issue)}/full-tests`, { mode }),
  setResolveConflicts: (project, issue, mode) => send(`${T(project, issue)}/resolve-conflicts`, { mode }),
  setDesign: (project, issue, on) => send(`${T(project, issue)}/design`, { on }),
  setPlanChangeApproval: (project, issue, mode) => send(`${T(project, issue)}/plan-change-approval`, { mode }),
  // Model and effort per role, for the board's «Modelos» section.
  tuning: () => get('/api/tuning'),
  timings: (project, issue) => get(`${T(project, issue)}/timings`),
  // The Browser QA / demo executions of a task, newest first; `kind` is 'qa' or 'demo'.
  runs: (project, issue, kind = null) => get(`${T(project, issue)}/runs${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`),
  metrics: (project) => get(project ? `/api/projects/${encodeURIComponent(project)}/metrics` : '/api/metrics'),
  setTuning: (patch) => send('/api/tuning', patch),
  // Who can review a project's PRs (the reviewer dialog's search).
  reviewers: (project, q = '', exclude = null) => get(
    `/api/projects/${encodeURIComponent(project)}/reviewers?q=${encodeURIComponent(q)}${exclude ? `&exclude=${encodeURIComponent(exclude)}` : ''}`,
  ),
  // The project's reviewer setting, without touching any PR:
  // `{ reviewer?: login|null, noReviewer?: boolean }` → `{ project }`.
  setProjectReviewer: (project, body) => send(`/api/projects/${encodeURIComponent(project)}/reviewer`, body),
  decidePlan: (project, issue, body) => send(`${T(project, issue)}/plan/decide`, body),
  uploadAttachment: (owner, file) => send(`${B(owner)}/attachments`, file),
  demo: (project, issue) => get(`${T(project, issue)}/demo`),
  generateDemo: (project, issue) => send(`${T(project, issue)}/demo`),
  qa: (project, issue) => get(`${T(project, issue)}/qa`),
  runQa: (project, issue) => send(`${T(project, issue)}/qa/run`),
  runQaPhone: (project, issue) => send(`${T(project, issue)}/qa/phone`),
  stopQa: (project, issue) => send(`${T(project, issue)}/qa/stop`),
  setBrowserQa: (project, issue, mode) => send(`${T(project, issue)}/browser-qa`, { mode }),
  // The demo phase, per task: 'auto' | 'on' | 'off'. `auto` follows the
  // project's setting; the card's switch only ever writes 'on' or 'off'.
  setDemo: (project, issue, mode) => send(`${T(project, issue)}/demo-mode`, { mode }),
  // The accessibility check without AI; `body`: { pages: string[], language }.
  a11y: (project, issue) => get(`${T(project, issue)}/a11y`),
  runA11y: (project, issue, body) => send(`${T(project, issue)}/a11y/run`, body),
  a11yShotUrl: (project, issue, run, name) => withToken(`${T(project, issue)}/a11y/${encodeURIComponent(run)}/${encodeURIComponent(name)}`),
  // `runId`: the QA pass that recorded the file. Every pass writes the same
  // file names and the server caches evidence for an hour, so without it a
  // re-run would show the previous run's bytes. `withToken` appends with `&`.
  qaEvidenceUrl: (project, issue, rel, runId = null) => withToken(`${T(project, issue)}/qa/evidence/${rel.split('/').map(encodeURIComponent).join('/')}${runId ? `?run=${encodeURIComponent(runId)}` : ''}`),
  // `opts`: { force, reviewer, noReviewer, always }. A project with no reviewer
  // answers `{ needsReviewer: true, suggested, excludeLogin }` and does nothing.
  ready: (project, issue, opts = {}) => send(`${T(project, issue)}/ready`, {
    force: opts.force === true,
    ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
    ...(opts.noReviewer ? { noReviewer: true } : {}),
    ...(opts.always ? { always: true } : {}),
  }),
  retry: (project, issue) => send(`${T(project, issue)}/retry`),
  // «Detener»: 409 when the task has no pipeline run to stop.
  stopTask: (project, issue) => send(`${T(project, issue)}/stop`),
  // An empty repository: writes an initial commit on the base branch and pushes
  // it. The server refuses without `confirm: true`, so a stray call writes nothing.
  bootstrapRepo: (project, issue) => send(`${T(project, issue)}/bootstrap-repo`, { confirm: true }),
  // Changes a project's base branch live (a worktree that failed for its base).
  // `body`: { baseBranch, issue? } — with `issue`, that task is retried. A 409
  // `base_not_on_remote` carries `data.remoteHeads`.
  changeBaseBranch: (project, body) => send(`/api/projects/${encodeURIComponent(project)}/base-branch`, body),
  // A PR that could not be published: the corrected title, and the body when
  // the dialog loaded one, publish it and the run goes on from there. A 400
  // comes back with `problems`, the reasons the control refused it. With no
  // `body` the server keeps the one it would have used.
  publishPr: (project, issue, title, body, tests) =>
    send(`${T(project, issue)}/pr`, { title, ...(body == null ? {} : { body }), ...(tests ? { tests } : {}) }),
  // «Publicar PR» of a task in «Lista en local». A 409 `TESTS_STALE` asks for `tests`: 'now' or 'first'.
  publishLocal: (project, issue, tests) => send(`${T(project, issue)}/publish`, tests ? { tests } : {}),
  // The parked PR as the server would publish it, `{ title, body }`, signature
  // left out. The body travels only here, never with the task.
  prDraft: (project, issue) => get(`${T(project, issue)}/pr/draft`),
  // Closing an issue with no PR, when the analysis concluded no change is
  // needed. Nothing reaches GitHub until `closeIssue`: drafting, discarding,
  // the repo's labels and checking a duplicate's number all stay on the board.
  // The draft's body travels only in the GET — the task's park carries every
  // other `closing` field but not that one.
  closeDraft: (project, issue) => get(`${T(project, issue)}/close/draft`),
  draftClose: (project, issue) => send(`${T(project, issue)}/close/draft`),
  discardClose: (project, issue) => send(`${T(project, issue)}/close/discard`),
  closeOptions: (project, issue) => get(`${T(project, issue)}/close/options`),
  verifyRef: (project, issue, ref) => get(`${T(project, issue)}/close/verify?ref=${encodeURIComponent(ref)}`),
  closeIssue: (project, issue, body) => send(`${T(project, issue)}/close`, body),
  acceptFix: (project, issue) => send(`${T(project, issue)}/accept-fix`),
  mergeMain: (project, issue) => send(`${T(project, issue)}/merge-main`),
  push: (project, issue) => send(`${T(project, issue)}/push`),
  // «Rebase + squash». `rewriteCheck` answers what would happen, or refuses with
  // a `code`; `rewriteMessage` waits for the agent that writes the commit message.
  rewriteCheck: (project, issue) => send(`${T(project, issue)}/rewrite/check`),
  rewriteMessage: (project, issue) => send(`${T(project, issue)}/rewrite/message`),
  rewrite: (project, issue, body) => send(`${T(project, issue)}/rewrite`, body),
  mergeHelp: (project, issue) => send(`${T(project, issue)}/merge-help`),
  // «🚀 Arrancar tarea»: the board works this task now, whatever autostart
  // says; a manual task stays manual and gets one run.
  startTask: (project, issue) => send(`${T(project, issue)}/start`),
  setMode: (project, issue, mode) => send(`${T(project, issue)}/mode`, { mode }),
  setMachine: (project, issue, machine) => send(`${T(project, issue)}/machine`, { machine }),
  machines: () => get('/api/machines'),
  models: () => get('/api/models'),
  // Refreshes only the project that is open; with none, the body is empty.
  pollNow: (project) => send('/api/poll', project ? { project } : undefined, 'POST', POLL_TIMEOUT_MS),
  cancelPoll: () => send('/api/poll/cancel', undefined, 'POST', POLL_TIMEOUT_MS),
  refreshGit: (project) => send('/api/git/refresh', project ? { project } : undefined, 'POST', GIT_TIMEOUT_MS),
  startCr: (project, issue) => send(`${T(project, issue)}/change-requests/start`),
  proposeCr: (project, issue, reviewId, body) => send(`${T(project, issue)}/change-requests/${reviewId}/propose`, body),
  decideCr: (project, issue, reviewId, decisions) => send(`${T(project, issue)}/change-requests/${reviewId}/decide`, { decisions }),
  // `action`: send | redraft | discard; `kind`: reply | issue.
  crFollowup: (project, issue, reviewId, kind, action, body) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/followups/${kind}/${action}`, body),
  setActiveCr: (project, issue, reviewId, active, acceptRisk = false) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/active`, acceptRisk ? { active, acceptRisk } : { active }),
  resolveCr: (project, issue, reviewId, force = false, requestReview = true) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/resolve`, { force, requestReview }),
  draftCrAnswer: (project, issue, reviewId) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/draft-answer`),
  publishCrAnswer: (project, issue, reviewId) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/publish-answer`),
  draftCrReplies: (project, issue, reviewId, language) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/draft-replies`, { language }),
  // One drafted reply: `patch` is `{ decision?, body? }`; `rewrite` and `explain` answer through the task broadcast.
  saveCrReply: (project, issue, reviewId, threadId, patch) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/replies/${encodeURIComponent(threadId)}`, patch),
  rewriteCrReply: (project, issue, reviewId, threadId, body) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/replies/${encodeURIComponent(threadId)}/rewrite`, body),
  explainCrReply: (project, issue, reviewId, threadId, body) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/replies/${encodeURIComponent(threadId)}/explain`, body),
  discardCrReplies: (project, issue, reviewId) =>
    send(`${T(project, issue)}/change-requests/${reviewId}/discard-replies`),
  preview: () => get('/api/preview'),
  createWorktree: (project, issue) => send(`${T(project, issue)}/worktree`),
  deleteWorktree: (project, issue) => send(`${T(project, issue)}/worktree/delete`),
  startStack: (project, issue) => send(`${T(project, issue)}/stack/start`),
  stopStack: (project, issue) => send(`${T(project, issue)}/stack/stop`),
  // The task's app on a phone of the same network: what can be opened, open it, close it.
  // `wait`: answer once the class of each network (public, private) is known.
  phone: (project, issue, { wait = false } = {}) => get(`${T(project, issue)}/phone${wait ? '?wait=1' : ''}`),
  phoneOpen: (project, issue, choice) => send(`${T(project, issue)}/phone`, choice),
  phoneClose: (project, issue) => send(`${T(project, issue)}/phone/stop`),
  // Moving a task to another machine: what blocks it and what it would do, the
  // move itself, a retry or a discard of a failed one, and a kept worktree deleted.
  movePreflight: async (project, issue, to, { discardTargetLocal = false } = {}) => {
    const qs = `to=${encodeURIComponent(to)}${discardTargetLocal ? '&discardTargetLocal=1' : ''}`;
    const res = await fetch(`${T(project, issue)}/move/preflight?${qs}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
    return data;
  },
  // Putting a project on a runner (clone + install), or installing its
  // dependencies on the board's machine, and how that is going.
  prepareProject: (project, machine) => send(`/api/projects/${encodeURIComponent(project)}/machines/${encodeURIComponent(machine)}/prepare`),
  prepareStatus: async (project, machine) => {
    const res = await fetch(`/api/projects/${encodeURIComponent(project)}/machines/${encodeURIComponent(machine)}/prepare`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
    return data;
  },
  // Each machine's copy of a project: clone state, whether the project is
  // allowed there, and the remembered install answer.
  projectMachines: (project) => get(`/api/projects/${encodeURIComponent(project)}/machines`),
  retryClone: (project, machine) => send(`/api/projects/${encodeURIComponent(project)}/machines/${encodeURIComponent(machine)}/clone`),
  // `{ authorised?, install? }`; answers the machine's row.
  setMachineOptions: (project, machine, options) => send(`/api/projects/${encodeURIComponent(project)}/machines/${encodeURIComponent(machine)}/options`, options),
  // `{ [machine]: { take?, install? } }`, what the machines table confirmed;
  // answers `{ results, machines }`.
  applyMachines: (project, machines) => send(`/api/projects/${encodeURIComponent(project)}/machines/apply`, { machines }),
  // A project chat stopped because its runner may not take the project: run the
  // waiting message, or drop it. A chat is named by its `blocked.key` and `chatId`.
  resumeBlockedChat: ({ key, chatId }) => send('/api/chats/blocked/resume', { key, chatId }),
  discardBlockedChat: ({ key, chatId }) => send('/api/chats/blocked/discard', { key, chatId }),
  moveTask: (project, issue, body) => send(`${T(project, issue)}/move`, body),
  retryMove: (project, issue) => send(`${T(project, issue)}/move/retry`),
  discardMove: (project, issue) => send(`${T(project, issue)}/move/discard`),
  deletePlace: (project, issue, machine) => send(`${T(project, issue)}/places/${encodeURIComponent(machine)}/delete`),
  version: async () => {
    const res = await fetch('/api/version', { headers: authHeaders() });
    if (!res.ok) throw new Error(`version ${res.status}`);
    return res.json();
  },
  setRequestWaiting: (project, issue, reviewId, waiting) => send(`${T(project, issue)}/change-requests/${reviewId}/waiting`, { waiting }),
  dismissChangeRequest: (project, issue, reviewId) => send(`${T(project, issue)}/change-requests/${reviewId}/dismiss`),
  saveSettings: (patch) => send('/api/settings', patch),
  // A patch of the project's own overrides; a `null` value goes back to following the board.
  saveProjectSettings: (project, patch) => send(`/api/projects/${encodeURIComponent(project)}/settings`, patch),
  // Upgrading the Claude SDK, the CLI and the runners' code from the board.
  upgradeState: async ({ fresh = false } = {}) => {
    const res = await fetch(`/api/upgrade${fresh ? '?fresh=1' : ''}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
    return data;
  },
  requestUpgrade: ({ target, onlyLaptop = false }) => send('/api/upgrade', { target, onlyLaptop }),
  upgradeNow: () => send('/api/upgrade/now'),
  cancelUpgrade: () => send('/api/upgrade/cancel'),
  ackUpgrade: (id) => send('/api/upgrade/ack', { id }),
  // Restarting the board from its own button. The state GET throws like
  // `upgradeState` does, so a caller can tell a 409 (an upgrade is running)
  // from a network error (the board is going down): `e.status` is undefined
  // for the latter.
  restartState: async () => {
    const res = await fetch('/api/restart', { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
    return data;
  },
  requestRestart: ({ force, pull }) => send('/api/restart', { force, pull }),
  forceRunnerRestart: ({ machine, signature }) => send('/api/restart/runner', { machine, signature }),
  dismissRunnerRestart: () => send('/api/restart/runner/dismiss'),
  cancelRestart: () => send('/api/restart/cancel'),
  // Renewing one machine's Claude login. The ticket answers the POST that
  // started the job and rides in a header (never a query) on every later call:
  // only the device that clicked may read the login URL or send the code.
  loginState: async () => {
    const res = await fetch('/api/login', { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status, data });
    return data;
  },
  startLogin: (machine, { force = false } = {}) => send(`${LG(machine)}/login`, { force }),
  loginJob: (machine, ticket) => loginCall(`${LG(machine)}/login/job`, ticket),
  sendLoginCode: (machine, ticket, code) => loginCall(`${LG(machine)}/login/code`, ticket, { code }),
  cancelLogin: (machine, ticket) => loginCall(`${LG(machine)}/login/cancel`, ticket, {}),
  // The required user-level plugins: what each machine lacks, and an install
  // that only runs when asked. The list itself is a board setting.
  pluginsState: () => get('/api/plugins'),
  installPlugin: (machine, id) => send(`${LG(machine)}/plugins/install`, { id }),
  setRequiredPlugins: (requiredPlugins) => send('/api/settings', { requiredPlugins }),
  // Whether chats of a project load the board's UX plugin (`null`: the default, on).
  setProjectDesign: (project, design) => send(`/api/projects/${encodeURIComponent(project)}/design`, { design }),
  // The offer's answers live in the board's settings, so every device agrees.
  // A snooze clears `seen`: otherwise the offer would never come back.
  snoozeUpgrade: (untilIso) => api.saveSettings({ upgrade: { snoozedUntil: untilIso, seen: null } }),
  skipUpgrade: (version) => api.saveSettings({ upgrade: { skipped: version } }),
  markUpgradeSeen: (version) => api.saveSettings({ upgrade: { seen: version } }),
  // The tab strip is the board's, shared by every device, so a tab carries the
  // project it belongs to: issue #12 of two repos are two different tabs.
  openChatTab: (project, issue) => send('/api/chat-tabs/open', { project, issue }),
  closeChatTab: (project, issue) => send('/api/chat-tabs/close', { project, issue }),
  // A project chat's tab: the entry is `p:<project>@<machine>` on the server.
  openProjectTab: (project, machine) => send('/api/chat-tabs/open', { project, owner: 'project', machine }),
  closeProjectTab: (project, machine) => send('/api/chat-tabs/close', { project, owner: 'project', machine }),
  // On demand refresh of the account's usage window, throttled server-side
  // to 60 s; a throttled call still answers with the current state.
  refreshUsage: () => send('/api/usage/refresh', {}),
};
