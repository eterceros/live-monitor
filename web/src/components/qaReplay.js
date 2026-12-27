// The captures of the replayed Browser QA spec (`server/src/qareplay.js`),
// arranged for the panel: per device and appearance, step by step, each «after»
// with its «before». Pure, so it is tested without a browser.

export const variantIdOf = (e) => `${e.device}-${e.theme}`;

/** The evidence the session itself recorded: everything that is no replay. */
export const ownEvidence = (evidence) => evidence.filter((e) => !e.device);

/** The variants to offer: those of the last replay, then any that only carried files still show. */
export function variantsOf(evidence, replay) {
  const out = [...(replay?.variants ?? [])];
  for (const e of evidence) {
    if (e.device && !out.some((v) => v.id === variantIdOf(e))) out.push({ id: variantIdOf(e), device: e.device, theme: e.theme, after: null, before: null });
  }
  return out;
}

// `replays/<pass>/<side>/<variant>/<file>`: what is deeper was named by
// Playwright (where a test stopped, its video), not by a step.
const inside = (path) => path.split('/').slice(4).join('/');
const byStep = (e) => !inside(e.path).includes('/');
/** A frame of a wait (`waitForChange`): how many there are depends on the run, so a missing pair means nothing. */
const isFrame = (name) => /-\d\d\.\w+$/.test(name);

/**
 * One variant's captures in the plan's order.
 *
 * `rows`: `{ step, shots: [{ after, before, missing }] }`; `missing` is `'before'`
 * or `'after'` when the pair should exist and does not. `videos`: the same, one
 * per scenario. Captures of no known step come last, with `step: null`.
 */
export function replayRows(evidence, variantId, steps = [], { compare = false } = {}) {
  const mine = evidence.filter((e) => e.device && variantIdOf(e) === variantId);
  const pair = (list, keyOf, paired) => {
    const at = new Map();
    for (const e of list) {
      const key = keyOf(e);
      if (!at.has(key)) at.set(key, { after: null, before: null, missing: null });
      at.get(key)[e.side] = e;
    }
    for (const p of at.values()) {
      const one = p.after ?? p.before;
      if (compare && paired(one) && !(p.after && p.before)) p.missing = p.after ? 'before' : 'after';
    }
    return [...at.values()];
  };
  const stepOf = (e) => steps.find((s) => e.steps?.includes(s.id)) ?? null;
  const images = mine.filter((e) => e.kind === 'image');
  const rows = [...steps, null]
    .map((step) => ({
      step,
      shots: pair(images.filter((e) => stepOf(e) === step), (e) => (byStep(e) ? inside(e.path) : e.path), (e) => byStep(e) && !isFrame(e.name)),
    }))
    .filter((r) => r.shots.length);
  const videos = pair(mine.filter((e) => e.kind === 'video'), (e) => (e.steps?.length ? e.steps.join('+') : e.path), () => true);
  return { rows, videos };
}
