// The phone captures of a Browser QA pass (`server/src/qareplay.js`), arranged
// for the panel. Pure, so it is tested without a browser.

/** Every phone file as an item of the evidence viewer, which orders them by the plan. */
export function phoneItems(result) {
  if (!result) return [];
  const item = (kind) => ({ phone, name, steps }) => ({ path: phone, name, steps, kind });
  const stopped = result.stoppedShot && {
    path: result.stoppedShot, name: result.stoppedShot.split('/').pop(), steps: result.stoppedAt ? [result.stoppedAt] : [], kind: 'image',
  };
  return [...result.shots.map(item('image')), ...(stopped ? [stopped] : []), ...result.videos.map(item('video'))];
}

/**
 * The phone side of one place of the panel: a step (`stepId`), or what belongs
 * to no step (`null`). `list` is the desktop evidence drawn there.
 *
 * `beside(e)`: the phone files that go with one of them; `alone`: those of this
 * place whose desktop file is not in it; `missing`: `'here'` where the replay
 * stopped, `'none'` where it left no capture, else null.
 */
export function phoneAt(result, stepId, list) {
  const items = phoneItems(result);
  const desktop = new Map([...(result?.shots ?? []), ...(result?.videos ?? [])].map((s) => [s.phone, s.desktop]));
  const drawn = new Set(list.map((e) => e.path));
  const mine = items.filter((i) => drawn.has(desktop.get(i.path)) || (stepId ? i.steps.includes(stepId) : !i.steps.length));
  const stopped = Boolean(stepId) && result?.stoppedAt === stepId;
  return {
    beside: (e) => mine.filter((i) => desktop.get(i.path) === e.path),
    alone: mine.filter((i) => !drawn.has(desktop.get(i.path))),
    missing: !result || !stepId ? null : stopped ? 'here' : mine.some((i) => i.kind === 'image') ? null : 'none',
  };
}
