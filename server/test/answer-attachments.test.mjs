// Files sent with the answer to a question: they reach Claude as the same
// «ábrelos con Read» note a chat message carries, at the end of the last
// answer; the board's own questions never get them, and a path outside the
// attachments folder is dropped before anything is placed.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

const dataDir = tempDir('hfsmon-answer-attach-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

let pipeline;
let store;
let attachments;
before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  attachments = await import('../src/attachments.js');
});

let n = 9600;
function freshTask() {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.worktreePath = tempDir(`hfsmon-wt-${n}-`);
  task.branch = `feat/${n}-x`;
  return task;
}
const ctx = (id) => ({ toolUseID: id, requestId: `r-${id}`, signal: new AbortController().signal });
async function until(ok, what, ms = 3000) {
  const start = Date.now();
  while (!ok()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}
const questions = [
  { question: '¿Qué enfoque?', header: 'Enfoque', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
  { question: '¿Qué partes?', header: 'Partes', multiSelect: true, options: [{ label: 'X', description: 'x' }, { label: 'Y', description: 'y' }] },
];
const upload = (task, name) => attachments.saveAttachment(`hfs#${task.issue}`, { name, dataBase64: Buffer.from('png').toString('base64') });

test('placeAnswerAttachments keeps only files inside the attachments folder, and only for a pending question of Claude', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  const saved = upload(task, 'captura.png');
  const key = `hfs#${task.issue}`;
  // Nothing pending yet: nothing is placed.
  assert.deepEqual(await pipeline.placeAnswerAttachments(key, { id: 'qp', attachments: [saved] }, chat.id), []);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions: [questions[0]] }, ctx('qp'));
  await until(() => chat.pending?.id === 'qp', 'qp');
  const placed = await pipeline.placeAnswerAttachments(key, { id: 'qp', attachments: [saved, { name: 'x', path: '/etc/passwd' }, null, 'junk'] }, chat.id);
  assert.deepEqual(placed, [{ name: saved.name, path: saved.path }]);
  assert.deepEqual(await pipeline.placeAnswerAttachments(key, { id: 'qp', attachments: 'not a list' }, chat.id), []);
  assert.deepEqual(await pipeline.placeAnswerAttachments(key, { id: 'other', attachments: [saved] }, chat.id), [], 'another question id');
  assert.deepEqual(await pipeline.placeAnswerAttachments(key, { id: 'qp', decision: 'skip', attachments: [saved] }, chat.id), [], 'a skip');
  assert.deepEqual(await pipeline.placeAnswerAttachments('hfs#999999', { id: 'qp', attachments: [saved] }, chat.id), [], 'an unknown owner');
  assert.deepEqual(await pipeline.placeAnswerAttachments(key, { id: 'qp', attachments: [saved] }), [], 'the task has no question of its own');
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'qp', decision: 'skip' });
  await parked;
});

test('a chat question answered with files: the note ends the last answer, the stored answers stay clean', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('qa1'));
  await until(() => chat.pending?.id === 'qa1', 'qa1');
  const saved = upload(task, 'pantalla.png');
  const placed = await pipeline.placeAnswerAttachments(`hfs#${task.issue}`, { id: 'qa1', attachments: [saved] }, chat.id);
  assert.equal(placed.length, 1);
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'qa1', answers: { '¿Qué enfoque?': 'B', '¿Qué partes?': ['X', 'Y'] } }, { placed });
  const result = await parked;
  assert.equal(result.updatedInput.answers['¿Qué enfoque?'], 'B');
  const parts = result.updatedInput.answers['¿Qué partes?'];
  assert.equal(parts[0], 'X');
  assert.match(parts[1], /^Y\n\nEl usuario adjuntó estos archivos; ábrelos con la herramienta Read/);
  assert.ok(parts[1].includes(`- ${saved.path}`));
  const message = chat.messages.find((m) => m.role === 'question');
  assert.deepEqual(message.answers, { '¿Qué enfoque?': 'B', '¿Qué partes?': ['X', 'Y'] });
  assert.deepEqual(message.attachments, [saved.name], 'names only, as a chat message keeps them');
});

test('a chat question answered without files is unchanged', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions: [questions[0]] }, ctx('qa2'));
  await until(() => chat.pending?.id === 'qa2', 'qa2');
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'qa2', answers: { '¿Qué enfoque?': 'A' } });
  assert.deepEqual((await parked).updatedInput.answers, { '¿Qué enfoque?': 'A' });
  assert.equal(chat.messages.find((m) => m.role === 'question').attachments, undefined);
});

test('a task question answered with files carries the note to the session', async () => {
  const task = freshTask();
  const cb = pipeline.taskCanUseTool(task, 'fix');
  const parked = cb('AskUserQuestion', { questions: [questions[0]] }, ctx('tqa'));
  await until(() => task.pending?.id === 'tqa', 'tqa');
  const saved = upload(task, 'log.txt');
  const placed = await pipeline.placeAnswerAttachments(`hfs#${task.issue}`, { id: 'tqa', attachments: [saved] });
  assert.equal(placed.length, 1);
  pipeline.answerTaskPending(task.issue, { id: 'tqa', answers: { '¿Qué enfoque?': 'A' } }, { placed });
  const answer = (await parked).updatedInput.answers['¿Qué enfoque?'];
  assert.match(answer, /^A\n\nEl usuario adjuntó/);
  assert.ok(answer.endsWith(`- ${saved.path}`));
});

test('the routes place the files and pass them on', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const placedCalls = src.match(/const placed = await placeAnswerAttachments\((keyOf\(task\)|hkey\(holder\)), req\.body \?\? \{\}(, req\.params\.chatId)?\);/g) ?? [];
  assert.equal(placedCalls.length, 3, 'task chat, task and project chat answer routes');
  assert.equal((src.match(/\{ placed \}\)\);/g) ?? []).length, 3);
});
