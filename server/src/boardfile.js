// The presence file of a running board, `<data dir>/board.json`:
// `{ pid, port, unit, root }`. Whoever shares the machine (the msi board
// through the runner, on dev-worker1) reads it to find the board without
// opening `config.local.json`, which holds secrets. The data dir is the
// caller's, so `HFSMON_DATA_DIR` is honoured by passing `config.js`'s `DATA_DIR`.
//
// Builtins only: `upgrade-local.mjs` may load it while node_modules is replaced.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const boardFilePath = (dataDir) => path.join(dataDir, 'board.json');

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

const parse = (dataDir) => {
  try { return JSON.parse(readFileSync(boardFilePath(dataDir), 'utf8')); } catch { return null; }
};

export function writeBoardFile(dataDir, { port, unit = null, root, pid = process.pid }) {
  const file = boardFilePath(dataDir);
  const tmp = `${file}.${pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid, port, unit, root }));
  renameSync(tmp, file);
}

/** Removes the file only while it is still this process's: a newer board keeps its own. */
export function removeBoardFile(dataDir, pid = process.pid) {
  if (parse(dataDir)?.pid === pid) rmSync(boardFilePath(dataDir), { force: true });
}

/** The live board's `{ pid, port, unit, root }`, or null (no file, garbled, or its process gone). */
export function readBoardFile(dataDir) {
  const v = parse(dataDir);
  if (!v || !Number.isInteger(v.pid) || v.pid <= 0 || !Number.isInteger(v.port) || typeof v.root !== 'string') return null;
  if (!alive(v.pid)) return null;
  return { pid: v.pid, port: v.port, unit: typeof v.unit === 'string' ? v.unit : null, root: v.root };
}
