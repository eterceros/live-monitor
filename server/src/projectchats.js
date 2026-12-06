import './bootsnapshot.js';   // first: the start-up snapshot comes before any write
import { readFileSync, mkdirSync, existsSync, statSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { store, movedFields, itemKind } from './store.js';
import { migrateChats, resetChatsOnBoot, chatById } from './chats.js';
import { findItem } from './activity.js';
import { machines, machineFor, machineViewFor, ensureHome } from './machine.js';
import { ensureCheckout } from './checkout.js';
import { listProjects, projectOf, baseBranchOf } from './projects.js';
import { ensureDetachedWorktree, refreshDetachedWorktree, isProjectWorktree } from './worktree.js';
import { PROJECT_WORKTREE_DIR, isHolderKey, parseHolderKey } from './keys.js';
import { SerCache, objectChunks, writeAtomicSync, writeChunksAtomic } from './persistcache.js';
import {
  SPLIT_MARK, coreText, heavyChunks, heavyItems, heavyPath, mergeHeavy, readHeavy, quarantine, ensureHeavyDir, backupOnce, retireLegacyName,
  asideUnadopted, newerDataFiles, safeName,
} from './splitfmt.js';
import {
  COLD_VERSION, DETAIL_FIELDS, coldHolderDir, coldChatDir, coldPath, pickDetail, coolable, readCold, writeCold,
} from './coldstore.js';
import { readJsonDurable, quarantine as moveAside } from './durable.js';
import { reportDataProblem, reportRead } from './datahealth.js';

// Pure helpers live in `keys.js` (the runner imports them and must not pull in
// this module's store); re-exported so every importer here keeps working.
export { PROJECT_WORKTREE_DIR, isHolderKey, parseHolderKey };

/**
 * The project chat: conversations that belong to a project, not to an issue.
 *
 * Their owner is a **holder** — a plain object shaped enough like a task
 * (`kind: 'project'`, `project`, `machine`, `chats`, `log`, `worktreePath`…)
 * that the chat code in `store.js`/`chats.js`/`pipeline.js` works on it
 * unchanged. A holder is never in the task store, never polled and never on
 * the board's task list; it lives in `projectchats.json` and is dispatched by
 * `store.js` on `task.kind === 'project'`.
 *
 * One holder per (project, machine). All its chats share one detached
 * worktree, `<worktreeRoot>/_proyecto`, cut from `origin/<baseBranch>` — never
 * the project's own checkout.
 */

export const HOLDER_TITLE = 'Proyecto';

const FILE_NAME = 'projectchats.json';
const SCOPE = 'projectchats';   // folder of the holders' data files, under taskdata/
const FILE_VERSION = 1;
// Same window and same reasons as the task store's (`store.js`): the file is
// tens of MB, a burst of tool events must become one write.
const PERSIST_DELAY_MS = process.env.HFSMON_PERSIST_DELAY_MS !== undefined
  ? Number(process.env.HFSMON_PERSIST_DELAY_MS)
  : 3000;
const SWEEP_INTERVAL_MS = Number(process.env.HFSMON_SWEEP_INTERVAL_MS ?? 60_000);
/** Activity finished longer ago than this moves its detail to the cold store (`coldstore.js`). */
const COLD_AFTER_MS = Number(process.env.HFSMON_COLD_AFTER_MS ?? 24 * 60 * 60 * 1000);
/** How often the cooling runs (and once at boot). 0 or less: only at boot. */
const COLD_INTERVAL_MS = Number(process.env.HFSMON_COLD_INTERVAL_MS ?? 60 * 60 * 1000);
/** Previous versions kept of the main file and of each data file (hard links: `durable.js`). */
const GENERATIONS = 1;

const file = () => path.join(DATA_DIR, FILE_NAME);

/** key → holder. Filled by `loadProjectChats`, lazily. */
const holders = new Map();
let loaded = false;
let dirty = false;
let timer = null;
let sweepTimer = null;
let writing = false;
/** What the running async write took off the dirty lists and has not landed yet: a sync flush must write it again. */
let inflight = false;
const inflightKeys = new Set();
let seqStarted = 0;
let seqLanded = 0;
/** What the running sweep found moved in the holder it is checking: `{ core, heavy }` field names, for the warning. */
let why = null;
const coreCache = () => new SerCache(coreText, { onMoved: (_obj, before, after) => {
  if (why) for (const f of movedFields(before, after)) why.core.add(f);
} });
const itemCache = () => new SerCache(JSON.stringify, { onMoved: (obj, before, after) => {
  if (why) for (const f of movedFields(before, after)) why.heavy.add(`${itemKind(obj)}.${f}`);
} });
/** Text of each holder's entry in the main file (everything but log and messages). */
let coreSer = coreCache();
/** Text of each log line and message, so a write re-serializes only what changed. */
let itemSer = itemCache();
/** Keys of the holders whose data file is not on disk yet. */
const heavyDirty = new Set();
/** The file on disk is still the old, single-file format (until the first write migrates it). */
let legacy = false;
/** The migration failed: keep writing the old format. */
let noSplit = false;
/** Length each array had when it was serialized (to notice a silent push/splice). */
let lens = new WeakMap();
/** key → in-flight `ensureHolderWorktree`, so two chats starting at once create it once. */
const ensuring = new Map();
/** key → in-flight `refreshHolderWorktree`: one move of the shared worktree at a time. */
const refreshing = new Map();
/** Number of the newest flush started; a cold folder waits for a flush started after its chat was emptied. */
let flushNo = 0;
/** Cold folder of a chat emptied or deleted → `flushNo` when that was asked. Removed once the hot file says so. */
const coldDrops = new Map();
/** Cold chat folders a cooling is writing into right now: a drop waits for it. */
const coolingDirs = new Set();
/** The cooling in flight, so two never overlap. */
let cooling = null;
let coolTimer = null;

export const holderKey = (project, machine) => `${project}@${machine}`;

/**
 * The machines a project's chat can live on: the ones its project can stand on
 * (`machineViewFor` refuses a non-default project on a runner, deliberately).
 * Unknown project: none.
 */
export function holderMachines(projectId) {
  if (typeof projectId !== 'string' || !projectId) return [];
  return Object.keys(machines()).filter((name) => machineViewFor({ project: projectId }, name).machine);
}

function newHolder(project, machine) {
  const holder = {
    kind: 'project',
    project,
    machine,
    issue: null,
    title: HOLDER_TITLE,
    baseBranch: baseBranchOf(project),
    worktreePath: null,
    head: null,
    chats: [],
    log: [],
    updatedAt: new Date().toISOString(),
  };
  migrateChats(holder); // gives it its principal conversation
  return holder;
}

/** Reads the file once. Idempotent; a missing or unreadable file means "no holders yet". */
export function loadProjectChats() {
  if (loaded) return;
  loaded = true;
  const f = file();
  // A damaged file (a power cut leaves it full of zeros) is read from its previous
  // version; with none it is moved aside under a name of its own (never over an
  // earlier one) and the board starts without project chats. Their data files stay:
  // a holder created afresh moves the one it would overwrite aside (`asideUnadopted`).
  const read = reportRead(f, readJsonDurable(f, { generations: GENERATIONS }), 'The project chats');
  if (read.status !== 'ok') return;
  const raw = read.value;
  // Read from its previous version: the damaged file is aside, the name is written again soon.
  if (read.source !== f) { dirty = true; if (!timer) arm(); }
  for (const [key, holder] of Object.entries(raw?.holders ?? {})) {
    if (!holder || typeof holder !== 'object' || holder.kind !== 'project') continue;
    const parsed = parseHolderKey(key);
    if (!parsed) continue;
    if (holder[SPLIT_MARK]) loadHeavy(f, key, holder); else legacy = true;
    holder.project = parsed.project;
    holder.machine = parsed.machine;
    holder.issue = null;
    holder.title = HOLDER_TITLE;
    holder.log = Array.isArray(holder.log) ? holder.log : [];
    migrateChats(holder);
    resetChatsOnBoot(holder);
    holders.set(key, holder);
  }
  if (legacy) {
    // An old copy restored over a split file: converting it would overwrite the
    // newer data files with its older history. Kept in the old format instead.
    const newer = newerDataFiles(DATA_DIR, SCOPE, read.source ?? f, [...holders.keys()]);
    if (newer.length) {
      noSplit = true;
      reportDataProblem({
        file: f,
        problem: `The project chats are in the old one-file format, but the data files of ${newer.join(', ')} are newer than it: it looks like an older copy restored over newer data`,
        action: 'Not converted, so the newer data files are not overwritten; the file keeps being saved in the old format. Compare them and restore the right copy.',
      });
    }
  }
}

/**
 * Puts a split holder's log and messages back from its data file. One that is
 * missing or unreadable is reported (an unreadable one is moved aside so the next
 * write cannot overwrite it); the holder starts with no history, and the
 * `.pre-split.bak` left at migration still has it.
 */
function loadHeavy(f, key, holder) {
  const r = readHeavy(DATA_DIR, SCOPE, key);
  if (r.ok && r.recovered) {
    const kept = moveAside(r.file, 'corrupt');
    // Its name is empty now: the recovered history is written back under it soon.
    heavyDirty.add(key);
    dirty = true;
    if (!timer) arm();
    reportDataProblem({
      file: r.file,
      problem: `The project chat ${key} could not be read (${r.recovered.error})`,
      action: `Loaded from its previous version ${path.basename(r.recovered.from)}; the last few seconds before it may be missing.${kept ? ` The damaged file was kept as ${path.basename(kept)}.` : ''}`,
    });
  }
  if (!r.ok) {
    const aside = r.reason === 'corrupt' ? quarantine(r.file) : null;
    console.error(`[projectchats] ${f}: el chat ${key} está dividido pero ${r.file} está ${r.foreign ? 'a nombre de otro id (no se lee)' : r.reason === 'missing' ? 'ausente' : `ilegible (${r.error}); ${aside ? `movido a ${aside}` : 'NO se pudo apartar'}`}; arranca sin historial (la copia .pre-split.bak, si existe, tiene el de la fecha de la conversión)`);
    if (!r.foreign) {
      reportDataProblem({
        file: r.file,
        problem: `The project chat ${key} is ${r.reason === 'missing' ? 'missing' : `unreadable (${r.error})`} and has no usable previous version`,
        action: `It starts without its messages.${aside ? ` The damaged file was kept as ${path.basename(aside)}.` : r.reason === 'corrupt' ? ' The damaged file could NOT be moved aside.' : ''} A .pre-split.bak, if there is one, holds the history as of the conversion only.`,
      });
    }
    delete holder[SPLIT_MARK];
    return;
  }
  if (r.legacyName) console.error(`[projectchats] ${f}: el chat ${key} se leyó de ${r.file}, con el nombre antiguo; se reescribe con el nombre nuevo`);
  const lost = mergeHeavy(holder, r.heavy);
  if (lost.log || lost.chats.length) {
    console.error(`[projectchats] ${f}: el chat ${key} perdió en ${r.file}: ${lost.log ? 'el log ' : ''}${lost.chats.length ? `mensajes de ${lost.chats.join(', ')}` : ''}`);
  }
  if (lost.merged || lost.orphans.length) {
    // An older build wrote into the main file after the split (both united), or the data
    // file has messages of a chat the main file does not list (a cut between the writes).
    // A copy of the data file as it was is kept (the next write replaces it) and the log says so.
    let bak = null;
    try { bak = backupOnce(r.file, lost.orphans.length ? 'orphan-chats' : 'pre-merge'); } catch (e) { bak = `(sin copia: ${e.message})`; }
    const line = lost.orphans.length
      ? `Recovered data: the data file had messages of chats this project chat does not list (${lost.orphans.join(', ')}); copy kept in ${bak}`
      : `Recovered data: an older build had written into the main file after the split; both were united; copy of the data file kept in ${bak}`;
    console.error(`[projectchats] ${f}: ${key}: ${line}`);
    holder.log ??= [];
    holder.log.push({ ts: new Date().toISOString(), phase: 'chat', line });
  }
}

/**
 * The start-up write of every holder, as the task store does at boot.
 *
 * A file still in the old format is converted now: a backup, every holder's data
 * file, then the main file. Without this the conversion would wait for the first
 * write of a project chat and block the board for those seconds mid-session.
 *
 * An already split file is written too, holder by holder, but only where the
 * text differs from what is on disk (`unchangedOnDisk`: an identical file is not
 * rewritten, so no `.bak` rotates). That does two things:
 * - it saves what loading changed without `persistHolder` (`resetChatsOnBoot`
 *   stops running activity, `loadHeavy` may add a recovery line);
 * - it serializes every holder's log and messages once, so the sweep has a
 *   baseline to compare with. Without it a holder loaded and not used since had
 *   no recorded array lengths, and the first sweep flagged nearly every holder
 *   as «changed without persistHolder».
 */
export function migrateProjectChatsOnBoot() {
  loadProjectChats();
  if (!holders.size) return;
  for (const key of holders.keys()) heavyDirty.add(key);
  dirty = true;
  flushProjectChats();
}

/** Test seam: the holders in memory, as `[key, holder]`. */
export function _loadedHoldersForTests() {
  loadProjectChats();
  return [...holders];
}

/** Test seam: forget everything in memory (the file is untouched). */
export function _resetProjectChatsForTests() {
  if (timer) clearTimeout(timer);
  timer = null;
  settled.clear();
  dirty = false;
  coreSer = coreCache();
  itemSer = itemCache();
  heavyDirty.clear();
  inflight = false;
  inflightKeys.clear();
  legacy = false;
  noSplit = false;
  lens = new WeakMap();
  loaded = false;
  holders.clear();
  ensuring.clear();
  refreshing.clear();
  coldDrops.clear();
  coolingDirs.clear();
}

function allowed(project, machine) {
  return Boolean(projectOf(project)) && holderMachines(project).includes(machine);
}

/** The holder of a project on a machine; created (with its principal chat) on first ask. */
export function getHolder(project, machine) {
  loadProjectChats();
  if (!allowed(project, machine)) {
    throw new Error(`No project chat for ${JSON.stringify(project)} on machine ${JSON.stringify(machine)}`);
  }
  const key = holderKey(project, machine);
  let holder = holders.get(key);
  if (!holder) {
    holder = newHolder(project, machine);
    holders.set(key, holder);
    persistHolder(holder);
  }
  // Live, not frozen: the registry may have changed the base since last time.
  const base = baseBranchOf(project);
  if (holder.baseBranch !== base) {
    holder.baseBranch = base;
    persistHolder(holder);
  }
  return holder;
}

/** `null` when the key is not a holder key or its holder is not allowed. */
export function getHolderByKey(key) {
  const parsed = parseHolderKey(key);
  if (!parsed) return null;
  try {
    return getHolder(parsed.project, parsed.machine);
  } catch {
    return null;
  }
}

/** Every holder of every registered project on every machine it can stand on. */
export function allHolders() {
  const out = [];
  for (const p of listProjects()) {
    for (const machine of holderMachines(p.id)) {
      const h = getHolderByKey(holderKey(p.id, machine));
      if (h) out.push(h);
    }
  }
  return out;
}

/** The main file as pieces of text, each holder's entry from the cache. */
function coreChunks({ plain = false } = {}) {
  const textOf = (v) => (plain ? JSON.stringify(v) : coreSer.text(v));
  return objectChunks(textOf, [...holders], { prefix: `{"version":${FILE_VERSION},"holders":`, suffix: '}' });
}

const heavyFile = (key) => heavyPath(DATA_DIR, SCOPE, key);

function* arraysOf(holder) {
  if (Array.isArray(holder.log)) yield holder.log;
  for (const chat of Array.isArray(holder.chats) ? holder.chats : []) {
    if (chat && Array.isArray(chat.messages)) yield chat.messages;
  }
}

/** A holder's log and messages as pieces; also remembers how long each array was. */
function heavyOf(holder) {
  const out = heavyChunks(holder, (item) => itemSer.text(item), holderKey(holder.project, holder.machine));
  for (const arr of arraysOf(holder)) lens.set(arr, arr.length);
  return out;
}

/** An array longer or shorter than when serialized, a new array, or an item nobody serialized. */
function shapeMoved(holder) {
  for (const arr of arraysOf(holder)) {
    if (lens.get(arr) !== arr.length) return true;
    for (const item of arr) {
      if (item !== null && typeof item === 'object' && !itemSer.has(item)) return true;
    }
  }
  return false;
}

function* itemEntries(key, holder) {
  for (const item of heavyItems(holder)) yield [key, item];
}

function sameAsFile(f, chunks) {
  try {
    const text = chunks.join('');
    return statSync(f).size === Buffer.byteLength(text) && readFileSync(f, 'utf8') === text;
  } catch {
    return false;
  }
}

/**
 * Files this process has compared with or written: the first write of each is
 * skipped when the file already holds exactly that text (a start-up re-saves every
 * holder, and an identical rewrite would rotate a copy of itself into `.bak`).
 */
const settled = new Set();
const unchangedOnDisk = (f, chunks) => {
  if (settled.has(f)) return false;
  settled.add(f);
  return sameAsFile(f, chunks);
};

const seqs = new Map();      // file → sequence of the newest write started
const landed = new Map();    // file → sequence of the newest write that landed
const nextSeq = (f) => { const n = (seqs.get(f) ?? 0) + 1; seqs.set(f, n); return n; };
const current = (f, seq) => (landed.get(f) ?? 0) < seq;

function writeHeavySync(key, holder, { verify = false } = {}) {
  const f = heavyFile(key);
  const chunks = heavyOf(holder);
  ensureHeavyDir(f);
  if (unchangedOnDisk(f, chunks)) return;
  asideUnadopted(f, `Project chat ${key}`);
  const seq = nextSeq(f);
  writeAtomicSync(f, chunks, { generations: GENERATIONS });
  landed.set(f, seq);
  if (verify && readFileSync(f, 'utf8') !== chunks.join('')) throw new Error(`${f}: what was written does not match what was read back`);
  retireLegacyName(DATA_DIR, SCOPE, key, [...holders.keys()]);
}

function writeCoreSync(opts) {
  const f = file();
  const chunks = coreChunks(opts);
  if (unchangedOnDisk(f, chunks)) return;
  const seq = nextSeq(f);
  writeAtomicSync(f, chunks, { generations: GENERATIONS });
  landed.set(f, seq);
}

/**
 * Everything, synchronously. The first write of a file still in the old format
 * is the migration: a backup of it (never overwritten), every holder's data
 * file written and read back, and only then the main file. If any of that fails
 * the old format keeps being written — saving never stops.
 */
function writeAllSync(keys) {
  mkdirSync(DATA_DIR, { recursive: true });
  if (noSplit) return writeCoreSync({ plain: true });
  if (legacy) {
    const f = file();
    try {
      const bak = existsSync(f) ? backupOnce(f) : null;
      for (const [key, holder] of holders) writeHeavySync(key, holder, { verify: true });
      writeCoreSync();
      legacy = false;
      if (bak) console.log(`[projectchats] ${f}: pasa al formato dividido; copia de seguridad en ${bak}`);
    } catch (e) {
      noSplit = true;
      console.error(`[projectchats] ${f}: no se pudo migrar al formato dividido (${e.message}); sigue en el formato antiguo`);
      writeCoreSync({ plain: true });
    }
    return undefined;
  }
  for (const key of keys) {
    const holder = holders.get(key);
    if (holder) writeHeavySync(key, holder);
  }
  return writeCoreSync();
}

/** Holders whose data moved with no `persistHolder` to say so; their cached text is dropped. */
function revalidateAll() {
  const moved = new Set(coreSer.revalidate([...holders]));
  for (const [key, holder] of holders) {
    for (const label of itemSer.revalidate(itemEntries(key, holder))) moved.add(label);
    if (shapeMoved(holder)) moved.add(key);
  }
  return [...moved];
}

function adoptMoved(keys) {
  for (const key of keys) {
    const holder = holders.get(key);
    if (!holder) continue;
    coreSer.invalidate(holder);
    for (const item of heavyItems(holder)) itemSer.invalidate(item);
    heavyDirty.add(key);
    dirty = true;
  }
}

/**
 * Writes the project chats now, synchronously (the way out): tmp + rename, so a
 * kill never leaves half a file. It first re-serializes every holder and
 * compares with the cached text, so a holder changed without `persistHolder`
 * is saved too. Returns the writes that failed, `[{file, error}]` (empty: all on disk).
 */
export function flushProjectChats() {
  const failures = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  adoptMoved(revalidateAll());
  // A write in flight took the dirty flags off when it started; if the process
  // leaves now (a signal, upgrade.js) it is cut off half-way. Write it all again;
  // the sequence check then drops the older in-flight text.
  if (inflight) {
    dirty = true;
    for (const k of inflightKeys) heavyDirty.add(k);
  }
  if (!dirty) {
    // Everything asked so far is on disk (an async write in flight set `dirty` above).
    if (!writing) runColdDrops(flushNo + 1);
    return failures;
  }
  dirty = false;
  const keys = [...heavyDirty];
  heavyDirty.clear();
  const no = ++flushNo;
  try {
    writeAllSync(keys);
    runColdDrops(no);
  } catch (e) {
    dirty = true;
    keys.forEach((k) => heavyDirty.add(k));
    console.error(`[projectchats] no se pudo guardar ${file()}: ${e.message}`);
    failures.push({ file: file(), error: e.message });
    if (!timer) arm();   // try again soon
  }
  return failures;
}

/** The timer's write: same files, written a piece per turn so the loop is never held for all of it. */
async function flushProjectChatsAsync() {
  if (writing) return;
  writing = true;
  const keys = [...heavyDirty];
  heavyDirty.clear();
  const wasDirty = dirty;
  dirty = false;
  inflight = wasDirty;
  inflightKeys.clear();
  for (const k of keys) inflightKeys.add(k);
  const no = ++flushNo;
  let ok = false;
  try {
    if (!wasDirty) return;
    // The migration (once) and the old-format fallback go through the synchronous path.
    if (legacy || noSplit) { writeAllSync(keys); ok = true; return; }
    mkdirSync(DATA_DIR, { recursive: true });
    for (const key of keys) {             // the data files first, the main file last
      const holder = holders.get(key);
      if (!holder) continue;
      const f = heavyFile(key);
      const parts = heavyOf(holder);       // a snapshot: immutable strings from here on
      ensureHeavyDir(f);
      asideUnadopted(f, `Project chat ${key}`);
      const seq = nextSeq(f);
      if (await writeChunksAtomic(f, parts, () => current(f, seq), { generations: GENERATIONS })) {
        landed.set(f, seq);
        retireLegacyName(DATA_DIR, SCOPE, key, [...holders.keys()]);
      }
    }
    const f = file();
    const parts = coreChunks();
    const seq = nextSeq(f);
    if (await writeChunksAtomic(f, parts, () => current(f, seq), { generations: GENERATIONS })) landed.set(f, seq);
    ok = true;
  } catch (e) {
    dirty = true;
    keys.forEach((k) => heavyDirty.add(k));
    console.error(`[projectchats] no se pudo guardar ${file()}: ${e.message}`);
  } finally {
    inflight = false;
    inflightKeys.clear();
    writing = false;
    if (ok) runColdDrops(no);
    if (dirty && !timer) arm();
  }
}

/** Test seam: the write the timer runs, now, awaitable. */
export async function _flushProjectChatsAsyncForTests() {
  if (timer) { clearTimeout(timer); timer = null; }
  while (writing) await new Promise((r) => setTimeout(r, 5));
  await flushProjectChatsAsync();
}

/** Slice-by-slice check for holders changed without `persistHolder`; resolves to their keys. */
export async function sweepProjectChats() {
  const moved = new Set();
  const reasons = new Map();
  let start = performance.now();
  for (const [key, holder] of holders) {
    if (heavyDirty.has(key)) continue;   // known dirty: its next write carries whatever else moved
    why = { core: new Set(), heavy: new Set() };
    try {
      if (coreSer.revalidate([[key, holder]]).length) moved.add(key);
      if (shapeMoved(holder)) { moved.add(key); why.heavy.add('log/messages length'); }
      for (const label of await itemSer.sweep(itemEntries(key, holder))) moved.add(label);
      reasons.set(key, describeWhy(why));
    } finally {
      why = null;
    }
    if (performance.now() - start > 8) {
      await new Promise((r) => setImmediate(r));
      start = performance.now();
    }
  }
  const keys = [...moved];
  if (keys.length) {
    console.error(`[projectchats] ${keys.map((k) => `${k}${reasons.get(k) ?? ''}`).join(', ')} cambió sin persistHolder; se guarda igualmente`);
    adoptMoved(keys);
    if (!timer) arm();
  }
  return keys;
}

/** ` (core: a, b; heavy: log.line)`: which part of the holder moved and, as far as it can tell, which fields. */
function describeWhy({ core, heavy }) {
  const cap = (set) => [...set].slice(0, 8).join(', ');
  const parts = [];
  if (core.size) parts.push(`core: ${cap(core)}`);
  if (heavy.size) parts.push(`heavy: ${cap(heavy)}`);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

function armSweep() {
  if (!(SWEEP_INTERVAL_MS > 0) || sweepTimer) return;
  sweepTimer = setTimeout(async () => {
    sweepTimer = null;
    try { await sweepProjectChats(); } catch (e) { console.error(`[projectchats] sweep: ${e.message}`); }
    armSweep();
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

function arm() {
  timer = setTimeout(() => {
    timer = null;
    flushProjectChatsAsync();
  }, PERSIST_DELAY_MS);
  timer.unref?.();
}

/**
 * Coalesced write, like the task store's: bursts of tool events become one write.
 * `hint === 'append'` comes from the callers that know exactly what they changed
 * (a log line or message added, one message patched): what is already serialized
 * is kept. Any other call distrusts everything the holder has.
 */
export function persistHolder(holder, hint = null, changed = null) {
  if (holder) {
    const key = holderKey(holder.project, holder.machine);
    // A holder handed in that is not the registered one still gets saved.
    if (!holders.has(key)) holders.set(key, holder);
    coreSer.invalidate(holder);
    itemSer.invalidate(changed);   // the one message a patch changed, if the caller said which
    if (hint !== 'append') for (const item of heavyItems(holder)) itemSer.invalidate(item);
    heavyDirty.add(key);
  } else {
    coreSer.invalidateAll();
    itemSer.invalidateAll();
    for (const key of holders.keys()) heavyDirty.add(key);
  }
  dirty = true;
  armSweep();
  if (timer) return;
  arm();
}

// ---------------------------------------------------------------------------
// Cold activity: the detail of what finished long ago lives outside the hot file.

/** True when the hot file on disk holds exactly what memory holds for this holder. */
const holderClean = (key) => !heavyDirty.has(key) && !inflightKeys.has(key) && !legacy;

/** Removes the cold folders whose emptying is on disk now (asked before flush `no` started). */
function runColdDrops(no) {
  for (const [dir, after] of coldDrops) {
    if (after >= no || coolingDirs.has(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      coldDrops.delete(dir);
    } catch (e) {
      console.error(`[projectchats] no se pudo borrar ${dir}: ${e.message}`);
    }
  }
}

/**
 * A chat was emptied or deleted: its cold detail goes too, but only once the
 * hot file no longer lists the cold items (the next flush that lands). Removing
 * it first and dying before that write would leave cold items with no detail.
 */
export function forgetColdChat(holder, chatId) {
  if (!holder || typeof chatId !== 'string') return;
  coldDrops.set(coldChatDir(DATA_DIR, holderKey(holder.project, holder.machine), chatId), flushNo);
}

/** The top-level item `itemId` of a chat, and its activity message. */
function topItemOf(chat, itemId) {
  for (const m of chat?.messages ?? []) {
    if (m?.role !== 'activity' || !Array.isArray(m.items)) continue;
    const item = m.items.find((i) => i?.id === itemId);
    if (item) return { message: m, item };
  }
  return null;
}

/** The cold entry of one item: `{detail}` or null (no file, damaged file, no entry). */
function coldEntry(key, chatId, messageId, itemId) {
  const f = coldPath(DATA_DIR, key, chatId, messageId);
  const r = readCold(f);
  if (r.status === 'failed') {
    console.error(`[projectchats] ${f}: no se pudo leer (${(r.problems ?? []).map((p) => p.problem).join('; ')})`);
  }
  if (r.status !== 'ok') return null;
  const entry = r.doc.items[itemId];
  return entry && entry.detail && typeof entry.detail === 'object' && !Array.isArray(entry.detail) ? entry : null;
}

/**
 * What `GET …/chats/:chatId/activity/:itemId/detail` answers: `{status, body}`.
 * A cold item's stripped fields come from its cold file; an item that is not
 * (or no longer) cold answers its own fields, so a page that saw it cold a
 * moment ago still gets them.
 */
export function coldDetailOf(holder, chatId, itemId) {
  const chat = chatById(holder, chatId);
  if (!chat) return { status: 404, body: { error: 'that chat does not exist' } };
  const found = topItemOf(chat, itemId);
  if (!found) return { status: 404, body: { error: 'that item is not in this chat' } };
  if (!found.item.cold) return { status: 200, body: { detail: pickDetail(found.item) } };
  const entry = coldEntry(holderKey(holder.project, holder.machine), chat.id, found.message.id, itemId);
  if (!entry) return { status: 404, body: { error: 'the detail of that item is not in its cold store' } };
  return { status: 200, body: { detail: entry.detail } };
}

/**
 * Brings a cold item back into the hot file — for `backfillAgent`/`agentCalls`,
 * which work on an agent's `children`. `itemId` may be the cold item itself or
 * an agent nested in its stripped children. Nothing to do when it is hot or
 * unknown. Throws when it is cold and its detail cannot be read: the item stays
 * cold and nothing is half-restored. The cold entry stays on disk (removed by
 * the next prune, once the hot file says it is no longer cold).
 */
export function warmColdItem(holder, chat, itemId) {
  if (!chat || typeof itemId !== 'string') return false;
  const key = holderKey(holder.project, holder.machine);
  let target = null;
  const coldTops = [];
  for (const m of chat.messages ?? []) {
    if (m?.role !== 'activity' || !Array.isArray(m.items)) continue;
    for (const top of m.items) {
      if (!top || typeof top !== 'object') continue;
      if (top.id === itemId) { if (!top.cold) return false; target = { message: m, item: top }; break; }
      if (top.cold) coldTops.push({ message: m, item: top });
      else if (Array.isArray(top.children) && findItem(top.children, (i) => i.id === itemId)) return false;
    }
    if (target) break;
  }
  let entry = null;
  if (target) {
    entry = coldEntry(key, chat.id, target.message.id, itemId);
  } else {
    // Nested: only an agent has children, so only a cold agent can hide it.
    for (const c of coldTops) {
      if (c.item.kind !== 'agent') continue;
      const e = coldEntry(key, chat.id, c.message.id, c.item.id);
      if (Array.isArray(e?.detail.children) && findItem(e.detail.children, (i) => i.id === itemId)) {
        target = c;
        entry = e;
        break;
      }
    }
    if (!target) return false;
  }
  if (!entry) throw new Error('The detail of that item could not be read back from its cold store');
  const { message, item } = target;
  for (const f of DETAIL_FIELDS) if (entry.detail[f] !== undefined) item[f] = entry.detail[f];
  delete item.cold;
  store.updateChat(holder, chat, message, { item, parentId: null });
  return true;
}

/**
 * Writes one message's cold file, then strips the items it now holds. The
 * order is the safety: the detail is on disk (fsync'd, renamed) before the hot
 * item loses it, and the hot item is saved through `persistHolder` after. A cut
 * anywhere leaves the detail in at least one of the two files.
 */
async function coolMessage(key, holder, chat, message, items, now) {
  const dir = coldChatDir(DATA_DIR, key, chat.id);
  const f = coldPath(DATA_DIR, key, chat.id, message.id);
  const entries = {};
  const prev = readCold(f, { aside: true });
  if (prev.status === 'ok') Object.assign(entries, prev.doc.items);
  else if (prev.status === 'failed') {
    reportDataProblem({
      file: f,
      problem: `The cold activity file of the project chat ${key} could not be read`,
      action: `It is written again with what cools now.${prev.keptAt ? ` The damaged file was kept as ${path.basename(prev.keptAt)}.` : ''} Items that were cold in it show no detail.`,
    });
  }
  const cooledAt = new Date(now).toISOString();
  const snap = new Map();
  for (const item of items) {
    const detail = pickDetail(item);
    snap.set(item, detail);
    entries[item.id] = { cooledAt, detail };
  }
  coolingDirs.add(dir);
  try {
    await writeCold(f, { v: COLD_VERSION, key, chatId: chat.id, messageId: message.id, items: entries });
  } catch (e) {
    console.error(`[projectchats] ${f}: no se pudo escribir el detalle frío (${e.message}); se queda en el archivo caliente`);
    return 0;
  } finally {
    coolingDirs.delete(dir);
  }
  // Gone while it was written (emptied, deleted, trimmed, reset): nothing to strip.
  if (holders.get(key) !== holder || !holder.chats.includes(chat) || !chat.messages.includes(message) || coldDrops.has(dir)) return 0;
  let n = 0;
  for (const [item, detail] of snap) {
    if (item.cold || !message.items.includes(item)) continue;
    // Changed while it was written (a backfill): it stays hot, the next run takes it.
    if (!DETAIL_FIELDS.every((fld) => item[fld] === detail[fld])) continue;
    for (const fld of DETAIL_FIELDS) delete item[fld];
    item.cold = true;
    n += 1;
  }
  if (n) persistHolder(holder, 'append', message);
  return n;
}

/**
 * Cold files nobody points at any more: a deleted chat's folder, a message the
 * history cap dropped, a turn whose items were all warmed again. Only for a
 * holder whose hot file on disk matches memory, or a cut could leave a cold
 * item on disk whose detail was just removed.
 */
function pruneCold(key, holder) {
  const hdir = coldHolderDir(DATA_DIR, key);
  let names;
  try { names = readdirSync(hdir); } catch { return 0; }
  const chats = new Map((holder.chats ?? []).filter((c) => typeof c?.id === 'string').map((c) => [safeName(c.id), c]));
  let n = 0;
  for (const name of names) {
    const cdir = path.join(hdir, name);
    if (coldDrops.has(cdir) || coolingDirs.has(cdir)) continue;
    const chat = chats.get(name);
    try {
      if (!chat) { rmSync(cdir, { recursive: true, force: true }); n += 1; continue; }
      const live = new Set((chat.messages ?? [])
        .filter((m) => m?.role === 'activity' && typeof m.id === 'string' && m.items?.some((i) => i?.cold))
        .map((m) => `${safeName(m.id)}.json`));
      for (const file of readdirSync(cdir)) {
        if (!file.endsWith('.json') || live.has(file)) continue;
        unlinkSync(path.join(cdir, file));
        n += 1;
      }
    } catch (e) {
      console.error(`[projectchats] ${cdir}: no se pudo podar (${e.message})`);
    }
  }
  return n;
}

async function coolAll({ now = Date.now() } = {}) {
  loadProjectChats();
  const cutoff = now - COLD_AFTER_MS;
  const out = { cooled: 0, files: 0, pruned: 0 };
  for (const [key, holder] of [...holders]) {
    for (const chat of [...(Array.isArray(holder.chats) ? holder.chats : [])]) {
      if (!chat || typeof chat.id !== 'string' || !Array.isArray(chat.messages)) continue;
      if (coldDrops.has(coldChatDir(DATA_DIR, key, chat.id))) continue;
      for (const m of [...chat.messages]) {
        // The live turn's tree is never cooled, whatever its items say.
        if (m?.role !== 'activity' || m === chat.activity || typeof m.id !== 'string' || !Array.isArray(m.items)) continue;
        const items = m.items.filter((i) => coolable(i, m, cutoff));
        if (!items.length) continue;
        out.cooled += await coolMessage(key, holder, chat, m, items, now);
        out.files += 1;
      }
    }
    if (holders.get(key) === holder && holderClean(key)) out.pruned += pruneCold(key, holder);
  }
  if (out.cooled) console.log(`[projectchats] actividad fría: ${out.cooled} elemento(s) a ${out.files} archivo(s)${out.pruned ? `, ${out.pruned} podado(s)` : ''}`);
  return out;
}

/**
 * Moves the detail of activity finished more than `COLD_AFTER_MS` ago to the
 * cold store. Cheap when there is nothing to move: a walk of the items in
 * memory and one directory listing per holder. Resolves to `{cooled, files, pruned}`.
 */
export function coolProjectChats(opts) {
  if (cooling) return cooling;
  cooling = coolAll(opts).finally(() => { cooling = null; });
  return cooling;
}

/** At boot (after the load and the migration) and then every `COLD_INTERVAL_MS`. */
export function startProjectChatCooling() {
  const run = () => { coolProjectChats().catch((e) => console.error(`[projectchats] enfriado: ${e.message}`)); };
  setImmediate(run);
  if (COLD_INTERVAL_MS > 0 && !coolTimer) {
    coolTimer = setInterval(run, COLD_INTERVAL_MS);
    coolTimer.unref?.();
  }
}

const machineOfHolder = (holder) => machineFor(holder.machine ?? 'local', holder.project);

/**
 * The holder's detached worktree, created on first use. Resolves to its path on
 * that machine. Before creating it, a runner gets the project checkout (cloned if
 * missing); `onLine` hears that progress and `onWarning` what the checkout step
 * warns about. A caller that joins a run in flight gets only its result.
 */
export async function ensureHolderWorktree(holder, { onLine, onWarning } = {}) {
  const key = holderKey(holder.project, holder.machine);
  if (ensuring.has(key)) return ensuring.get(key);
  const job = (async () => {
    const name = holder.machine ?? 'local';
    await ensureHome(name);
    // A worktree that is already usable needs no check: it would put a fetch
    // from GitHub in front of every turn. An error here (the runner went away)
    // is left for the checkout step to explain.
    const usable = holder.worktreePath
      && await isProjectWorktree(machineOfHolder(holder), holder.worktreePath).catch(() => false);
    if (!usable) {
      const { warnings } = await ensureCheckout(name, holder.project, { onLine });
      for (const warning of warnings) onWarning?.(warning);
    }
    const wtPath = await ensureDetachedWorktree(
      machineOfHolder(holder), baseBranchOf(holder.project), PROJECT_WORKTREE_DIR, { onLine },
    );
    if (holder.worktreePath !== wtPath) {
      holder.worktreePath = wtPath;
      store.touch(holder);
    }
    return wtPath;
  })().finally(() => ensuring.delete(key));
  ensuring.set(key, job);
  return job;
}

/**
 * Brings the worktree to origin/base when harmless; records what HEAD is.
 * Resolves to `{ moved, note, head }`. A call made while one runs joins it: a
 * turn stopped mid-refresh leaves the chat free to ask again.
 */
export async function refreshHolderWorktree(holder) {
  if (!holder.worktreePath) return { moved: false, note: null, head: holder.head ?? null };
  const key = holderKey(holder.project, holder.machine);
  if (refreshing.has(key)) return refreshing.get(key);
  const job = (async () => {
    const r = await refreshDetachedWorktree(machineOfHolder(holder), holder.worktreePath, baseBranchOf(holder.project));
    holder.head = r.head;
    store.touch(holder);
    return r;
  })().finally(() => refreshing.delete(key));
  refreshing.set(key, job);
  return job;
}

// The store dispatches on `kind === 'project'` through these.
store.setHolderPersister(persistHolder);
store.setHolderFlusher(flushProjectChats);
