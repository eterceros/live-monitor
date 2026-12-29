/**
 * How the browser lays a chat's live updates over the messages it holds. Pure,
 * so the server's tests can run it.
 */

const DETAIL = ['output', 'command', 'text', 'children'];

/** Every item of the trees by its id, for `keepDetail`. */
export function indexItems(items, map = new Map()) {
  for (const i of items ?? []) {
    map.set(i.id, i);
    if (i.children) indexItems(i.children, map);
  }
  return map;
}

/** What hangs under an item, counted as the server's `coldCountsOf` does; a row held without its own adds what it says it had. */
function countsUnder(item, n = { tools: 0, agents: 0, failed: 0 }) {
  for (const i of item.children ?? []) {
    n.tools += 1 + (i.kind === 'agent' ? i.hiddenChildren ?? 0 : 0);
    if (i.kind === 'agent') n.agents += 1;
    if (i.status === 'error') n.failed += 1;
    if (i.children) countsUnder(i, n);
    else if (i.cold) for (const k of Object.keys(n)) n[k] += i.coldCounts?.[k] ?? 0;
  }
  return n;
}

/** Whether the detail held is still the item's: the same run, with the same calls (a backfill adds some later). */
function sameDetail(item, old) {
  if (old.cold || old.status !== item.status || old.endedAt !== item.endedAt) return false;
  if ((old.hiddenChildren ?? 0) !== (item.hiddenChildren ?? 0)) return false;
  return Object.entries(countsUnder(old)).every(([k, n]) => n === (item.coldCounts?.[k] ?? 0));
}

/**
 * An item the server sent without its detail (`lazy`), with the one this
 * browser already holds: a row being read must not empty and load again. One
 * the server moved to its cold store stays cold.
 */
export function keepDetail(item, held) {
  if (item.cold) {
    const old = item.lazy ? held.get(item.id) : null;
    if (!old || !sameDetail(item, old)) return item;
    const { cold, lazy, coldCounts, coldPaths, ...light } = item;
    for (const f of DETAIL) if (old[f] !== undefined) light[f] = old[f];
    return light;
  }
  if (!item.children?.length) return item;
  const children = item.children.map((c) => keepDetail(c, held));
  return children.every((c, n) => c === item.children[n]) ? item : { ...item, children };
}

/** Messages just loaded, with the detail that `current` already holds. */
export function keepDetails(loaded, current) {
  const old = new Map(current.map((m) => [m.id, m]));
  return loaded.map((m) => {
    const items = old.get(m.id)?.items;
    if (!items || !m.items) return m;
    const held = indexItems(items);
    return { ...m, items: m.items.map((i) => keepDetail(i, held)) };
  });
}

/** The ids of an item and of everything under it. */
function idsIn(item, ids = new Set()) {
  ids.add(item.id);
  for (const child of item.children ?? []) idsIn(child, ids);
  return ids;
}

/** Whether the tree holds `id`, not looking inside the rows in `skip`. */
const holds = (list, id, skip) => list.some((i) => !skip.has(i.id)
  && (i.id === id || holds(i.children ?? [], id, skip)));

/**
 * Puts one node of an activity tree in place. An id is never in the tree twice:
 * a repeated row would miss the update that closes it.
 *
 * - Parent in the tree: the node goes under it, and leaves the top if it was
 *   waiting there for that parent.
 * - No parent given, or one we never saw: the node is updated where it is, or
 *   added at the top rather than lost.
 */
export function upsertItem(items, item, parentId) {
  const incoming = idsIn(item);
  const underParent = Boolean(parentId) && holds(items, parentId, incoming);
  let placed = false;
  const walk = (list, ownerId) => {
    const out = [];
    for (const i of list) {
      if (incoming.has(i.id)) {
        // The old copy of the node, or of a row that now comes inside it.
        if (i.id === item.id && !placed && (!underParent || ownerId === parentId)) {
          placed = true;
          out.push(item);
        }
        continue;
      }
      const before = i.children ?? [];
      const children = walk(before, i.id);
      const same = children.length === before.length && children.every((c, n) => c === before[n]);
      out.push(same ? i : { ...i, children });
    }
    if (underParent && ownerId === parentId && !placed) {
      placed = true;
      out.push(item);
    }
    return out;
  };
  const next = walk(items, null);
  return placed ? next : [...next, item];
}

/** Applies one `task-chat-update` to the messages of the chat. */
export function applyUpdate(messages, { messageId, patch, item, parentId }) {
  const at = messages.findIndex((m) => m.id === messageId);
  if (at < 0) return messages;
  if (patch?.removed) return [...messages.slice(0, at), ...messages.slice(at + 1)];
  const current = messages[at];
  const next = { ...current, ...(patch ?? {}) };
  const held = patch?.items || item?.children?.length ? indexItems(current.items) : null;
  if (patch?.items) next.items = patch.items.map((i) => keepDetail(i, held));
  if (item) next.items = upsertItem(next.items ?? [], held ? keepDetail(item, held) : item, parentId);
  return [...messages.slice(0, at), next, ...messages.slice(at + 1)];
}
