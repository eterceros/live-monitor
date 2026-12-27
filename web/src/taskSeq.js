// Which version of each task this browser holds. The board stamps `seq`, a
// counter that only grows while its process lives, on every snapshot, task
// message and single-task answer; an older one that arrives late is dropped.
// Something without a `seq` (an older board) is always taken.

let base = null; // the snapshot's
const tasks = new Map(); // taskKey -> seq, for what arrived after it
let epoch = 0; // how many times the numbering started over

const valid = (seq) => Number.isFinite(seq);

/** The seq held for a task (its own, or the snapshot's); `null` when unknown. */
export const heldSeq = (key) => tasks.get(key) ?? base;

/** False when the snapshot is older than the one held: do not apply it. */
export function noteSnapshot(seq) {
  if (valid(seq) && base !== null && seq < base) return false;
  base = valid(seq) ? seq : null;
  tasks.clear();
  return true;
}

/** False when the task is older than the copy held: do not apply it. The same seq is taken. */
export function noteTask(key, seq) {
  if (!valid(seq)) return true;
  const held = heldSeq(key);
  if (held !== null && seq < held) return false;
  tasks.set(key, seq);
  return true;
}

/** Changes with every `resetSeq`: a `seq` asked for under another one means nothing now. */
export const seqEpoch = () => epoch;

/** A new connection may be a restarted board, whose counter starts over. */
export function resetSeq() {
  epoch += 1;
  base = null;
  tasks.clear();
}
