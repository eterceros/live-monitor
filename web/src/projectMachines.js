/**
 * What the screens decide about a project's rows from
 * `GET /api/projects/:p/machines`. Plain functions, so Node tests can run them.
 */
import { fill } from './i18n/index.js';

/** A clone or install waiting its turn on the machine is as unfinished as a running one. */
export const isBusy = (job) => job?.status === 'queued' || job?.status === 'running';

/**
 * A machine the project can live on. A runner is left out when the convention is
 * off and it has no path of its own, or when the project has no repository to
 * clone.
 */
export const hostsProject = (row) => row.kind === 'local' || !['projects_root_off', 'no_repo'].includes(row.reason);

/** The copy is there and is the project's: nothing is left to take. */
const hasCopy = (row) => row.checkout === 'ready';

/** Something sits at the path that is not a usable copy of this project. */
const otherThingThere = (row) => row.checkout === 'incomplete' || row.checkout === 'wrong_origin';

/** A path the config itself sets: the server clones there only together with an install. */
const setInConfig = (row) => row.reason === 'explicit_path' || row.reason === 'default_project';

/** Whether taking the project on this row, as the table stands, brings the install with it. */
function installComesWithTake(row, draft) {
  const take = cellOf(row, 'take', draft);
  return Boolean(setInConfig(row) && row.checkout === 'missing' && take?.enabled && take.checked);
}

/**
 * One checkbox of the machines table. `draft` is what was changed on screen and
 * not yet confirmed, shaped like the body of `POST .../machines/apply`:
 * `{ [machine]: { take?: boolean, install?: 'yes'|'no' } }`. A greyed cell
 * ignores it: what already exists is never asked for again.
 *
 * `note` names what the cell says besides the box: `already`, `elsewhere`
 * (something else is at the path), `progress`, `offline`, `nothing` (no
 * lockfile), `manual` (a half-made npm install), `retry`, `needsTake`,
 * `revoked` (the copy is there, cloning it again is not allowed) or `withClone`
 * (ticked and locked because the clone needs the install). An
 * enabled cell is the only kind «All» counts. `saved` is what the box shows with
 * nothing drafted.
 *
 * @param {object} row
 * @param {'take'|'install'} column
 * @param {object} [draft]
 * @returns {{ checked: boolean, enabled: boolean, saved: boolean, note: string|null }|null}
 *   null where the machine has no such cell (the board's own never takes a project)
 */
export function cellOf(row, column, draft = {}) {
  const grey = (checked, note) => ({ checked, enabled: false, saved: checked, note });
  const open = (saved, drafted, note) => ({ checked: drafted ?? saved, enabled: true, saved, note });
  const mine = draft[row.machine] ?? {};
  if (column === 'take') {
    if (row.kind === 'local') return null;
    if (hasCopy(row)) return row.authorised === false ? grey(false, 'revoked') : grey(true, 'already');
    if (otherThingThere(row)) return grey(false, 'elsewhere');
    if (isBusy(row.job)) return grey(true, 'progress');
    // Unknown is what an unreachable runner answers; it can still be allowed.
    return open(row.authorised === true, mine.take, row.checkout == null ? 'offline' : null);
  }
  if (isBusy(row.job)) return grey(row.install === 'yes', 'progress');
  // Before what a lost checkout left remembered: there is nothing there now.
  if (installComesWithTake(row, draft)) return grey(true, 'withClone');
  const take = cellOf(row, 'take', draft);
  const reachable = hasCopy(row) || Boolean(take?.enabled && take.checked);
  const failed = row.installOutcome === 'failed';
  if (row.nodeModules === true) {
    if (!failed) return grey(true, 'already');
    // The others finish in place; npm would have to delete what is there first.
    if (!['pnpm', 'yarn', 'bun'].includes(row.installer)) return grey(false, 'manual');
  } else if (row.noLockfile === true || row.installOutcome === 'nothing') {
    return grey(false, 'nothing');
  }
  if (!reachable) return grey(false, take?.enabled ? 'needsTake' : null);
  // A retry starts unticked: ticking it is what asks for it, even after a saved yes.
  const retry = failed && row.nodeModules === true;
  const drafted = mine.install === undefined ? undefined : mine.install === 'yes';
  return open(!retry && row.install === 'yes', drafted, retry ? 'retry' : null);
}

const runnersOf = (rows) => rows.filter((row) => row.kind !== 'local');

/**
 * A column's «All» box, over the runners listed now (never the board's own
 * machine): checked when every enabled cell is ticked, indeterminate when some
 * are, disabled when none is enabled.
 */
export function headerOf(rows, column, draft = {}) {
  const cells = runnersOf(rows).map((row) => cellOf(row, column, draft)).filter((c) => c?.enabled);
  const ticked = cells.filter((c) => c.checked).length;
  return {
    checked: cells.length > 0 && ticked === cells.length,
    indeterminate: ticked > 0 && ticked < cells.length,
    disabled: cells.length === 0,
  };
}

const answer = (column, checked) => {
  if (column === 'take') return checked;
  return checked ? 'yes' : 'no';
};

/** The draft after one box was clicked. */
export function setCell(draft, machine, column, checked) {
  return { ...draft, [machine]: { ...draft[machine], [column]: answer(column, checked) } };
}

/** The draft after «All» was clicked: only the cells enabled right now change. */
export function setColumn(rows, column, draft, checked) {
  return runnersOf(rows)
    .filter((row) => cellOf(row, column, draft)?.enabled)
    .reduce((next, row) => setCell(next, row.machine, column, checked), draft);
}

/** What a dialog opens with: the blocked runner has «take» ticked, and nothing else is touched. */
export const initialDraft = (focusMachine) => (focusMachine ? { [focusMachine]: { take: true } } : {});

/**
 * The body Confirm sends: what differs from what is saved, plus the ticked
 * «take» of `preselected`, which is sent even when it was already allowed so the
 * clone starts. A greyed cell is never sent.
 */
export function changesOf(rows, draft, preselected = null) {
  const out = {};
  for (const row of rows) {
    for (const column of ['take', 'install']) {
      if (draft[row.machine]?.[column] === undefined) continue;
      const cell = cellOf(row, column, draft);
      if (!cell?.enabled) continue;
      const asked = column === 'take' && row.machine === preselected && cell.checked;
      if (cell.checked === cell.saved && !asked) continue;
      out[row.machine] = { ...out[row.machine], [column]: answer(column, cell.checked) };
    }
    // The locked box is greyed, yet its «yes» has to travel with the «take».
    if (out[row.machine]?.take === true && installComesWithTake(row, draft)) out[row.machine].install = 'yes';
  }
  return out;
}

/**
 * What a saved answer can run again from its own button, since a box that is
 * already ticked cannot be ticked: the apply body of that machine, or null.
 */
export function rerunOf(row, draft = {}) {
  if (draft[row.machine] || isBusy(row.job)) return null;
  const install = row.install === 'yes';
  // Allowed already, so there is no box to change: this button sends both.
  if (installComesWithTake(row, draft) && row.authorised === true) return { take: true, install: 'yes' };
  if (row.kind !== 'local' && row.checkout === 'missing' && row.authorised === true && row.job?.status === 'failed') {
    return install ? { take: true, install: 'yes' } : { take: true };
  }
  const cell = cellOf(row, 'install', draft);
  return install && hasCopy(row) && row.nodeModules === false && cell.enabled ? { install: 'yes' } : null;
}

/** What a row at rest says about its install: that one ran there and left its `node_modules`. */
export function restingNote(row) {
  if (isBusy(row.job) || row.job?.status === 'failed') return null;
  return row.installOutcome === 'ran' && row.nodeModules ? 'installed' : null;
}

/**
 * The table's rows: the runners whose name matches the search, the focused one
 * first and always listed, and the board's own machine apart.
 */
export function arrangeRows(rows, focusMachine = null, query = '') {
  const needle = query.trim().toLowerCase();
  const isFocus = (row) => row.machine === focusMachine;
  const runners = runnersOf(rows)
    .filter((row) => isFocus(row) || !needle || row.machine.toLowerCase().includes(needle))
    .sort((a, b) => isFocus(b) - isFocus(a));
  return { runners, local: rows.filter((row) => row.kind === 'local') };
}

/** The machine may receive the project: allowed, or a correct copy is already there. */
export const isAllowed = (row) => Boolean(row && (row.authorised === true || hasCopy(row)));

/**
 * Whether a confirmed `apply` left `machine` allowed, so what was blocked on it
 * may go on. A refusal for that machine means it may not.
 */
export function authorisedNow(response, machine) {
  if (response?.results?.[machine]?.outcome === 'refused') return false;
  return isAllowed(response?.machines?.find((row) => row.machine === machine));
}

/**
 * What a blocked chat offers besides «Discard». `authorise` while its runner is
 * neither allowed nor holding a correct copy (a turn runs on a copy that is
 * there, even with the permission removed); otherwise `resume` for a message that waited for the
 * permission, or `retry` for one whose continuation failed for another reason.
 * With the rows not read yet, only the code can tell.
 *
 * @param {object[]|null} rows
 * @param {{ code: string, machine: string }} blocked
 */
export function blockedAction(rows, blocked) {
  const waitedForPermission = blocked.code === 'not_authorised';
  const row = rows?.find((r) => r.machine === blocked.machine);
  if (row ? !isAllowed(row) : waitedForPermission) return 'authorise';
  return waitedForPermission ? 'resume' : 'retry';
}

/**
 * Why a blocked message failed, for a code other than the missing permission:
 * the error the chat was told, without the closing paragraph that says the
 * message is waiting, else the code itself.
 */
export function blockedReason(blocked, messages = []) {
  if (blocked.error) return blocked.error;
  const told = messages.findLast((m) => m.block && m.block.machine === blocked.machine)?.text;
  if (!told) return blocked.code;
  const parts = told.split('\n\n');
  return (parts.length > 1 ? parts.slice(0, -1).join('\n\n') : told).replace(/^⚠️\s*/u, '');
}

/**
 * One line saying how a runner's copy of the project stands. A job in progress
 * or failed says more than what is on disk. «Deferred» is only said of work the
 * board will run again on its own (`row.deferred`).
 */
export function cloneState(s, row, online) {
  const { job } = row;
  if (job?.status === 'queued') return s.queued;
  if (isBusy(job)) {
    if (job.step === 'install') return s.installing;
    return job.step === 'check' ? s.checking : s.cloning;
  }
  if (job?.status === 'failed') return row.deferred ? s.deferred : fill(s.failed, { message: job.error });
  if (online === false || row.reason === 'home_unknown') return s.unreachable;
  // Something at the path is not yet a clone of this project.
  if (otherThingThere(row)) return fill(s.elsewhere, { path: row.repoPath ?? '' });
  if (row.present) return s.cloned;
  if (row.authorised !== true) return s.notAllowed;
  // The default project's path is one the config sets too.
  if (row.reason === 'explicit_path' || row.reason === 'default_project') return s.explicitPath;
  return s.notCloned;
}

/** What a card offers for one runner. */
export function cloneActions(row) {
  const failed = row.job?.status === 'failed';
  // A path written in the config is never cloned unasked.
  const byConvention = row.reason !== 'explicit_path' && row.reason !== 'default_project';
  // A failure nobody else will retry can always be retried by hand.
  const retry = failed && !row.deferred;
  return {
    failed,
    // Without permission, a button that clones asks for it first.
    asksFirst: row.authorised !== true,
    canClone: !isBusy(row.job) && (retry || (byConvention && (failed || !row.present))),
    // A failure carries the server's message, and a foreign folder its path: both wrap.
    wraps: (failed && !row.deferred) || (!failed && !isBusy(row.job) && otherThingThere(row)),
  };
}

/**
 * How the import dialog is dismissed (X, Esc, backdrop). Once the project is
 * imported, any way out counts as imported, so the install question follows.
 */
export function dismissOf({ busy, imported, onClose, onImported }) {
  if (busy) return null;
  return imported ? () => onImported(imported) : onClose;
}
