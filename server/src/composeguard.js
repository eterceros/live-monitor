import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DATABASE, joinsFiles, ownImages, plainPath, pointsAway, risksOf } from './composestart.js';
import { run } from './exec.js';
import { withoutOwn } from './stack.js';

/**
 * What docker may be asked to do by a recipe that a model wrote. The commands may
 * only bring up and take down a compose project of the task's own (`dockerProblem`),
 * and the files they name may not reach the machine or anybody else's containers,
 * volumes and networks (`guardRecipe`, which has docker resolve them with the
 * recipe's own variables and runs nothing).
 *
 * It is not a sandbox: a project's program can do anything, docker included. That
 * is why the person reads the commands first.
 *
 * @module composeguard
 */

const ENGINE = /^(docker|docker-compose|podman|podman-compose|nerdctl)(\.exe)?$/i;
const PACKAGES = /^(npm|npx|pnpm|pnpx|yarn|bun|bunx|turbo|nx|lerna|concurrently|npm-run-all|run-[sp])(\.cmd)?$/i;
const EVERY_PACKAGE = /^(-w|-ws|-r|--workspaces?(=.*)?|--filter(=.*)?|--recursive|workspaces?|turbo|nx|lerna)$/i;
const INSTALLS = /^(ci|i|install|add)$/i;
const HOOKS = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
const UP = ['-d', '--detach', '--build', '--no-build', '--wait', '--remove-orphans', '--force-recreate', '--quiet-pull'];

const FORM = 'the only docker commands allowed are «docker compose -p {task} -f <file> up -d ...» in a service\'s command, after it «... exec -T <service> <command>» or «... run --rm <service> <command>» with the same files, and «... down» as its stopCommand';
const partsOf = (command) => String(command).split(/&&|\|\||[;&|\r\n]/).map((s) => s.trim()).filter(Boolean);
/** Its words as a program would see them, however they are quoted or nested. */
const wordsOf = (part) => part.replace(/[\^"'`]/g, '').split(/[\s=(){}[\],:<>@$]+/).filter(Boolean);
const namesEngine = (part) => wordsOf(part).some((w) => ENGINE.test(w.split(/[\\/]/).at(-1)));
const join = (...dirs) => path.posix.normalize(dirs.map((d) => String(d ?? '.').replaceAll('\\', '/')).join('/')).replace(/\/$/, '') || '.';
const leaves = (dir) => dir === '..' || dir.startsWith('../') || /^([a-z]:|\/|~)/i.test(dir);

/** One `docker compose` command, read whole: `{ verb, files, profiles, services }`, or null when it is anything else. */
function readCall(part, ...verbs) {
  const words = part.split(/\s+/);
  if (words.splice(0, 4).join(' ') !== 'docker compose -p {task}') return null;
  const call = { verb: null, files: [], profiles: [], services: [] };
  while (['-f', '--file', '--profile'].includes(words[0])) {
    const [flag, value = ''] = words.splice(0, 2);
    if (!plainPath(value)) return null;
    if (flag === '--profile') call.profiles.push(value);
    else if (leaves(value) || value.split('/').includes('..')) return null;
    else call.files.push(value);
  }
  const verb = words.shift();
  if (!call.files.length || !verbs.includes(verb)) return null;
  call.verb = verb;
  if (verb === 'exec' || verb === 'run') {
    const flags = words.splice(0, Math.max(0, words.findIndex((w) => !w.startsWith('-'))));
    // What follows the service runs inside its container, which was looked at.
    const fine = flags.includes(verb === 'exec' ? '-T' : '--rm') && flags.every((f) => f === '-T' || (verb === 'run' && ['--rm', '--no-deps'].includes(f)));
    if (!fine || !/^\w[\w.-]*$/.test(words[0] ?? '') || words.length < 2 && verb === 'exec' || namesEngine(words.slice(1).join(' '))) return null;
    return { ...call, services: [words[0]] };
  }
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    if ((verb === 'up' ? word === '--wait-timeout' : ['-t', '--timeout'].includes(word)) && /^\d+$/.test(words[0] ?? '')) words.shift();
    else if (verb === 'up' ? UP.includes(word) : word === '--remove-orphans') { if (word === '-d' || word === '--detach' || word === '--wait') call.detached = true; }
    else if (verb === 'up' && /^\w[\w.-]*$/.test(word)) call.services.push(word);
    else return null;
  }
  return verb === 'up' && !call.detached ? null : call;
}

const commandsOf = (stack) => [
  ...['installCommand', 'buildCommand'].map((key) => ({ at: key, command: stack[key], cwd: join(stack.cwd) })),
  ...Object.entries(stack.services).flatMap(([name, spec]) => ['command', 'stopCommand'].map((key) => ({ at: `services.${name}.${key}`, name, key, command: spec[key], cwd: join(stack.cwd, spec.cwd) }))),
].filter((c) => c.command);

/** The docker commands in one command: `[{ verb, files, profiles, services }]`; null when one is not allowed there. */
function callsIn(command, key) {
  const parts = partsOf(command);
  const calls = parts.flatMap((part, i) => (namesEngine(part) ? [{ i, ...(key === 'command' ? readCall(part, 'up', 'exec', 'run') : key === 'stopCommand' ? readCall(part, 'down') : null) }] : []));
  const same = (call) => JSON.stringify([call.files, call.profiles]) === JSON.stringify([calls[0].files, calls[0].profiles]);
  // One `up` before the rest, all of the same project, and in the folder that is said.
  const fine = calls.every((call, n) => call.verb && same(call) && (n === 0) === ['up', 'down'].includes(call.verb))
    && (!calls.length || !parts.slice(0, calls.at(-1).i).some((part) => /^(cd|chdir|pushd)\b/i.test(part)));
  return fine ? calls : null;
}

/** The docker commands of a recipe, by service. Only for one that `dockerProblem` accepts. */
const callsOf = (stack) => commandsOf(stack).filter((c) => c.key === 'command').flatMap((c) => {
  const [up, ...then] = callsIn(c.command, 'command');
  return up ? [{ ...up, then, name: c.name, cwd: c.cwd }] : [];
});

/** A recipe without the names for its images, which the board writes itself (`ownImages`): a model may copy them from its draft. */
export const withoutImages = (stack) => (stack.services && typeof stack.services === 'object' ? { ...stack,
  services: Object.fromEntries(Object.entries(stack.services).map(([name, spec]) => [name, typeof spec?.command === 'string'
    ? { ...spec, command: spec.command.replace(/echo \{services: \{[\w.:{}, -]*\}\} \| (docker compose [^&|;]*? )-f - (?=up |run )/g, '$1') } : spec])) } : stack);

/** Why the commands of a recipe ask docker for something they may not, or null. */
export function dockerProblem(stack) {
  const commands = commandsOf(stack);
  for (const { at, key, command } of commands) {
    if (/\b(COMPOSE|DOCKER)_\w+\s*=/i.test(command)) return `${at}: COMPOSE_* and DOCKER_* may not be set`;
    if (!callsIn(command, key)) return `${at}: ${FORM}`;
  }
  for (const [name, spec] of Object.entries(stack.services)) {
    const [up] = callsIn(spec.command, 'command');
    const [down] = callsIn(spec.stopCommand ?? '', 'stopCommand');
    const what = (call) => call && JSON.stringify([call.files, call.profiles]);
    if (what(up) !== what(down)) return `service ${name}: a docker compose command needs its stopCommand, with down and the same files and profiles`;
    if (!up) continue;
    const names = up.files.map((f) => path.posix.basename(f));
    if (commands.some((c) => partsOf(c.command).some((part) => !namesEngine(part) && wordsOf(part).some((w) => names.includes(w.split(/[\\/]/).at(-1)))))) return `service ${name}: no other command may touch its compose file`;
  }
  return null;
}

// ---- what a command runs that is written in the project

async function packagesOf(dir) {
  const found = new Map();
  for (const file of await readdir(dir, { recursive: true })) {
    if (path.basename(file) !== 'package.json' || /(^|[\\/])node_modules[\\/]/.test(file)) continue;
    try { found.set(join(path.dirname(file)), JSON.parse(await readFile(path.join(dir, file), 'utf8')).scripts ?? {}); } catch { /* npm says it better */ }
  }
  return found;
}

/** Why something a command runs, as far as it can be read, uses docker or leaves the project; or null. */
async function hiddenEngine(dir, command, cwd, packages, seen = new Set()) {
  let here = cwd;
  for (const part of partsOf(command)) {
    const words = part.replace(/["'`^]/g, '').split(/[\s=]+/).filter(Boolean);
    if (/^(cd|chdir|pushd)$/i.test(words[0])) {
      here = join(here, words.at(-1));
      if (leaves(here) || leaves(words.at(-1).replaceAll('\\', '/'))) return `«${part}» leaves the project`;
      continue;
    }
    for (const word of words) {
      const file = join(here, /^(make|gmake)$/i.test(word) ? 'Makefile' : word);
      const kind = /(\.(sh|bash|cmd|bat|ps1)|(^|\/)Makefile)$/i.test(file) ? 'shell' : /\.[cm]?[jt]s$|\.py$/i.test(file) ? 'program' : null;
      if (!kind || leaves(file)) continue;
      const text = await readFile(path.join(dir, file), 'utf8').catch(() => '');
      const lines = text.split(/\r?\n/).filter((line) => !/^\s*(#|\/\/|::|rem\b)/i.test(line));
      if (kind === 'shell' ? lines.some(namesEngine) : /["'`](docker|docker-compose|podman)(\.exe)?["'`\s]/i.test(lines.join('\n'))) return `${file} runs docker`;
    }
    if (!words.some((w) => PACKAGES.test(w))) continue;
    const at = words.findIndex((w) => /^(--prefix|-C|--dir|--cwd)$/.test(w));
    const installs = words.some((w) => INSTALLS.test(w)) || /^(yarn|pnpm)$/i.test(words[0]) && words.length === 1;
    const places = installs || words.some((w) => EVERY_PACKAGE.test(w)) ? [...packages.keys()] : [at >= 0 ? join(here, words[at + 1]) : here];
    for (const place of places) {
      const scripts = packages.get(place) ?? {};
      const wanted = words.map((w) => w.replace(/^npm:/, ''));
      const names = Object.keys(scripts).filter((n) => (installs && HOOKS.includes(n)) || wanted.some((w) => [n, n.replace(/^(pre|post)/, '')].includes(w) || (w.endsWith('*') && n.startsWith(w.replace(/\*+$/, '')))));
      for (const name of names) {
        if (seen.has(`${place} ${name}`)) continue;
        seen.add(`${place} ${name}`);
        const body = String(scripts[name]);
        if (partsOf(body).some(namesEngine)) return `the script «${name}» of ${join(place, 'package.json')} runs docker: write the docker compose command itself, and the rest of the script after it`;
        const inner = await hiddenEngine(dir, body, place, packages, seen);
        if (inner) return inner;
      }
    }
  }
  return null;
}

// ---- the compose files

const FIRST_PORT = 61001;   // stand for the ports the board will choose
const VALUE = 'lm-value';
const TASK = 'lm-guard';

/** The part of a compose that says more than what a container is told: names, folders, ports, privileges. */
const settings = (model) => JSON.stringify([model.volumes, model.networks, model.secrets, model.configs, Object.values(model.services ?? {})
  .map(({ environment: _env, command: _c, entrypoint: _e, healthcheck: _h, labels: _l, build, ...rest }) => [rest, { ...build, args: null, labels: null }])]);
/** Whether a value the board hides decides one of them: nobody could say what it does. */
const hidden = (model) => new RegExp(`${VALUE}|•`).test(settings(model));

/** Why a resolved compose reaches out of its project, or null. `inside(path)`: whether it stays in the folder. */
function reach(model, inside) {
  const [risk] = risksOf(model);
  if (risk) return `the service ${risk.service} uses ${risk.what}`;
  for (const [name, v] of Object.entries(model.volumes ?? {})) {
    if (v?.external || (v?.name && v.name !== `${TASK}_${name}`)) return `the volume ${name} has a name of its own or is external: it could be somebody else's data`;
  }
  for (const [name, n] of Object.entries(model.networks ?? {})) if (n?.external) return `the network ${name} is external`;
  for (const kind of ['secrets', 'configs']) {
    for (const [name, o] of Object.entries(model[kind] ?? {})) {
      if (o?.external) return `${kind} ${name} is external`;
      if (o?.file && !inside(o.file)) return `${kind} ${name} is a file outside the project`;
    }
  }
  for (const [name, s] of Object.entries(model.services ?? {})) {
    if (s.external_links?.length) return `the service ${name} uses external_links`;
    for (const v of s.volumes ?? []) {
      if (v.type === 'bind' ? !inside(v.source) : !['volume', 'tmpfs'].includes(v.type)) return `the service ${name} mounts something outside the project at ${v.target}`;
      if (v.type === 'volume' && v.source && !Object.hasOwn(model.volumes ?? {}, v.source)) return `the service ${name} mounts a volume it does not declare`;
    }
    for (const e of s.env_file ?? []) if (!inside(e.path ?? e)) return `the service ${name} reads an env_file outside the project`;
    if (s.build) {
      const { context, dockerfile, additional_contexts: more } = s.build;
      if (!inside(context) || (dockerfile && !inside(path.resolve(context, dockerfile)))) return `the service ${name} is built from outside the project`;
      if (Object.values(more ?? {}).some((c) => !/^(docker-image:\/\/|service:)/.test(c) && !inside(c))) return `the service ${name} is built with a folder outside the project`;
    }
    const away = Object.entries(s.environment ?? {}).find(([, value]) => DATABASE.test(String(value)) && pointsAway(value));
    if (away) return `the service ${name} uses a database of another machine (${away[0]})`;
  }
  return null;
}

/** The machine's things that a compose holds under one name. */
function fixedOf(model, given) {
  const own = (text) => String(text).includes(TASK) || given.some((n) => String(text).includes(n));
  const services = Object.values(model.services ?? {});
  const alone = services.some((s) => s.container_name && !own(s.container_name))
    || Object.entries(model.networks ?? {}).some(([, n]) => (n?.name && !own(n.name)) || n?.ipam?.config?.length);
  const ports = services.flatMap((s) => (s.ports ?? []).flatMap((p) => {
    const [from, to] = String(p.published ?? '').split('-').map(Number);
    // More than one for a single port inside: docker looks for a free one.
    return !from || p.protocol === 'udp' || to ? [] : [from];
  }));
  return { alone, ports: [...new Set(ports)] };
}

/**
 * Reads what a recipe's commands would run and use, in `dir`, a copy of the commit.
 * What two tasks cannot share is the board's to say: `oneAtATime` and a docker
 * service's `usesPorts` are set here, whatever the model wrote.
 *
 * @param {object} stack one that `dockerProblem` accepts
 * @param {string} dir
 * @param {{ links?: string[], exec?: typeof run }} [options] `links`: the paths that are links in the repository
 * @returns {Promise<{ stack: object } | { problem: string }>}
 */
export async function guardRecipe({ oneAtATime: _said, ...stack }, dir, { links = [], exec = run } = {}) {
  const inside = (file) => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
    const rel = path.relative(dir, file).replaceAll('\\', '/');
    return !leaves(rel) && !links.some((l) => rel === l || rel.startsWith(`${l}/`));
  };
  const packages = await packagesOf(dir);
  for (const { at, command, cwd } of commandsOf(stack)) {
    const rest = partsOf(command).filter((part) => !namesEngine(part)).join(' && ');
    const why = await hiddenEngine(dir, rest, cwd, packages);
    if (why) return { problem: `${at}: ${why}` };
  }

  const names = Object.keys(stack.services);
  const portOf = (name) => stack.services[name]?.fixedPort ?? FIRST_PORT + names.indexOf(name);
  const given = names.map((n) => FIRST_PORT + names.indexOf(n));
  const services = { ...stack.services };
  let alone = false;
  for (const call of callsOf(stack)) {
    const no = (why) => ({ problem: `service ${call.name}: ${why}. The board does not start a compose file that does; use another one, or only the services that do not` });
    const spec = stack.services[call.name];
    const folder = path.join(dir, call.cwd);
    for (const file of call.files) {
      const full = path.join(folder, file);
      if (!inside(full) || !(await lstat(full).catch(() => null))?.isFile()) return { problem: `service ${call.name}: ${file} is not a file of the project` };
      if (joinsFiles(await readFile(full, 'utf8'))) return no(`${file} joins other files (include or extends)`);
    }
    const env = Object.fromEntries(Object.entries({ ...(spec.portEnv ? { [spec.portEnv]: '{port}' } : {}), ...spec.env }).map(([k, v]) => [k, String(v)
      .replace(/\{port(?::([^{}]+))?\}/g, (_, other) => portOf(other ?? call.name)).replace(/\{value:\w+\}/g, VALUE).replaceAll('{task}', TASK)]));
    const read = async (services_, ...how) => {
      const args = ['compose', '-p', TASK, ...call.files.flatMap((f) => ['-f', f]), ...call.profiles.flatMap((p) => ['--profile', p]), 'config', '--no-env-resolution', ...how, '--format', 'json', ...services_];
      const r = await exec('docker', args, { cwd: folder, env: { ...withoutOwn(), ...env }, timeoutMs: 20_000 });
      if (r.code === -1) return { problem: 'docker is not installed on this machine: start the application without it' };
      try { if (r.ok) return { model: JSON.parse(r.stdout) }; } catch { /* said below */ }
      return { problem: `service ${call.name}: docker cannot read ${call.files.join(', ')}: ${r.stderr.split(/\r?\n/).filter((l) => l && !/level=warning/.test(l)).join(' ').slice(0, 300)}` };
    };
    const { model, problem } = await read(call.services);
    if (problem) return { problem };
    const models = [model];
    for (const { services: used } of call.then) {
      const other = await read(used);
      if (other.problem) return other;
      models.push(other.model);
    }
    for (const m of models) {
      const why = hidden(m) ? 'a hidden value decides a name, a folder or a port in it' : reach(m, inside);
      if (why) return no(why);
    }
    // A command that writes the .env that compose reads could change what was just looked at.
    if (commandsOf(stack).some((c) => wordsOf(c.command).some((w) => /(^|[\\/])\.env$/.test(w)))) {
      for (const list of [call.services, ...call.then.map((c) => c.services)]) {
        const raw = await read(list, '--no-interpolate');
        if (raw.problem) return raw;
        const open = [...settings(raw.model).matchAll(/\$\{?(\w+)/g)].map((m) => m[1]).find((name) => !Object.hasOwn(env, name));
        if (open) return { problem: `service ${call.name}: ${open} decides a name, a folder or a port of its compose file: set it in env, not in a .env` };
      }
    }

    const fixed = fixedOf(model, given);
    alone ||= fixed.alone;
    const more = fixed.ports.filter((p) => !given.includes(p) && p !== spec.fixedPort);
    // Nothing after docker in its command: what answers is a container.
    if (namesEngine(partsOf(spec.command).at(-1)) && !fixed.ports.includes(portOf(call.name))) {
      if (more.length !== 1) return { problem: `service ${call.name}: its compose file publishes ${more.join(', ') || 'no port'}; "fixedPort" has to say which one is the page, or a variable of the file has to take {port}` };
      services[call.name] = { ...spec, fixedPort: more[0] };
    }
    const { usesPorts: _uses, ...bare } = services[call.name];
    const uses = more.filter((p) => p !== bare.fixedPort).sort((a, b) => a - b);
    // An image with a fixed name is somebody else's too: this build gets its own.
    const images = ownImages({ services: Object.assign({}, ...models.map((m) => m.services)) });
    const command = images ? bare.command.replace(/docker compose -p \{task\}(?: (?:-f|--file|--profile) \S+)+ (?=up |run )/g, (start) => `${images}${start}-f - `) : bare.command;
    services[call.name] = { ...bare, command, ...(uses.length ? { usesPorts: uses } : {}) };
  }
  return { stack: { ...stack, ...(alone ? { oneAtATime: true } : {}), services } };
}
