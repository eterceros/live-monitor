// When the board offers a newer Claude SDK, and what the upgrade dialog can
// already tell before asking, as pure functions (the web has no test runner of
// its own; server/test/upgrade-offer.test.mjs imports this).
import { fill, plural, strings } from './i18n/index.js';

// A job in these states is still going; mirrors UNFINISHED in UpgradeDialog.jsx.
const RUNNING = new Set(['waiting', 'running', 'laptop', 'finishing']);

/**
 * The automatic offer's gates on the detection itself: nothing newer, nothing
 * installable from here, a version already skipped or seen, a live snooze, a
 * job in flight, a failure for this very version on screen, a board that
 * cannot update itself, or a Linux board whose origin/main does not pin the
 * new version yet. The callers
 * keep the gates that are about the page (offered once, another dialog open).
 */
export function autoOfferBlocked(upgrade, now = Date.now()) {
  if (!upgrade) return true;
  const { sdk, job } = upgrade;
  const prefs = upgrade.settings ?? {};
  if (!upgrade.checkedAt || !sdk?.behind || !sdk.installable || sdk.manual || !sdk.latest) return true;
  if (sdk.latest === prefs.skipped || sdk.latest === prefs.seen) return true;
  if (prefs.snoozedUntil && now <= Date.parse(prefs.snoozedUntil)) return true;
  if (job && RUNNING.has(job.state)) return true;
  if (job?.state === 'failed' && !job.acknowledged && job.target?.sdk === sdk.latest) return true;
  // A board that cannot replace its own SDK has nothing to offer by itself.
  if (upgrade.selfUpdate?.mode === 'none') return true;
  // A Linux board takes the version origin/main pins: until the Windows board
  // has pushed that bump, the offer could only be refused.
  if (upgrade.selfUpdate?.mode === 'follow' && upgrade.git?.originSdk !== sdk.latest) return true;
  return false;
}

const machinesOf = (machines) => Object.entries(machines ?? {})
  .map(([name, m]) => ({ name, claude: m?.claude ?? null, ok: m?.ok !== false }));

/**
 * What a click on «Buscar actualizaciones» found. `prev` is the state held when
 * the click happened, `next` what the fresh check returned. A click means «now»:
 * `skipped`, `seen` and `snoozedUntil` are not looked at.
 *
 * The server swallows a failed fresh check and answers with the old state, and
 * an unreachable registry is a «successful» check with no `latest`; both are
 * errors here.
 *
 * Returns `{ kind: 'error', message }`, `{ kind: 'job' }` (an upgrade is already
 * running), `{ kind: 'offer', sdk }` (a newer SDK), `{ kind: 'code' }` (new code
 * only), `{ kind: 'manual', current, latest }`
 * (newer, but not installable from the board) or `{ kind: 'uptodate', versions }`.
 */
export function manualCheckOutcome(prev, next) {
  if (!next?.checkedAt) return { kind: 'error', message: strings().app.upgradeCheck.noCheck };
  if (prev?.checkedAt && Date.parse(next.checkedAt) <= Date.parse(prev.checkedAt)) {
    return { kind: 'error', message: strings().app.upgradeCheck.incomplete };
  }
  const sdk = next.sdk;
  if (!sdk?.latest) return { kind: 'error', message: strings().app.upgradeCheck.noLatest };
  if (next.job && RUNNING.has(next.job.state)) return { kind: 'job' };
  // New code with no SDK this board could install is never offered as an SDK update.
  const codeOnly = Boolean(next.git?.codeBehind) && !installsNewSdk(next);
  if (!codeOnly && sdk.behind && sdk.installable && !sdk.manual) return { kind: 'offer', sdk };
  if (next.git?.codeBehind && (codeOnly || !sdk.behind)) return { kind: 'code' };
  if (sdk.behind) return { kind: 'manual', current: sdk.current, latest: sdk.latest };
  return {
    kind: 'uptodate',
    versions: { sdk: sdk.current ?? null, latest: sdk.latest, cli: sdk.cli ?? null, machines: machinesOf(next.machines) },
  };
}

/**
 * How this board replaces its own SDK, as the server says (`selfUpdate.mode`):
 * `windows` (upgrade.ps1, commits and pushes), `follow` (Linux: follows
 * origin/main, commits nothing) or `none`. A server too old to say is Windows.
 */
export const selfUpdateMode = (upgrade) => upgrade?.selfUpdate?.mode ?? 'windows';

/**
 * What the last known git state already says the precheck will refuse. A
 * Linux board also needs origin/main to carry the target and nothing local
 * on top of it, and so does a code-only update on any board; a runner-only
 * job (`installsSdk` false, no new code) needs neither.
 */
/**
 * Whether this board's update installs a newer SDK. A Linux board only can once
 * origin/main pins it: until then, new code there is a code-only update.
 */
export function installsNewSdk(upgrade) {
  const { sdk, git } = upgrade ?? {};
  if (!sdk?.behind) return false;
  return !(selfUpdateMode(upgrade) === 'follow' && git?.codeBehind && git.originSdk !== sdk.latest);
}

export function localBlockers(upgrade, installsSdk = true) {
  const git = upgrade?.git ?? {};
  const t = strings().ops.upgrade.blockers;
  const list = [];
  if (git.branch && git.branch !== 'main') list.push({ code: 'branch', text: fill(t.branch, { branch: git.branch }) });
  if ((git.dirty ?? []).length) list.push({ code: 'dirty', text: fill(t.dirty, { files: git.dirty.join(', ') }) });
  // Offline: git could not reach origin, and the server refuses this update with that same line.
  // Windows: an SDK update still works without the pull (upgrade.ps1 installs on
  // the current commit); only a code-only update needs the fetch. Linux follows
  // origin/main, so both need it.
  const needsFetch = selfUpdateMode(upgrade) === 'follow' ? (installsSdk || git.codeBehind) : (!installsSdk && git.codeBehind);
  if (git.fetchError && needsFetch) {
    list.push({ code: 'fetch_failed', text: fill(t.fetchFailed, { error: String(git.fetchError).split(/\r?\n/).filter(Boolean).pop() ?? '' }) });
  }
  if (!installsSdk && git.codeBehind && selfUpdateMode(upgrade) !== 'follow' && git.unpushed > 0) {
    list.push({ code: 'unpushed', text: plural(git.unpushed, t.unpushed) });
  }
  if ((installsSdk || git.codeBehind) && selfUpdateMode(upgrade) === 'follow') {
    if (git.unpushed > 0) list.push({ code: 'unpushed', text: plural(git.unpushed, t.unpushed) });
    const target = installsSdk ? upgrade?.sdk?.latest : upgrade?.sdk?.current;
    if (target && git.originMain && git.originSdk !== target) {
      list.push({ code: 'bump', text: fill(t.bumpFirst, { pinned: git.originSdk ?? '?', target }) });
    }
  }
  return list;
}

/**
 * A precheck refusal in the language in use, told by its code; the server's own
 * text for a code this catalog does not know.
 */
export function blockerText(b, upgrade) {
  if (typeof b === 'string') return b;
  const fallback = b?.text ?? b?.error ?? JSON.stringify(b);
  const t = strings().ops.upgrade.blockers;
  const git = upgrade?.git ?? {};
  // What the server's sentence says after its first colon: paths, processes, git's own words.
  const detail = String(b?.text ?? '').replace(/^[^:]*:\s*/, '');
  if (b?.code === 'unpushed_commits') return plural(b.count ?? git.unpushed ?? 1, t.unpushed);
  const known = {
    wrong_branch: [t.branch, { branch: git.branch ?? '?' }],
    dirty_files: [t.dirty, { files: (b?.files ?? git.dirty ?? []).join(', ') }],
    fetch_failed: [t.fetchFailed, { error: detail }],
    bump_on_msi: [t.bumpFirst, { pinned: b?.pinned ?? '?', target: upgrade?.sdk?.latest ?? '?' }],
    missing_tool: [t.missingTool, { tool: b?.tool }],
    no_unit: [t.noUnit, {}],
    unsupported_platform: [t.unsupportedPlatform, { platform: b?.platform ?? '?' }],
    script_missing: [t.scriptMissing, {}],
    unsafe_path: [t.unsafePath, { detail }],
    no_systemd: [t.noSystemd, {}],
    checkout_in_use: [t.checkoutInUse, { detail }],
    runner_offline: [t.runnerOffline, { name: b?.machine ?? '?' }],
    runner_diverged: [t.runnerDiverged, { name: b?.machine ?? '?' }],
    manual: [t.manual, {}],
    not_installable: [t.notInstallable, {}],
  }[b?.code];
  return known ? fill(known[0], known[1]) : fallback;
}

/** A log line as a terminal would leave it: no colour codes, only the last redraw of a `\r`. */
export const cleanLogLine = (line) => String(line ?? '')
  // eslint-disable-next-line no-control-regex
  .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g, '')
  .replace(/\r+$/, '')
  .split('\r')
  .pop();
