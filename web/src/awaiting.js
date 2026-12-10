// Where each reason a task waits for a person is decided. Pure. The reasons are
// the server's `awaitingYou`; every one of them must lead to something.

/** The change request that waits for a yes or a no, or null. */
export const waitingRequest = (task) => (task?.changeRequests ?? []).find((c) =>
  (c.needsPerson || c.outsider || (c.risk && c.risk.level !== 'safe')) && c.status === 'pending' && !c.answeredAt && !c.quiet && c.reviewId !== task.activeChangeRequest) ?? null;

const BUSY = ['assigned', 'worktree', 'triaging', 'fixing', 'testing', 'browser_qa', 'fix_gaps'];

/**
 * `{ kind: 'answer' | 'plan' | 'chat' | 'cr' | 'close' | 'card', … }` for the
 * first reason of a task. 'card' means the card itself has the buttons.
 */
export function awaitingTarget(task) {
  const chat = (task.chats ?? []).find((c) => c.pending && !c.closedAt);
  if (task.pending?.kind === 'question') return { kind: 'answer' };
  if (task.pending?.kind === 'plan' || task.state === 'plan_ready') return { kind: 'plan' };
  if (chat) return { kind: 'chat', chatId: chat.id };
  for (const reason of task.awaitingYou ?? []) {
    if (reason === 'review') {
      const cr = waitingRequest(task) ?? (task.changeRequests ?? []).find((c) => c.reviewId === task.activeChangeRequest);
      if (cr) return { kind: 'cr', reviewId: cr.reviewId };
    }
    // Drafting the closing comment needs the session free.
    if (reason === 'cierre' && !task.chatBusy && !BUSY.includes(task.state) && task.hasWorktree) return { kind: 'close' };
  }
  return { kind: 'card' };
}
