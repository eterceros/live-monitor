/**
 * What a runner is hosting right now, as `/info` reports it in `hosting`:
 * `{ claude: [{pid, cwd}], daemons: [{pid, bin, cwd}], exec: [{cwd}] }`.
 * A restart of the runner cuts all of it. No command lines or environment:
 * they can carry secrets.
 */

/** The runner's side: entries are added as work starts and dropped as it ends. */
export function hostingRegistry(onChange = () => {}) {
  const live = { claude: new Set(), daemons: new Set(), exec: new Set() };
  const snapshot = () => Object.fromEntries(Object.entries(live).map(([kind, set]) => [kind, [...set]]));
  const changed = () => onChange(snapshot());
  return {
    /** Registers `entry` under `kind`; returns the function that drops it. */
    add(kind, entry) {
      live[kind].add(entry);
      changed();
      return () => { live[kind].delete(entry); changed(); };
    },
    snapshot,
  };
}

/**
 * The reader's side. `null` when the answer does not say (a runner older than
 * the field, or no answer at all): unknown, never idle.
 */
export function readHosting(info) {
  const h = info?.hosting;
  if (![h?.claude, h?.daemons, h?.exec].every(Array.isArray)) return null;
  const { claude, daemons, exec } = h;
  return { claude, daemons, exec, idle: !claude.length && !daemons.length && !exec.length };
}
