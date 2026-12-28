/**
 * How to start a project's web page, read from its own files. The board writes
 * the commands of a front end that stands alone (Vite, Next.js, Angular CLI or
 * Vue CLI); a page that calls something local needs a compose file that starts
 * the rest (`composestart.js`), or an AI. Whatever else the repository holds is
 * listed in `aside` and does not count.
 *
 * Nothing is executed, installed or written here, and nothing is said to work:
 * `ready` only means there is nothing left to ask. Trying it is what proves it.
 *
 * `readProject` reads a lot and synchronously, so the board runs it in a worker
 * (`startscan.js`); `decideStart` then joins what it says with the compose file.
 *
 * This module must not import `projects.js` (profiles.js imports it, and
 * projects.js imports that).
 *
 * @module webstart
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { detectPackageManager, installCommand } from './pkgmanager.js';

/** Installed, compiled or generated: never looked into. */
const OUTPUT_DIRS = new Set(['node_modules', 'bower_components', 'dist', 'build', 'out', 'coverage', 'target', 'vendor', 'venv', 'env',
  'virtualenv', 'site-packages', '__pycache__', 'obj', 'Pods']);
/** Not what the project runs, except as an application's own folder (`apps/docs`). */
const SKIP_DIRS = new Set(['examples', 'example', 'fixtures', '__fixtures__', 'templates', 'docs', 'e2e', 'test', 'tests', '__tests__',
  '__mocks__', 'testdata', 'cypress', 'playwright', 'android', 'ios']);
const APPS_DIR = /^(apps|packages|services)$/;
/** Next to the application, not part of it. */
const ASIDE_DIR = /(^|\/)(bench\w*|pocs?|deploy|tools?|scripts?|legacy|evals?|demos?|samples?|playgrounds?|agents?|qa|mocks?)\//i;
/** Names listed in one look; then, what is read: per file and in all. Past any of them the look is `cut`. */
const MAX_FILES = 60_000;
const MAX_DIRS = 12_000;
const MAX_BYTES = 500_000;
const MAX_TOTAL_BYTES = 40_000_000;
const MAX_LISTED = 40;
/** Characters of a name, path or script as shown. */
const MAX_SHOWN = 160;
const GIT_TIMEOUT_MS = 15_000;
/** Matches of one pattern read in one file. */
const MAX_MATCHES = 50;
const MAX_SCRIPT = 2000;
const HOST = '127.0.0.1';
const LOCKFILES = { 'pnpm-lock.yaml': 'pnpm', 'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun' };

/**
 * The front ends this knows, by the package that starts them. `serve` matches
 * the script's command, `args` are what make it listen where the board says.
 */
const FRONTS = [
  { id: 'next', label: 'Next.js', dep: 'next', serve: /^next\s+dev(?=\s|$)/, port: 3000, args: `-p {port} -H ${HOST}`,
    config: /^next\.config\.[cm]?[jt]s$/ },
  { id: 'angular', label: 'Angular', dep: '@angular/core', serve: /^ng\s+(serve|s|dev)(?=\s|$)/, port: 4200, args: `--port {port} --host ${HOST}`,
    config: null, env: { NG_CLI_ANALYTICS: 'false' } },
  { id: 'vue-cli', label: 'Vue CLI', dep: '@vue/cli-service', serve: /^vue-cli-service\s+serve(?=\s|$)/, port: 8080, args: `--port {port} --host ${HOST}`,
    config: /^vue\.config\.[cm]?js$/ },
  { id: 'vite', label: 'Vite', dep: 'vite', serve: /^vite(?!\s+(build|preview|optimize)\b)(\s+(dev|serve)(?=\s|$))?(?=\s|$)/, port: 5173,
    args: `--port {port} --strictPort --host ${HOST}`, config: /^vite\.config\.[cm]?[jt]s$/ },
];

/** Web frameworks whose commands the board does not write. */
const OTHER_FRONTS = [['Astro', 'astro'], ['Nuxt', 'nuxt'], ['SvelteKit', '@sveltejs/kit'], ['Create React App', 'react-scripts'], ['Gatsby', 'gatsby'],
  ['Remix', '@remix-run/dev'], ['React Router', '@react-router/dev'], ['TanStack Start', '@tanstack/react-start'], ['Parcel', 'parcel'], ['webpack', 'webpack-dev-server']];

/**
 * A repository's text as a person (or an AI) is shown it: one short line, with
 * nothing invisible. Never for `stack`: a command is refused, not altered.
 */
function oneLine(text) {
  const chars = [...String(text).slice(0, 2000).replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\p{Cf}/gu, '').trim()];
  return chars.length > MAX_SHOWN ? `${chars.slice(0, MAX_SHOWN - 1).join('')}…` : chars.join('');
}

/** A note or a reason: the web words the `code`. */
const say = (code, params = {}, file = null) => ({
  code, params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, oneLine(v)])), ...(file ? { file: oneLine(file) } : {}),
});

/* ----------------------------------------------------------------- files */

const readText = (file) => {
  try {
    // `lstat`: a link may lead out of the project.
    const at = lstatSync(file);
    return at.isFile() && at.size <= MAX_BYTES ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : '';
  } catch {
    return '';
  }
};
const readJson = (file) => {
  try {
    const v = JSON.parse(readText(file));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};
const listDir = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
};
/** A folder as shown and stored: forward slashes, `''` for the root. */
const relOf = (root, dir) => path.relative(root, dir).split(path.sep).join('/');
const shown = (rel) => rel || '.';
/** `<dir>/<named>` when it exists inside `root`, links resolved; null otherwise. */
function insideRoot(root, dir, named) {
  try {
    const full = path.resolve(dir, named);
    const rel = path.relative(realpathSync(root), realpathSync(full));
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : full;
  } catch {
    return null;
  }
}
/**
 * Text that means only itself to both cmd.exe and sh. Folder and script names
 * come from somebody's repository and end up in a command line.
 */
const safeWord = (text) => /^(?!-)[\p{L}\p{N}_.:@/+-]+$/u.test(text);
const safeFolder = (rel) => rel === '' || (rel.split('/').every((s) => !s.startsWith('-')) && /^[\p{L}\p{N}_.@/+ -]+$/u.test(rel));
const safeCommand = (text) => /^[\p{L}\p{N}_.:@/+=, -]+$/u.test(text);
const isUnder = (rel, parent) => parent === '' || rel === parent || rel.startsWith(`${parent}/`);

/** Every file as git lists them, with the ones not committed yet and without the ignored; null when git cannot say. */
function gitFiles(root) {
  try {
    const out = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', root, 'ls-files', '-t', '-z', '--cached', '--others', '--exclude-standard'],
      { encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 256e6, stdio: ['ignore', 'pipe', 'ignore'] });
    const all = out.split('\0').filter(Boolean).map((line) => ({ rel: line.slice(2), isNew: line[0] === '?' })).filter((f) => !f.rel.endsWith('/'));
    // An unmerged file is listed once for each side.
    return [...new Map(all.map((f) => [f.rel, f])).values()];
  } catch {
    return null;
  }
}

/** The same without git: a walk, nearest folders first. */
function walkedFiles(root, look) {
  const out = [];
  const queue = [''];
  for (let at = 0; at < queue.length; at++) {
    if (at >= MAX_DIRS || out.length >= MAX_FILES) { look.cut = 'files'; break; }
    const dir = queue[at];
    for (const e of listDir(path.join(root, dir))) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isFile()) out.push({ rel, isNew: false });
      else if (e.isDirectory() && !e.name.startsWith('.') && !OUTPUT_DIRS.has(e.name)) queue.push(rel);
    }
  }
  return out;
}

const isLooked = (rel) => rel.split('/').slice(0, -1).every((name, i, all) => !name.startsWith('.') && !OUTPUT_DIRS.has(name)
  && (!SKIP_DIRS.has(name) || APPS_DIR.test(all[i - 1] ?? '')));

/**
 * The files of the repository that may matter (`files`, nearest folders first),
 * whether a server of it seems to have pages of its own (`pages`), and a reader
 * with a budget. `cut` tells when a limit was hit.
 */
function lookAt(root) {
  const look = { root, files: [], pages: false, cut: null };
  const listed = gitFiles(root) ?? walkedFiles(root, look);
  // A Python environment, whatever its name.
  const envs = listed.filter((f) => f.rel.endsWith('/pyvenv.cfg')).map((f) => path.posix.dirname(f.rel));
  const files = listed.filter((f) => !envs.some((dir) => isUnder(f.rel, dir)));
  look.pages = files.some((f) => SERVER_PAGE.test(f.rel) && !NOT_PAGE_DIR.test(f.rel));
  look.files = files.filter((f) => isLooked(f.rel)).map(({ rel, isNew }) => {
    const dir = path.posix.dirname(rel);
    return { rel, isNew, dir: dir === '.' ? '' : dir, name: path.posix.basename(rel), full: path.join(root, rel) };
  }).sort((a, b) => a.rel.split('/').length - b.rel.split('/').length || (a.rel < b.rel ? -1 : 1));
  if (look.files.length > MAX_FILES) { look.files.length = MAX_FILES; look.cut = 'files'; }
  const texts = new Map();
  let left = MAX_TOTAL_BYTES;
  /** The text of a source file, read once; '' and `cut` when it does not fit. */
  look.text = (full) => {
    if (texts.has(full)) return texts.get(full);
    let text = '';
    try {
      const at = lstatSync(full);
      if (at.size > MAX_BYTES || at.size > left) look.cut = 'files';
      else if (at.isFile()) text = readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
    } catch { /* gone: reads as empty */ }
    left -= text.length;
    texts.set(full, text);
    return text;
  };
  return look;
}
/** A page a server writes: a template, or a file in a folder of pages. */
const SERVER_PAGE = /\.(cshtml|razor|jsp|erb|twig|jinja2?|blade\.php)$|(^|\/)(templates|static|public|wwwroot|views)\/(.*\/)?[^/]+\.html$/i;
const NOT_PAGE_DIR = /(^|\/)(\.[^/]+|docs?|tests?|e2e|examples?|node_modules|bench\w*|fixtures|legacy|tools?|scripts?)\//i;

/** Every `package.json` of the repository, root first: `{ dir, rel, json, deps }`. */
function packagesOf(look) {
  const out = [];
  for (const f of look.files) {
    if (f.name !== 'package.json') continue;
    const json = readJson(f.full);
    if (json) out.push({ dir: path.dirname(f.full), rel: f.dir, json, deps: { ...json.dependencies, ...json.devDependencies } });
  }
  return out;
}

const SOURCE = /\.([cm]?[jt]sx?|vue|svelte)$/;
/** Tests, declarations, bundles, and what configures a tool: the dev server's own file is read apart. */
const NOT_SOURCE = /\.(spec|test|stories|d|min|config|conf|setup)\.\w+$|\.prod(uction)?\.\w+$|^(vitest|jest|playwright)\./;
/** A tool or a server next to the page, not the page. */
const NOT_PAGE = /(^|\/)(scripts?|tools?|bench\w*|mocks?|([\w-]+-)?(server|backend))\//;
/** The packages below another one: their files are not its own. */
const nestedIn = (packages, pkg) => packages.filter((p) => p !== pkg && isUnder(p.rel, pkg.rel)).map((p) => p.rel);

/**
 * Comments blanked, keeping every line where it was. `//` inside a URL is not a
 * comment: one starts the text or follows a space. One pass, whatever the text.
 */
export function withoutComments(text) {
  const parts = [];
  let from = 0;
  let blockEnds = true;
  for (let at = text.indexOf('/'); at !== -1; at = text.indexOf('/', at)) {
    const next = text[at + 1];
    let end = -1;
    if (at === 0 || /\s/.test(text[at - 1])) {
      if (next === '/') {
        end = text.indexOf('\n', at);
        if (end === -1) end = text.length;
      } else if (next === '*' && blockEnds) {
        end = text.indexOf('*/', at + 2);
        // Never closed: no later one is either, so it is not looked for again.
        if (end === -1) blockEnds = false; else end += 2;
      }
    }
    if (end === -1) { at += 1; continue; }
    parts.push(text.slice(from, at), text.slice(at, end).replace(/[^\n]/g, ' '));
    from = end;
    at = end;
  }
  parts.push(text.slice(from));
  return parts.join('');
}

/* --------------------------------------------------------------- scripts */

/**
 * One script: the command its arguments would reach (`last`, null when it runs
 * several things at once), the variables it sets itself, and the commands inside
 * a script that runs several (`concurrently "a" "b"`, `a & b`).
 */
function readScript(script) {
  const clean = (command) => {
    const m = /^(?:cross-env(?:-shell)?\s+)?((?:\w+=\S*\s+)*)([\s\S]*)$/.exec(command.trim());
    return { sets: [...m[1].matchAll(/(\w+)=/g)].map((x) => x[1]), command: m[2].replace(/^npx\s+/, '').trim() };
  };
  const several = /(^|[^&])&([^&]|$)|[|;]|\b(concurrently|npm-run-all|run-p|turbo|nx)\b/.test(script);
  const last = several ? null : clean(script.split('&&').pop());
  const parts = several
    ? [...[...script.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]), ...script.split(/&+/)].map(clean)
    : [];
  return { last, parts };
}

const NAMES_FIRST = ['dev', 'start', 'start:dev', 'serve'];
const rank = (name) => (NAMES_FIRST.includes(name) ? NAMES_FIRST.indexOf(name) : NAMES_FIRST.length);

/** Every command the scripts of a package run: the ones a script is about, then the ones inside a script that runs several. */
function commandsOf(pkg) {
  const scripts = Object.entries(pkg.json.scripts ?? {}).filter(([, s]) => typeof s === 'string' && s.length <= MAX_SCRIPT)
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, s]) => ({ name, ...readScript(s) }));
  return [...scripts.filter((s) => s.last).map((s) => ({ script: s.name, from: s.name, ...s.last })),
    ...scripts.flatMap((s) => s.parts.map((part) => ({ script: null, from: s.name, ...part })))];
}

/** The text that runs a found command with this package manager, plus `args`; null when its name is not safe. */
function commandText(pm, found, args = '') {
  const tail = args ? ` ${args}` : '';
  if (!(found.script ? safeWord(found.script) : safeCommand(found.command))) return null;
  // Only npm needs the `--`; pnpm would hand it on to the script.
  if (found.script) return `${pm.name} run ${found.script}${args && pm.name === 'npm' ? ' --' : ''}${tail}`;
  // Node itself is no package's tool: `npx --no-install node` finds nothing to run.
  if (/^node\s/.test(found.command)) return `${found.command}${tail}`;
  // `--no-install`: a tool that is missing is an error, never a download.
  const exec = { npm: 'npx --no-install', pnpm: 'pnpm exec', yarn: 'yarn run', bun: 'bun run' }[pm.name];
  return `${exec} ${found.command}${tail}`;
}

/** The same manager command, run for a folder below the one it is typed in (`safeFolder` is the caller's to check). */
function inFolder(pm, rel, command) {
  if (!rel) return command;
  const dir = /\s/.test(rel) ? `"${rel}"` : rel;
  // `bun run <script> --cwd x` would hand it on to the script.
  if (pm.name === 'bun') return command.replace(/^bun (run|install)/, `bun $1 --cwd ${dir}`);
  const flag = { npm: '--prefix', pnpm: '--dir', yarn: '--cwd' }[pm.name];
  return command.replace(pm.name, `${pm.name} ${flag} ${dir}`);
}

/* ------------------------------------------------------------ front ends */

/**
 * The front ends of the repository that have something to serve. One package may
 * serve several folders (`vite web`, `vite admin`), or hold applications none of
 * its scripts starts (`apps/web/vite.config.ts` with no package of its own).
 */
function frontsOf(packages, look) {
  const out = [];
  const folderIn = (command) => /^vite(?:\s+(?:dev|serve))?\s+([^-\s]\S*)/.exec(command)?.[1] ?? null;
  for (const pkg of packages) {
    const tool = FRONTS.find((f) => f.dep in pkg.deps);
    if (!tool) continue;
    const framework = tool.id === 'vite' ? ['react', 'vue', 'svelte'].find((d) => d in pkg.deps) : null;
    const label = framework ? `${framework[0].toUpperCase()}${framework.slice(1)} (Vite)` : tool.label;
    const add = (appDir, found, more = {}) => {
      const same = out.findIndex((f) => f.appDir === appDir);
      if (same === -1) out.push({ pkg, tool, found, appDir, label, ...more });
      else if (!out[same].found && found) out[same] = { pkg, tool, found, appDir, label, ...more };
    };
    const has = (dir, name) => existsSync(path.join(dir, name));
    const served = commandsOf(pkg).filter((c) => tool.serve.test(c.command));
    if (tool.id === 'angular') { if (has(pkg.dir, 'angular.json')) add(pkg.dir, served[0] ?? null); continue; }
    if (tool.id === 'vue-cli') { add(pkg.dir, served[0] ?? null); continue; }
    for (const found of served) {
      // `vite web`: the folder it serves is not the package's own.
      const arg = tool.id === 'vite' ? folderIn(found.command) : null;
      const appDir = arg ? insideRoot(look.root, pkg.dir, arg) : pkg.dir;
      if (!appDir) { add(pkg.dir, null, { outside: `${shown(pkg.rel)}: ${arg}` }); continue; }
      // A component library builds with Vite too, and has no page. `root` in the
      // configuration says the page is somewhere else.
      if (tool.id !== 'vite' || has(appDir, 'index.html') || configFilesIn(tool, appDir).some((f) => /\broot\s*:/.test(withoutComments(readText(f))))) add(appDir, found);
    }
    const nested = nestedIn(packages, pkg);
    for (const f of look.files) {
      if (!tool.config.test(f.name) || !isUnder(f.dir, pkg.rel) || nested.some((n) => isUnder(f.dir, n))) continue;
      if (tool.id !== 'vite' || has(path.dirname(f.full), 'index.html')) add(path.dirname(f.full), null);
    }
    if (tool.id === 'vite' && has(pkg.dir, 'index.html')) add(pkg.dir, null);
  }
  return out;
}

const configFilesIn = (tool, dir) => (tool.config ? listDir(dir).filter((e) => e.isFile() && tool.config.test(e.name)).map((e) => path.join(dir, e.name)) : []);

/** The files that configure the dev server, Angular's declared proxy included. */
function configFilesOf(front, root) {
  const files = [...new Set([front.pkg.dir, front.appDir])].flatMap((dir) => configFilesIn(front.tool, dir));
  if (front.tool.id === 'angular') {
    const declared = [
      ...readText(path.join(front.pkg.dir, 'angular.json')).matchAll(/"proxyConfig"\s*:\s*"([^"]+)"/g),
      ...String(front.found?.command ?? '').matchAll(/--proxy-config[=\s]+(\S+)/g),
    ].map((m) => insideRoot(root, front.pkg.dir, m[1])).filter(Boolean);
    files.push(...new Set(declared));
  }
  return files;
}

/**
 * The path a Next.js app hangs under (`basePath`), `''` when it has none, null
 * when it is not written down as it is. A rewrite's own `basePath: false` is
 * not the app's.
 */
function basePathIn(raw) {
  const text = withoutComments(raw);
  const values = [...text.matchAll(/\bbasePath['"]?\s{0,20}(?::|=(?![=>]))\s{0,20}([^,}\n;]{0,200})/g)].slice(0, MAX_MATCHES)
    .map((m) => m[1].trim()).filter((v) => v !== 'false');
  if (!values.length) return /\bbasePath\s{0,20}[,}]/.test(text) ? null : '';
  const found = new Set(values.map((v) => /^(['"`])((?:\/[\w.~-]+)*)\1$/.exec(v)?.[2] ?? null));
  return found.size === 1 ? [...found][0] : null;
}

/* ------------------------------------------------- what the page calls */

const ENV = String.raw`(?:(?:process\.env|import\.meta\.env|\benv)\??\.([A-Z]\w*)|process\.env\[\s*['"](\w+)['"]\s*\])`;
const LOCAL = String.raw`(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])`;
const LOCAL_URL = new RegExp(String.raw`^(?:https?|wss?)://${LOCAL}(?::(\d+))?(?:[/?#]|$)`);
const API_NAME = /API|BACK|SERVER|GATEWAY/i;
const ADDRESS_NAME = /UR[LI]|BASE|HOST|ORIGIN|ENDPOINT/i;
/** Where people sign in, or the data is: a server too. */
const SERVICE_NAME = /ISSUER|KEYCLOAK_UR[LI]|OIDC|SUPABASE_URL|FIREBASE|^(DATABASE|MONGO\w*|REDIS)_UR[LI]$/i;
const ENV_FILE = /^\.env(\.|$)|(^|\.)env\b.*\.(example|sample|template|dist)$/i;
const ENV_EXAMPLE = /example|sample|template|dist/i;

/** What the env files of these folders give: `{ NAME: { value, given } }`; `given` when the dev server reads that file, which git carries. */
function envOf(look, dirs) {
  const out = {};
  for (const f of look.files) {
    if (!dirs.includes(f.dir) || !ENV_FILE.test(f.name) || /prod|staging|\btest\b/i.test(f.name)) continue;
    const given = !ENV_EXAMPLE.test(f.name) && !f.isNew;
    for (const m of readText(f.full).matchAll(/^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*["']?([^"'\s#]*)/gm)) {
      if (!out[m[1]] || (given && !out[m[1]].given)) out[m[1]] = { value: m[2], given };
    }
  }
  return out;
}

/** The port a front end listens on when nobody says another. */
const usualPort = (front, configText) => Number(/(?:--port|-p)[=\s]+(\d+)/.exec(front.found?.command ?? '')?.[1]
  ?? configText.map((t) => /\bport\s*:\s*(\d+)/.exec(t)?.[1]).find(Boolean)) || front.tool.port;

/**
 * The signs that a front end calls something the page itself does not bring,
 * one for each address: `{ file, port, name, value, direct }`. `port` when it is
 * written down; `name`, the variable it comes from; `value`, a local address the
 * project suggests for a variable with none; `direct` when the browser calls it,
 * not the dev server.
 */
function callsOf(front, packages, look) {
  const { root } = look;
  const appRel = relOf(root, front.appDir);
  const configs = configFilesOf(front, root);
  const configText = configs.map((f) => withoutComments(readText(f)));
  const values = envOf(look, [front.pkg.rel, appRel]);
  const own = usualPort(front, configText);
  const out = new Map();
  const add = (sign) => {
    const key = sign.name ?? sign.port ?? 'local';
    if (!out.has(key)) out.set(key, { port: null, name: null, value: null, ...sign });
  };
  const read = (file, text, isConfig) => {
    const lineAt = (index) => `${relOf(root, file)}:${text.slice(0, index).split('\n').length}`;
    const each = (source, use) => {
      let seen = 0;
      for (const m of text.matchAll(new RegExp(source, 'g'))) { if (++seen > MAX_MATCHES) return; use(m); }
    };
    // A bare `http://localhost` is only a base to read a path with.
    each(String.raw`(?:https?|wss?)://${LOCAL}(?::(\d+|\$\{)|(?=/\w))`, (m) => {
      const port = m[1] === '${' ? null : Number(m[1] ?? 80);
      // Its own address, unless that line makes a request: Next and Nest share a default port.
      const isCall = isConfig || /fetch|axios|request|WebSocket|EventSource/i.test(text.slice(Math.max(text.lastIndexOf('\n', m.index), m.index - 200), m.index));
      if (port !== own || isCall) add({ file: lineAt(m.index), port, direct: !isConfig });
    });
    each(String.raw`${ENV}(?:\s*(?:\?\?|\|\|)\s*(?:['"\x60]([^'"\x60\n]{1,200})|(\d{2,5})\b))?`, (m) => {
      const name = m[1] ?? m[2];
      const { value = '', given = false } = values[name] ?? {};
      const at = LOCAL_URL.exec(value);
      const isApi = SERVICE_NAME.test(name) || (API_NAME.test(name) && (isConfig || ADDRESS_NAME.test(name)));
      if (!isApi && !(at && Number(at[1] ?? 80) !== own)) return;
      // An address on the internet, written in the code or in a file git carries, needs nothing here.
      if (/^https:/.test(given ? value : m[3] ?? '') && !LOCAL_URL.test(given ? value : m[3])) return;
      if (given || m[3] || m[4]) add({ file: lineAt(m.index), port: Number(LOCAL_URL.exec(given ? value : m[3] ?? '')?.[1] ?? m[4]) || null, direct: !isConfig });
      else add({ file: lineAt(m.index), name, port: at ? Number(at[1] ?? 80) : null, value: at ? value : null, direct: !isConfig });
    });
  };
  configs.forEach((file, i) => {
    read(file, configText[i], true);
    const proxy = /\bproxy\s*:/.exec(configText[i]);
    if (proxy && !out.size && !/https:\/\//.test(configText[i].slice(proxy.index))) add({ file: relOf(root, file), direct: false });
  });
  // The API may be the dev server's own: a Vite plugin, or a route of Next.js.
  const hasApi = configText.some((t) => /\bproxy\s*:|rewrites|\btarget['"]?\s*:/.test(t)) || look.files.some((f) => isUnder(f.dir, front.pkg.rel)
    && (front.tool.id === 'next' ? /(^|\/)(app|pages)\/(.*\/)?api(\/|$)/.test(f.dir) : SOURCE.test(f.name) && look.text(f.full).includes('configureServer')));
  // The code of the packages it uses goes into the page too.
  const dirs = [appRel, ...withMembers(packages, [front.pkg]).slice(1).map((p) => p.rel)];
  for (const f of look.files) {
    const rel = dirs.find((d) => isUnder(f.dir, d));
    if (rel === undefined || !SOURCE.test(f.name) || NOT_SOURCE.test(f.name) || configs.includes(f.full)) continue;
    if (packages.some((p) => p.rel !== rel && isUnder(p.rel, rel) && isUnder(f.dir, p.rel)) || NOT_PAGE.test(f.rel.slice(rel ? rel.length + 1 : 0))) continue;
    const text = withoutComments(look.text(f.full));
    read(f.full, text, false);
    const call = !hasApi && /['"`]\/api\/\w|\bbaseURL\s*:\s*['"`]\/api\b/.test(text);
    if (call) add({ file: f.rel, direct: true });
  }
  return [...out.values()].slice(0, MAX_LISTED);
}

/** Databases and brokers that are a server of their own. */
const SERVICES = [['PostgreSQL', ['pg', 'postgres']], ['MySQL', ['mysql', 'mysql2']], ['MongoDB', ['mongoose', 'mongodb']], ['SQL Server', ['mssql', 'tedious']],
  ['Redis', ['redis', 'ioredis', 'bull', 'bullmq']], ['Kafka', ['kafkajs']], ['RabbitMQ', ['amqplib']], ['Elasticsearch', ['@elastic/elasticsearch']]];
/** What Prisma's schema calls them; `sqlite` is a file and needs no server. */
const PRISMA = { postgresql: 'PostgreSQL', postgres: 'PostgreSQL', cockroachdb: 'CockroachDB', mysql: 'MySQL', mongodb: 'MongoDB', sqlserver: 'SQL Server', sqlite: null };

/** The servers these packages need, `{ kind: 'service', file, tool }`. */
function servicesOf(packages, look) {
  const out = new Map();
  const add = (tool, file) => { if (tool && !out.has(tool)) out.set(tool, { kind: 'service', file, tool }); };
  for (const pkg of packages) {
    const manifest = pkg.rel ? `${pkg.rel}/package.json` : 'package.json';
    for (const [tool, deps] of SERVICES) if (deps.some((d) => d in pkg.deps)) add(tool, manifest);
    if (!('@prisma/client' in pkg.deps || 'prisma' in pkg.deps)) continue;
    const schemas = look.files.filter((f) => f.name.endsWith('.prisma'));
    const near = schemas.filter((f) => isUnder(f.dir, pkg.rel));
    const found = (near.length ? near : schemas)
      .map((f) => ({ file: f.rel, provider: /datasource\s+\w+\s*\{[^}]*?provider\s*=\s*"(\w+)"/.exec(readText(f.full))?.[1] })).find((f) => f.provider);
    if (!found) add('Prisma', manifest);
    else add(Object.hasOwn(PRISMA, found.provider) ? PRISMA[found.provider] : found.provider, found.file);
  }
  return [...out.values()];
}

/* -------------------------------------------------------------- monorepo */

/** The workspace patterns a root declares, for npm, yarn, bun and pnpm. */
function workspacesOf(root, pkg) {
  const declared = pkg?.json.workspaces;
  const list = Array.isArray(declared) ? declared : declared?.packages ?? [];
  const yaml = readText(path.join(root, 'pnpm-workspace.yaml'));
  const members = [];
  let inside = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const key = /^packages:\s*(?:\[(.*)\])?/.exec(line);
    if (key) { inside = true; members.push(...(key[1] ?? '').split(',')); continue; }
    // YAML takes the items of a list with or without indentation.
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && inside) members.push(item[1].replace(/\s+#.*$/, ''));
    else if (!/^\s/.test(line)) inside = false;
  }
  return [...(Array.isArray(list) ? list : []), ...members].filter((p) => typeof p === 'string').map((p) => p.trim().replace(/^(["'])(.*)\1$/, '$2'))
    // A pattern is a repository's text too: a long run of stars costs time to match.
    .filter((p) => p && !p.startsWith('!') && p.length <= 100 && (p.match(/\*/g) ?? []).length <= 4);
}
const matches = (pattern, rel) => new RegExp(`^${pattern.replace(/^\.\//, '').replace(/\/$/, '')
  .replace(/[.+^$()|[\]\\{}]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')}$`).test(rel);

/** These packages and the members of this repository they use, however far. */
function withMembers(packages, from) {
  const out = [...from];
  for (const pkg of out) {
    for (const p of packages) if (typeof p.json.name === 'string' && Object.hasOwn(pkg.deps, p.json.name) && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Members of this repository a package needs compiled first, dependencies before dependents. */
function sharedBuilds(packages, from, seen = new Set()) {
  const out = [];
  for (const name of Object.keys(from.deps)) {
    const member = packages.find((p) => p.json.name === name);
    if (!member || seen.has(name)) continue;
    seen.add(name);
    out.push(...sharedBuilds(packages, member, seen));
    if (member.json.scripts?.build && /dist|build|lib/.test(JSON.stringify([member.json.main, member.json.module, member.json.exports]))) out.push(member);
  }
  return out;
}

/* ------------------------------------------------- what else is there */

/** A Python server with no manifest: only files with a usual name are opened. */
const PYTHON_ENTRY = /^(main|app|server|api|run|wsgi|asgi)\.py$/;
const PYTHON_SERVERS = ['Django', 'FastAPI', 'Flask', 'Streamlit'];
/** Files of other stacks, in order of preference within a folder. One nearer the root speaks for all below it. */
const STACKS = [
  { kind: 'python', files: [/^manage\.py$/, /^pyproject\.toml$/, /^requirements.*\.(txt|in)$/, /^Pipfile$/, /^setup\.(py|cfg)$/, PYTHON_ENTRY] },
  { kind: 'go', label: 'Go', files: [/^go\.(mod|work)$/] },
  { kind: 'java', label: 'Java', files: [/^pom\.xml$/, /^(build|settings)\.gradle(\.kts)?$/] },
  { kind: 'php', label: 'PHP', files: [/^composer\.json$/] },
  { kind: 'ruby', label: 'Ruby', files: [/^Gemfile$/] },
  { kind: 'rust', label: 'Rust', files: [/^Cargo\.toml$/] },
  { kind: 'dotnet', label: '.NET', files: [/\.slnx?$/, /\.(cs|fs)proj$/] },
  { kind: 'compose', files: [/^(docker-)?compose([.-].*)?\.ya?ml$/i] },
  { kind: 'dockerfile', files: [/^(Docker|Container)file([.-].*)?$|\.(docker|container)file$/i] },
];
/** Server libraries, by the name they are known by. */
const NODE_SERVERS = [['NestJS', '@nestjs/core'], ['Express', 'express'], ['Fastify', 'fastify'], ['Koa', 'koa'], ['Hono', 'hono'], ['hapi', '@hapi/hapi'],
  ['Apollo Server', '@apollo/server'], ['AdonisJS', '@adonisjs/core'], ['Strapi', '@strapi/strapi']];
/** What runs a program of the project's own. */
const RUNS_FILE = /^(node|tsx|ts-node|ts-node-dev|nodemon|bun|deno|nest)\s/;

/** One entry per folder and stack: `{ kind, file, dir, label }`; `label` only for what may be a server. */
function othersOf(look, packages) {
  const out = [];
  for (const { kind, files, label } of STACKS) {
    const found = [];
    for (const f of look.files) {
      const order = files.findIndex((re) => re.test(f.name));
      if (order === -1) continue;
      const text = kind === 'python' ? readText(f.full) : '';
      if (files[order] === PYTHON_ENTRY && !/^[ \t]*(?:from|import)[ \t]+(django|fastapi|flask|streamlit)\b/im.test(text)) continue;
      const server = f.name === 'manage.py' ? 'Django' : PYTHON_SERVERS.find((name) => new RegExp(`\\b${name}\\b`, 'i').test(text)) ?? label;
      const over = found.find((x) => x.dir === f.dir || (kind !== 'compose' && kind !== 'dockerfile' && x.dir && isUnder(f.dir, x.dir)) || (!x.dir && label));
      if (!over) found.push({ kind, dir: f.dir, file: f.rel, order, label: server ?? null });
      else {
        over.label ??= server ?? null;
        if (over.dir === f.dir && order < over.order) Object.assign(over, { file: f.rel, order });
      }
    }
    out.push(...found);
  }
  for (const pkg of packages) {
    const [label] = NODE_SERVERS.find(([, dep]) => dep in pkg.deps && !(dep === 'express' && '@angular/ssr' in pkg.deps)) ?? [];
    if (label) out.push({ kind: 'node_server', dir: pkg.rel, file: pkg.rel ? `${pkg.rel}/package.json` : 'package.json', label });
  }
  return out;
}

/* ------------------------------------------------------------- the look */

/**
 * Whether some folder of the repository holds a front end or a NestJS
 * application. `productOnly` leaves out the ones that look like a demo. Never throws.
 */
export function hasWebApp(repoPath, { productOnly = false } = {}) {
  // Where a project keeps its own applications, against a demo deep in a course or a manual.
  const isProductDir = (rel) => (/^(apps|packages|services)\//.test(rel) || !rel.includes('/')) && !/^(demo|sample|playground)/i.test(rel);
  try {
    const look = lookAt(path.resolve(repoPath));
    const packages = packagesOf(look).filter((p) => !productOnly || isProductDir(p.rel));
    return packages.some((p) => '@nestjs/core' in p.deps) || frontsOf(packages, look).length > 0;
  } catch {
    return false;
  }
}

/** What `readProject` answers when it found nothing, or did not finish (`cut`). */
export const nothingRead = (cut = null) => ({
  fronts: [], front: null, apart: false, webs: [], pages: false, servers: [], aside: [], native: null, calls: [], reasons: [], lockfile: null, notes: [], cut,
});

/**
 * What the files of a repository say, without its compose file. Read-only, slow
 * and synchronous. Plain data: it crosses from the worker. Never throws.
 *
 * @param {string} repoPath
 * @param {{ front?: string, lockfile?: string }} [answers]
 * @returns {Promise<Object>} `fronts`, the ones the board can start, and `front`,
 *   the only or the chosen one; `apart`, several of them with nothing at the root;
 *   `webs`, the ones it cannot; `pages`, whether a server seems to have pages;
 *   `servers` and `aside`, the rest. For `front`: `native`, its recipe alone;
 *   `calls` (`callsOf`); `reasons` why `native` is not whole; `lockfile`, a question.
 */
export async function readProject(repoPath, answers = {}) {
  try {
    return await read(path.resolve(repoPath), answers);
  } catch (e) {
    // Whatever a repository holds, looking at it breaks nothing.
    console.error(`[webstart] ${repoPath}: ${e.message}`);
    return nothingRead('error');
  }
}

async function read(root, answers) {
  const look = lookAt(root);
  const packages = packagesOf(look);
  const dirOf = (f) => oneLine(shown(relOf(root, f.appDir)));
  const main = (list, rel) => { const own = list.filter((x) => !ASIDE_DIR.test(`${rel(x)}/`)); return own.length ? own : list; };
  const all = frontsOf(packages, look);
  const fronts = main(all, (f) => relOf(root, f.appDir));
  const front = fronts.length > 1 ? fronts.find((f) => dirOf(f) === answers.front) : fronts[0];
  const others = othersOf(look, packages);
  const isAside = (o) => ASIDE_DIR.test(o.file);
  const isApp = (o) => o.label && !isAside(o);
  const facts = {
    ...nothingRead(),
    fronts: fronts.map((f) => ({ dir: dirOf(f), label: f.label })),
    front: front ? dirOf(front) : null,
    apart: fronts.length > 2 && !look.files.some((f) => !f.dir && (f.name === 'package.json' || STACKS.some((s) => s.files.some((re) => re.test(f.name))))),
    webs: main(packages.filter((p) => !all.some((f) => f.pkg === p)), (p) => p.rel).flatMap((p) => {
      const web = OTHER_FRONTS.find(([, dep]) => dep in p.deps);
      return web && Object.keys(p.json.scripts ?? {}).length ? [{ dir: oneLine(shown(p.rel)), label: web[0] }] : [];
    }),
    pages: look.pages && others.some(isApp),
    servers: others.filter(isApp).map((o) => ({ kind: o.kind, file: oneLine(o.file), dir: oneLine(shown(o.dir)), label: o.label })),
    aside: others.filter((o) => !isApp(o)).map((o) => ({ kind: o.kind, file: oneLine(o.file) })),
  };
  if (front) Object.assign(facts, await readFront(front, packages, look, others.filter(isApp), answers.lockfile));
  return { ...facts, cut: look.cut };
}

/** The recipe of one front end by itself, and what it would miss. */
async function readFront(front, packages, look, servers, chosenLock) {
  const { root } = look;
  const { pkg, tool, found } = front;
  const reasons = [];
  const notes = [];
  const unsafe = (place) => reasons.push(say('unsafe_name', { place }));
  const patterns = workspacesOf(root, packages.find((p) => p.rel === ''));
  const isMember = (p) => p.rel !== '' && patterns.some((pattern) => matches(pattern, p.rel));

  // Where to install: a workspace member is covered by the root's.
  const rel = isMember(pkg) ? '' : pkg.rel;
  const installDir = path.join(root, rel);
  const locks = Object.keys(LOCKFILES).filter((f) => existsSync(path.join(installDir, f)));
  const declared = typeof readJson(path.join(installDir, 'package.json'))?.packageManager === 'string';
  const isOpen = !declared && new Set(locks.map((f) => LOCKFILES[f])).size > 1 && !locks.includes(chosenLock);
  const lockfile = isOpen ? { id: 'lockfile', dir: oneLine(shown(rel)), options: locks.map((f) => ({ value: f, label: `${LOCKFILES[f]} (${f})` })) } : null;
  // The lockfiles that were not chosen are not there.
  const hidden = new Set(!declared && locks.includes(chosenLock) ? locks.filter((f) => f !== chosenLock).map((f) => path.join(installDir, f)) : []);
  const disk = { path, fs: { exists: async (p) => !hidden.has(p) && existsSync(p), readFile: (p) => readFile(p, 'utf8') } };
  const managerOf = (p) => detectPackageManager(disk, p.dir, isMember(p) ? root : p.dir);
  const installer = await detectPackageManager(disk, installDir);
  if (!installer.lockfile) notes.push(say('no_lockfile', { dir: shown(rel) }));
  if (look.files.some((f) => f.isNew && f.dir === pkg.rel && f.name === 'package.json')) notes.push(say('not_committed', { dir: shown(pkg.rel) }));

  const builds = [];
  if (!safeFolder(pkg.rel)) unsafe(pkg.rel);
  for (const member of sharedBuilds(packages, pkg)) {
    if (!safeFolder(member.rel)) { unsafe(member.rel); continue; }
    const pm = await managerOf(member);
    builds.push(inFolder(pm, member.rel, `${pm.name} run build`));
  }
  if (front.outside) unsafe(front.outside);
  else if (!found) reasons.push(say('no_script', { dir: shown(pkg.rel) }));
  const env = { ...tool.env };
  // Nobody is in front of this machine to see a tab open.
  const opens = /(^|\s)(--open|-o)\b/.test(found?.command ?? '') || configFilesOf(front, root).some((f) => /\bopen\s*:\s*(true|['"])/.test(readText(f)));
  if (opens && tool.id !== 'angular') env.BROWSER = 'none';
  const command = found && commandText(await managerOf(pkg), found, `${tool.args}${opens && tool.id === 'angular' ? ' --open=false' : ''}`);
  if (found && !command) unsafe(`${shown(pkg.rel)}/package.json: ${found.script ?? found.command}`);
  const configs = tool.id === 'next' ? configFilesOf(front, root) : [];
  const bases = configs.map((f) => basePathIn(readText(f)));
  if (bases.includes(null)) notes.push(say('base_path', { file: relOf(root, configs[bases.indexOf(null)]) }));

  const calls = callsOf(front, packages, look);
  // Its script starts a server next to it, or it opens a database itself.
  const beside = found && !found.script && commandsOf(pkg).find((c) => c.from === found.from && RUNS_FILE.test(c.command));
  if (beside && !calls.length) calls.push({ file: pkg.rel ? `${pkg.rel}/package.json` : 'package.json', port: null, name: null, value: null, direct: false });
  // A package shared with a server lists that server's database too.
  const services = servers.some((s) => s.dir === pkg.rel) && tool.id !== 'next' ? [] : servicesOf([pkg], look);
  for (const s of services) calls.push({ file: s.file, port: null, name: null, value: null, direct: false, service: s.tool });

  return {
    calls: calls.map((c) => ({ ...c, file: oneLine(c.file) })), reasons, notes, lockfile,
    ownPort: usualPort(front, configFilesOf(front, root).map((f) => withoutComments(readText(f)))),
    native: reasons.length ? null : {
      // The plain form: the recipe is one text for every machine.
      installCommand: inFolder(installer, rel, installCommand(installer, 'win32')),
      ...(rel ? { installFolders: [rel] } : {}),
      ...(builds.length ? { buildCommand: [...new Set(builds)].join(' && ') } : {}),
      // A server that never answers is a failed start, not one to look at.
      requireHealthy: true,
      services: {
        web: {
          label: front.label, command, ...(pkg.rel ? { cwd: pkg.rel } : {}), healthPath: bases.find(Boolean) ?? '/',
          ...(Object.keys(env).length ? { env } : {}),
        },
      },
    },
  };
}

/* -------------------------------------------------------------- proposal */

const NO_COMPOSE = { docker: 'ok', files: [], file: null, ask: false, problem: null, services: [], pages: [], brings: null };

/**
 * The proposal: `facts` (`readProject`) joined with `compose` (`readCompose`).
 *
 * `ready`: a whole recipe and nothing to ask. `needs_input`: `questions` are
 * open. `needs_ai`: there is a web application and the board cannot write its
 * commands; `reasons` says why. `collection`: independent applications, one to
 * be chosen. `none`: nothing web to start. A choice comes before any recipe, so
 * `stack` is null until only values are missing.
 *
 * @param {Object} facts
 * @param {Object|null} compose
 * @param {{ front?: string, filled?: string[], composeRecipe?: Function }} [options]
 *   `filled`, the names of the values this machine already keeps.
 */
export function decideStart(facts, compose, { front: wanted, filled = [], composeRecipe } = {}) {
  // Deep in a project with no front end of its own, a compose is a test bench.
  const isBench = !facts.fronts.length && !facts.webs.length && (compose?.file ?? '').split('/').length > 2;
  const docker = compose && !isBench ? compose : NO_COMPOSE;
  // A proxy of somebody else's images is not a page of this project.
  const wholeApp = docker.brings === 'page' && (facts.fronts.length > 0 || docker.services.some((s) => s.role === 'front' || s.role === 'back'));
  const out = {
    level: 'none', how: null, stack: null, file: null,
    apps: facts.fronts.filter((f) => f.dir === facts.front).map((f) => ({ role: 'front', ...f })),
    fronts: facts.fronts, front: facts.front, questions: [], fixedPorts: [], reasons: [], notes: [], aside: [], cut: facts.cut,
  };
  const asked = (id, options) => out.questions.push({ id, options });
  const optionsOf = (list) => list.map((f) => ({ value: f.dir, label: `${f.label} (${f.dir})` }));
  /** Everything else found, less what the answer already uses or names. */
  const finish = (level, usesServers) => {
    const servers = facts.servers.map(({ kind, file }) => ({ kind, file }));
    out.aside = [...(usesServers ? [] : servers), ...facts.aside].filter((a) => a.file !== out.file).slice(0, MAX_LISTED);
    return { ...out, level };
  };
  const native = () => {
    Object.assign(out, { how: 'native', notes: facts.notes });
    if (facts.lockfile) out.questions.push(facts.lockfile); else out.stack = facts.native;
    return finish(facts.lockfile ? 'needs_input' : 'ready', false);
  };

  if (facts.apart && !facts.front && !wholeApp) {
    asked('front', optionsOf(facts.fronts));
    return finish('collection', false);
  }
  const composeHasIt = wholeApp && docker.services.some((s) => s.role === 'back') && docker.pages.some((p) => p.dir === facts.front);
  if (facts.native && !facts.calls.length && !composeHasIt && !facts.cut) return native();

  if (docker.ask) {
    asked('compose', docker.files);
    return finish('needs_input', true);
  }
  let recipe = null;
  if (wholeApp) {
    const page = docker.pages.length === 1 ? docker.pages[0] : docker.pages.find((p) => p.dir === wanted);
    Object.assign(out, { fronts: docker.pages.map(({ dir, label }) => ({ dir, label })), front: page?.dir ?? null });
    if (docker.pages.length > 1 && !page) {
      asked('front', optionsOf(docker.pages));
      return finish('needs_input', true);
    }
    recipe = composeRecipe(docker, { front: out.front, native: null, filled });
  } else if (facts.fronts.length > 1 && !facts.front) {
    asked('front', optionsOf(facts.fronts));
    return finish('needs_input', true);
  } else if (docker.brings === 'back' && (facts.native || !(facts.fronts.length || facts.webs.length))) {
    recipe = composeRecipe(docker, { front: facts.front, native: facts.native && withBack(facts), filled });
    // What the page calls and this compose does not publish is still missing.
    if (recipe.stack && facts.native) {
      const { web, ...rest } = recipe.stack.services;
      const taken = Object.values(rest).flatMap((x) => [x.fixedPort, ...(x.usesPorts ?? [])]);
      const left = facts.calls.filter((c) => c.service || (c.name && !c.value) || (c.port && !taken.includes(c.port))).map(whyOf);
      if (web.fixedPort && taken.includes(web.fixedPort)) left.push(say('port_clash', { port: web.fixedPort }));
      recipe.reasons.push(...left);
      if (facts.lockfile) out.questions.push(facts.lockfile);
      out.notes.push(...facts.notes);
    }
  }

  const isWeb = facts.fronts.length || facts.webs.length || facts.pages || wholeApp || facts.cut;
  if (recipe?.stack && !recipe.reasons.length) {
    Object.assign(out, { how: recipe.how, file: docker.file, fixedPorts: recipe.fixedPorts });
    // A server that writes its own pages is not only an API.
    out.notes.push(...recipe.notes.filter((n) => !(n.code === 'compose_api_only' && facts.pages)));
    out.apps = [
      ...(recipe.how === 'mixed' ? out.apps : []),
      ...docker.services.map((s) => ({ role: s.role === 'proxy' ? 'other' : s.role, label: s.label, dir: s.dir ?? '' })),
    ];
    const isOpen = out.questions.length > 0;
    const { values } = recipe;
    if (values.length) out.questions.push({ id: 'values', names: values });
    if (!isOpen) out.stack = recipe.stack;
    return finish(isOpen || values.some((v) => !v.filled) ? 'needs_input' : 'ready', true);
  }
  if (!isWeb) return finish('none', false);

  // In a collection, only what is beside the chosen application is its own.
  const beside = facts.apart && facts.front ? path.posix.dirname(facts.front) : '.';
  const servers = facts.servers.filter((s) => beside === '.' || isUnder(s.dir, beside));
  out.questions = [];
  out.notes = docker.files.length && docker.docker !== 'ok' ? [say(`docker_${docker.docker}`)] : [];
  out.apps.push(...servers.map((s) => ({ role: 'back', label: s.label, dir: s.dir })));
  const all = [
    ...facts.reasons,
    ...(docker.problem ? [docker.problem] : []), ...(recipe?.reasons ?? []),
    ...(facts.fronts.length ? [] : facts.webs.map((w) => say('unknown_app', w))),
    ...(facts.calls.length || !facts.fronts.length ? servers.map((s) => say('backend', { label: s.label, dir: s.dir }, s.file)) : []),
    ...facts.calls.map(whyOf),
  ];
  out.reasons = [...new Map(all.map((r) => [JSON.stringify(r), r])).values()].slice(0, MAX_LISTED);
  return finish('needs_ai', true);
}

const whyOf = (c) => (c.service ? say('database', { label: c.service }, c.file) : c.name ? say('api_variable', { name: c.name }, c.file) : say('fixed_address', {}, c.file));

/** The front end's recipe when its backend keeps the port its compose file gives. */
function withBack({ native, calls, ownPort }) {
  const { web } = native.services;
  const env = { ...web.env, ...Object.fromEntries(calls.filter((c) => c.name && c.value).map((c) => [c.name, c.value])) };
  return {
    ...native,
    services: {
      // The backend may only take calls from the port the front end usually has.
      web: { ...web, ...(Object.keys(env).length ? { env } : {}), ...(calls.some((c) => c.direct) ? { fixedPort: ownPort } : {}) },
    },
  };
}
