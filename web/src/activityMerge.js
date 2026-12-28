/**
 * How the browser lays a chat's live updates over the messages it holds. Pure,
 * so the server's tests can run it.
 */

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
  if (item) next.items = upsertItem(current.items ?? [], item, parentId);
  return [...messages.slice(0, at), next, ...messages.slice(at + 1)];
}
