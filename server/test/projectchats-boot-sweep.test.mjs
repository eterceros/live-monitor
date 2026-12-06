// Right after a restart the board logged ONE «cambió sin persistHolder» line
// naming nearly every project chat. The holders loaded at boot had never had
// their log and messages serialized, so the sweep's length bookkeeping
// (`shapeMoved`) had nothing to compare with and flagged every one of them.
// Boot now writes (or confirms unchanged) every holder once, which seeds that
// bookkeeping and also saves what `resetChatsOnBoot` changed.
import { writeFileSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';
process.env.HFSMON_DATA_DIR = tempDir('hfsmon-pcbootsweep-');
process.env.HFSMON_NO_AUTOSTART = '1';
process.env.HFSMON_SWEEP_INTERVAL_MS = '0';

// Two projects: after the restart only the first one's chat is used, so the
// second holder is exactly the case the board hit — loaded, never written since.
const PROJECTS = ['hfs', 'spelling-bee'];
writeFileSync(path.join(process.env.HFSMON_DATA_DIR, 'projects.json'), JSON.stringify(PROJECTS.map((id) => ({
  id, name: id, repoPath: tempDir(`hfsmon-pcbs-${id}-`), worktreeRoot: tempDir(`hfsmon-pcbs-wt-${id}-`),
  repo: `eterceros/${id}`, assignee: 'eterceros', reviewer: 'reviewer-user', overrides: {}, baseBranch: 'main',
}))), 'utf8');

const { test, beforeEach, after } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { store } = await import('../src/store.js');
const pc = await import('../src/projectchats.js');
const { heavyPath } = await import('../src/splitfmt.js');

const DATA_DIR = process.env.HFSMON_DATA_DIR;
after(() => store.flush());
beforeEach(() => pc._resetProjectChatsForTests());

async function warningsOf(fn) {
  const seen = [];
  const orig = console.error;
  console.error = (...a) => { seen.push(a.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return seen.filter((l) => l.includes('sin persistHolder'));
}

/** Two holders with history on disk, in the split format; then «a restart». */
function seedAndRestart({ running = false } = {}) {
  for (const project of PROJECTS) {
    const h = pc.getHolder(project, 'local');
    store.addLog(h, 'chat', `line on ${project}`);
    store.addChat(h, null, 'user', `hello from ${project}`);
    if (running) {
      h.chats[0].messages.push({ id: `act-${project}`, role: 'activity', items: [{ id: 'i1', status: 'running' }], ts: new Date().toISOString() });
      pc.persistHolder(h);
    }
  }
  assert.deepEqual(pc.flushProjectChats(), []);
  pc._resetProjectChatsForTests();
}

/** What index.js does at start, plus the first page load and one chat used. */
async function boot() {
  pc.migrateProjectChatsOnBoot();
  const all = pc.allHolders();
  assert.deepEqual(all.map((h) => `${h.project}@${h.machine}`).filter((k) => k.endsWith('@local')).sort(), ['hfs@local', 'spelling-bee@local']);
  store.addChat(pc.getHolder('hfs', 'local'), null, 'user', 'first turn after the restart');
  await pc._flushProjectChatsAsyncForTests();
}

test('the first sweep after a restart is quiet when nothing moved without persistHolder', async () => {
  seedAndRestart();
  await boot();
  assert.deepEqual(await warningsOf(() => pc.sweepProjectChats()), []);
});

test('a holder file nobody changed is not rewritten at boot (no .bak rotation)', () => {
  seedAndRestart();
  const f = heavyPath(DATA_DIR, 'projectchats', 'spelling-bee@local');
  const before = statSync(f).mtimeMs;
  pc.migrateProjectChatsOnBoot();
  assert.equal(statSync(f).mtimeMs, before);
});

test('what resetChatsOnBoot changed in the history is saved at boot', async () => {
  seedAndRestart({ running: true });
  await boot();
  assert.deepEqual(await warningsOf(() => pc.sweepProjectChats()), []);
  const text = readFileSync(heavyPath(DATA_DIR, 'projectchats', 'spelling-bee@local'), 'utf8');
  assert.match(text, /"id":"i1","status":"stopped"/);
});

test('a real change without persistHolder is still caught, and the warning says what moved', async () => {
  seedAndRestart();
  await boot();
  const h = pc.getHolder('spelling-bee', 'local');
  h.head = 'deadbeef';                                    // core, no persist
  h.log[h.log.length - 1].line = 'edited in place';        // heavy item, no persist
  const lines = await warningsOf(() => pc.sweepProjectChats());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\] spelling-bee@local \(core: head; heavy: log\.line\) cambió sin persistHolder/);
  await pc._flushProjectChatsAsyncForTests();
  assert.deepEqual(await warningsOf(() => pc.sweepProjectChats()), [], 'adopted: the next sweep is quiet');
});

test('a message pushed without persistHolder is named as a length change', async () => {
  seedAndRestart();
  await boot();
  const h = pc.getHolder('spelling-bee', 'local');
  h.chats[0].messages.push({ id: 'silent', role: 'user', text: 'x', ts: new Date().toISOString() });
  const lines = await warningsOf(() => pc.sweepProjectChats());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\] spelling-bee@local \(heavy: log\/messages length\)/);
});

// The same batch, for another reason: a sweep that ran while the timer's async
// write was still on its way through the holders it had taken off the dirty list.
test('a sweep during the async write does not flag the holders that write is carrying', async () => {
  seedAndRestart();
  await boot();
  for (const project of PROJECTS) {
    const h = pc.getHolder(project, 'local');
    store.addLog(h, 'chat', 'a line, persisted');
    store.touch(h);
  }
  const write = pc._flushProjectChatsAsyncForTests();   // started, not awaited
  const lines = await warningsOf(() => pc.sweepProjectChats());
  await write;
  assert.deepEqual(lines, []);
  assert.deepEqual(await warningsOf(() => pc.sweepProjectChats()), [], 'and quiet once it landed');
});
