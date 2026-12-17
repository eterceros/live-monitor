/**
 * Which JavaScript package manager a folder uses, how to install with it, and
 * how to leave the worktree as clean as the install found it.
 *
 * The board runs installs on repositories it knows nothing about, so it never
 * assumes npm: `packageManager` in `package.json` decides, then the lockfile.
 * Every file access and command goes through the task's machine.
 *
 * @module pkgmanager
 */
import { createHash } from 'node:crypto';

/** The board's own "install with whatever this folder uses", as an `e2e.installCommand`. */
export const AUTO_INSTALL = 'auto';

/**
 * In order of preference when `packageManager` says nothing. npm goes before
 * yarn and bun so that a project that installed with npm until now, and keeps a
 * second lockfile around, still does.
 */
const LOCKFILES = [
  ['pnpm', 'pnpm-lock.yaml'],
  ['npm', 'package-lock.json'],
  ['npm', 'npm-shrinkwrap.json'],
  ['yarn', 'yarn.lock'],
  ['bun', 'bun.lock'],
  ['bun', 'bun.lockb'],
];

const LOCKFILE_NAMES = LOCKFILES.map(([, file]) => file);

async function packageJson(machine, dir) {
  try {
    return JSON.parse(await machine.fs.readFile(machine.path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null; // missing or unreadable: the lockfiles still say something
  }
}

/** What `dir` itself declares: `{ name, lockfile, berry }`, or null when it says nothing. */
async function declaredIn(machine, dir) {
  const has = (file) => machine.fs.exists(machine.path.join(dir, file));
  const declared = /^(npm|pnpm|yarn|bun)@(\d*)/.exec(String((await packageJson(machine, dir))?.packageManager ?? ''));
  let name = declared?.[1] ?? null;
  let lockfile = null;
  for (const [manager, file] of LOCKFILES) {
    if (name && manager !== name) continue;
    if (!await has(file)) continue;
    name = manager;
    lockfile = file;
    break;
  }
  if (!name) return null;
  const berry = name === 'yarn' && (Number(declared?.[2]) >= 2 || await has('.yarnrc.yml'));
  return { name, lockfile, berry };
}

/**
 * The manager for an install run in `dir`. A folder that declares nothing uses
 * the one of `root` (a workspace member), and npm when neither says anything.
 *
 * @returns {Promise<{name: string, lockfile: string|null, berry: boolean, inherited: boolean, rootLockfile: string|null}>}
 *   `lockfile` is the one in `dir`; `rootLockfile` the one a member shares.
 */
export async function detectPackageManager(machine, dir, root = dir) {
  const own = await declaredIn(machine, dir);
  const shared = root === dir ? null : await declaredIn(machine, root);
  const rootLockfile = shared && (!own || own.name === shared.name) ? shared.lockfile : null;
  if (own) return { ...own, inherited: false, rootLockfile };
  return { ...(shared ?? { name: 'npm', berry: false }), lockfile: null, inherited: !!shared, rootLockfile };
}

/** True when `root` declares workspaces, so one install there covers its members. */
export async function isWorkspaceRoot(machine, root) {
  if (await machine.fs.exists(machine.path.join(root, 'pnpm-workspace.yaml'))) return true;
  return !!(await packageJson(machine, root))?.workspaces;
}

/**
 * Where pnpm or yarn is missing, POSIX relies on corepack, which newer Node
 * releases no longer ship; it reads `packageManager`, and the user-level dir
 * needs no sudo. corepack does not create that dir, so it is made first.
 */
const viaCorepack = (name, command) => `command -v ${name} >/dev/null 2>&1 || { mkdir -p "$HOME/.local/bin" && corepack enable --install-directory "$HOME/.local/bin"; }; `
  + `export PATH="$HOME/.local/bin:$PATH"; ${command}`;

/**
 * The install command, fixed text and never built from input. With a lockfile
 * it is frozen for every manager but npm, whose plain `install` is what the
 * board has always run. Without one, npm is told not to write it.
 *
 * @returns {string}
 */
export function installCommand({ name, berry, lockfile, rootLockfile }, platform) {
  const locked = !!(lockfile || rootLockfile);
  if (name === 'npm') return locked ? 'npm install' : 'npm install --no-package-lock';
  const frozen = berry ? ' --immutable' : ' --frozen-lockfile';
  const command = `${name} install${locked ? frozen : ''}`;
  // cmd.exe has no corepack fallback: the manager has to be installed already.
  return platform === 'win32' || name === 'bun' ? command : viaCorepack(name, command);
}

/**
 * The file that manager writes at the END of a complete install, relative to the
 * folder. `sure: false` where there is none: the folder alone proves nothing, and
 * only the board's own record of a finished install does.
 */
export function installedProof({ name, berry }) {
  if (name === 'pnpm') return { file: 'node_modules/.modules.yaml', sure: true };
  if (name === 'yarn') return { file: berry ? '.yarn/install-state.gz' : 'node_modules/.yarn-integrity', sure: true };
  // Written with `--no-package-lock` too.
  if (name === 'npm') return { file: 'node_modules/.package-lock.json', sure: true };
  return { file: 'node_modules', sure: false };
}

/**
 * The record of the last finished install of `dir`, kept in the worktree's git
 * dir (invisible to git and to machine moves): a hash of the lockfile, or of
 * `package.json` where there is none. `matches` is null when nothing was
 * recorded or it cannot be read.
 */
export async function installRecord(machine, worktree, dir, pm) {
  const none = { matches: null, save: async () => {} };
  try {
    const source = pm.lockfile ? machine.path.join(dir, pm.lockfile)
      : pm.rootLockfile ? machine.path.join(worktree, pm.rootLockfile)
        : machine.path.join(dir, 'package.json');
    const hash = createHash('sha256').update(await machine.fs.readFile(source, 'utf8')).digest('hex');
    const key = createHash('sha256').update(dir).digest('hex').slice(0, 12);
    const git = await machine.exec('git', ['rev-parse', '--git-path', `board-deps-${key}`], { cwd: worktree, timeoutMs: 30_000 });
    if (!git.ok || !git.stdout.trim()) return none;
    const file = machine.path.resolve(worktree, git.stdout.trim());
    const matches = await machine.fs.exists(file) ? (await machine.fs.readFile(file, 'utf8')).trim() === hash : null;
    return { matches, save: async () => { await machine.fs.writeFile(file, hash); } };
  } catch {
    return none;
  }
}

/** Lockfiles git does not know yet; null when git cannot say. */
async function untrackedLockfiles(machine, worktree, paths) {
  try {
    const r = await machine.exec('git', ['ls-files', '-z', '--others', '--exclude-standard', '--', ...paths], { cwd: worktree, timeoutMs: 30_000 });
    return r.ok ? new Set(r.stdout.split('\0').filter(Boolean)) : null;
  } catch {
    return null;
  }
}

/**
 * Runs `install` and deletes every lockfile it created: a board install must
 * never be what keeps a pull request from being ready. Nothing else is undone —
 * a change to a lockfile the repository tracks may be the only trace of a
 * dependency the fix added, or a session's own work on the same worktree.
 *
 * @param {string} dir where the install runs; the root's lockfiles are watched too.
 * @param {(line: string) => void} log
 */
export async function keepingLockfiles(machine, worktree, dir, log, install) {
  const rel = machine.path.relative?.(worktree, dir).replaceAll('\\', '/') ?? '';
  const paths = [...new Set([...LOCKFILE_NAMES, ...LOCKFILE_NAMES.map((f) => (rel ? `${rel}/${f}` : f))])];
  const before = await untrackedLockfiles(machine, worktree, paths);
  try {
    return await install();
  } finally {
    const after = before && await untrackedLockfiles(machine, worktree, paths);
    for (const file of after ?? []) {
      if (before.has(file)) continue;
      const removed = await machine.exec('git', ['clean', '-f', '--', file], { cwd: worktree, timeoutMs: 30_000 });
      log(removed.ok
        ? `⚠️ the install created ${file}: removed, so it does not end up in the pull request`
        : `⚠️ the install created ${file} and it could not be removed`);
    }
  }
}
