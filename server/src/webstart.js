/**
 * How to start a JavaScript web project, read from its own files: a front end
 * (Vite, Next.js, Angular CLI or Vue CLI) and a NestJS backend, in one package,
 * in separate folders or in a monorepo.
 *
 * What comes out is an ordinary stack recipe (`stack.js`, docs/project-stack.md),
 * notes saying what the person has to know, and what was found and NOT understood
 * (`unknown`: a Python backend, a compose file, a mock server...), each with its
 * file and never with a guessed command. Nothing is executed, installed or
 * written here. A proposal is `complete` only when nothing is left unexplained:
 * a recipe that starts half the application is worse than none.
 *
 * It reads a lot and synchronously: the board runs it in a worker (`startscan.js`).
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
  '__mocks__', 'testdata', 'cypress', 'playwright']);
const APPS_DIR = /^(apps|packages|services)$/;
/** Names listed in one look; then, what is read: per file and in all. Past any of them the look is `cut`. */
const MAX_FILES = 60_000;
const MAX_DIRS = 12_000;
const MAX_BYTES = 500_000;
const MAX_TOTAL_BYTES = 40_000_000;
const MAX_UNKNOWN = 60;
const GIT_TIMEOUT_MS = 5000;
/** Matches of one pattern read in one file. */
const MAX_MATCHES = 50;
const MAX_SCRIPT = 2000;
const HOST = '127.0.0.1';
const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb'];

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

/** English text of each note, for whoever has no translation (`code` is what the web words). */
const MESSAGES = {
  unsafe_name: '{place}: a name or path with characters the board does not put in a command, or outside the project: write the command by hand',
  unreadable: 'the files of this project could not be understood: write the recipe by hand',
  phone: 'the browser calls the backend at 127.0.0.1 ({name}): that works on this computer, not on a phone; going through the dev server proxy works on both',
  base_path: 'the pages hang under a basePath the board could not read ({file}): if it is not empty, write it as the health path',
  no_front: 'no front end with a known dev server was found next to the NestJS backend in {dir}',
  several_fronts: 'there are several front ends ({list}): choose which one the board starts',
  several_backs: 'there are several NestJS applications ({list}): choose which one the board starts',
  front_script: '{dir}/package.json uses {tool} but none of its scripts starts its dev server',
  back_script: '{dir}/package.json uses NestJS but none of its scripts starts it',
  back_build: '"{script}" in {dir} runs compiled code and there is no "build" script to compile it',
  port_in_script: 'the script "{script}" sets {name} itself, so the board cannot give it a port',
  back_port_fixed: '{file} always listens on {port}: it has to read the port from the environment, e.g. process.env.PORT ?? {port}',
  back_port_unknown: '{file}: could not tell where the port the backend listens on comes from',
  api_url_fixed: 'the front end has the backend address written in its code ({places}): it has to come from an environment variable or go through the dev server proxy',
  proxy_fixed: 'the dev server proxy always points at the same address ({places}): it has to read it from an environment variable',
  proxy_json: 'the Angular proxy is a JSON file with a fixed address ({places}): make it a .js file that reads the port from an environment variable',
  link_unknown: 'could not find how the front end reaches the backend: both start, but check that they talk to each other',
  path_assumed: '{name} gets only the backend address, with no path: add one (such as /api) if the project expects it',
  cors_fixed: 'the backend only accepts calls from a fixed address ({places}): it has to read it from an environment variable',
  cors_missing: 'the browser calls the backend on another port and {file} does not enable CORS: those calls may be refused',
  cors_env: '{name} only allows http://127.0.0.1 with the port of the task: open the app at that address, not at localhost',
  several_lockfiles: '{dir} has more than one lockfile: {tool} is used',
  no_lockfile: '{dir} has no lockfile: each install may bring different versions',
};

const note = (level, code, params = {}) => ({
  level, code, ...params,
  message: MESSAGES[code].replace(/\{(\w+)\}/g, (whole, k) => (params[k] === undefined ? whole : String(params[k]))),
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
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isUnder = (rel, parent) => parent === '' || rel === parent || rel.startsWith(`${parent}/`);

/**
 * The one walk of the repository, nearest folders first: every file that may
 * matter (`files`), and a reader with a budget. `cut` tells when a limit was hit.
 */
function lookAt(root) {
  const look = { root, files: [], cut: null };
  const queue = [''];
  for (let at = 0; at < queue.length; at++) {
    if (at >= MAX_DIRS || look.files.length >= MAX_FILES) { look.cut = 'files'; break; }
    const dir = queue[at];
    const entries = listDir(path.join(root, dir));
    // A Python environment, whatever its name.
    if (dir && entries.some((e) => e.name === 'pyvenv.cfg')) continue;
    const isApps = APPS_DIR.test(path.posix.basename(dir));
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isFile()) look.files.push({ rel, dir, name: e.name, full: path.join(root, rel) });
      else if (e.isDirectory() && !e.name.startsWith('.') && !OUTPUT_DIRS.has(e.name) && (isApps || !SKIP_DIRS.has(e.name))) queue.push(rel);
    }
  }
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
/** Tests, declarations, bundles, and what configures a test or lint tool. */
const NOT_SOURCE = /\.(spec|test|stories|d|min)\.\w+$|^(playwright|vitest|cypress|jest|karma|wdio|eslint|lighthouse\w*)\b.*\.(config|conf|setup)\.\w+$/;
/** Source files under the folder `rel`, without the folders in `skip`. */
const sourcesOf = (look, rel, skip = []) => look.files.filter((f) => isUnder(f.dir, rel) && SOURCE.test(f.name) && !NOT_SOURCE.test(f.name)
  && !skip.some((s) => isUnder(f.dir, s))).map((f) => f.full);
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
  return [...scripts.filter((s) => s.last).map((s) => ({ script: s.name, ...s.last })),
    ...scripts.flatMap((s) => s.parts.map((part) => ({ script: null, ...part })))];
}

/**
 * How a package runs the first of `wanted` (in order of preference): by script,
 * whatever its name, or the bare command when it only appears inside a script
 * that runs several at once.
 */
function findCommand(pkg, wanted) {
  const commands = commandsOf(pkg);
  for (const re of wanted) {
    const found = commands.find((c) => re.test(c.command));
    if (found) return found;
  }
  return null;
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

/* ------------------------------------------- environment in source text */

const ENV = String.raw`(?:(?:process\.env|import\.meta\.env|\benv)\??\.([A-Z]\w*)|process\.env\[\s*['"](\w+)['"]\s*\])`;
const CONFIG_GET = String.raw`\.(?:get|getOrThrow)(?:<[^>()]*>)?\(\s*['"]([A-Z][A-Z0-9_]*)['"]`;
const LOCAL = String.raw`(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])`;

/** The variable an expression reads, following a name to its `const`: `{ name, text }`, or null. */
function envIn(expr, text, depth = 2) {
  const m = new RegExp(`${ENV}|${CONFIG_GET}`).exec(expr);
  if (m) return { name: m[1] ?? m[2] ?? m[3], text: expr };
  if (depth === 0) return null;
  for (const id of identifiersIn(expr)) {
    const declared = declarationOf(id, text);
    const found = declared && envIn(declared, text, depth - 1);
    if (found) return found;
  }
  return null;
}
/** The first names of an expression: enough for any port, whatever its length. */
const identifiersIn = (expr) => [...new Set([...expr.slice(0, 300).matchAll(/(?<![\w$.])[a-zA-Z_$][\w$]*/g)].map((m) => m[0]))].slice(0, 6);
const declarationOf = (id, text) => new RegExp(String.raw`\b(?:const|let|var)\s{1,20}${escapeRe(id)}(?![\w$])[^=;\n]{0,200}=(?!=)\s{0,200}([^;\n]{1,300})`).exec(text)?.[1] ?? null;

/** The port an expression is written with when nothing else sets it. */
const numberIn = (expr) => Number(/(?<![\w.])(\d{3,5})(?![\w.])/.exec(expr)?.[1]) || null;

/**
 * The local addresses a text knows: read from the environment
 * (`{ name, shape: 'port'|'url', port, path, line }`) or written down
 * (`{ line, port, calls }`; `calls`: that line makes a request).
 */
function addressesIn(raw) {
  const env = [];
  const fixed = [];
  if (!/localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|env/.test(raw)) return { env, fixed };
  const text = withoutComments(raw);
  const taken = [];
  const lineAt = (index) => text.slice(0, index).split('\n').length;
  const write = (index, port) => {
    const from = text.lastIndexOf('\n', index) + 1;
    fixed.push({ line: lineAt(index), port, calls: /fetch|axios|request|\bhttp\.|WebSocket|EventSource/i.test(text.slice(Math.max(from, index - 200), index)) });
  };
  const each = (source, use) => {
    let seen = 0;
    for (const m of text.matchAll(new RegExp(source, 'g'))) {
      if (++seen > MAX_MATCHES) return;
      if (use(m) !== false) taken.push([m.index, m.index + m[0].length]);
    }
  };
  each(String.raw`(?:https?|wss?)://${LOCAL}:\$\{([^}\n]{1,200})\}`, (m) => {
    const found = envIn(m[1], text);
    if (found) env.push({ name: found.name, shape: 'port', port: numberIn(found.text), path: '', line: lineAt(m.index) });
    else {
      const port = identifiersIn(m[1]).map((id) => numberIn(declarationOf(id, text) ?? '')).find(Boolean);
      if (port) write(m.index, port);
    }
  });
  each(String.raw`${ENV}\s*(?:\?\?|\|\|)\s*['"\x60]https?://${LOCAL}(?::(\d+))?([^'"\x60\n]{0,200})`, (m) => {
    env.push({ name: m[1] ?? m[2], shape: 'url', port: Number(m[3]) || null, path: m[4], known: true, line: lineAt(m.index) });
  });
  // `target: process.env.X`, `destination: \`${process.env.X}/…\``, `'/api': env.X`.
  each(String.raw`(?:\b(?:target|destination)|['"]/[^'"\s]*['"])\s*:\s*[\x60'"]?(?:\$\{)?\s*${ENV}`, (m) => {
    const name = m[1] ?? m[2];
    if (!env.some((e) => e.name === name)) env.push({ name, shape: 'url', port: null, path: '', proxied: true, line: lineAt(m.index) });
  });
  for (const m of text.matchAll(new RegExp(String.raw`(?:https?|wss?)://${LOCAL}:(\d+)`, 'g'))) {
    if (taken.some(([a, b]) => m.index >= a && m.index < b)) continue;
    if (fixed.length >= MAX_MATCHES) break;
    write(m.index, Number(m[1]));
  }
  return { env, fixed };
}

const API_NAME = /API|BACK|SERVER|GATEWAY/i;
const ADDRESS_NAME = /UR[LI]|BASE|HOST|ORIGIN|ENDPOINT/i;
/** Names a front end uses for its own address. */
const OWN_NAME = /SITE|APP_|WEB|FRONT|AUTH/i;

const ENV_FILE = /^\.env(\.|$)/;
const ENV_EXAMPLE = /(^|\.)env\b.*\.(example|sample|template|dist)\b|^(example|sample|template)\.env$/i;
/** Settings of a deployment or of the tests, not of the dev server. */
const ENV_ELSEWHERE = /prod|staging|\btest\b|\bci\b/i;

/** `[name, value]` of each line of an env file; the lines inside a quoted value are not variables. */
function envLines(text) {
  const out = [];
  let quote = null;
  for (const line of text.split(/\r?\n/)) {
    if (quote) { if (line.includes(quote)) quote = null; continue; }
    const m = /^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=(?!=)[ \t]*(.*)$/.exec(line);
    if (!m) continue;
    const opened = /^["'`]/.exec(m[2])?.[0];
    if (opened && !m[2].slice(1).includes(opened)) quote = opened;
    out.push([m[1], m[2].replace(/^["'`]/, '').replace(/["'`#].*$/, '').trim()]);
  }
  return out;
}

/** The variables of the env files of a folder; the first file that names one wins. */
function envFilesOf(dir) {
  const out = {};
  for (const e of listDir(dir)) {
    if (!e.isFile() || !ENV_FILE.test(e.name) || /prod/i.test(e.name)) continue;
    for (const [name, value] of envLines(readText(path.join(dir, e.name)))) out[name] ??= value;
  }
  return out;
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

/**
 * How the front end learns the backend's address: `links`, the variables that
 * carry it (`browser` names the ones the page itself reads); `fixed`, addresses
 * written in the code (`{ file, line, port, config }`); `others`, addresses of
 * something that is not the backend; `needs`, `{ file, name }` of the addresses
 * that must come from a variable with no value.
 */
function linksOf(front, backend, look, dirs) {
  const { root } = look;
  const own = numberIn(/(?:--port|-p)[=\s]+\d+/.exec(front.found?.command ?? '')?.[0] ?? '') ?? front.tool.port;
  const values = { ...envFilesOf(front.pkg.dir), ...envFilesOf(front.appDir) };
  const isBackend = (a) => API_NAME.test(a.name)
    || (!OWN_NAME.test(a.name) && a.port !== null && a.port === backend?.port);
  // Two dev servers may share a default (Next and Nest: 3000), so the backend's wins.
  const isOther = (f) => f.port === backend?.port || f.port !== own || f.calls;
  const links = new Map();
  const fixedAt = [];
  const others = [];
  const needs = [];
  const browser = new Set();
  /** Paths the dev server already sends on to the backend. */
  const proxied = new Set();
  const add = (a) => {
    const value = new RegExp(`^https?://${LOCAL}(?::\\d+)?(/[\\w./~-]*)?$`).exec(values[a.name] ?? '');
    const link = value && a.shape === 'url' ? { ...a, path: value[1] ?? '', known: true } : a;
    if (!links.has(a.name) || (link.known && !links.get(a.name).known)) links.set(a.name, link);
  };
  const sort = (file, { env, fixed }, config, isLink) => {
    env.filter(isLink).forEach(add);
    const rel = relOf(root, file);
    // Without a backend here, whatever address it reads is somebody else's.
    others.push(...env.filter((a) => (backend ? !isLink(a) && a.port : a.name !== 'PORT') && isOther(a)).map((a) => ({ file: rel, line: a.line, port: a.port })));
    fixedAt.push(...fixed.filter(isOther).map((f) => ({ file: rel, line: f.line, port: f.port, config })));
  };

  const configs = configFilesOf(front, root);
  for (const file of configs) {
    const config = withoutComments(readText(file));
    const { env, fixed } = addressesIn(config);
    // Only where the path goes through as it is, and to a port the board can set.
    if (front.tool.id !== 'next' && !/rewrite/i.test(config) && env.length) {
      for (const m of [...config.matchAll(/['"](\/[\w/-]{1,60})['"]\s{0,20}:/g)].slice(0, MAX_MATCHES)) proxied.add(m[1]);
    }
    // In a proxy every address is the backend's, whatever its name.
    sort(file, { env, fixed }, true, (a) => a.proxied || a.shape === 'port' || isBackend(a));
  }
  const skip = backend ? [relOf(root, path.dirname(backend.entry))].filter((d) => !isUnder(relOf(root, front.appDir), d)) : [];
  for (const file of dirs.flatMap((d) => sourcesOf(look, d.rel, [...skip, ...d.skip]))) {
    // A tool next to the page is not the page.
    if (configs.includes(file) || /\.prod(uction)?\.\w+$/.test(file) || TOOL_DIR.test(relOf(front.appDir, file))) continue;
    const text = look.text(file);
    const { env, fixed } = addressesIn(text);
    const named = !text.includes('env') ? [] : [...withoutComments(text).matchAll(new RegExp(String.raw`${ENV}(\s*(?:\?\?|\|\|)\s*['"\x60]\w)?`, 'g'))]
      .map((m) => ({ name: m[1] ?? m[2], shape: 'url', port: null, path: '', fallback: !!m[3] }))
      .filter(({ name }) => (API_NAME.test(name) && ADDRESS_NAME.test(name))
        || (values[name] && new RegExp(`^https?://${LOCAL}:${backend?.port}(/|$)`).test(values[name]) && !OWN_NAME.test(name)));
    if (!backend) needs.push(...named.filter((a) => !a.fallback).map((a) => ({ file: relOf(root, file), name: a.name })));
    for (const a of [...env.filter(isBackend), ...named]) {
      add(a);
      // What Next reads on its server never leaves it.
      if (front.tool.id !== 'next' || a.name.startsWith('NEXT_PUBLIC_')) browser.add(a.name);
    }
    sort(file, { env, fixed }, false, isBackend);
  }
  // The page's own address works from any device; the backend's only on this one.
  const through = (l) => browser.has(l.name) && l.known && l.shape === 'url' && [...proxied].some((p) => isUnder(l.path, p));
  return { links: [...links.values()].map((l) => (through(l) ? { ...l, viaProxy: true } : l)), fixed: fixedAt, others, needs, browser };
}

/* --------------------------------------------------------------- backend */

const NEST_START = [/^nest\s+start\b(?!.*--(watch|debug))/, /^nest\s+start\b(?!.*--debug)/];

/** The first argument of the `listen(...)` call, or null. */
function listenArgument(text) {
  const at = /\.listen\(/.exec(text);
  if (!at) return null;
  let depth = 1;
  const from = at.index + at[0].length;
  for (let i = from; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++;
    if (')]}'.includes(text[i])) depth--;
    if (depth === 0 || (depth === 1 && text[i] === ',')) return text.slice(from, i).trim();
  }
  return null;
}

/** The NestJS applications: each file that creates one, with the package it belongs to. */
function backendsOf(packages, look) {
  const out = [];
  for (const pkg of packages) {
    if (!('@nestjs/core' in pkg.deps)) continue;
    for (const entry of sourcesOf(look, pkg.rel, nestedIn(packages, pkg))) {
      const raw = look.text(entry);
      if (!raw.includes('NestFactory')) continue;
      const text = withoutComments(raw);
      if (!/NestFactory\.create\b/.test(text)) continue;
      const arg = listenArgument(text);
      const env = arg === null ? null : envIn(arg, text);
      const literal = arg === null || env ? null : numberIn(arg) ?? identifiersIn(arg).map((id) => numberIn(declarationOf(id, text) ?? '')).find(Boolean) ?? null;
      out.push({ pkg, entry, text, portEnv: env?.name ?? null, port: env ? numberIn(env.text) : literal });
    }
  }
  return out;
}

/** What starts a backend: `{ found, compiled }`; `compiled` needs a build first. */
function backendCommand(backend) {
  const base = escapeRe(path.basename(backend.entry).replace(/\.\w+$/, ''));
  const started = findCommand(backend.pkg, NEST_START);
  if (started) return { found: started, compiled: false };
  const compiled = findCommand(backend.pkg, [new RegExp(String.raw`^node\s+(?!.*--(watch|inspect)).*\b${base}(\.[cm]?js)?$`)]);
  if (compiled) return { found: compiled, compiled: true };
  return { found: findCommand(backend.pkg, [new RegExp(String.raw`^(ts-node|ts-node-dev|tsx|nodemon|node\s+--watch)\b.*\b${base}(\.[cm]?[jt]s)?\b`)]), compiled: false };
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

/** Which of these files git carries; none when it cannot say. */
function trackedBy(root, files) {
  if (!files.length) return new Set();
  try {
    return new Set(execFileSync('git', ['-c', 'core.fsmonitor=false', '--literal-pathspecs', '-C', root, 'ls-files', '-z', '--', ...files],
      { encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0'));
  } catch {
    return new Set();
  }
}

/* ------------------------------------------------- what it cannot start */

/**
 * Manifests of other stacks: `files` in order of preference within a folder, and
 * the tools their text names. `whole`: one at the root speaks for all below it.
 */
const STACKS = [
  { kind: 'python', files: [/^manage\.py$/, /^pyproject\.toml$/, /^requirements.*\.(txt|in)$/, /^Pipfile$/, /^setup\.(py|cfg)$/, /^environment\.ya?ml$/],
    tools: [['Django', /\bdjango\b/i], ['FastAPI', /\bfastapi\b/i], ['Flask', /\bflask\b/i], ['Streamlit', /\bstreamlit\b/i]] },
  { kind: 'go', files: [/^go\.(mod|work)$/], tools: [['Gin', /gin-gonic\/gin/], ['Echo', /labstack\/echo/], ['Fiber', /gofiber\/fiber/]] },
  { kind: 'java', whole: true, files: [/^pom\.xml$/, /^build\.gradle(\.kts)?$/, /^settings\.gradle(\.kts)?$/], not: /com\.android\./,
    tools: [['Spring Boot', /spring-boot|springframework\.boot/], ['Quarkus', /quarkus/], ['Micronaut', /micronaut/]] },
  { kind: 'php', whole: true, files: [/^composer\.json$/], tools: [['Laravel', /laravel\/framework/], ['Symfony', /symfony\/(framework-bundle|runtime)/]] },
  { kind: 'ruby', whole: true, files: [/^Gemfile$/], not: /\b(fastlane|cocoapods)\b/, tools: [['Rails', /['"]rails['"]/], ['Sinatra', /['"]sinatra['"]/], ['Jekyll', /jekyll/]] },
  { kind: 'rust', whole: true, files: [/^Cargo\.toml$/], tools: [['Tauri', /\btauri\b/], ['Axum', /^\s*axum\b/m], ['Actix', /actix-web/], ['Rocket', /^\s*rocket\b/m]] },
  { kind: 'dotnet', whole: true, files: [/\.slnx?$/, /\.(cs|fs)proj$/], tools: [['ASP.NET', /Microsoft\.NET\.Sdk\.Web/]] },
  { kind: 'compose', files: [/^(docker-)?compose\.ya?ml$/i, /^(docker-)?compose[.-].*ya?ml$/i], tools: [] },
  { kind: 'dockerfile', files: [/^(Docker|Container)file$/i, /^(Docker|Container)file[.-]|\.(docker|container)file$/i], tools: [] },
];
/** A Python server with no manifest: only files with a usual name are opened. */
const PYTHON_ENTRY = /^(main|app|server|api|run|wsgi|asgi)\.py$/;
const PYTHON_SERVER = /^\s*(?:from|import)\s+(django|fastapi|flask|streamlit)\b/im;

/** One entry per folder and stack: `{ kind, file, tool? }`. */
function stacksOf(look) {
  const out = [];
  for (const { kind, files, tools, not, whole } of STACKS) {
    /** By folder: the file that names it, and the texts that may say the tool. */
    const found = [];
    for (const f of look.files) {
      const order = files.findIndex((re) => re.test(f.name));
      if (order === -1) continue;
      const text = tools.length || not ? readText(f.full) : '';
      if (not?.test(text)) continue;
      const over = found.find((x) => x.dir === f.dir || (isUnder(f.dir, x.dir) && (whole || (x.dir && !['compose', 'dockerfile'].includes(kind)))));
      if (!over) found.push({ dir: f.dir, file: f.rel, order, texts: [text] });
      else {
        over.texts.push(text);
        if (over.dir === f.dir && order < over.order) Object.assign(over, { file: f.rel, order });
      }
    }
    if (kind === 'python') {
      for (const f of look.files) {
        if (!PYTHON_ENTRY.test(f.name)) continue;
        const text = readText(f.full);
        if (!PYTHON_SERVER.test(text)) continue;
        const over = found.find((x) => x.dir === f.dir) ?? found.find((x) => isUnder(f.dir, x.dir));
        if (over) over.texts.push(PYTHON_SERVER.exec(text)[1]);
        else found.push({ dir: f.dir, file: f.rel, texts: [PYTHON_SERVER.exec(text)[1]] });
      }
    }
    for (const { file, texts } of found) {
      const tool = tools.find(([, re]) => texts.some((t) => re.test(t)))?.[0] ?? (kind === 'python' && /manage\.py$/.test(file) ? 'Django' : null);
      out.push({ kind, file, ...(tool ? { tool } : {}) });
    }
  }
  return out;
}

/** JavaScript servers that are not NestJS, by package. */
const NODE_SERVERS = [['Express', 'express'], ['Fastify', 'fastify'], ['Koa', 'koa'], ['Hono', 'hono'], ['hapi', '@hapi/hapi'], ['Restify', 'restify'],
  ['Polka', 'polka'], ['Apollo Server', '@apollo/server'], ['GraphQL Yoga', 'graphql-yoga'], ['Socket.IO', 'socket.io'], ['AdonisJS', '@adonisjs/core'], ['Strapi', '@strapi/strapi']];
/** Applications with a dev server this does not know how to start. */
const OTHER_APPS = [['Nuxt', 'nuxt'], ['Astro', 'astro'], ['SvelteKit', '@sveltejs/kit'], ['Remix', '@remix-run/dev'], ['React Router', '@react-router/dev'],
  ['TanStack Start', '@tanstack/react-start'], ['Create React App', 'react-scripts'], ['Gatsby', 'gatsby'], ['Expo', 'expo'], ['Electron', 'electron'],
  ['Parcel', 'parcel'], ['webpack', 'webpack-dev-server']];
const MOCKS = [['json-server', /\bjson-server\b/, 'json-server'], ['Mockoon', /\bmockoon\b/, '@mockoon/cli'], ['Prism', /\bprism\s+(mock|proxy)\b/, '@stoplight/prism-cli'],
  ['WireMock', /\bwiremock\b/i, 'wiremock']];
const MOCK_NAME = /(^|[\W_])(mocks?|fake|stubs?)([\W_]|$)/i;
const TESTS = /test|jest|playwright|cypress|storybook|e2e/i;
/** Where a server is started: looking for it in every source of a large package takes too long. */
const ENTRY_NAME = /^(?:.*[-_.])?(server|servidor|main|app|index|api|backend|start|www|worker|handler|mocks?|browser)([-_.].*)?\.\w+$/i;
/** A tool of the repository, unless a script runs it as the application. */
const TOOL_DIR = /(^|\/)(scripts?|tools?|bench\w*)\//;
const RUNS_APP = /(^|[:_-])(dev|start|serve|server|api|backend)([:_-]|$)/i;
const LISTENS = /\.listen\(|\bcreateServer\(|\bserve\(|\bWebSocketServer\(/;

/** JavaScript servers and mock servers of the packages: `{ kind, file, tool? }`. */
function nodeServersOf(packages, fronts, backs, look) {
  const out = [];
  const add = (kind, file, tool) => {
    if (!out.some((x) => x.file === file)) out.push({ kind, file, ...(tool ? { tool } : {}) });
  };
  for (const pkg of packages) {
    const manifest = pkg.rel ? `${pkg.rel}/package.json` : 'package.json';
    const commands = commandsOf(pkg);
    const isNest = '@nestjs/core' in pkg.deps;
    let sources = null;
    const texts = () => { sources ??= sourcesOf(look, pkg.rel, nestedIn(packages, pkg)).filter((full) => ENTRY_NAME.test(path.basename(full))).map((full) => ({ rel: relOf(look.root, full), text: look.text(full) })); return sources; };
    const importing = (dep) => {
      const re = new RegExp(String.raw`(?:from|require\(|import)\s*['"]${escapeRe(dep)}(?:/[\w./-]+)?['"]`);
      const users = texts().filter((s) => s.text.includes(dep) && re.test(s.text) && !backs.some((b) => relOf(look.root, b.entry) === s.rel));
      return users.find((s) => LISTENS.test(s.text)) ?? users[0];
    };
    const addServer = (file, tool) => add(MOCK_NAME.test(file) ? 'mock' : 'node_server', file, tool);

    for (const [tool, re, dep] of MOCKS) if (dep in pkg.deps || commands.some((c) => re.test(c.command))) add('mock', manifest, tool);
    // In the browser these answer instead of the backend; in tests they are nobody's server.
    if ('msw' in pkg.deps) { const s = texts().find((x) => /\bsetupWorker\(/.test(x.text)); if (s) add('mock', s.rel, 'MSW'); }
    if ('miragejs' in pkg.deps) { const s = importing('miragejs'); if (s) add('mock', s.rel, 'Mirage JS'); }

    for (const [tool, dep] of NODE_SERVERS) {
      // NestJS runs on Express or Fastify, and Angular's own server file is `ng serve`'s.
      if (isNest || !(dep in pkg.deps) || (dep === 'express' && '@angular/ssr' in pkg.deps)) continue;
      const s = importing(dep);
      if (s) addServer(s.rel, tool);
      else if (dep in (pkg.json.dependencies ?? {})) add('node_server', manifest, tool);
    }
    // A script that runs a file which listens, with no framework at all.
    for (const c of commands) {
      const named = /^(?:node|tsx|ts-node|ts-node-dev|nodemon|bun)\s(?:.*\s)?([\w@./-]+)$/.exec(c.command)?.[1];
      if (!named || TESTS.test(c.script ?? '')) continue;
      const compiled = named.split('/').some((part) => OUTPUT_DIRS.has(part));
      // NestJS's own compiled entry; another's is looked for by its source.
      if (compiled && backs.some((b) => isUnder(b.pkg.rel, pkg.rel) || isUnder(pkg.rel, b.pkg.rel))) continue;
      const base = path.basename(named).replace(/\.\w+$/, '');
      const file = compiled ? sourcesOf(look, pkg.rel, nestedIn(packages, pkg)).find((f) => path.basename(f).replace(/\.\w+$/, '') === base && LISTENS.test(look.text(f)))
        : ['', '.js', '.mjs', '.ts', '/index.js'].map((end) => insideRoot(look.root, pkg.dir, `${named}${end}`)).find((f) => f && SOURCE.test(f));
      if (!file || backs.some((b) => b.entry === file)) continue;
      const rel = relOf(look.root, file);
      if (TOOL_DIR.test(rel) && !RUNS_APP.test(c.script ?? '')) continue;
      const text = look.text(file);
      if (!LISTENS.test(text)) continue;
      if (/\bfrom\s*['"]msw/.test(text)) add('mock', rel, 'MSW'); else addServer(rel);
    }
    if (isNest && !backs.some((b) => b.pkg === pkg)) {
      const s = texts().find((x) => x.text.includes('NestFactory.create'));
      if (s || commands.some((c) => /^nest\s+start\b/.test(c.command))) add('node_server', s?.rel ?? manifest, 'NestJS');
    } else if (isNest) {
      for (const s of texts()) if (/NestFactory\.createMicroservice\b/.test(s.text) && !/NestFactory\.create\b/.test(s.text)) add('node_server', s.rel, 'NestJS');
    }
    const isFront = fronts.some((f) => f.pkg === pkg);
    const other = OTHER_APPS.find(([tool, dep]) => dep in pkg.deps && (!isFront || tool === 'Electron'));
    // A dev server it knows, with a page it could not find.
    const lost = isFront || other ? null : FRONTS.find((t) => t.dep in pkg.deps && commands.some((c) => t.serve.test(c.command)));
    if ((other || lost) && Object.keys(pkg.json.scripts ?? {}).length) add('node_server', manifest, other?.[0] ?? lost.label);
    const mocked = commands.find((c) => c.script && MOCK_NAME.test(c.script) && !TESTS.test(`${c.script} ${c.command}`) && !FRONTS.some((t) => t.serve.test(c.command)));
    if (mocked && !out.some((x) => x.kind === 'mock' && isUnder(x.file, pkg.rel))) add('mock', manifest);
  }
  return out;
}

/**
 * Variables the recipe does not set, by file and by name only: the ones an
 * example lists, and the ones of an env file git does not carry.
 */
function envNamesOf(look, set) {
  const files = look.files.filter((f) => (ENV_FILE.test(f.name) || ENV_EXAMPLE.test(f.name)) && !ENV_ELSEWHERE.test(f.name));
  const examples = files.filter((f) => ENV_EXAMPLE.test(f.name));
  const real = files.filter((f) => !ENV_EXAMPLE.test(f.name));
  const tracked = trackedBy(look.root, real.map((f) => f.rel));
  /** By folder: what a file of the repository already gives, or an entry already lists. */
  const said = new Map();
  const of = (dir) => said.get(dir) ?? said.set(dir, new Set(set)).get(dir);
  for (const f of real.filter((x) => tracked.has(x.rel))) for (const [name] of envLines(readText(f.full))) of(f.dir).add(name);
  const out = [];
  for (const f of [...examples, ...real.filter((x) => !tracked.has(x.rel))]) {
    // A stray line of a key pasted without quotes is not a name, and would be a secret.
    const isName = examples.includes(f) ? () => true : (n) => /^([A-Z_][A-Z0-9_]{0,63}|[a-z_][a-z0-9_]{0,63})$/.test(n);
    const names = [...new Set(envLines(readText(f.full)).map(([name]) => name))].filter((n) => isName(n) && !of(f.dir).has(n));
    names.forEach((n) => of(f.dir).add(n));
    if (names.length) out.push({ kind: 'env', file: f.rel, names });
  }
  return out;
}

/* -------------------------------------------------------------- proposal */

/** Where a project keeps its own applications, against a demo deep in a course or a manual. */
const isProductDir = (rel) => (/^(apps|packages|services)\//.test(rel) || !rel.includes('/')) && !/^(demo|sample|playground)/i.test(rel);

/**
 * Whether some folder of the repository holds a front end or a NestJS
 * application. `productOnly` leaves out the ones that look like a demo. Never throws.
 */
export function hasWebApp(repoPath, { productOnly = false } = {}) {
  try {
    const look = lookAt(path.resolve(repoPath));
    const packages = packagesOf(look).filter((p) => !productOnly || isProductDir(p.rel));
    return frontsOf(packages, look).length > 0 || backendsOf(packages, look).length > 0;
  } catch {
    return false;
  }
}

/** A proposal with nothing in it: nothing there, or a look that did not finish (`cut`). */
export const emptyProposal = (status, cut = null) => ({ status, stack: null, apps: [], fronts: [], front: null, notes: [], unknown: [], cut });

/**
 * The start recipe this repository suggests. Read-only, slow and synchronous:
 * the board calls it through `startscan.js`.
 *
 * @param {string} repoPath a checkout on this machine.
 * @param {{ front?: string }} [options] which front end, by its `dir`, when there are several.
 * @returns {Promise<{ status: 'complete'|'partial'|'unknown'|'none', stack: Object|null,
 *   apps: { role: 'front'|'back', label: string, dir: string }[],
 *   fronts: { dir: string, label: string }[], front: string|null, notes: Object[],
 *   unknown: { kind: string, file: string, names?: string[], tool?: string }[],
 *   cut: null|'time'|'files'|'error' }>}
 *   `none`: nothing to start here. `unknown`: something is there and none of it is
 *   understood. `partial`: some note has `level: 'missing'`, something is in
 *   `unknown` or the look was `cut`; `stack` is then a draft, or null when a
 *   person has to choose first. Never throws.
 */
export async function proposeStart(repoPath, { front } = {}) {
  try {
    return await readStart(path.resolve(repoPath), front);
  } catch (e) {
    // Whatever a repository holds, looking at it breaks nothing.
    console.error(`[webstart] ${repoPath}: ${e.message}`);
    return { ...emptyProposal('unknown', 'error'), notes: [note('missing', 'unreadable')] };
  }
}

async function readStart(root, wanted) {
  const look = lookAt(root);
  const packages = packagesOf(look);
  const fronts = frontsOf(packages, look);
  const backs = backendsOf(packages, look);
  const dirOf = (f) => shown(relOf(root, f.appDir));

  const notes = [];
  const missing = (code, params) => notes.push(note('missing', code, params));
  const warn = (code, params) => notes.push(note('warning', code, params));
  const front = fronts.length > 1 ? fronts.find((f) => dirOf(f) === wanted) : fronts[0];
  // With several, none is taken: which one is the application is a person's to say.
  const back = backs.length > 1 ? undefined : backs[0];
  if (!fronts.length && backs.length) missing('no_front', { dir: shown(backs[0].pkg.rel) });
  if (fronts.length && !front) missing('several_fronts', { list: fronts.map(dirOf).join(', ') });
  if (backs.length > 1) missing('several_backs', { list: backs.map((b) => relOf(root, b.entry)).join(', ') });

  const disk = { path, fs: { exists: async (p) => existsSync(p), readFile: (p) => readFile(p, 'utf8') } };
  const patterns = workspacesOf(root, packages.find((p) => p.rel === ''));
  const isMember = (pkg) => pkg.rel !== '' && patterns.some((p) => matches(p, pkg.rel));
  const managerOf = (pkg) => detectPackageManager(disk, pkg.dir, isMember(pkg) ? root : pkg.dir);

  const services = {};
  const builds = [];
  const used = [front?.pkg, back?.pkg].filter((p, i, all) => p && all.indexOf(p) === i);
  for (const pkg of used) {
    if (!safeFolder(pkg.rel)) missing('unsafe_name', { place: pkg.rel });
    for (const member of sharedBuilds(packages, pkg)) if (!safeFolder(member.rel)) missing('unsafe_name', { place: member.rel });
    else builds.push(inFolder(await managerOf(member), member.rel, `${(await managerOf(member)).name} run build`));
  }

  if (front) {
    const { pkg, tool, found } = front;
    if (front.outside) missing('unsafe_name', { place: front.outside });
    else if (!found) missing('front_script', { dir: shown(pkg.rel), tool: tool.label });
    const env = { ...tool.env };
    // Nobody is in front of this machine to see a tab open.
    const opens = /(^|\s)(--open|-o)\b/.test(found?.command ?? '') || configFilesOf(front, root).some((f) => /\bopen\s*:\s*(true|['"])/.test(readText(f)));
    if (opens && tool.id !== 'angular') env.BROWSER = 'none';
    const command = found && commandText(await managerOf(pkg), found, `${tool.args}${opens && tool.id === 'angular' ? ' --open=false' : ''}`);
    if (found && !command) missing('unsafe_name', { place: `${shown(pkg.rel)}/package.json: ${found.script ?? found.command}` });
    const configs = tool.id === 'next' ? configFilesOf(front, root) : [];
    const bases = configs.map((f) => basePathIn(readText(f)));
    if (bases.includes(null)) warn('base_path', { file: relOf(root, configs[bases.indexOf(null)]) });
    services.web = {
      label: front.label,
      command: command ?? '',
      ...(pkg.rel ? { cwd: pkg.rel } : {}),
      healthPath: bases.find(Boolean) ?? '/',
      ...(Object.keys(env).length ? { env } : {}),
    };
  }

  if (back) {
    const { pkg } = back;
    const file = relOf(root, back.entry);
    const pm = await managerOf(pkg);
    const { found, compiled } = backendCommand(back);
    if (!found) missing('back_script', { dir: shown(pkg.rel) });
    if (compiled) {
      if (pkg.json.scripts?.build && !safeFolder(pkg.rel)) { /* said above */ } else if (pkg.json.scripts?.build) builds.push(inFolder(pm, pkg.rel, `${pm.name} run build`));
      else missing('back_build', { dir: shown(pkg.rel), script: found.script ?? found.command });
    }
    if (back.portEnv && found?.sets.includes(back.portEnv)) missing('port_in_script', { script: found.script ?? found.command, name: back.portEnv });
    if (!back.portEnv) {
      if (back.port) missing('back_port_fixed', { file, port: back.port });
      else missing('back_port_unknown', { file });
    }
    const command = found && commandText(pm, found);
    if (found && !command) missing('unsafe_name', { place: `${shown(pkg.rel)}/package.json: ${found.script ?? found.command}` });
    services.api = {
      label: 'NestJS',
      command: command ?? '',
      ...(pkg.rel ? { cwd: pkg.rel } : {}),
      ...(back.portEnv ? { portEnv: back.portEnv } : {}),
      // An API seldom answers at «/»: its 404 already says it is listening.
      healthPath: '/', healthAny: true,
    };
  }

  const unknown = [...stacksOf(look), ...nodeServersOf(packages, fronts, backs, look), ...servicesOf(withMembers(packages, used), look)];
  /** One place for each server is enough: twenty files may call the same one. */
  const calls = new Set();
  const elsewhere = ({ file, line, port }) => {
    const server = port ?? file;
    if (!calls.has(server)) unknown.push({ kind: 'address', file: `${file}:${line}` });
    calls.add(server);
  };
  const needs = [];
  if (front) {
    const territory = (pkg, rel = pkg.rel) => ({ rel, skip: packages.filter((p) => p.rel !== rel && isUnder(p.rel, rel)).map((p) => p.rel) });
    // The code of the packages it uses goes into the page too.
    const dirs = [territory(front.pkg, relOf(root, front.appDir)), ...withMembers(packages, [front.pkg]).slice(1).map((p) => territory(p))];
    const { links, fixed, others, needs: unset, browser } = linksOf(front, back, look, dirs);
    others.forEach(elsewhere);
    needs.push(...unset);
    // «Several NestJS applications» already says that nothing answers there.
    const ours = (f) => (back ? !links.length || f.port === back.port : false);
    for (const f of fixed) if (!ours(f) && !(backs.length > 1 && backs.some((b) => b.port === f.port))) elsewhere(f);
    if (back) {
      const few = (list) => {
        const places = [...new Set(list.map((f) => `${f.file}:${f.line}`))];
        return `${places.slice(0, 3).join(', ')}${places.length > 3 ? ` (+${places.length - 3})` : ''}`;
      };
      const env = services.web.env ?? {};
      for (const link of links) {
        env[link.name] = link.shape === 'port' ? '{port:api}' : link.viaProxy ? link.path : `http://${HOST}:{port:api}${link.path}`;
        if (link.shape === 'url' && !link.known && !link.proxied) warn('path_assumed', { name: link.name });
      }
      if (Object.keys(env).length) services.web.env = env;
      const inConfig = fixed.filter((f) => ours(f) && f.config);
      const inCode = fixed.filter((f) => ours(f) && !f.config);
      if (inConfig.length) missing(inConfig.some((f) => f.file.endsWith('.json')) ? 'proxy_json' : 'proxy_fixed', { places: few(inConfig) });
      if (inCode.length) missing('api_url_fixed', { places: few(inCode) });
      if (!links.length && !inConfig.length && !inCode.length) missing('link_unknown');
      const direct = links.filter((l) => browser.has(l.name) && !l.viaProxy);
      if (direct.length) warn('phone', { name: direct.map((l) => l.name).join(', ') });
      if (direct.length) allowOrigin(back, services.api, relOf(root, back.entry), missing, warn);
    }
  }
  if (back) calledBy(back, front, services.api, packages, look).forEach(elsewhere);

  // Where to install: a workspace member is covered by the root's.
  const folders = [];
  for (const pkg of used) {
    const rel = isMember(pkg) ? '' : pkg.rel;
    if (safeFolder(rel) && !folders.includes(rel)) folders.push(rel);
  }
  const installs = [];
  for (const rel of folders) {
    const dir = path.join(root, rel);
    const pm = await detectPackageManager(disk, dir);
    const managers = new Set(LOCKFILES.filter((f) => existsSync(path.join(dir, f))).map((f) => f.split(/[-.]/)[0].replace('package', 'npm')));
    if (managers.size > 1 && !packageManagerDeclared(dir)) warn('several_lockfiles', { dir: shown(rel), tool: pm.name });
    if (!pm.lockfile) warn('no_lockfile', { dir: shown(rel) });
    // The plain form: the recipe is one text for every machine.
    installs.push(inFolder(pm, rel, installCommand(pm, 'win32')));
  }

  const set = Object.values(services).flatMap((s) => [...Object.keys(s.env ?? {}), ...(s.portEnv ? [s.portEnv] : [])]);
  unknown.push(...envNamesOf(look, set));
  const listed = new Set(unknown.flatMap((u) => u.names ?? []));
  for (const file of new Set(needs.map((n) => n.file))) {
    const names = [...new Set(needs.filter((n) => n.file === file).map((n) => n.name))].filter((n) => !listed.has(n));
    names.forEach((n) => listed.add(n));
    if (names.length) unknown.push({ kind: 'env', file, names });
  }

  const stack = {
    ...(installs.length ? { installCommand: installs.join(' && ') } : {}),
    ...(folders.some(Boolean) ? { installFolders: folders.filter(Boolean) } : {}),
    ...(builds.length ? { buildCommand: [...new Set(builds)].join(' && ') } : {}),
    // A server that never answers is a failed start, not one to look at.
    requireHealthy: true,
    services,
  };
  const apps = [
    ...(front ? [{ role: 'front', label: front.label, dir: dirOf(front) }] : []),
    ...(back ? [{ role: 'back', label: 'NestJS', dir: shown(back.pkg.rel) }] : []),
  ];
  const left = unknown.filter((u) => !isAside(u, used, front, fronts, root));
  if (left.length > MAX_UNKNOWN) look.cut = 'files';
  const found = fronts.length > 0 || backs.length > 0;
  const status = !found ? (left.length || look.cut ? 'unknown' : 'none')
    : left.length || look.cut || notes.some((n) => n.level === 'missing') ? 'partial' : 'complete';
  return {
    status,
    // A choice comes first: half a recipe would look like one.
    stack: apps.length && (front || !fronts.length) ? stack : null,
    apps,
    fronts: fronts.map((f) => ({ dir: dirOf(f), label: f.label })),
    front: front ? dirOf(front) : null,
    notes,
    unknown: left.slice(0, MAX_UNKNOWN),
    cut: look.cut,
  };
}

/**
 * What does not count against the recipe: the settings and image of a front end
 * that was not the one chosen, and a demo next to the real application.
 */
function isAside({ kind, file }, used, front, fronts, root) {
  const inside = (dir) => used.some((p) => isUnder(p.rel, dir)) || (front && isUnder(relOf(root, front.appDir), dir));
  if (front && ['env', 'dockerfile'].includes(kind)) {
    for (const f of fronts) {
      const dir = f.pkg.rel || relOf(root, f.appDir);
      if (f !== front && dir && isUnder(file, dir) && !inside(dir)) return true;
    }
  }
  const demo = /^(?:.*\/)?(?:demos?|samples?|playgrounds?)(?=\/)/i.exec(file)?.[0];
  return !!demo && used.length > 0 && !inside(demo);
}

/** Local addresses the backend calls that are neither its own nor the front end's: `{ file, line, port }`. */
function calledBy(back, front, service, packages, look) {
  const ports = [back.port, front?.tool.port];
  const out = [];
  const appRel = front ? relOf(look.root, front.appDir) : null;
  for (const pkg of withMembers(packages, [back.pkg])) {
    const skip = [...nestedIn(packages, pkg), ...(appRel && appRel !== pkg.rel ? [appRel] : [])];
    for (const file of sourcesOf(look, pkg.rel, skip)) {
      if (TOOL_DIR.test(relOf(path.join(look.root, pkg.rel), file))) continue;
      const text = look.text(file);
      const { env, fixed } = addressesIn(text);
      if (!env.length && !fixed.length) continue;
      const lines = text.split('\n');
      // Who may call it, or where its documentation says it is: nothing it calls.
      const isOrigin = (line) => /origin|cors|addServer|allowed/i.test(lines.slice(Math.max(0, line - 4), line).join('\n'));
      for (const a of [...fixed, ...env.filter((e) => e.known && !(e.name in (service.env ?? {})))]) {
        if (a.port && !ports.includes(a.port) && !isOrigin(a.line)) out.push({ file: relOf(look.root, file), line: a.line, port: a.port });
      }
    }
  }
  return out;
}

const packageManagerDeclared = (dir) => typeof readJson(path.join(dir, 'package.json'))?.packageManager === 'string';

/** The browser calls the backend on another port: it has to be allowed there. */
function allowOrigin(back, service, file, missing, warn) {
  if (!/enableCors|\bcors\s*:/.test(back.text)) { missing('cors_missing', { file }); return; }
  const at = /\borigin\s*:/.exec(back.text);
  if (!at) return;
  const origin = back.text.slice(at.index + at[0].length).split(/\}\s*\)/)[0].slice(0, 400);
  const env = envIn(origin.split(/,\s*\w+\s*:/)[0], back.text);
  if (env) {
    service.env = { ...service.env, [env.name]: `http://${HOST}:{port:web}` };
    warn('cors_env', { name: env.name });
    return;
  }
  const line = back.text.slice(0, at.index).split('\n').length;
  if (new RegExp(`https?://${LOCAL}:\\d+`).test(origin)) missing('cors_fixed', { places: `${file}:${line}` });
}
