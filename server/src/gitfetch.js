// Two fetches of one checkout at the same instant (two clicks, a board and its
// updater) race for the ref, and the loser says «cannot lock ref». That is not
// an unreachable origin: it is tried once more. Builtins only, for
// `upgrade-local.mjs`.
const RACE_RE = /cannot lock ref|unable to update local ref|Unable to create '[^']*\.lock'/i;

export async function fetchRetry(fetch, waitMs = 1000) {
  let r = await fetch();
  if ((r.ok === false || (r.ok === undefined && r.code !== 0)) && RACE_RE.test(String(r.stderr))) {
    await new Promise((resolve) => { setTimeout(resolve, waitMs); });
    r = await fetch();
  }
  return r;
}

/** git's own «fatal:»/«error:» lines, which a plain tail can cut off behind its advice. */
export function gitError(r) {
  const lines = String(r.stderr || r.stdout || '').trim().split(/\r?\n/).filter((l) => l.trim());
  const named = lines.filter((l) => /(^|\s)(fatal|error):/i.test(l));
  return (named.length ? named.slice(0, 2) : lines.slice(-2)).join(' | ').slice(0, 200);
}
