/**
 * The msi board's side of a runner checkout that also runs a local board (on
 * dev-worker1). One updater per checkout: instead of pulling that folder under
 * the running board, the msi board asks the board to update itself — over its
 * loopback API, reached with `curl` through the runner — or, with its unit
 * stopped, starts `upgrade-local.mjs --headless`. `config.local.json` is never
 * read: `board.json` carries the port.
 */
const UNIT_RE = /^[A-Za-z0-9@_.:-]+\.service$/;
export const LOCAL_BOARD_UNIT = 'live-monitor-board.service';

/** A `board` block of `/info` that can be driven, or null. */
export function validBoard(board, dir = null) {
  if (!board || !Number.isInteger(board.port) || board.port <= 0 || board.port > 65535) return null;
  if (dir !== null && board.root !== dir) return null;
  return { port: board.port, unit: UNIT_RE.test(String(board.unit)) ? board.unit : null, root: board.root };
}

/**
 * One call to the local board: `{ status, body }`, or null when nothing
 * answered. `cwd: '/'`: a command of the runner's sitting inside the checkout
 * would make the board's own guard call the folder busy.
 */
export async function boardApi(m, port, method, route, body) {
  const args = ['-sS', '-m', '30', '-X', method, '-w', '\n%{http_code}'];
  if (body !== undefined) args.push('-H', 'content-type: application/json', '-d', JSON.stringify(body));
  args.push(`http://127.0.0.1:${port}${route}`);
  let r;
  try { r = await m.exec('curl', args, { cwd: '/', timeoutMs: 45_000 }); } catch { return null; }
  if (!r.ok) return null;
  const at = r.stdout.lastIndexOf('\n');
  const status = Number(r.stdout.slice(at + 1).trim());
  let parsed = null;
  try { parsed = JSON.parse(r.stdout.slice(0, at)); } catch { /* not JSON: the status says enough */ }
  return status ? { status, body: parsed } : null;
}

/** What the local board is waiting on, as texts; null when it did not answer. */
export async function boardBusy(m, port) {
  const r = await boardApi(m, port, 'GET', '/api/upgrade');
  const reasons = r?.status === 200 ? r.body?.idle?.reasons : null;
  return Array.isArray(reasons) ? reasons.map((x) => String(x?.text ?? '')).filter(Boolean) : null;
}

const sleep = (n) => new Promise((resolve) => { setTimeout(resolve, n); });
const FINISHED = ['done', 'failed'];
const said = (r) => r?.body?.error ?? (r ? `HTTP ${r.status}` : 'no answer');

/**
 * Asks the local board to bring its checkout to `target` and follows the job.
 * `{ outcome, detail, job? }`, with outcome:
 *   `done`     its job ended well
 *   `current`  it says there is nothing to update
 *   `queued`   it is busy and will update by itself; not waited for any longer
 *   `refused`  it would not take the job: nothing was touched
 *   `failed`   its job failed (it rolls itself back), or never ended
 */
export async function driveBoard(m, port, { target, seen = null, pollMs, waitMs, jobMs, log }) {
  const asked = await boardApi(m, port, 'POST', '/api/upgrade', { target });
  let job = asked?.body?.job ?? null;
  if (asked?.status === 400 && /nothing to update/.test(asked.body?.error ?? '')) {
    return { outcome: 'current', detail: 'nothing to update' };
  }
  const joined = asked?.status === 409 && job && !FINISHED.includes(job.state);
  if (!(asked?.status === 202 && job) && !joined) return { outcome: 'refused', detail: said(asked) };

  const started = Date.now();
  let asked2 = false;
  let last = '';
  for (;;) {
    if (job?.state === 'done') return { outcome: 'done', detail: job.id, job };
    if (job?.state === 'failed') return { outcome: 'failed', detail: job.error ?? `failed at ${job.failedStep}`, job };
    // Only the busy work the msi dialog showed before «Update now» is cut: it is
    // looked at again now, and anything that started since leaves the job queued.
    if (job?.state === 'waiting' && seen?.length && !asked2) {
      const now = await boardBusy(m, port);
      if (now) {
        asked2 = true;
        const fresh = now.filter((t) => !seen.includes(t));
        if (!fresh.length) await boardApi(m, port, 'POST', '/api/upgrade/now', {});
        else log(`not forced: work started after «Update now»: ${fresh.join('; ')}`);
      }
    }
    if (job?.state && job.state !== last) {
      last = job.state;
      log(`local board job ${job.id}: ${job.state}`);
    }
    if (job?.state === 'waiting' && Date.now() - started >= waitMs) {
      return { outcome: 'queued', detail: 'the local board is busy', job };
    }
    if (Date.now() - started >= jobMs) return { outcome: 'failed', detail: `the local board's job ${job?.id} did not end`, job };
    await sleep(pollMs);
    // While the script has the board stopped nothing answers: keep the last view.
    const r = await boardApi(m, port, 'GET', '/api/upgrade');
    if (r?.status === 200 && r.body?.job?.id === job.id) job = r.body.job;
  }
}

/**
 * Asks the local board to update and does not wait: for a caller that looks
 * again later (a restart's runner sweep). The target is what the board itself
 * would offer: the newer SDK when origin pins it, else the installed one (a
 * code-only update). `{ outcome: 'asked' | 'current' | 'refused', detail }`.
 */
export async function askBoardToUpdate(m, port) {
  const state = await boardApi(m, port, 'GET', '/api/upgrade');
  // Nothing answered: the board may be restarting. Asked again on the next sweep.
  if (!state) return { outcome: 'unreachable', detail: said(state) };
  if (state.status !== 200) return { outcome: 'refused', detail: said(state) };
  const { sdk, git } = state.body ?? {};
  const target = sdk?.behind && git?.originSdk === sdk.latest ? sdk.latest : sdk?.current;
  if (typeof target !== 'string') return { outcome: 'refused', detail: 'the local board does not say its SDK version' };
  const asked = await boardApi(m, port, 'POST', '/api/upgrade', { target });
  if (!asked) return { outcome: 'unreachable', detail: said(asked) };
  if (asked.status === 400 && /nothing to update/.test(asked.body?.error ?? '')) return { outcome: 'current', detail: 'nothing to update' };
  const job = asked.body?.job;
  if ((asked.status === 202 && job) || (asked.status === 409 && job && !FINISHED.includes(job.state))) return { outcome: 'asked', detail: job.id };
  // A restart under way on that board: it will answer again in a moment.
  if (asked.status === 409 && asked.body?.code === 'restart_active') return { outcome: 'unreachable', detail: said(asked) };
  return { outcome: 'refused', detail: said(asked) };
}
