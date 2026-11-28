// A project that may not arrive on a runner: the project chat keeps the turn
// that hit the refusal until the person continues or discards it, and a task
// card says which pair needs the permission. The pipeline is driven for real;
// the worktree and the permission go through the chat's seams (the last tests
// use the real checkout gate on a stand-in runner), and the session is stubbed.
import './isolate.mjs';   // first: isolates the data directory
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

import { config } from '../src/config.js';
import { saveProjects, setMachineAuthorised } from '../src/projects.js';
import { registerRunnerClient } from '../src/machine.js';
import { expectedClaudeVersion } from '../src/claude.js';
import { CheckoutError, resetCheckouts } from '../src/checkout.js';
import { keyOf } from '../src/keys.js';

process.env.HFSMON_NO_AUTOSTART = '1';

const who = { assignee: 'a', reviewer: 'r' };
const entry = (id) => ({ id, name: id, ...who, repo: `o/${id}`, repoPath: `/board/${id}`, worktreeRoot: `/board/${id}-wt` });
saveProjects([entry('hfs'), entry('ehr')]);

let pipeline;
let store;
let projectchats;
let chats;
let ChatSession;
let repo;
const real = {};
const sent = [];
// What the seams answer; each test sets it.
const world = { fail: null, gate: null, ensured: 0 };
let sendGate = null;

const refusal = () => Object.assign(
  new CheckoutError('"hfs" is not authorised on devbox', 'not_authorised', 403),
  { machine: 'devbox', project: 'hfs' },
);

before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  projectchats = await import('../src/projectchats.js');
  chats = await import('../src/chats.js');
  ({ ChatSession } = await import('../src/session.js'));
  real.send = ChatSession.prototype.send;
  real.retune = ChatSession.prototype.retune;
  real.hooks = { ...pipeline.chatOwnerHooks };
  ChatSession.prototype.retune = async () => ({ reopened: false });
  ChatSession.prototype.send = async function send(prompt) {
    sent.push(prompt);
    if (sendGate) await sendGate;
    return { ok: true, sessionId: `sess-${sent.length}`, toolCounts: {}, resultText: '' };
  };
  repo = tempDir('hfsmon-blocked-git-');
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'one');
  pipeline.chatOwnerHooks.ensure = async (holder) => {
    world.ensured += 1;
    if (world.gate) await world.gate;
    if (world.fail) throw world.fail;
    holder.worktreePath = repo;
    return repo;
  };
  pipeline.chatOwnerHooks.refresh = async () => ({ moved: false, note: null, head: null });
});

after(() => {
  ChatSession.prototype.send = real.send;
  ChatSession.prototype.retune = real.retune;
  Object.assign(pipeline.chatOwnerHooks, real.hooks);
});

beforeEach(() => {
  sent.length = 0;
  sendGate = null;
  Object.assign(world, { fail: null, gate: null, ensured: 0 });
});

const KEY = 'hfs@local';
const holder = () => projectchats.getHolder('hfs', 'local');

function newChat() {
  const h = holder();
  h.worktreePath = null;
  return chats.addChatTo(h, {});
}

async function until(ok, ms = 3000) {
  const start = Date.now();
  while (!ok()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for the turn');
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 150));
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}
const times = (text, part) => text.split(part).length - 1;
const users = (chat) => chat.messages.filter((m) => m.role === 'user');
const bubbles = (chat, re) => chat.messages.filter((m) => m.role === 'assistant' && re.test(m.text ?? ''));

/** A chat parked on the refusal, with the first message in it. */
async function parked(text = 'primer-mensaje', attachments = [], options = {}) {
  const chat = newChat();
  world.fail = refusal();
  pipeline.sendChat(KEY, chat.id, text, attachments, options);
  await until(() => chat.blocked);
  world.fail = null;
  return chat;
}

const resume = (chat) => pipeline.resumeBlockedChat({ key: chat.blocked?.key ?? KEY, chatId: chat.id });
const code = (c, status) => (e) => e.code === c && (status === undefined || e.status === status);

test('a refusal parks the turn: saved on the chat, marked on the bubble, chat free', async () => {
  const chat = await parked('primer-mensaje', [], { voice: true });
  assert.equal(chat.busy, false);
  assert.equal(chat.activity, null);
  assert.equal(sent.length, 0);
  const b = chat.blocked;
  assert.deepEqual(
    { code: b.code, machine: b.machine, project: b.project, key: b.key, chatId: b.chatId, text: b.text, voice: b.voice },
    { code: 'not_authorised', machine: 'devbox', project: 'hfs', key: KEY, chatId: chat.id, text: 'primer-mensaje', voice: true },
  );
  assert.ok(!Number.isNaN(Date.parse(b.at)));
  assert.equal(b.error, '"hfs" is not authorised on devbox');
  const last = chat.messages.at(-1);
  assert.equal(last.role, 'assistant');
  assert.deepEqual(last.block, { code: 'not_authorised', machine: 'devbox', project: 'hfs' });
});

test('blocked then continued: exactly one user message and one turn', async () => {
  const chat = await parked();
  assert.deepEqual(pipeline.resumeBlockedChat({ key: KEY, chatId: chat.id }), { resumed: true });
  assert.equal(chat.blocked, null);
  assert.equal(chat.busy, true);
  await until(() => !chat.busy && sent.length === 1);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(times(sent[0], 'primer-mensaje'), 1);
  assert.equal(users(chat).length, 1);
});

test('notes typed while parked start no turn and are sent once, after the message they followed', async () => {
  const chat = await parked();
  const before = world.ensured;
  pipeline.sendChat(KEY, chat.id, 'nota-uno');
  pipeline.sendChat(KEY, chat.id, 'nota-dos');
  await settle();
  assert.equal(world.ensured, before);
  assert.equal(sent.length, 0);
  assert.equal(chat.busy, false);
  assert.equal(chat.notes.length, 2);
  assert.deepEqual(users(chat).slice(1).map((m) => m.delivery), ['pending', 'pending']);

  resume(chat);
  await until(() => !chat.busy && sent.length === 1);
  await settle();
  assert.equal(sent.length, 1);
  for (const part of ['primer-mensaje', 'nota-uno', 'nota-dos']) assert.equal(times(sent[0], part), 1, part);
  assert.ok(sent[0].indexOf('primer-mensaje') < sent[0].indexOf('nota-uno'));
  assert.ok(sent[0].indexOf('nota-uno') < sent[0].indexOf('nota-dos'));
  assert.equal(chat.notes.length, 0);
  assert.equal(users(chat).length, 3);
});

test('what was typed while the turn was preparing does not retry it by itself', async () => {
  const chat = newChat();
  const held = gate();
  world.gate = held.promise;
  world.fail = refusal();
  pipeline.sendChat(KEY, chat.id, 'primer-mensaje');
  pipeline.sendChat(KEY, chat.id, 'nota-temprana');
  held.open();
  await until(() => chat.blocked);
  await settle();
  assert.equal(world.ensured, 1);
  assert.equal(bubbles(chat, /Could not prepare/).length, 1);
  assert.equal(chat.notes.length, 1);
  assert.equal(chat.blocked.text, 'primer-mensaje');
});

test('a session closing on a parked chat does not send the notes', async () => {
  const chat = await parked();
  pipeline.sendChat(KEY, chat.id, 'nota-pendiente');
  const h = holder();
  h.worktreePath = repo;
  const live = pipeline.liveEntryOf(h, chat);
  live.ownTurn = false;
  chat.busy = true;   // a turn the session started by itself
  const before = world.ensured;
  pipeline.onChatEventOf(h, chat, live, { kind: 'session_closed' });
  await settle();
  assert.equal(world.ensured, before);
  assert.equal(sent.length, 0);
  assert.equal(chat.notes.length, 1);
  pipeline.closeLiveSession(KEY, chat.id);
});

test('commands are still answered while parked, and none is queued', async () => {
  const chat = await parked();
  pipeline.sendChat(KEY, chat.id, '/help');
  pipeline.sendChat(KEY, chat.id, '/context');
  await settle();
  assert.equal(chat.notes.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(bubbles(chat, /waiting for authorisation/).length, 1);
  assert.ok(chat.blocked);
});

test('the attachments and the voice mode are carried to the continued turn', async () => {
  const dir = tempDir('hfsmon-blocked-att-');
  const file = path.join(dir, 'shot.png');
  writeFileSync(file, 'x');
  const chat = await parked('mira esto', [{ name: 'shot.png', path: file }]);
  resume(chat);
  await until(() => !chat.busy && sent.length === 1);
  assert.equal(times(sent[0], file), 1);
});

test('a failed clone after authorising sends nothing and parks again', async () => {
  const chat = await parked();
  pipeline.sendChat(KEY, chat.id, 'nota-pendiente');
  world.fail = new CheckoutError('network is down', 'clone_failed');
  resume(chat);
  await until(() => !chat.busy && chat.blocked);
  await settle();
  assert.equal(sent.length, 0);
  assert.equal(chat.blocked.text, 'primer-mensaje');
  assert.equal(chat.blocked.machine, 'devbox');
  assert.equal(chat.blocked.code, 'clone_failed');
  assert.equal(chat.blocked.error, 'network is down');
  assert.equal(chat.messages.at(-1).block.code, 'clone_failed');
  assert.equal(chat.notes.length, 1);
  assert.equal(bubbles(chat, /network is down/).length, 1);
  assert.ok(chat.messages.at(-1).block);
  assert.equal(users(chat).length, 2);
  const tries = world.ensured;
  await settle();
  assert.equal(world.ensured, tries);

  world.fail = null;
  resume(chat);
  await until(() => !chat.busy && sent.length === 1);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(times(sent[0], 'primer-mensaje'), 1);
  assert.equal(times(sent[0], 'nota-pendiente'), 1);
});

test('the failure text is kept short, on one line, and without the credentials of a URL', async () => {
  const chat = await parked();
  world.fail = new CheckoutError(`fatal: https://zoe:s3cret@github.com/o/hfs.git
  ${'x'.repeat(900)}`, 'fetch_failed');
  resume(chat);
  await until(() => !chat.busy && chat.blocked);
  assert.equal(chat.blocked.code, 'fetch_failed');
  assert.ok(chat.blocked.error.startsWith('fatal: https://***@github.com/o/hfs.git xxx'), chat.blocked.error);
  assert.ok(chat.blocked.error.endsWith('x…'));
  assert.equal(chat.blocked.error.length, 300);
});

test('a continuation that fails after the notes were taken keeps them in line', async () => {
  const chat = await parked('con adjunto', [{ name: 'x.png', path: path.join(repo, 'x.png') }]);
  pipeline.sendChat(KEY, chat.id, 'nota-pendiente');
  const h = holder();
  h.worktreePath = repo;
  const retune = ChatSession.prototype.retune;
  ChatSession.prototype.retune = async () => { throw new Error('boom-session'); };
  try {
    resume(chat);
    await until(() => !chat.busy && chat.blocked);
    await settle();
  } finally {
    ChatSession.prototype.retune = retune;
  }
  assert.equal(sent.length, 0);
  assert.equal(chat.blocked.text, 'con adjunto');
  assert.equal(chat.blocked.code, 'turn_failed');   // an error with no code of its own
  assert.equal(chat.blocked.error, 'boom-session');
  assert.equal(chat.notes.length, 1);
  assert.equal(chat.notes[0].text, 'nota-pendiente');
  assert.equal(bubbles(chat, /boom-session/).length, 1);
});

test('Stop during a continuation sends nothing and puts the message back as it was', async () => {
  const chat = await parked('mensaje-guardado');
  pipeline.sendChat(KEY, chat.id, 'nota-pendiente');
  const was = structuredClone(chat.blocked);
  const held = gate();
  world.gate = held.promise;
  resume(chat);
  await pipeline.interruptChat(KEY, chat.id);
  assert.equal(chat.busy, false);
  assert.deepEqual(chat.blocked, was);
  assert.equal(bubbles(chat, /still waiting to be continued or discarded/).length, 1);
  assert.equal(bubbles(chat, /goes with your next message/).length, 0);
  held.open();
  await settle();
  assert.equal(sent.length, 0);
  assert.deepEqual(chat.blocked, was);
  assert.equal(chat.notes.length, 1);

  world.gate = null;
  resume(chat);
  await until(() => !chat.busy && sent.length === 1);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(times(sent[0], 'mensaje-guardado'), 1);
  assert.equal(times(sent[0], 'nota-pendiente'), 1);
  assert.equal(users(chat).length, 2);
});

test('Stop after the notes were taken, just before the send: message and notes are both still waiting', async () => {
  const chat = await parked('mensaje-guardado');
  pipeline.sendChat(KEY, chat.id, 'nota-pendiente');
  const was = structuredClone(chat.blocked);
  const held = gate();
  let reached = false;
  const retune = ChatSession.prototype.retune;
  ChatSession.prototype.retune = async () => { reached = true; await held.promise; return { reopened: false }; };
  try {
    resume(chat);
    await until(() => reached);
    assert.equal(chat.notes.length, 0);
    await pipeline.interruptChat(KEY, chat.id);
    held.open();
    await settle();
  } finally {
    held.open();
    ChatSession.prototype.retune = retune;
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(chat.blocked, was);
  assert.deepEqual(chat.notes.map((note) => note.text), ['nota-pendiente']);
  assert.equal(users(chat).at(-1).delivery, 'pending');
});

test('a continuation stopped and then failing leaves the message parked once, as it was', async () => {
  const chat = await parked();
  const was = structuredClone(chat.blocked);
  const held = gate();
  world.gate = held.promise;
  world.fail = new CheckoutError('network is down', 'clone_failed');
  resume(chat);
  await pipeline.interruptChat(KEY, chat.id);
  const messages = chat.messages.length;
  held.open();
  await settle();
  assert.deepEqual(chat.blocked, was);
  assert.equal(chat.messages.length, messages);
  assert.equal(chat.busy, false);
  assert.equal(sent.length, 0);
});

test('a chat already continued, or busy, is not continued twice', async () => {
  const chat = await parked();
  const held = gate();
  sendGate = held.promise;
  resume(chat);
  assert.throws(() => pipeline.resumeBlockedChat({ key: KEY, chatId: chat.id }), code('not_blocked', 409));
  await until(() => sent.length === 1);
  assert.throws(() => pipeline.resumeBlockedChat({ key: KEY, chatId: chat.id }), code('not_blocked', 409));
  held.open();
  await until(() => !chat.busy);
  await settle();
  assert.equal(sent.length, 1);

  const other = await parked();
  other.busy = true;
  assert.throws(() => resume(other), code('busy', 409));
  assert.throws(() => resume(other), code('busy', 409));
  assert.ok(other.blocked);
  other.busy = false;
});

test('continued while the pair is still not authorised: the checkout step refuses and it parks again', async () => {
  const chat = await parked();
  world.fail = refusal();
  assert.deepEqual(resume(chat), { resumed: true });
  await until(() => !chat.busy && chat.blocked);
  await settle();
  assert.equal(chat.blocked.code, 'not_authorised');
  assert.equal(chat.blocked.text, 'primer-mensaje');
  assert.equal(sent.length, 0);
  assert.equal(users(chat).length, 1);
});

test('an unknown chat is not continued nor discarded', async () => {
  const chat = await parked();
  assert.throws(() => pipeline.resumeBlockedChat({ key: KEY, chatId: 'nope' }), code('not_blocked', 404));
  assert.throws(() => pipeline.resumeBlockedChat({ key: 'hfs@nope', chatId: chat.id }), code('not_blocked', 404));
  assert.throws(() => pipeline.discardBlockedChat({}), code('not_blocked', 404));
});

test('only the chat that was continued runs: another one parked on the same pair stays', async () => {
  const first = await parked('de-la-primera');
  const second = await parked('de-la-segunda');
  resume(first);
  await until(() => !first.busy && sent.length === 1);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(second.blocked.text, 'de-la-segunda');
});

test('discard: nothing is sent, now or with the next message', async () => {
  const chat = await parked('mensaje-descartado');
  pipeline.sendChat(KEY, chat.id, 'nota-descartada');
  assert.deepEqual(pipeline.discardBlockedChat({ key: KEY, chatId: chat.id }), { discarded: true });
  assert.equal(chat.blocked, null);
  assert.equal(chat.notes.length, 0);
  assert.equal(users(chat).at(-1).delivery, 'discarded');
  assert.equal(bubbles(chat, /Discarded.*not sent/).length, 1);
  await settle();
  assert.equal(sent.length, 0);
  assert.throws(() => pipeline.discardBlockedChat({ key: KEY, chatId: chat.id }), code('not_blocked', 409));
  assert.throws(() => pipeline.resumeBlockedChat({ key: KEY, chatId: chat.id }), code('not_blocked', 409));

  pipeline.sendChat(KEY, chat.id, 'mensaje-nuevo');
  await until(() => !chat.busy && sent.length === 1);
  assert.equal(times(sent[0], 'mensaje-descartado'), 0);
  assert.equal(times(sent[0], 'nota-descartada'), 0);
});

test('emptying a parked chat drops what it held', async () => {
  const chat = await parked();
  pipeline.clearChat(KEY, chat.id);
  assert.equal(chat.blocked, null);
});

test('the parked turn and its notes survive a restart and can be continued', async () => {
  const chat = await parked('antes-del-reinicio');
  pipeline.sendChat(KEY, chat.id, 'nota-guardada');
  const at = chat.blocked.at;
  assert.deepEqual(projectchats.flushProjectChats(), []);
  pipeline.closeLiveSession(KEY, chat.id);
  projectchats._resetProjectChatsForTests();

  const again = chats.chatById(holder(), chat.id);
  assert.notEqual(again, chat);
  assert.equal(again.blocked.text, 'antes-del-reinicio');
  assert.equal(again.blocked.at, at);
  assert.equal(again.notes.length, 1);
  resume(again);
  await until(() => !again.busy && sent.length === 1);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(times(sent[0], 'antes-del-reinicio'), 1);
  assert.equal(times(sent[0], 'nota-guardada'), 1);
  assert.equal(users(again).length, 2);
});

test('another failure of a first turn is not parked', async () => {
  const chat = newChat();
  world.fail = new Error('sin red');
  pipeline.sendChat(KEY, chat.id, 'hola');
  await until(() => bubbles(chat, /sin red/).length === 1);
  assert.ok(!chat.blocked);
});

// ---------------------------------------------------------------------------
// The real gate: a runner with no checkout of the project, not authorised.

const REPO = '/home/zoe/src/ehr';
const WT_ROOT = '/home/zoe/src/ehr-wt';
const yes = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
const no = (stderr = '') => ({ ok: false, code: 1, stdout: '', stderr });

/** A runner with nothing on disk; `events` records the clones and worktrees made. */
function fakeBox() {
  const box = {
    kind: 'runner', name: 'devbox', home: null, repoPath: '/x', worktreeRoot: '/y', path: path.posix,
    events: [], dirs: new Set(), worktrees: new Set(), cloneError: null,
    samePath: (a, b) => a === b,
    info: async () => { box.home = '/home/zoe'; return { home: '/home/zoe', claude: expectedClaudeVersion() ?? '999.0.0' }; },
    fs: {
      exists: async (p) => box.dirs.has(p) || box.worktrees.has(p) || (p.endsWith('/.git') && box.dirs.has(p.slice(0, -5))),
      mkdir: async () => {},
      rm: async (p) => { box.dirs.delete(p); },
    },
    exec: async (file, args, opts = {}) => {
      if (file === 'gh' && args[0] === 'api') return yes('true\n');
      if (file === 'gh') {
        box.events.push('clone');
        if (box.cloneError) return no(box.cloneError);
        box.dirs.add(args[3]);
        return yes();
      }
      if (file === 'mv') {
        box.dirs.delete(args[2]);
        box.dirs.add(args[3]);
        return yes();
      }
      const cmd = args.filter((a) => !a.startsWith('--no-optional'));
      const [verb, ...rest] = cmd[0] === '-C' ? cmd.slice(2) : cmd;
      if (verb === 'remote' && rest[0] === 'get-url') return yes('https://github.com/o/ehr.git\n');
      if (verb === 'rev-parse' && rest.includes('--git-common-dir')) return box.worktrees.has(opts.cwd) ? yes(`${REPO}/.git\n`) : no();
      if (verb === 'worktree' && rest[0] === 'add') {
        box.worktrees.add(rest.find((a) => a.startsWith(`${WT_ROOT}/`)));
        box.events.push('worktree add');
      }
      return yes();
    },
    shell: async () => yes(),
  };
  return box;
}

async function onRunner(run) {
  const saved = config.machines;
  const box = fakeBox();
  config.machines = { devbox: { kind: 'runner', url: 'http://127.0.0.1:9', token: 't', repoPath: '/x', worktreeRoot: '/y' } };
  registerRunnerClient(() => box);
  resetCheckouts();
  try {
    await run(box);
  } finally {
    setMachineAuthorised('ehr', 'devbox', null);
    resetCheckouts();
    if (saved === undefined) delete config.machines; else config.machines = saved;
    registerRunnerClient((name) => { throw new Error(`machines.${name}: runner client not loaded`); });
  }
}

test('the real gate: the first message on a runner parks, and continuing once authorised clones and sends it once', () => onRunner(async (box) => {
  const faked = { ...pipeline.chatOwnerHooks };
  pipeline.chatOwnerHooks.ensure = real.hooks.ensure;
  try {
    await box.info();   // a runner's chat is listed once its home is known
    const h = projectchats.getHolder('ehr', 'devbox');
    const key = projectchats.holderKey('ehr', 'devbox');
    const chat = chats.addChatTo(h, {});
    pipeline.sendChat(key, chat.id, 'hola-runner');
    await until(() => chat.blocked);
    assert.deepEqual([chat.blocked.machine, chat.blocked.project, chat.blocked.key], ['devbox', 'ehr', key]);
    assert.deepEqual(box.events, []);
    pipeline.resumeBlockedChat({ key, chatId: chat.id });   // still not authorised
    await until(() => !chat.busy && chat.blocked);
    assert.equal(chat.blocked.code, 'not_authorised');
    assert.deepEqual(box.events, []);

    setMachineAuthorised('ehr', 'devbox', true);
    await settle();
    assert.equal(sent.length, 0);   // authorising alone sends nothing
    box.cloneError = 'network is down';
    pipeline.resumeBlockedChat({ key, chatId: chat.id });
    await until(() => !chat.busy && chat.blocked);
    assert.equal(sent.length, 0);
    assert.equal(chat.blocked.text, 'hola-runner');
    assert.equal(chat.blocked.code, 'clone_failed');

    box.cloneError = 'GraphQL: Could not resolve to a Repository with the name o/ehr';
    pipeline.resumeBlockedChat({ key, chatId: chat.id });
    await until(() => !chat.busy && chat.blocked);
    assert.equal(chat.blocked.code, 'no_access');
    assert.equal(chat.messages.at(-1).block.code, 'no_access');
    assert.equal(sent.length, 0);

    box.cloneError = null;
    pipeline.resumeBlockedChat({ key, chatId: chat.id });
    await until(() => !chat.busy && sent.length === 1);
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(times(sent[0], 'hola-runner'), 1);
    assert.equal(users(chat).length, 1);
    pipeline.closeLiveSession(key, chat.id);
  } finally {
    Object.assign(pipeline.chatOwnerHooks, faked);
  }
}));

test('a checkout put there by hand is used although the permission was removed', () => onRunner(async (box) => {
  const ensure = pipeline.chatOwnerHooks.ensure;
  pipeline.chatOwnerHooks.ensure = real.hooks.ensure;
  try {
    await box.info();
    const h = projectchats.getHolder('ehr', 'devbox');
    h.worktreePath = null;
    const key = projectchats.holderKey('ehr', 'devbox');
    const chat = chats.addChatTo(h, {});
    setMachineAuthorised('ehr', 'devbox', false);
    pipeline.sendChat(key, chat.id, 'hola-a-mano');
    await until(() => chat.blocked);

    box.dirs.add(REPO);   // cloned by hand meanwhile
    assert.deepEqual(pipeline.resumeBlockedChat({ key, chatId: chat.id }), { resumed: true });
    await until(() => !chat.busy && sent.length === 1);
    await settle();
    assert.ok(!chat.blocked);
    assert.equal(times(sent[0], 'hola-a-mano'), 1);
    assert.ok(!box.events.includes('clone'), box.events.join(', '));
    pipeline.closeLiveSession(key, chat.id);
  } finally {
    pipeline.chatOwnerHooks.ensure = ensure;
  }
}));

// The task side: the card is told which pair to authorise, on every path.

let n = 6700;
function taskOnRunner() {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'ehr');
  task.machine = 'devbox';
  task.branch = `feat/${n}-x`;   // a known branch: nothing is asked of GitHub
  return task;
}
const onRunnerTask = (run) => onRunner(async (box) => {
  await run(taskOnRunner(), box);
  assert.deepEqual(box.events, []);   // nothing arrived on the runner
});

const INFO = { machine: 'devbox', project: 'ehr' };

test('create worktree: the card keeps the code and the pair, and goes back where it was', () => onRunnerTask(async (task) => {
  const was = task.state;
  await assert.rejects(() => pipeline.ensureWorktree(keyOf(task)), code('not_authorised'));
  assert.equal(task.errorCode, 'not_authorised');
  assert.deepEqual(task.errorInfo, INFO);
  assert.equal(task.state, was);
  assert.equal(task.creatingWorktree, false);
}));

test('a pipeline run: the card in error keeps the code and the pair', () => onRunnerTask(async (task) => {
  const realRun = pipeline.pipelineHooks.run;
  pipeline.pipelineHooks.run = (t, from) => pipeline.runPipeline(t, from, {
    ...pipeline.PIPELINE_STEPS,
    getIssue: async () => ({ number: t.issue, title: 't', labels: [] }),
    isProjectWorktree: async () => false,
  });
  try {
    pipeline.startPipelineOf(task, 'assigned');
    await until(() => task.state === 'error' && !pipeline.isRunning(keyOf(task)));
  } finally {
    pipeline.pipelineHooks.run = realRun;
  }
  assert.equal(task.errorCode, 'not_authorised');
  assert.deepEqual(task.errorInfo, INFO);
}));

test('a change request: the card in error keeps the code and the pair', () => onRunnerTask(async (task) => {
  task.state = 'waiting_approval';
  task.changeRequests = [{ reviewId: 'r1', status: 'pending', author: 'zoe', comments: [] }];
  task.activeChangeRequest = 'r1';
  assert.equal(pipeline.startChangeRequest(keyOf(task), { force: true }), true);
  await until(() => task.state === 'error' && !pipeline.isRunning(keyOf(task)));
  assert.equal(task.errorCode, 'not_authorised');
  assert.deepEqual(task.errorInfo, INFO);
}));
