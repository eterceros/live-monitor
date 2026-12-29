import { bootSnapshot } from './bootsnapshot.js';   // first: the start-up snapshot comes before any write
import {
  readFileSync, mkdirSync, existsSync, statSync, readdirSync, rmSync, unlinkSync, renameSync,
} from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { store, movedFields, itemKind } from './store.js';
import { migrateChats, resetChatsOnBoot, chatById } from './chats.js';
import { findItem } from './activity.js';
import { activityItem, detailOf } from './chatwire.js';
import { machines, machineFor, machineViewFor, ensureHome } from './machine.js';
import { ensureCheckout } from './checkout.js';
import { listProjects, projectOf, baseBranchOf } from './projects.js';
import { ensureDetachedWorktree, refreshDetachedWorktree, isProjectWorktree } from './worktree.js';
import { PROJECT_WORKTREE_DIR, isHolderKey, parseHolderKey } from './keys.js';
import { SerCache, slicePacer, objectChunks, writeAtomicSync, writeChunksAtomic } from './persistcache.js';
import {
  SPLIT_MARK, coreText, heavyChunks, heavyItems, heavyPath, mergeHeavy, readHeavy, quarantine, ensureHeavyDir, backupOnce, retireLegacyName,
  asideUnadopted, newerDataFiles, safeName,
} from './splitfmt.js';
import {
  COLD_VERSION, DETAIL_FIELDS, coldHolderDir, coldChatDir, coldPath, pickDetail, coolable, coldCountsOf, readCold, writeCold,
} from './coldstore.js';
import { readJsonDurable, isKnownGood, quarantine as moveAside, generationPath } from './durable.js';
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
/**
 * How long a cold file nobody points at stays aside (`<name>.pruned-<stamp>`)
 * before it is deleted; the same for `.tmp` and `.corrupt-` leftovers.
 */
const COLD_PRUNE_GRACE_MS = Number(process.env.HFSMON_COLD_PRUNE_GRACE_MS ?? 7 * 24 * 60 * 60 * 1000);
/** A cold file that could not be read for a chat's index (held by a scanner) is tried again after this. */
const COLD_RETRY_MS = 5 * 60 * 1000;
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
/**
 * Holders this process loaded whole from a main file read as itself and a data
 * file read as itself: the only ones whose memory can say which cold files are
 * unreferenced. A holder recovered from a `.bak`, loaded with an unreadable,
 * missing or foreign data file, from the old one-file format, or created fresh
 * (its main file entry lost) is never pruned in this process.
 */
const cleanLoaded = new Set();
/**
 * Cold chat folder → `{complete, ids, read, bad, retryAt, building}`: which cold
 * top item holds a nested id (or `task:<taskId>`). `read`: the messages whose
 * file was read; `bad`: those that could not be read now, tried again from
 * `retryAt` on; `building`: the background build in flight (`buildIndex`).
 */
const nestedIdx = new Map();
/** `.bak` file → `{mtimeMs, size, refs}`: what a holder's previous version still points at. */
const bakRefsCache = new Map();
/** Says whether a chat has a turn running now (`setColdGuard`); such a chat is never cooled. */
let coldGuard = (_holder, chat) => Boolean(chat?.busy);

/** Test seam: the clock of the cold index's retries. */
export const coldHooks = { now: () => Date.now() };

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
  const mainClean = read.source === f;
  if (!mainClean) { dirty = true; if (!timer) arm(); }
  for (const [key, holder] of Object.entries(raw?.holders ?? {})) {
    if (!holder || typeof holder !== 'object' || holder.kind !== 'project') continue;
    const parsed = parseHolderKey(key);
    if (!parsed) continue;
    let clean = false;
    if (holder[SPLIT_MARK]) clean = loadHeavy(f, key, holder); else legacy = true;
    if (clean && mainClean) cleanLoaded.add(key);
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
 * `.pre-split.bak` left at migration still has it. True when the data file was
 * read as itself with nothing recovered, lost or united (`cleanLoaded`).
 */
function loadHeavy(f, key, holder) {
  let clean = true;
  const r = readHeavy(DATA_DIR, SCOPE, key);
  if (r.ok && r.recovered) clean = false;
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
    return false;
  }
  if (r.legacyName) clean = false;
  if (r.legacyName) console.error(`[projectchats] ${f}: el chat ${key} se leyó de ${r.file}, con el nombre antiguo; se reescribe con el nombre nuevo`);
  const lost = mergeHeavy(holder, r.heavy);
  if (lost.log || lost.chats.length || lost.merged || lost.orphans.length) clean = false;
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
  return clean;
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
  cleanLoaded.clear();
  nestedIdx.clear();
  bakRefsCache.clear();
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

/** Adds to a running write's `keys` the dirty holders that have no data file yet. Returns whether any joined. */
function joinUnwritten(keys) {
  const fresh = [...heavyDirty].filter((k) => holders.has(k) && !isKnownGood(heavyFile(k)));
  for (const k of fresh) {
    heavyDirty.delete(k);
    inflightKeys.add(k);
    keys.push(k);
  }
  return fresh.length > 0;
}

/**
 * The timer's write: same files, written a piece per turn so the loop is never
 * held for all of it. Resolves to the writes that failed, like `flushProjectChats`.
 */
async function flushProjectChatsAsync() {
  const failures = [];
  if (writing) return failures;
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
    if (!wasDirty) return failures;
    // The migration (once) and the old-format fallback go through the synchronous path.
    if (legacy || noSplit) { writeAllSync(keys); ok = true; return failures; }
    mkdirSync(DATA_DIR, { recursive: true });
    // The data files first, the main file last. A chat created meanwhile is in that main
    // file too, so its data file joins them (as in `store.js`).
    let i = 0;
    for (;;) {
      for (; i < keys.length || joinUnwritten(keys); i++) {
        const key = keys[i];
        const holder = holders.get(key);
        if (!holder) continue;
        const warming = itemSer.warm([...heavyItems(holder)]);
        if (warming) await warming;
        if (holders.get(key) !== holder) continue;   // replaced meanwhile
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
      const warming = coreSer.warm([...holders.values()]);
      if (!warming) break;
      await warming;
      // No yield from here to the main file's text.
      if (!joinUnwritten(keys)) break;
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
    failures.push({ file: file(), error: e.message });
  } finally {
    inflight = false;
    inflightKeys.clear();
    writing = false;
    if (ok) runColdDrops(no);
    if (dirty && !timer) arm();
  }
  return failures;
}

/** The write the timer runs, now, once the one in flight (if any) has ended. */
async function flushProjectChatsNow() {
  if (timer) { clearTimeout(timer); timer = null; }
  while (writing) await new Promise((r) => setTimeout(r, 5));
  return flushProjectChatsAsync();
}

/** Test seam. */
export const _flushProjectChatsAsyncForTests = flushProjectChatsNow;

/**
 * What `flushProjectChats` guarantees without holding the event loop: the
 * holders' part of `store.flushSliced()` (same contract, same reasons).
 */
export async function flushProjectChatsSliced() {
  const pace = slicePacer();
  for (const [key, holder] of [...holders]) {
    const adopt = () => {
      if (holders.get(key) !== holder) return;
      coreSer.invalidate(holder);
      heavyDirty.add(key);
      dirty = true;
      if (!timer) arm();
    };
    const coreMoved = coreSer.stale(holder);
    if (coreMoved || shapeMoved(holder)) adopt();
    for (const item of [...heavyItems(holder)]) {
      if (itemSer.stale(item)) adopt();
      const rest = pace();
      if (rest) await rest;
    }
    const rest = pace();
    if (rest) await rest;
  }
  const failures = await flushProjectChatsNow();
  // Nothing left to write: a cold folder whose emptying is on disk can go, as in the synchronous flush.
  if (!dirty && !writing) runColdDrops(flushNo + 1);
  return failures;
}

/** Slice-by-slice check for holders changed without `persistHolder`; resolves to their keys. */
export async function sweepProjectChats() {
  const moved = new Set();
  const reasons = new Map();
  let start = performance.now();
  for (const [key, holder] of holders) {
    // Known dirty: its next write carries whatever else moved. So does a holder the
    // running async write took off that list and has not reached yet (no recorded
    // lengths, no cached items until it does); the next sweep checks it again.
    if (heavyDirty.has(key) || inflightKeys.has(key)) continue;
    why = { core: new Set(), heavy: new Set() };
    try {
      if (coreSer.revalidate([[key, holder]]).length) {
        moved.add(key);
        dirty = true;   // its stale text is gone: a flush during a yield must know the main file is owed
      }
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
const holderClean = (key) => !heavyDirty.has(key) && !inflightKeys.has(key) && !legacy && !noSplit;

/** Whether memory may decide which of this holder's cold files nobody points at (`cleanLoaded`). */
const prunable = (key) => cleanLoaded.has(key) && holderClean(key);

/**
 * Tells the cooling which chats have a turn running (`pipeline.js` registers
 * its own: busy, starting, or with a live activity tree). Such a chat is not
 * cooled at all this round, whatever its old turns say.
 */
export function setColdGuard(fn) {
  coldGuard = typeof fn === 'function' ? fn : (_holder, chat) => Boolean(chat?.busy);
}

function chatRunning(holder, chat) {
  try {
    return Boolean(coldGuard(holder, chat));
  } catch (e) {
    console.error(`[projectchats] enfriado: no se pudo saber si el chat ${chat?.id} está en marcha (${e.message}); no se enfría`);
    return true;
  }
}

/** The time in a `quarantine` stamp (`20261205T120000Z`), in ms; NaN when it is not one. */
function stampMs(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp ?? '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}

/** `<base>.pruned-<stamp>[-n]` / `<base>.corrupt-<stamp>[-n]`: `{base, tag, at}` or null. */
function asideName(name) {
  const m = /^(.*)\.(pruned|corrupt)-(\d{8}T\d{6}Z)(?:-\d+)?$/.exec(name);
  return m ? { base: m[1], tag: m[2], at: stampMs(m[3]) } : null;
}

/** Moves a cold file or folder aside as `<name>.pruned-<stamp>`; it is deleted after the grace period. */
function setAside(p) {
  const kept = moveAside(p, 'pruned');
  if (!kept) throw new Error(`could not move ${path.basename(p)} aside`);
  return kept;
}

/**
 * Where a message's cold detail is: its own file, or (when that is missing) the
 * newest copy a prune set aside — of the file, or inside its chat's set-aside
 * folder. A prune only sets aside what memory no longer points at; this is how a
 * copy pointed at again within the grace period is still read.
 */
function coldFileOf(key, chatId, messageId) {
  const f = coldPath(DATA_DIR, key, chatId, messageId);
  if (existsSync(f)) return f;
  const name = path.basename(f);
  const cdir = path.dirname(f);
  const hdir = path.dirname(cdir);
  const found = [];
  try {
    for (const n of readdirSync(cdir)) {
      const a = asideName(n);
      if (a?.tag === 'pruned' && a.base === name) found.push({ p: path.join(cdir, n), at: a.at });
    }
  } catch { /* no folder */ }
  try {
    for (const n of readdirSync(hdir)) {
      const a = asideName(n);
      if (a?.tag !== 'pruned' || a.base !== path.basename(cdir)) continue;
      const p = path.join(hdir, n, name);
      if (existsSync(p)) found.push({ p, at: a.at });
    }
  } catch { /* no folder */ }
  found.sort((x, y) => (y.at || 0) - (x.at || 0));
  return found[0]?.p ?? f;
}

/** Removes the cold folders whose emptying is on disk now (asked before flush `no` started): set aside, deleted after the grace period. */
function runColdDrops(no) {
  for (const [dir, after] of coldDrops) {
    if (after >= no || coolingDirs.has(dir)) continue;
    try {
      if (existsSync(dir)) setAside(dir);
      coldDrops.delete(dir);
      nestedIdx.delete(dir);
    } catch (e) {
      console.error(`[projectchats] no se pudo apartar ${dir}: ${e.message}`);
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
  const dir = coldChatDir(DATA_DIR, holderKey(holder.project, holder.machine), chatId);
  coldDrops.set(dir, flushNo);
  nestedIdx.delete(dir);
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

/**
 * One message's cold file: `readCold`'s answer (`ok`, `missing`, `busy`,
 * `failed`), logged when it is not readable. A live file that was read and is
 * damaged (`failed`: empty, zeros, not JSON, wrong shape) is moved aside as
 * `.corrupt-<stamp>`, so it stops holding the live name — every snapshot would
 * list it and count itself damaged — and is never read again; a file that only
 * could not be read now (`busy`) is left where it is. Not while that chat's
 * folder is being written: the rename could take the fresh file.
 */
function readColdOf(key, chatId, messageId) {
  const f = coldFileOf(key, chatId, messageId);
  const live = coldPath(DATA_DIR, key, chatId, messageId);
  const r = readCold(f, { aside: f === live && !coolingDirs.has(path.dirname(live)) });
  if (r.status === 'failed' || r.status === 'busy') {
    console.error(`[projectchats] ${f}: no se pudo leer (${(r.problems ?? []).map((p) => p.problem).join('; ')})`);
  }
  if (r.status === 'failed' && r.keptAt) {
    reportDataProblem({
      file: f,
      severity: 'warning',
      problem: `A cold activity file of the project chat ${key} is damaged (${r.problems.map((p) => p.problem).join('; ')})`,
      action: `It was moved aside as ${path.basename(r.keptAt)}; the items it held show no detail.`,
    });
  }
  return r;
}

/** The cold entry of an item in a read cold file, or null. */
function entryIn(r, itemId) {
  if (r.status !== 'ok') return null;
  const entry = r.doc.items[itemId];
  return entry && entry.detail && typeof entry.detail === 'object' && !Array.isArray(entry.detail) ? entry : null;
}

/**
 * What `GET …/chats/:chatId/activity/:itemId/detail` answers: `{status, body}`.
 * A cold item's stripped fields come from its cold file; one that is not cold
 * answers its own: the chat's page sent it without them (`chatwire.js`), or a
 * page saw it cold a moment ago. 503 when the file is there but cannot be read
 * right now (a scanner holding it).
 */
export function coldDetailOf(holder, chatId, itemId) {
  const chat = chatById(holder, chatId);
  if (!chat) return { status: 404, body: { error: 'that chat does not exist' } };
  const key = holderKey(holder.project, holder.machine);
  let found = topItemOf(chat, itemId);
  const hot = found?.item ?? activityItem(chat, itemId);
  if (hot && !hot.cold) return { status: 200, body: { detail: detailOf(hot) } };
  // A row under an agent that cooled while a page showed it: it went with the agent.
  let nested = false;
  if (!found) {
    const coldTops = coldTopsOf(chat);
    found = coldTops.length ? nestedOwner(key, chat, coldTops, itemId) : null;
    nested = Boolean(found);
  }
  if (!found) return { status: 404, body: { error: 'that item is not in this chat' } };
  const r = readColdOf(key, chat.id, found.message.id);
  if (r.status === 'busy') return { status: 503, body: { error: 'the cold store of that item cannot be read right now; try again' } };
  const entry = entryIn(r, found.item.id);
  const inner = nested && entry ? findItem(entry.detail.children ?? [], (i) => i.id === itemId) : null;
  if (!entry || (nested && !inner)) return { status: 404, body: { error: 'the detail of that item is not in its cold store' } };
  return { status: 200, body: { detail: nested ? pickDetail(inner) : entry.detail } };
}

/** Records which nested ids (and task ids) a cold top item holds. */
function indexInto(idx, messageId, topId, children) {
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const i of list) {
      if (!i || typeof i !== 'object') continue;
      if (typeof i.id === 'string') idx.ids.set(i.id, { messageId, topId });
      if (typeof i.taskId === 'string') idx.ids.set(`task:${i.taskId}`, { messageId, topId });
      walk(i.children);
    }
  };
  walk(children);
}

const idxOf = (dir) => {
  let idx = nestedIdx.get(dir);
  if (!idx) {
    idx = { complete: false, ids: new Map(), read: new Set(), bad: new Set(), retryAt: 0, building: null };
    nestedIdx.set(dir, idx);
  }
  return idx;
};

/** The chat's cold top items that can hide a nested id, by message. */
function indexCandidates(coldTops) {
  const byMessage = new Map();
  for (const c of coldTops) {
    // Only an item that had children can hide one; older cold items carry no counts.
    if (c.item.coldCounts ? !(c.item.coldCounts.tools > 0) : c.item.kind !== 'agent') continue;
    if (!byMessage.has(c.message)) byMessage.set(c.message, []);
    byMessage.get(c.message).push(c.item);
  }
  return byMessage;
}

/** Reads one message's cold file into the index. One that cannot be read now is noted in `bad`, for a later retry. */
function readInto(idx, key, chatId, message, tops) {
  const r = readColdOf(key, chatId, message.id);
  if (r.status === 'busy') { idx.bad.add(message.id); return; }
  // Read (ok), gone (missing) or damaged (failed, moved aside): nothing more to learn from it.
  idx.bad.delete(message.id);
  idx.read.add(message.id);
  for (const top of tops) {
    const e = entryIn(r, top.id);
    if (e) indexInto(idx, message.id, top.id, e.detail.children);
  }
}

/** Every top item of the chat that is cold now. */
function coldTopsOf(chat) {
  const out = [];
  for (const m of chat.messages ?? []) {
    if (m?.role !== 'activity' || !Array.isArray(m.items)) continue;
    for (const top of m.items) if (top && typeof top === 'object' && top.cold) out.push({ message: m, item: top });
  }
  return out;
}

/**
 * Builds a chat's index in the background, one cold file per turn of the event
 * loop. Started by the first session event that reaches the chat
 * (`warmForEvent`): a late event aimed at an old turn comes from a live session,
 * so by then the index is usually built and no event waits for a read. One
 * build per chat at a time; what it has read the synchronous path skips.
 */
function buildIndex(key, chat) {
  const dir = coldChatDir(DATA_DIR, key, chat.id);
  const idx = idxOf(dir);
  if (idx.complete || idx.building) return idx.building;
  const byMessage = indexCandidates(coldTopsOf(chat));
  if (!byMessage.size) {
    // Nothing cold can hide an id; what cools from now on is indexed as it cools (`coolMessage`).
    idx.complete = true;
    return null;
  }
  idx.building = (async () => {
    for (const [message, tops] of byMessage) {
      await new Promise((resolve) => { setImmediate(resolve); });
      if (nestedIdx.get(dir) !== idx || idx.complete) return;
      if (!idx.read.has(message.id) && message.items.some((i) => tops.includes(i) && i.cold)) readInto(idx, key, chat.id, message, tops);
    }
    if (nestedIdx.get(dir) === idx && !idx.complete) {
      idx.complete = true;
      idx.retryAt = coldHooks.now() + COLD_RETRY_MS;
    }
  })().catch((e) => {
    console.error(`[projectchats] índice frío de ${chat.id}: ${e.message}`);
  }).finally(() => { idx.building = null; });
  return idx.building;
}

/** Test seam: the background build of the chat's index in flight, or null. */
export function _coldIndexBuildForTests(holder, chat) {
  return nestedIdx.get(coldChatDir(DATA_DIR, holderKey(holder.project, holder.machine), chat.id))?.building ?? null;
}

/**
 * The cold top item (of `coldTops`) whose stripped children hold `id`. The
 * chat's cold files are read once per process to build the index (one read per
 * message, not per item; in the background when an event started it,
 * `buildIndex`); after that an unknown id costs a map lookup. The cooling adds
 * what it strips. The index counts as built after one attempt: a file that
 * could not be read is tried again only after `COLD_RETRY_MS`, never on every
 * unknown id.
 */
function nestedOwner(key, chat, coldTops, id) {
  const idx = idxOf(coldChatDir(DATA_DIR, key, chat.id));
  let hit = idx.ids.get(id);
  if (!hit) {
    const now = coldHooks.now();
    const retry = idx.complete && idx.bad.size > 0 && now >= idx.retryAt;
    if (!idx.complete || retry) {
      for (const [message, tops] of indexCandidates(coldTops)) {
        if (retry ? idx.bad.has(message.id) : !idx.read.has(message.id)) readInto(idx, key, chat.id, message, tops);
      }
      idx.complete = true;
      idx.retryAt = now + COLD_RETRY_MS;
      hit = idx.ids.get(id);
    }
  }
  if (!hit) return null;
  return coldTops.find((c) => c.message.id === hit.messageId && c.item.id === hit.topId) ?? null;
}

/** Puts a cold top item's detail back. Throws when it cannot be read: nothing is half-restored. */
function warmTop(holder, chat, key, { message, item }) {
  const r = readColdOf(key, chat.id, message.id);
  const entry = entryIn(r, item.id);
  if (!entry) throw new Error('The detail of that item could not be read back from its cold store');
  for (const f of DETAIL_FIELDS) if (entry.detail[f] !== undefined) item[f] = entry.detail[f];
  delete item.cold;
  delete item.coldCounts;
  // Not cooled again for another `COLD_AFTER_MS` (`coolable`): whoever opened it
  // is likely to again, and a backfill reading its transcript keeps its children.
  item.warmedAt = new Date().toISOString();
  store.updateChat(holder, chat, message, { item, parentId: null });
  return true;
}

/**
 * The chat's cold top items, unless `match` finds what it looks for hot first
 * (then `{hot: true}`). A cold top item that matches itself is `{target}`.
 */
function scanTops(chat, match) {
  const coldTops = [];
  for (const m of chat.messages ?? []) {
    if (m?.role !== 'activity' || !Array.isArray(m.items)) continue;
    for (const top of m.items) {
      if (!top || typeof top !== 'object') continue;
      if (top.cold) {
        if (match(top)) return { target: { message: m, item: top }, coldTops };
        coldTops.push({ message: m, item: top });
      } else if (match(top) || (Array.isArray(top.children) && findItem(top.children, match))) {
        return { hot: true, coldTops };
      }
    }
  }
  return { coldTops };
}

/**
 * Brings a cold item back into the hot file — for `backfillAgent`/`agentCalls`,
 * which work on an agent's `children`. `itemId` may be the cold item itself or
 * an agent nested in its stripped children. Nothing to do when it is hot or
 * unknown. Throws when it is cold and its detail cannot be read: the item stays
 * cold and nothing is half-restored. The cold entry stays on disk (set aside by
 * a later prune, once the hot file says it is no longer cold).
 */
export function warmColdItem(holder, chat, itemId) {
  if (!chat || typeof itemId !== 'string') return false;
  const key = holderKey(holder.project, holder.machine);
  const { target, hot, coldTops } = scanTops(chat, (i) => i.id === itemId);
  if (hot) return false;
  const found = target ?? (coldTops.length ? nestedOwner(key, chat, coldTops, itemId) : null);
  if (!found) return false;
  return warmTop(holder, chat, key, found);
}

/**
 * A session event about to land on this chat: if it targets a cold item (by
 * id, parent, tool use or task id) or something inside one, that item is warmed
 * first, so the event never writes into a stripped item. Nothing to do when the
 * live tree (`liveTree`) or any hot item already holds the target. A `tool`
 * event's own id is new, so only its parent is looked for.
 */
export function warmForEvent(holder, chat, liveTree, ev) {
  if (!holder || !chat || !ev) return false;
  // The first event that reaches a chat starts its index in the background.
  buildIndex(holderKey(holder.project, holder.machine), chat);
  const ids = [ev.kind === 'tool' ? null : ev.id, ev.parentId, ev.toolUseId].filter((s) => typeof s === 'string' && s);
  const taskId = typeof ev.taskId === 'string' && ev.taskId ? ev.taskId : null;
  if (!ids.length && !taskId) return false;
  const match = (i) => ids.includes(i.id) || (taskId !== null && i.taskId === taskId);
  if (liveTree && Array.isArray(liveTree.items) && findItem(liveTree.items, match)) return false;
  const key = holderKey(holder.project, holder.machine);
  const { target, hot, coldTops } = scanTops(chat, match);
  if (hot) return false;
  if (target) return warmTop(holder, chat, key, target);
  if (!coldTops.length) return false;
  for (const id of [...ids, ...(taskId ? [`task:${taskId}`] : [])]) {
    const owner = nestedOwner(key, chat, coldTops, id);
    if (owner) return warmTop(holder, chat, key, owner);
  }
  return false;
}

const entryText = (id, cooledAt, detailText) => `${JSON.stringify(id)}:{"cooledAt":${JSON.stringify(cooledAt)},"detail":${detailText}}`;

/**
 * Writes one message's cold file, then strips the items it now holds. The
 * order is the safety: the detail is on disk (fsync'd, renamed) before the hot
 * item loses it, and the hot item is saved through `persistHolder` after. A cut
 * anywhere leaves the detail in at least one of the two files.
 *
 * Each item's detail is serialized here, synchronously, before the write
 * starts, and that very text is what the file carries; an item is stripped only
 * if its detail still serializes to the same text once the write landed (a
 * backfill may have replaced a nested agent's children meanwhile).
 */
async function coolMessage(key, holder, chat, message, items, now) {
  const dir = coldChatDir(DATA_DIR, key, chat.id);
  const f = coldPath(DATA_DIR, key, chat.id, message.id);
  // Its own file, or a copy a prune set aside: the entries already cold in it are kept.
  const src = coldFileOf(key, chat.id, message.id);
  const prev = readCold(src, { aside: src === f });
  if (prev.status === 'busy') {
    console.error(`[projectchats] ${src}: no se pudo leer ahora (${prev.problems.map((p) => p.problem).join('; ')}); este turno se enfría en la próxima pasada`);
    return 0;
  }
  if (prev.status === 'failed') {
    if (src === f && !prev.keptAt) {
      reportDataProblem({
        file: f,
        problem: `The cold activity file of the project chat ${key} is damaged (${prev.problems.map((p) => p.problem).join('; ')}) and could not be moved aside`,
        action: 'Nothing is written over it; the turn stays hot until the file can be moved.',
      });
      return 0;
    }
    reportDataProblem({
      file: src,
      problem: `The cold activity file of the project chat ${key} could not be read (${prev.problems.map((p) => p.problem).join('; ')})`,
      action: `It is written again with what cools now.${prev.keptAt ? ` The damaged file was kept as ${path.basename(prev.keptAt)}.` : ''} Items that were cold in it show no detail.`,
    });
  }
  const cooledAt = new Date(now).toISOString();
  const texts = new Map();
  const counts = new Map();
  for (const item of items) {
    texts.set(item, JSON.stringify(pickDetail(item)));
    counts.set(item, coldCountsOf(item));
  }
  const ids = new Set(items.map((i) => i.id));
  const parts = [];
  if (prev.status === 'ok') {
    for (const [id, entry] of Object.entries(prev.doc.items)) if (!ids.has(id)) parts.push(`${JSON.stringify(id)}:${JSON.stringify(entry)}`);
  }
  for (const item of items) parts.push(entryText(item.id, cooledAt, texts.get(item)));
  const text = `{"v":${COLD_VERSION},"key":${JSON.stringify(key)},"chatId":${JSON.stringify(chat.id)},"messageId":${JSON.stringify(message.id)},"items":{${parts.join(',')}}}`;
  coolingDirs.add(dir);
  try {
    await writeCold(f, text);
  } catch (e) {
    console.error(`[projectchats] ${f}: no se pudo escribir el detalle frío (${e.message}); se queda en el archivo caliente`);
    return 0;
  } finally {
    coolingDirs.delete(dir);
  }
  // Gone while it was written (emptied, deleted, trimmed, reset): nothing to strip.
  if (holders.get(key) !== holder || !holder.chats.includes(chat) || !chat.messages.includes(message) || coldDrops.has(dir)) return 0;
  const idx = nestedIdx.get(dir);
  let n = 0;
  for (const item of items) {
    if (item.cold || !message.items.includes(item)) continue;
    // Changed while it was written (a backfill): it stays hot, the next run takes it.
    if (JSON.stringify(pickDetail(item)) !== texts.get(item)) continue;
    if (idx) indexInto(idx, message.id, item.id, item.children);
    for (const fld of DETAIL_FIELDS) delete item[fld];
    item.coldCounts = counts.get(item);
    item.cold = true;
    n += 1;
  }
  if (n) persistHolder(holder, 'append', message);
  return n;
}

const newRefs = () => ({ chats: new Set(), files: new Set() });

/** Adds what one chat's messages point at: its cold folder, and the file of every message with a cold item. */
function addChatRefs(refs, chatId, messages) {
  if (typeof chatId !== 'string') return;
  const c = safeName(chatId);
  refs.chats.add(c);
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role === 'activity' && typeof m.id === 'string' && Array.isArray(m.items) && m.items.some((i) => i?.cold)) {
      refs.files.add(`${c}/${safeName(m.id)}.json`);
    }
  }
}

/**
 * What a holder's previous versions (`.bak` of its data file and of the main
 * file) still point at, as cold folder / `<folder>/<file>` names: a restore of
 * that `.bak` must find its cold files. Cached by size and time. Null when a
 * `.bak` is there but cannot be read (then nothing is pruned).
 */
function bakRefs(key) {
  const refs = newRefs();
  const sources = [
    [generationPath(heavyFile(key), 0), (doc, into) => { for (const [id, msgs] of Object.entries(doc?.messages ?? {})) addChatRefs(into, id, msgs); }],
    [generationPath(file(), 0), (doc, into) => { for (const c of doc?.holders?.[key]?.chats ?? []) addChatRefs(into, c?.id, c?.messages); }],
  ];
  for (const [bak, take] of sources) {
    let st;
    try { st = statSync(bak); } catch (e) { if (e.code === 'ENOENT') continue; return null; }
    let cached = bakRefsCache.get(bak);
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      const one = newRefs();
      try {
        take(JSON.parse(readFileSync(bak, 'utf8')), one);
      } catch (e) {
        console.error(`[projectchats] ${bak}: no se pudo leer para la poda en frío (${e.message}); no se poda`);
        return null;
      }
      cached = { mtimeMs: st.mtimeMs, size: st.size, refs: one };
      bakRefsCache.set(bak, cached);
    }
    for (const c of cached.refs.chats) refs.chats.add(c);
    for (const x of cached.refs.files) refs.files.add(x);
  }
  return refs;
}

const pastGrace = (at, now) => Number.isFinite(at) && now - at >= COLD_PRUNE_GRACE_MS;
const mtimeOf = (p) => { try { return statSync(p).mtimeMs; } catch { return NaN; } };

/**
 * Cold files nobody points at any more — a deleted chat's folder, a message the
 * history cap dropped, a turn whose items were all warmed again — are set aside
 * (`<name>.pruned-<stamp>`), never deleted on the spot; what was set aside more
 * than `COLD_PRUNE_GRACE_MS` ago and is still not pointed at is deleted then,
 * with `.tmp` and `.corrupt-` leftovers of that age.
 *
 * The set-aside copies of one live name (as files, or inside a set-aside chat
 * folder) are taken together, newest first — the one `coldFileOf` reads:
 * - memory points at the name and the live file is missing: the newest copy is
 *   put back under it;
 * - the others are deleted past the grace: older copies, and any copy whose
 *   live file exists (a later cooling merged it in: cool → warm → prune → cool
 *   again would otherwise add a copy every cycle, kept for good);
 * - the newest, with no live file, is deleted past the grace only when neither
 *   memory nor a `.bak` points at it.
 *
 * Only for a holder loaded whole in this process (`cleanLoaded`) whose hot
 * file on disk matches memory; and never what its `.bak` still points at. The
 * `.bak` copies (read and parsed whole: tens of MB) are read only when there is
 * something memory does not point at — usually there is nothing.
 */
function pruneCold(key, holder, now = Date.now()) {
  const hdir = coldHolderDir(DATA_DIR, key);
  let names;
  try { names = readdirSync(hdir); } catch { return 0; }
  const mem = newRefs();
  for (const chat of holder.chats ?? []) addChatRefs(mem, chat?.id, chat?.messages);

  // What is on disk: live chat folders with their files, set-aside folders.
  const lists = new Map();
  let candidates = false;
  for (const name of names) {
    const cdir = path.join(hdir, name);
    if (asideName(name)) { candidates = true; continue; }
    if (coldDrops.has(cdir) || coolingDirs.has(cdir)) continue;
    try {
      if (!statSync(cdir).isDirectory()) continue;
      const files = readdirSync(cdir);
      lists.set(name, files);
      if (!mem.chats.has(name)) candidates = true;
      else if (files.some((f) => asideName(f)?.tag === 'pruned' || (f.endsWith('.json') && !mem.files.has(`${name}/${f}`)))) candidates = true;
    } catch (e) {
      console.error(`[projectchats] ${cdir}: no se pudo podar (${e.message})`);
    }
  }
  let all = mem;
  if (candidates) {
    const bak = bakRefs(key);
    if (!bak) return 0;
    all = { chats: new Set([...mem.chats, ...bak.chats]), files: new Set([...mem.files, ...bak.files]) };
  }

  let n = 0;
  /** `<chat>/<base>` → its set-aside copies `{p, at}`. */
  const copies = new Map();
  const addCopy = (chatName, base, p, at) => {
    const rel = `${chatName}/${base}`;
    if (!copies.has(rel)) copies.set(rel, []);
    copies.get(rel).push({ p, at });
  };
  const asideDirs = [];
  for (const name of names) {
    const cdir = path.join(hdir, name);
    try {
      const aside = asideName(name);
      if (aside) {
        // A chat folder set aside (deleted, emptied, or unreferenced): its files are copies of `<chat>/<file>`.
        let inner;
        try { inner = readdirSync(cdir); } catch { continue; }
        for (const file of inner) if (file.endsWith('.json')) addCopy(aside.base, file, path.join(cdir, file), aside.at);
        asideDirs.push({ cdir, base: aside.base, at: aside.at });
        continue;
      }
      const files = lists.get(name);
      if (!files) continue;
      if (!all.chats.has(name)) { setAside(cdir); nestedIdx.delete(cdir); n += 1; continue; }
      for (const file of files) {
        const p = path.join(cdir, file);
        const a = asideName(file);
        if (a?.tag === 'pruned') { addCopy(name, a.base, p, a.at); continue; }
        if (a?.tag === 'corrupt') { if (pastGrace(a.at, now)) { unlinkSync(p); n += 1; } continue; }
        if (file.endsWith('.tmp')) { if (pastGrace(mtimeOf(p), now)) { unlinkSync(p); n += 1; } continue; }
        if (!file.endsWith('.json') || all.files.has(`${name}/${file}`)) continue;
        setAside(p);
        n += 1;
      }
    } catch (e) {
      console.error(`[projectchats] ${cdir}: no se pudo podar (${e.message})`);
    }
  }

  for (const [rel, list] of copies) {
    const [chatName, base] = [rel.slice(0, rel.indexOf('/')), rel.slice(rel.indexOf('/') + 1)];
    const live = path.join(hdir, chatName, base);
    list.sort((x, y) => (y.at || 0) - (x.at || 0));
    try {
      let liveThere = existsSync(live);
      if (!liveThere && mem.files.has(rel)) {
        mkdirSync(path.dirname(live), { recursive: true });
        renameSync(list[0].p, live);
        list.shift();
        liveThere = true;
        console.error(`[projectchats] ${live}: se había apartado y vuelve a usarse; restaurado`);
      }
      list.forEach(({ p, at }, i) => {
        const redundant = liveThere || i > 0;
        if (pastGrace(at, now) && (redundant || !all.files.has(rel))) { unlinkSync(p); n += 1; }
      });
    } catch (e) {
      console.error(`[projectchats] ${live}: no se pudo podar (${e.message})`);
    }
  }

  for (const { cdir, base, at } of asideDirs) {
    try {
      if (pastGrace(at, now) && !readdirSync(cdir).some((file) => all.files.has(`${base}/${file}`) && !existsSync(path.join(hdir, base, file)))) {
        rmSync(cdir, { recursive: true, force: true });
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
      const dir = coldChatDir(DATA_DIR, key, chat.id);
      for (const m of [...chat.messages]) {
        if (m?.role !== 'activity' || typeof m.id !== 'string' || !Array.isArray(m.items)) continue;
        // Asked again before every message: a chat emptied, deleted or started
        // while an earlier message was written is left alone from then on.
        // A running chat is not cooled at all: its live tree and any late event
        // aimed at an older turn must find their items whole.
        if (holders.get(key) !== holder || !holder.chats.includes(chat) || coldDrops.has(dir) || chatRunning(holder, chat)) break;
        if (!chat.messages.includes(m)) continue;
        const items = m.items.filter((i) => coolable(i, m, cutoff));
        if (!items.length) continue;
        out.cooled += await coolMessage(key, holder, chat, m, items, now);
        out.files += 1;
      }
    }
    // A turn of the loop before each holder's prune: its listing (and, when
    // needed, its `.bak` read) never runs back to back with the last one's.
    await new Promise((resolve) => { setImmediate(resolve); });
    if (holders.get(key) === holder && prunable(key)) out.pruned += pruneCold(key, holder, now);
  }
  if (out.cooled || out.pruned) console.log(`[projectchats] actividad fría: ${out.cooled} elemento(s) a ${out.files} archivo(s)${out.pruned ? `, ${out.pruned} apartado(s) o borrado(s)` : ''}`);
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

/** Resolves once no cooling is in flight (the hourly snapshot waits for it). */
export function projectChatCoolingIdle() {
  return cooling ? cooling.then(() => {}, () => {}) : Promise.resolve();
}

/**
 * Once at boot, after the start-up snapshot has linked the cold files (it
 * links them after the port opens, `snapshots.js`), and then every `every` ms.
 * `every: 0` leaves the hourly runs to the caller — `index.js` runs them right
 * after each hourly snapshot, so a snapshot never sees a hot file stripped by a
 * cooling whose cold file it did not link.
 */
export function startProjectChatCooling({ every = COLD_INTERVAL_MS } = {}) {
  const run = () => { coolProjectChats().catch((e) => console.error(`[projectchats] enfriado: ${e.message}`)); };
  setImmediate(() => {
    Promise.resolve(bootSnapshot?.linked).catch(() => {}).then(run);
  });
  if (every > 0 && !coolTimer) {
    coolTimer = setInterval(run, every);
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
store.setHolderFlusher(flushProjectChats, flushProjectChatsSliced);
