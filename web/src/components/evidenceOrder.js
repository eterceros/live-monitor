/**
 * The order the evidence viewer walks: the plan's, not the file system's.
 *
 * Scenario by scenario, each step's screenshots, then the videos whose last
 * step that is (a scenario video names every step it records); what no step
 * claims goes at the end. Every file appears once.
 */
const idsOf = (e) => e.steps ?? (e.step ? [e.step] : []);

export function orderEvidence(evidence, steps = [], results = []) {
  const byStep = new Map(results.map((r) => [r.id, r]));
  const at = new Map(steps.map((s, i) => [s.id, i]));
  const known = (e) => idsOf(e).filter((id) => at.has(id));
  const rows = evidence.map((e, i) => {
    const ids = known(e).sort((a, b) => at.get(a) - at.get(b));
    const video = e.kind === 'video';
    // A screenshot belongs to its first step; a video closes its last one.
    const id = video ? ids[ids.length - 1] : ids[0];
    const step = id ? steps[at.get(id)] : null;
    // A video is as bad as the worst step it records.
    const seen = (video ? ids : ids.slice(0, 1)).map((s) => byStep.get(s));
    const worst = seen.find((r) => r?.status === 'fail') ?? seen.find((r) => r?.status === 'unverified') ?? seen[seen.length - 1];
    return {
      ...e,
      step: step?.id ?? null,
      scenario: step?.scenario ?? '',
      what: step?.what ?? '',
      expect: step?.expect ?? '',
      status: worst?.status ?? null,
      note: worst?.note ?? '',
      key: [id ? at.get(id) : steps.length, video ? 1 : 0, i],
    };
  });
  rows.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
  return rows.map(({ key, ...row }) => row);
}

/** The next item after `from` that did not pass, wrapping around; -1 if none other. */
export function nextFailing(items, from) {
  for (let k = 1; k < items.length; k++) {
    const i = (from + k) % items.length;
    if (items[i].status === 'fail' || items[i].status === 'unverified') return i;
  }
  return -1;
}

/**
 * What a tap at `x` (0–1 across the stage) does: the side quarters walk, the
 * middle is left for zoom.
 */
export const tapZone = (x) => (x < 0.25 ? 'prev' : x >= 0.75 ? 'next' : 'middle');
