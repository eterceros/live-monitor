// The point-by-point decision of a review, as plain functions the dialog draws.

export const CHOICES = ['do', 'reply', 'issue', 'ignore'];
export const PER_PAGE = 4;

/** The points a person is asked about: thanks and information carry no suggestion. */
const takenByAuto = (cr, id) => Boolean(cr?.auto) && cr.auto.status !== 'failed' && cr.auto.ids.includes(id);
export const askedPoints = (cr) => (cr?.proposal?.points ?? []).filter((p) => p.suggestion && !takenByAuto(cr, p.id));

/** The points the board took on without asking, while it does and after. */
export const autoPoints = (cr) => (cr?.proposal?.points ?? []).filter((p) => takenByAuto(cr, p.id));

/** The recommended choice first, the rest in their usual order. */
export const optionsFor = (point) => [point.suggestion, ...CHOICES.filter((c) => c !== point.suggestion)];

export const pageCount = (points, per = PER_PAGE) => Math.max(1, Math.ceil(points.length / per));
export const pageOf = (points, page, per = PER_PAGE) => points.slice(page * per, (page + 1) * per);

export const acceptAll = (points) => Object.fromEntries(points.map((p) => [p.id, p.suggestion]));

export const summaryOf = (points, picked) => Object.fromEntries(CHOICES.map((c) => [c, points.filter((p) => picked[p.id] === c)]));

/** Whether the review of a chat message still waits for the person's decision, as its request is now. */
export function stillAsks(task, reviewId) {
  const cr = (task?.changeRequests ?? []).find((c) => c.reviewId === reviewId);
  return !cr || (cr.status === 'pending' && !cr.answeredAt && !cr.quiet && !cr.decidedAt && cr.reviewId !== task.activeChangeRequest);
}

/** A request that is picked up point by point, not started whole. */
export const needsDecision = (task, cr) => Boolean(cr) && cr.status === 'pending' && !cr.decidedAt
  && cr.reviewId !== task.activeChangeRequest;
