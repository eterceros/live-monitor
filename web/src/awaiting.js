// Where each reason a task waits for a person is decided. Pure. The reasons are
// the server's `awaitingYou`; every one of them must lead to something.

/** Flagged as harmful and not yet taken on by you. */
export const isDanger = (task, c) => c.risk?.level === 'harmful' && c.status === 'pending' && c.reviewId !== task.activeChangeRequest;

/** The change request that waits for a yes or a no, a harmful one first, or null. */
export const waitingRequest = (task) => {
  const waiting = (task?.changeRequests ?? []).filter((c) =>
    (c.needsPerson || c.outsider || (c.risk && c.risk.level !== 'safe')) && c.status === 'pending' && !c.answeredAt && !c.quiet && !c.decidedAt && c.reviewId !== task.activeChangeRequest);
  return waiting.find((c) => isDanger(task, c)) ?? waiting[0] ?? null;
};

/** The decided request whose reply or issue draft waits for a click, or null. */
export const draftRequest = (task) => (task?.changeRequests ?? []).find((c) => c.status !== 'superseded'
  && Object.values(c.followups ?? {}).some((f) => f.status === 'ready' || f.status === 'failed')) ?? null;

/** The request whose clear points the board applied and pushed unasked, or null. */
export const autoAppliedRequest = (task) => (task?.changeRequests ?? []).find((c) => c.auto?.status === 'done'
  && !['resolved', 'superseded'].includes(c.status)) ?? null;

/** Whether the board kept only the start of a review: the server marks where it cut. */
export const isCutShort = (cr) => typeof cr?.body === 'string' && cr.body.includes('[comment cut]'); // i18n-ok: a marker the server writes, not text for a person

/** The harmful one a task is holding, or null. */
export const dangerRequest = (task) => (task?.changeRequests ?? []).find((c) => isDanger(task, c)) ?? null;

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
      const waiting = waitingRequest(task);
      const cr = waiting ?? draftRequest(task) ?? (task.changeRequests ?? []).find((c) => c.reviewId === task.activeChangeRequest);
      // One with its points ready opens the dialog; the rest, the panel.
      if (cr) return { kind: 'cr', reviewId: cr.reviewId, ...(cr === waiting && !isDanger(task, cr) && cr.proposal?.status === 'ready' ? { decide: true } : {}) };
    }
    // Drafting the closing comment needs the session free.
    if (reason === 'cierre' && !task.chatBusy && !BUSY.includes(task.state) && task.hasWorktree) return { kind: 'close' };
  }
  return { kind: 'card' };
}
