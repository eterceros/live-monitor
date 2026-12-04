/**
 * Each machine has a vivid colour of its own, so a glance at a card (or a
 * task's tab) tells where the task runs. The colours are tokens
 * (`--machine-1` … `--machine-7` in tokens.css, with light values), chosen
 * apart from the board's state colours: no cyan (live), amber (needs you),
 * green (ready) or red (error).
 *
 * The machine's place in the board's own list decides its colour, so the
 * machines of one board never share one while there are 7 or fewer; a name
 * the list does not know (or no list) falls back to a hash of the name,
 * which is stable too.
 */
export const MACHINE_COLOURS = 7;

const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7);

/**
 * The colour number (1…7) of `name` among `machines` (the board's list,
 * `[{ name }]` or names). `local` is the board's own machine.
 */
export function machineColourIndex(name, machines = []) {
  const names = machines.map((m) => (typeof m === 'string' ? m : m?.name)).filter(Boolean);
  const at = names.indexOf(name ?? 'local');
  return (at >= 0 ? at : hash(name ?? 'local')) % MACHINE_COLOURS + 1;
}

/** The CSS colour of a machine, as a token reference. */
export const machineColour = (name, machines) => `var(--machine-${machineColourIndex(name, machines)})`;
