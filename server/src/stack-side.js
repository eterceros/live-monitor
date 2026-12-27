import { store as board } from './store.js';
import { keyOf } from './keys.js';

/**
 * The store as `stack.js` and `taskdocker.js` see it, plus «side» tasks: a
 * second copy of a task's app, run from another worktree for a while (the
 * before/after captures of Browser QA, `qareplay.js`).
 *
 * A side task is a plain object that only lives here. The board never saves it
 * nor sends it to a browser, so it cannot become a card; what its servers print
 * goes to the log of the task it belongs to.
 */
const sides = new Map();   // key -> side task

/** Far above any real issue number, so a side key never meets a task's. */
const SIDE_OFFSET = 1_000_000_000;

export const store = {
  get: (key) => sides.get(key) ?? board.get(key),
  all: () => board.all(),
  touch(task, hint) { if (!task.sideOf) board.touch(task, hint); },
  addLog(task, phase, line) {
    if (task.sideOf) board.addLog(task.sideOf, phase, `[${task.sideLabel}] ${line}`);
    else board.addLog(task, phase, line);
  },
};

/** Registers the side copy of `parent` that runs from `worktreePath`; answers its task and its key. */
export function openSide(parent, { worktreePath, label }) {
  const side = {
    project: parent.project,
    issue: SIDE_OFFSET + Number(parent.issue),
    machine: parent.machine,
    worktreePath,
    state: 'side',
    stack: null,
    createdAt: new Date().toISOString(),
    sideOf: parent,
    sideLabel: label,
  };
  const key = keyOf(side);
  if (sides.has(key)) throw new Error('the previous before/after comparison of this task is still closing');
  sides.set(key, side);
  return { side, key };
}

export const closeSide = (key) => { sides.delete(key); };

/** The side copies in use: their worktrees are nobody's leftovers. */
export const openSides = () => [...sides.values()];
