/**
 * How to start a JavaScript web project, read from its own files: a front end
 * (Vite, Next.js, Angular CLI or Vue CLI) and a NestJS backend, in one package,
 * in separate folders or in a monorepo.
 *
 * What comes out is an ordinary stack recipe (`stack.js`, docs/project-stack.md)
 * plus notes saying what the person has to know. Nothing is executed, installed
 * or written here. Where the files do not settle something, a **blocking** note
 * says what is missing and the recipe stays a draft: a recipe that starts the
 * wrong thing is worse than none.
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

/** Never the project's own running code. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'examples', 'example', 'fixtures',
  'templates', 'docs', 'e2e', 'test', 'tests', '__tests__', 'cypress', 'playwright']);
const MAX_DEPTH = 3;
const MAX_FILES = 3000;
const MAX_DIRS = 5000;
/** Per file, and for all the sources of one look: this runs inside the board. */
const MAX_BYTES = 200_000;
const MAX_TOTAL_BYTES = 12_000_000;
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
  api_url_elsewhere: 'the front end calls a local address ({places}) and no NestJS backend was found here: that server is not started by the board',
  link_unknown: 'could not find how the front end reaches the backend: both start, but check that they talk to each other',
  path_assumed: '{name} gets only the backend address, with no path: add one (such as /api) if the project expects it',
  cors_fixed: 'the backend only accepts calls from a fixed address ({places}): it has to read it from an environment variable',
  cors_missing: 'the browser calls the backend on another port and {file} does not enable CORS: those calls may be refused',
  cors_env: '{name} only allows http://127.0.0.1 with the port of the task: open the app at that address, not at localhost',
  external_service: 'the backend uses {list}: the board does not start that database or service',
  env_file: '{list} is not in git, so the copy of a task does not have it: put the values it needs in the recipe',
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

/** Every `package.json` of the repository, root first: `{ dir, rel, json, deps }`. */
function packagesOf(root) {
  const out = [];
  const visit = (dir, depth) => {
    const json = readJson(path.join(dir, 'package.json'));
    if (json) out.push({ dir, rel: relOf(root, dir), json, deps: { ...json.dependencies, ...json.devDependencies } });
    if (depth >= MAX_DEPTH) return;
    for (const e of listDir(dir)) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return out;
}

/** Source files under `dir`, without tests nor the folders in `skip`; bounded. */
function sourcesOf(dir, exts, skip = []) {
  const out = [];
  let dirs = 0;
  let bytes = 0;
  const visit = (d) => {
    if (++dirs > MAX_DIRS) return;
    for (const e of listDir(d)) {
      if (out.length >= MAX_FILES || bytes > MAX_TOTAL_BYTES) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !SKIP_DIRS.has(e.name) && !skip.includes(full)) visit(full);
      } else if (exts.test(e.name) && !/\.(spec|test|stories|d)\.\w+$/.test(e.name)) {
        try { bytes += Math.min(lstatSync(full).size, MAX_BYTES); } catch { continue; }
        out.push(full);
      }
    }
  };
  visit(dir);
  return out;
}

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

/**
 * How a package runs the first of `wanted` (in order of preference): by script,
 * whatever its name, or the bare command when it only appears inside a script
 * that runs several at once.
 */
function findCommand(pkg, wanted) {
  const scripts = Object.entries(pkg.json.scripts ?? {}).filter(([, s]) => typeof s === 'string' && s.length <= MAX_SCRIPT)
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, s]) => ({ name, ...readScript(s) }));
  for (const re of wanted) {
    const own = scripts.find((s) => s.last && re.test(s.last.command));
    if (own) return { script: own.name, ...own.last };
    for (const s of scripts) {
      const part = s.parts.find((x) => re.test(x.command));
      if (part) return { script: null, ...part };
    }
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
 * (`{ name, shape: 'port'|'url', port, path }`) or written down (`{ line, port }`).
 */
function addressesIn(raw) {
  const text = withoutComments(raw);
  const env = [];
  const taken = [];
  const each = (source, use) => {
    let seen = 0;
    for (const m of text.matchAll(new RegExp(source, 'g'))) {
      if (++seen > MAX_MATCHES) return;
      if (use(m) !== false) taken.push([m.index, m.index + m[0].length]);
    }
  };
  each(String.raw`(?:https?|wss?)://${LOCAL}:\$\{([^}\n]{1,200})\}`, (m) => {
    const found = envIn(m[1], text);
    if (found) env.push({ name: found.name, shape: 'port', port: numberIn(found.text), path: '' });
  });
  each(String.raw`${ENV}\s*(?:\?\?|\|\|)\s*['"\x60]https?://${LOCAL}(?::(\d+))?([^'"\x60\n]{0,200})`, (m) => {
    env.push({ name: m[1] ?? m[2], shape: 'url', port: Number(m[3]) || null, path: m[4], known: true });
  });
  // `target: process.env.X`, `destination: \`${process.env.X}/…\``, `'/api': env.X`.
  each(String.raw`(?:\b(?:target|destination)|['"]/[^'"\s]*['"])\s*:\s*[\x60'"]?(?:\$\{)?\s*${ENV}`, (m) => {
    const name = m[1] ?? m[2];
    if (!env.some((e) => e.name === name)) env.push({ name, shape: 'url', port: null, path: '', proxied: true });
  });
  const fixed = [];
  for (const m of text.matchAll(new RegExp(String.raw`https?://${LOCAL}:(\d+)`, 'g'))) {
    if (taken.some(([a, b]) => m.index >= a && m.index < b)) continue;
    if (fixed.length >= MAX_MATCHES) break;
    fixed.push({ line: text.slice(0, m.index).split('\n').length, port: Number(m[1]) });
  }
  return { env, fixed };
}

const API_NAME = /API|BACK|SERVER|GATEWAY/i;
const ADDRESS_NAME = /UR[LI]|BASE|HOST|ORIGIN|ENDPOINT/i;
/** Names a front end uses for its own address. */
const OWN_NAME = /SITE|APP_|WEB|FRONT|AUTH/i;

/** `NAME=value` lines of the env files of a folder; the first file that names it wins. */
function envFilesOf(dir) {
  const out = {};
  for (const e of listDir(dir)) {
    if (!e.isFile() || !/^\.env(\.|$)/.test(e.name) || /prod/i.test(e.name)) continue;
    for (const m of readText(path.join(dir, e.name)).matchAll(/^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*["']?([^"'\r\n#]*)/gm)) out[m[1]] ??= m[2].trim();
  }
  return out;
}

/* ------------------------------------------------------------ front ends */

/** The front ends of the repository that have something to serve. */
function frontsOf(packages, root) {
  const out = [];
  for (const pkg of packages) {
    const tool = FRONTS.find((f) => f.dep in pkg.deps);
    if (!tool) continue;
    const found = findCommand(pkg, [tool.serve]);
    // `vite web`: the folder it serves is not the package's own.
    const arg = tool.id === 'vite' ? /^vite(?:\s+(?:dev|serve))?\s+([^-\s]\S*)/.exec(found?.command ?? '')?.[1] : null;
    const appDir = arg ? insideRoot(root, pkg.dir, arg) : pkg.dir;
    if (!appDir) { out.push({ pkg, tool, found: null, appDir: pkg.dir, label: tool.label, outside: `${relOf(root, pkg.dir) || '.'}: ${arg}` }); continue; }
    // A component library builds with Vite too, and has no page.
    if (tool.id === 'vite' && !existsSync(path.join(appDir, 'index.html'))) continue;
    if (tool.id === 'angular' && !existsSync(path.join(pkg.dir, 'angular.json'))) continue;
    const framework = tool.id === 'vite' ? ['react', 'vue', 'svelte'].find((d) => d in pkg.deps) : null;
    const label = framework ? `${framework[0].toUpperCase()}${framework.slice(1)} (Vite)` : tool.label;
    out.push({ pkg, tool, found, appDir, label });
  }
  return out;
}

/** The files that configure the dev server, Angular's declared proxy included. */
function configFilesOf(front, root) {
  const files = [];
  if (front.tool.config) {
    for (const dir of new Set([front.pkg.dir, front.appDir])) {
      files.push(...listDir(dir).filter((e) => e.isFile() && front.tool.config.test(e.name)).map((e) => path.join(dir, e.name)));
    }
  }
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

/** How the front end learns the backend's address: `{ links, configFixed, sourceFixed, browser }`; `browser` names what the page itself reads. */
function linksOf(front, backend, root) {
  const own = numberIn(/(?:--port|-p)[=\s]+\d+/.exec(front.found?.command ?? '')?.[0] ?? '') ?? front.tool.port;
  const values = { ...envFilesOf(front.pkg.dir), ...envFilesOf(front.appDir) };
  const isBackend = (a) => API_NAME.test(a.name)
    || (!OWN_NAME.test(a.name) && a.port !== null && a.port === backend?.port);
  // Two dev servers may share a default (Next and Nest: 3000), so the backend's wins.
  const isOther = (f) => f.port === backend?.port || f.port !== own;
  const links = new Map();
  const configFixed = [];
  const sourceFixed = [];
  const browser = new Set();
  /** Paths the dev server already sends on to the backend. */
  const proxied = new Set();
  const add = (a) => {
    const value = new RegExp(`^https?://${LOCAL}(?::\\d+)?(/.*)?$`).exec(values[a.name] ?? '');
    const link = value && a.shape === 'url' ? { ...a, path: value[1] ?? '', known: true } : a;
    if (!links.has(a.name) || (link.known && !links.get(a.name).known)) links.set(a.name, link);
  };
  const place = (file, f) => `${relOf(root, file)}:${f.line}`;

  const configs = configFilesOf(front, root);
  for (const file of configs) {
    const config = withoutComments(readText(file));
    const { env, fixed } = addressesIn(config);
    // Only where the path goes through as it is, and to a port the board can set.
    if (front.tool.id !== 'next' && !/rewrite/i.test(config) && env.length) {
      for (const m of [...config.matchAll(/['"](\/[\w/-]{1,60})['"]\s{0,20}:/g)].slice(0, MAX_MATCHES)) proxied.add(m[1]);
    }
    // In a proxy every address is the backend's, whatever its name.
    env.filter((a) => a.proxied || a.shape === 'port' || isBackend(a)).forEach(add);
    configFixed.push(...fixed.filter(isOther).map((f) => place(file, f)));
  }
  const skip = backend ? [path.dirname(backend.entry)].filter((d) => !front.appDir.startsWith(d)) : [];
  for (const file of sourcesOf(front.appDir, /\.([cm]?[jt]sx?|vue|svelte)$/, skip)) {
    if (configs.includes(file) || /\.prod(uction)?\.\w+$/.test(file)) continue;
    const text = readText(file);
    const { env, fixed } = addressesIn(text);
    const named = [...withoutComments(text).matchAll(new RegExp(ENV, 'g'))].map((m) => m[1] ?? m[2])
      .filter((name) => (API_NAME.test(name) && ADDRESS_NAME.test(name))
        || (values[name] && new RegExp(`^https?://${LOCAL}:${backend?.port}(/|$)`).test(values[name]) && !OWN_NAME.test(name)))
      .map((name) => ({ name, shape: 'url', port: null, path: '' }));
    for (const a of [...env.filter(isBackend), ...named]) {
      add(a);
      // What Next reads on its server never leaves it.
      if (front.tool.id !== 'next' || a.name.startsWith('NEXT_PUBLIC_')) browser.add(a.name);
    }
    sourceFixed.push(...fixed.filter(isOther).map((f) => place(file, f)));
  }
  // The page's own address works from any device; the backend's only on this one.
  const through = (l) => browser.has(l.name) && l.known && l.shape === 'url' && [...proxied].some((p) => isUnder(l.path, p));
  return { links: [...links.values()].map((l) => (through(l) ? { ...l, viaProxy: true } : l)), configFixed, sourceFixed, browser };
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
function backendsOf(packages) {
  const out = [];
  for (const pkg of packages) {
    if (!('@nestjs/core' in pkg.deps)) continue;
    const others = packages.filter((p) => p !== pkg && isUnder(p.rel, pkg.rel)).map((p) => p.dir);
    for (const entry of sourcesOf(pkg.dir, /\.[cm]?[jt]s$/, others)) {
      const text = withoutComments(readText(entry));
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
const SERVICES = [['PostgreSQL', ['pg', 'postgres']], ['MySQL', ['mysql', 'mysql2']], ['MongoDB', ['mongoose', 'mongodb']],
  ['Redis', ['redis', 'ioredis', 'bullmq']], ['Prisma', ['@prisma/client', 'prisma']], ['Kafka', ['kafkajs']], ['RabbitMQ', ['amqplib']]];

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

/** The env files of these folders that exist but git does not carry. */
function untrackedEnvFiles(root, dirs) {
  const files = dirs.flatMap((dir) => listDir(path.join(root, dir))
    .filter((e) => e.isFile() && /^\.env(\.|$)/.test(e.name) && !/example|sample|template/.test(e.name))
    .map((e) => (dir ? `${dir}/${e.name}` : e.name)));
  if (!files.length) return [];
  try {
    const tracked = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...files], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return files.filter((f) => !tracked.split('\0').includes(f));
  } catch {
    return [];
  }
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
    const packages = packagesOf(repoPath).filter((p) => !productOnly || isProductDir(p.rel));
    return frontsOf(packages, repoPath).length > 0 || backendsOf(packages).length > 0;
  } catch {
    return false;
  }
}

/**
 * The start recipe this repository suggests. Read-only.
 *
 * @param {string} repoPath a checkout on this machine.
 * @returns {Promise<{ status: 'ready'|'incomplete'|'none', stack: Object|null,
 *   apps: { role: 'front'|'back', label: string, dir: string }[], notes: Object[] }>}
 *   `none`: no web application here. `incomplete`: some note has
 *   `level: 'missing'`, and `stack` is a draft that must not be used as it is.
 *   Never throws.
 */
export async function proposeStart(repoPath) {
  try {
    return await readStart(repoPath);
  } catch (e) {
    // Whatever a repository holds, looking at it breaks nothing.
    console.error(`[webstart] ${repoPath}: ${e.message}`);
    return { status: 'incomplete', stack: null, apps: [], notes: [note('missing', 'unreadable')] };
  }
}

async function readStart(repoPath) {
  const root = path.resolve(repoPath);
  const packages = packagesOf(root);
  const fronts = frontsOf(packages, root);
  const backs = backendsOf(packages);
  if (!fronts.length && !backs.length) return { status: 'none', stack: null, apps: [], notes: [] };

  const notes = [];
  const missing = (code, params) => notes.push(note('missing', code, params));
  const warn = (code, params) => notes.push(note('warning', code, params));
  const [front] = fronts;
  const [back] = backs;
  if (!front) missing('no_front', { dir: shown(back.pkg.rel) });
  if (fronts.length > 1) missing('several_fronts', { list: fronts.map((f) => shown(relOf(root, f.appDir))).join(', ') });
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
    const servers = SERVICES.filter(([, deps]) => deps.some((d) => d in pkg.deps)).map(([name]) => name);
    if (servers.length) warn('external_service', { list: servers.join(', ') });
  }

  if (front) {
    const { links, configFixed, sourceFixed, browser } = linksOf(front, back, root);
    const few = (places) => `${places.slice(0, 3).join(', ')}${places.length > 3 ? ` (+${places.length - 3})` : ''}`;
    if (!back) {
      const places = [...configFixed, ...sourceFixed];
      if (places.length) warn('api_url_elsewhere', { places: few(places) });
    } else {
      const env = services.web.env ?? {};
      for (const link of links) {
        env[link.name] = link.shape === 'port' ? '{port:api}' : link.viaProxy ? link.path : `http://${HOST}:{port:api}${link.path}`;
        if (link.shape === 'url' && !link.known && !link.proxied) warn('path_assumed', { name: link.name });
      }
      if (Object.keys(env).length) services.web.env = env;
      if (configFixed.length) {
        const json = configFixed.some((p) => /\.json:/.test(p));
        notes.push(note(links.length ? 'warning' : 'missing', json ? 'proxy_json' : 'proxy_fixed', { places: few(configFixed) }));
      }
      if (sourceFixed.length) notes.push(note(links.length ? 'warning' : 'missing', 'api_url_fixed', { places: few(sourceFixed) }));
      if (!links.length && !configFixed.length && !sourceFixed.length) warn('link_unknown');
      const direct = links.filter((l) => browser.has(l.name) && !l.viaProxy);
      if (direct.length) warn('phone', { name: direct.map((l) => l.name).join(', ') });
      if (direct.length) allowOrigin(back, services.api, relOf(root, back.entry), missing, warn);
    }
  }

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
  const envFiles = untrackedEnvFiles(root, [...new Set(['', ...used.map((p) => p.rel)])]);
  if (envFiles.length) warn('env_file', { list: envFiles.join(', ') });

  const stack = {
    ...(installs.length ? { installCommand: installs.join(' && ') } : {}),
    ...(folders.some(Boolean) ? { installFolders: folders.filter(Boolean) } : {}),
    ...(builds.length ? { buildCommand: [...new Set(builds)].join(' && ') } : {}),
    // A server that never answers is a failed start, not one to look at.
    requireHealthy: true,
    services,
  };
  const apps = [
    ...(front ? [{ role: 'front', label: front.label, dir: shown(relOf(root, front.appDir)) }] : []),
    ...(back ? [{ role: 'back', label: 'NestJS', dir: shown(back.pkg.rel) }] : []),
  ];
  return { status: notes.some((n) => n.level === 'missing') ? 'incomplete' : 'ready', stack, apps, notes };
}

const packageManagerDeclared = (dir) => typeof readJson(path.join(dir, 'package.json'))?.packageManager === 'string';

/** The browser calls the backend on another port: it has to be allowed there. */
function allowOrigin(back, service, file, missing, warn) {
  if (!/enableCors|\bcors\s*:/.test(back.text)) { warn('cors_missing', { file }); return; }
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
