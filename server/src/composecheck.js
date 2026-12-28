import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * What a compose file may not reach: this machine, or anybody else's data. One
 * list for the three that ask: the reading of a project (`composestart.js`), an
 * AI's recipe (`composeguard.js`) and every start (`checkStart`). Only the last
 * one decides: it looks at what docker resolves with the same words, folder and
 * environment as the `up` that follows, so neither a variable of the machine nor
 * a branch that changed the file since the recipe was saved gets past it.
 *
 * @module composecheck
 */

/** Whether a text names a server that is not this machine nor a neighbour of the same compose. */
export function pointsAway(text) {
  const local = (host) => !host.includes('.') || /^(127\.|0\.0\.0\.0$)|(^|\.)(localhost|local|test|internal)$/i.test(host);
  const hosts = [...String(text).matchAll(/:\/\/(?:[^/\s@"']*@)?([\w.-]+)/g)].map((m) => m[1]);
  const bare = /^([\w-]+(?:\.[\w-]+)+)(?::\d+)?$/.exec(String(text).trim());
  if (bare && (/^\d+(\.\d+){3}$/.test(bare[1]) || /\.[a-z]{2,}$/i.test(bare[1]))) hosts.push(bare[1]);
  return hosts.some((h) => !local(h));
}
/** An address of a database. */
export const DATABASE = /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|oracle)[\w:+]*:\/\//i;

/** `NAME=value` lines, quotes off. */
export function envLines(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1.*$/, '$2').replace(/(^|\s)#.*$/, '').trim();
  }
  return out;
}

/** The variable of an environment file that names a database of another machine, unless `environment` says it anew. */
export const remoteIn = (values, over = {}) => Object.keys(values).find((n) => DATABASE.test(values[n]) && pointsAway(values[n]) && !Object.hasOwn(over ?? {}, n));

/** `extends` of a service of the same file, on one line or in a block with nothing else in it. */
const OWN_EXTENDS = /(^|[\s{,])extends[ \t]*:[ \t]*(?:[\w.-]+[ \t]*(?=[\n,}]|$)|\{[ \t]*service[ \t]*:[ \t]*[\w.-]+[ \t]*\}|\n([ \t]+)service[ \t]*:[ \t]*[\w.-]+[ \t]*(?=\n(?!\2)|$))/g;
/**
 * Another file joined to this one: docker would fetch it, from the network even,
 * just to read it. The key may be written in ways that hide it (an escape, an
 * alias, base64, UTF-16), and those are refused too.
 */
export const joinsFiles = (text) => {
  if (/\0|\uFFFD/.test(text)) return true;
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^[ \t]*#.*$/gm, '').replace(/\n(?:[ \t]*\n)+/g, '\n').replace(OWN_EXTENDS, '$1');
  // A container's variable may be called that. Quotes and marks could make this block another thing.
  const bare = lines.replace(/^([ ]*)environment:[ ]*\n(?:\1[ ]+[^"'&|>\n]*(?:\n|$))+/gm, '');
  return /(^|[\s{,])["']?include["']?(?:\s|#.*)*:/.test(bare)
    || /(?="(?:[^"\\]|\\[^])*\\(?:[^"\\]|\\[^])*"(?:\s|#.*)*:(?:\s|$))/.test(bare)
    || /(^|[\s{,?])\*[^\s,{}[\]]+\s+:/.test(bare) || /!!binary|!</.test(bare)
    || (/(^|[\s{,])["']?extends["']?\s*:/.test(bare) && /(^|[\s{,])["']?file["']?\s*:/.test(bare));
};

/**
 * Whether paths stay in a folder, links followed: `(absolute) => 'its/path' | null`.
 * What does not exist yet is judged by the folder it would be made in.
 */
export function insideOf(root) {
  const real = (p) => {
    try { return realpathSync.native(p); } catch (e) {
      if (e.code !== 'ENOENT' || lstatSync(p, { throwIfNoEntry: false }) || path.dirname(p) === p) throw e;
      return path.join(real(path.dirname(p)), path.basename(p));
    }
  };
  return (p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return null;
    try {
      const rel = path.relative(real(path.resolve(root)), real(path.resolve(p)));
      return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel.replaceAll('\\', '/') || '.';
    } catch { return null; }
  };
}

/** By its name, a service that does one thing and ends. */
export const ONE_SHOT = /(^|[-_])(migrat\w*|migrar\w*|seed\w*|init|setup|tests?|semilla)($|[-_])/i;

/** On unless it is written off; a variable may turn it on. */
const isOn = (v) => (Array.isArray(v) || (v && typeof v === 'object') ? Object.keys(v).length > 0 : Boolean(v) && String(v) !== 'false');
/** What docker gives every container: a file that drops all of them adds some back. */
const USUAL_CAPS = /^(CAP_)?(AUDIT_WRITE|CHOWN|DAC_OVERRIDE|FOWNER|FSETID|KILL|MKNOD|NET_BIND_SERVICE|NET_RAW|SETFCAP|SETGID|SETPCAP|SETUID|SYS_CHROOT)$/i;
/** Another container's or this machine's own, or a variable that may say so. */
const elsewhere = (v) => /^(host$|container:)|\$/i.test(String(v ?? ''));
/** Any other name is a network that exists already: somebody else's. */
const elseNetwork = (v) => v !== undefined && v !== null && v !== '' && !/^(none|bridge|default|service:[\w.-]+)$/.test(v);

/**
 * What a compose asks for that reaches past its own containers, into this
 * machine: `[{ service, what }]`, empty when nothing. Paths are looked at apart.
 */
export function risksOf(model, names = Object.keys(model.services ?? {})) {
  const out = [];
  for (const service of names) {
    const s = model.services[service];
    const found = [
      ...['privileged', 'devices', 'device_cgroup_rules', 'use_api_socket', 'provider', 'credential_spec', 'runtime', 'cgroup_parent', 'external_links'].filter((k) => isOn(s[k])),
      ...((s.cap_add ?? []).some((c) => !USUAL_CAPS.test(c)) ? ['cap_add'] : []),
      ...(elseNetwork(s.network_mode) ? ['network_mode'] : []),
      ...['pid', 'ipc', 'uts', 'userns_mode', 'cgroup'].filter((k) => elsewhere(s[k])),
      ...(s.security_opt ?? []).some((o) => /unconfined|disable|\$/.test(o)) ? ['security_opt'] : [],
      ...(s.volumes_from ?? []).some(elsewhere) ? ['volumes_from'] : [],
      ...['post_start', 'pre_stop'].filter((k) => [s[k] ?? []].flat().some((hook) => isOn(hook.privileged))),
      // Tags take a name from whoever has it, and an exported cache writes in a folder.
      ...['privileged', 'entitlements', 'ssh', 'tags', 'cache_to'].filter((k) => isOn(s.build?.[k])).map((k) => `build.${k}`),
      ...((s.build?.cache_from ?? []).some((c) => /type=local|\$/.test(c)) ? ['build.cache_from'] : []),
      ...(elseNetwork(s.build?.network) ? ['build.network'] : []),
    ];
    const nets = Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? { default: null });
    // macvlan and ipvlan put the container in the network of this machine, and options may name an interface of it.
    if (nets.some((n) => Object.keys(model.networks?.[n]?.driver_opts ?? {}).some((k) => k !== 'com.docker.network.driver.mtu') || !['bridge', '', undefined, null].includes(model.networks?.[n]?.driver))) found.push('networks.driver');
    for (const v of s.volumes ?? []) {
      const source = String(v.source ?? v);
      if (/docker(\.raw)?\.sock|docker_engine/i.test(source)) found.push('docker.sock');
      else if (['npipe', 'cluster', 'image'].includes(v.type)) found.push(`volumes: ${v.type}`);
      const volume = model.volumes?.[source.replace(/:.*$/, '')];
      if (isOn(volume?.driver_opts) || (volume?.driver && volume.driver !== 'local')) found.push('driver_opts');
    }
    out.push(...[...new Set(found)].map((what) => ({ service, what })));
  }
  return out;
}

/**
 * Why a compose that docker resolved, variables and all, may not start, or null:
 * `{ code, params, why }`, the first two for the web and the last for a log.
 *
 * @param {object} model
 * @param {(path: string) => unknown} inside whether a path stays in the project
 * @param {string} [project] the compose project it starts as
 */
export function reachOf(model, inside, project = model.name) {
  const no = (code, params, why) => ({ code, params, why });
  const outside = (why) => no('compose_outside', {}, why);
  const [risk] = risksOf(model);
  if (risk) return no('compose_unsafe', { service: risk.service, what: risk.what }, `the service ${risk.service} uses ${risk.what}`);
  for (const [name, v] of Object.entries(model.volumes ?? {})) {
    if (v?.external || (v?.name && v.name !== `${project}_${name}`)) return no('compose_shared_volume', { names: [v.name ?? name] }, `the volume ${name} has a name of its own or is external: it could be somebody else's data`);
  }
  for (const [name, n] of Object.entries(model.networks ?? {})) if (n?.external) return no('compose_external', { names: [n.name ?? name] }, `the network ${name} is external`);
  for (const kind of ['secrets', 'configs']) {
    for (const [name, o] of Object.entries(model[kind] ?? {})) {
      if (o?.external) return no('compose_external', { names: [name] }, `${kind} ${name} is external`);
      if (o?.file && !inside(o.file)) return outside(`${kind} ${name} is a file outside the project`);
    }
  }
  for (const [name, s] of Object.entries(model.services ?? {})) {
    for (const v of s.volumes ?? []) {
      if (v.type === 'bind' ? !inside(v.source) : !['volume', 'tmpfs'].includes(v.type)) return outside(`the service ${name} mounts something outside the project at ${v.target}`);
      if (v.type === 'volume' && v.source && !Object.hasOwn(model.volumes ?? {}, v.source)) return outside(`the service ${name} mounts a volume it does not declare`);
    }
    for (const kind of ['env_file', 'label_file']) for (const e of [s[kind] ?? []].flat()) if (!inside(e.path ?? e)) return outside(`the service ${name} reads an ${kind} outside the project`);
    if (s.build) {
      const { context, dockerfile, additional_contexts: more } = s.build;
      if (!inside(context) || (dockerfile && !inside(path.resolve(context, dockerfile)))) return outside(`the service ${name} is built from outside the project`);
      if (Object.values(more ?? {}).some((c) => !/^(docker-image:\/\/|service:)/.test(c) && !inside(c))) return outside(`the service ${name} is built with a folder outside the project`);
    }
    const away = Object.entries(s.environment ?? {}).find(([, value]) => DATABASE.test(String(value)) && pointsAway(value));
    if (away) return no('compose_remote_data', { service: name, name: away[0] }, `the service ${name} uses a database of another machine (${away[0]})`);
  }
  return null;
}

/**
 * Asks docker about compose files whose text is changed on the way, for what an
 * older version does not answer of the real ones. They are read as if they were
 * where the first one is.
 *
 * @param {(file: string, args: string[]) => Promise<object>} exec
 * @param {string[]} files absolute
 * @param {string[]} texts what each one says instead
 * @param {string[]} args the words after the files
 */
export async function readCopies(exec, files, texts, args) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hfsmon-compose-'));
  try {
    const copies = texts.map((_, i) => path.join(dir, `${i}.yaml`));
    for (const [i, text] of texts.entries()) await writeFile(copies[i], text, { mode: 0o600 });
    return await exec('docker', ['compose', '--project-directory', path.dirname(files[0]), ...copies.flatMap((f) => ['-f', f]), ...args]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// ---- before a start

const refuse = (code, info, message) => Object.assign(new Error(message), { code, info });

const ENGINE = /^(docker|docker-compose|podman|podman-compose|nerdctl)(\.exe)?$/i;
/** Its words as a program would see them, however they are quoted or nested. */
export const wordsOf = (part) => part.replace(/[\^"'`]/g, '').split(/[\s=(){}[\],:<>@$]+/).filter(Boolean);
export const namesEngine = (part) => wordsOf(part).some((w) => ENGINE.test(w.split(/[\\/]/).at(-1)));
/** A path that can stand in a command as it is, in cmd and in sh. */
export const plainPath = (p) => /^[\w./-]+$/.test(p) && !p.startsWith('-');

const START = 'docker compose -p {task} ';
/** What may stand beside docker in a line: it runs the project's own program, and leaves the folder and the variables of the rest as they are. */
export const PROGRAMS = ['node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'python', 'python3', 'py', 'uv', 'php', 'composer', 'java', 'mvn', 'gradle', 'dotnet'];
/** Text that cmd and sh read the same, with nothing in it that either would expand, join or send elsewhere. */
const TEXT = /^(?:"(?:[^"\\\r\n%$`]|\\(?!"))*"|\{(?:task|port(?::[\w.-]+)?)\}|[\w ./:=@,+-])+$/;
const splitLine = (command) => command.split(/&&(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((part) => part.replace(/^ +| +$/g, ''));
/** Whether a line says what it runs with no help of the shell: `dock%X%er`, `doc$@ker` or `d\ocker` name docker and nobody would see it. */
export const plainLine = (command) => splitLine(command).every((part) => TEXT.test(part));
/** The names for its images that `ownImages` pipes in as one more compose file. */
const PIPED = /^echo \{services: \{[\w.-]+: \{image: \{task\}-[\w.-]+\}(?:, [\w.-]+: \{image: \{task\}-[\w.-]+\})*\}\} \| (?=docker )/;
const UP = ['-d', '--detach', '--build', '--no-build', '--wait', '--remove-orphans', '--force-recreate', '--quiet-pull'];

/** One `docker compose`, read whole after its project's name: null when anything in it is not known. */
function readCall(text, piped) {
  if (/^ |  /.test(text)) return null;
  const words = text.match(/(?:"[^"]*"|[^" ])+/g) ?? [];
  const call = { piped, options: [], files: [], profiles: [], services: [], verb: null };
  while (['-f', '--file', '--profile'].includes(words[0])) {
    const [flag, value = ''] = words.splice(0, 2);
    // «-» is what was piped in, and comes last.
    if (value === '-' ? !piped || flag === '--profile' || ['-f', '--file'].includes(words[0]) : !plainPath(value)) return null;
    call.options.push(flag, value);
    if (flag === '--profile') call.profiles.push(value);
    else if (value !== '-') {
      if (/^(\/|~)/.test(value) || value.split('/').includes('..')) return null;
      call.files.push(value);
    }
  }
  call.verb = words.shift();
  if (!call.files.length || Boolean(piped) !== call.options.includes('-')) return null;
  if (call.verb === 'exec' || call.verb === 'run') {
    const flags = words.splice(0, Math.max(0, words.findIndex((w) => !w.startsWith('-'))));
    // What follows the service runs inside its container, which is looked at.
    const fine = flags.includes(call.verb === 'exec' ? '-T' : '--rm') && flags.every((f) => f === '-T' || (call.verb === 'run' && ['--rm', '--no-deps'].includes(f)));
    if (!fine || !/^\w[\w.-]*$/.test(words[0] ?? '') || (words.length < 2 && call.verb === 'exec') || namesEngine(words.slice(1).join(' '))) return null;
    return { ...call, services: [words[0]] };
  }
  if (call.verb !== 'up' && call.verb !== 'down') return null;
  const up = call.verb === 'up';
  let detached = !up;
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    if ((up ? word === '--wait-timeout' : ['-t', '--timeout'].includes(word)) && /^\d+$/.test(words[0] ?? '')) words.shift();
    else if (up ? UP.includes(word) : word === '--remove-orphans') detached ||= ['-d', '--detach', '--wait'].includes(word);
    else if (up && /^\w[\w.-]*$/.test(word)) call.services.push(word);
    else return null;
  }
  return detached ? call : null;
}

/**
 * The `docker compose` calls of a recipe's command, for whoever has to know what
 * it does with docker: the AI's guard, the start and the stop read it here. A line
 * is read only when every part of it, between `&&`, is known: docker in the one
 * form allowed, or a program of a short list. Anything else could change the
 * folder, the variables or the words of what comes after.
 *
 * @param {string} command as the recipe has it, `{task}` and all
 * @param {'command'|'stopCommand'|string} key whose it is; any other may not use docker
 * @returns {{ piped: string, options: string[], files: string[], profiles: string[], services: string[], verb: string, last: boolean }[] | null}
 *   none when docker has no part in it; null when it cannot be read
 */
export function dockerCalls(command, key) {
  if (!command.includes('{task}') && !namesEngine(command)) return [];
  const calls = [];
  const parts = splitLine(command);
  for (const [i, part] of parts.entries()) {
    const [piped = ''] = PIPED.exec(part) ?? [];
    const text = part.slice(piped.length);
    if (!TEXT.test(text)) return null;
    if (text.startsWith(START)) {
      const call = readCall(text.slice(START.length), piped);
      if (!call) return null;
      calls.push({ ...call, last: i === parts.length - 1 });
    } else if (piped || !PROGRAMS.includes(text.split(' ')[0]) || namesEngine(text)) return null;
  }
  const what = (call) => JSON.stringify([call.files, call.profiles]);
  // One `up` before the rest, all of the same files.
  const fine = calls.every((call, n) => what(call) === what(calls[0])
    && (key === 'command' ? (n === 0 ? call.verb === 'up' : ['exec', 'run'].includes(call.verb)) : key === 'stopCommand' && n === 0 && call.verb === 'down'));
  return fine ? calls : null;
}

/** The command that asks docker what a call would start. */
export const askOf = ({ piped, options, services }) => `${piped}${START}${[...options, 'config', '--no-env-resolution', '--format', 'json', ...services].join(' ')}`;

/**
 * Asks docker what a recipe's command would start, right before it does, and
 * throws (`code`, `info`) when that reaches out of the task's folder, or when it
 * cannot be told. Docker only reads: nothing is made. A command where docker has
 * no part is not looked at.
 *
 * @param {import('./machine.js').LocalMachine} machine
 * @param {{ command: string, stopCommand?: string, fill: (text: string) => string, cwd: string, env: object, root: string, signal?: AbortSignal }} start
 *   the recipe's own words, how its placeholders are filled, and the folder and
 *   environment of the start; `root`: the task's folder
 */
export async function checkStart(machine, { command, stopCommand = '', fill, cwd, env, root, signal }) {
  const calls = dockerCalls(command, 'command');
  if (!calls || !dockerCalls(stopCommand, 'stopCommand')) {
    throw refuse('compose_command', {}, 'nothing was started: the board only runs docker as «docker compose -p {task} -f <file> ...», alone or joined with && to ' + PROGRAMS.join(', '));
  }
  const inside = insideOf(root);
  const nameOf = (full) => path.relative(root, full).replaceAll('\\', '/');
  for (const call of calls.filter((c) => c.verb !== 'exec')) {
    const files = call.files.map((f) => path.resolve(cwd, fill(f)));
    const texts = [];
    for (const full of files) {
      const file = nameOf(full);
      if (!inside(full)) throw refuse('compose_outside', { file }, `${file} is outside the task's folder`);
      let text;
      try { text = await readFile(full, 'utf8'); } catch (e) { throw refuse('compose_unreadable', { file }, `${file} cannot be read: ${e.code}`); }
      if (joinsFiles(text)) throw refuse('compose_include', { file }, `${file} joins other files (include or extends), or is written in a way that could hide it`);
      texts.push(text);
    }
    const file = nameOf(files[0]);
    const r = await machine.shell(fill(askOf(call)), { cwd, env, timeoutMs: 30_000, signal });
    let model;
    try { model = r.ok ? JSON.parse(r.stdout) : null; } catch { /* said below */ }
    if (!model?.services) {
      const why = String(r.stderr ?? '').split(/\r?\n/).filter((l) => l.trim() && !/level=warning/.test(l)).join(' ').slice(-300);
      throw refuse('compose_unreadable', { file }, `docker cannot read ${file}: ${why || `code ${r.code}`}`);
    }
    if (!await addEnvFiles(model, files, texts, (f, args) => machine.exec(f, args, { cwd, env, timeoutMs: 30_000, signal }))) {
      throw refuse('compose_unreadable', { file }, `docker does not say which env_file ${file} reads`);
    }
    // A name the file fixes for what it builds is taken from whoever has it.
    const [named] = Object.entries(model.services).find(([, s]) => s.build && s.image && !s.image.startsWith(`${model.name}-`)) ?? [];
    const no = reachOf(model, inside)
      ?? (named && { code: 'compose_unsafe', params: { service: named, what: 'image' }, why: `the service ${named} gives what it builds a name that others may use (${model.services[named].image})` })
      ?? await remoteFile(model);
    if (no) throw refuse(no.code, { ...no.params, file }, `${file} was not started: ${no.why}`);
  }
}

/**
 * Docker compose 2 joins the values of an `env_file` to the rest and does not say
 * which files they came from. Where they are is asked again: first as written, with
 * the key under a name of its own per file, so that none hides another; then with
 * the variables filled in, by docker too. False when that cannot be told.
 */
async function addEnvFiles(model, files, texts, exec) {
  const kinds = ['env_file', 'label_file'].filter((k) => texts.some((t) => t.includes(k)) && !Object.values(model.services).some((s) => s[k]));
  if (!kinds.length) return true;
  const key = `x-${randomBytes(6).toString('hex')}`;
  const colon = randomBytes(6).toString('hex');
  const ask = async (copies, args) => {
    const r = await readCopies(exec, files, copies, [...args, '--no-env-resolution', '--format', 'json']);
    try { return r.ok ? JSON.parse(r.stdout) : {}; } catch { return {}; }
  };
  // The colon of `${X:-y}` is marked, not left out: with a blank X it is what counts.
  const copies = texts.map((t, i) => t.replace(/(?<!\w|\$|\$\{)(?:env|label)_file(?!\w)/g, `${key}-${i}-$&`).replace(/(\$\{\w+):([-?+])/g, `$1$2${colon}`));
  const { services } = await ask(copies, ['--profile', '*', 'config', '--no-interpolate']);
  if (!services) return false;
  const asWritten = (p) => String(p).replace(new RegExp(`([-?+])${colon}`, 'g'), ':$1').replace(new RegExp(`${key}-\\d+-`, 'g'), '');
  const found = Object.entries(services).flatMap(([name, s]) => kinds.flatMap((kind) => texts.flatMap((_, i) => s[`${key}-${i}-${kind}`] ?? [])
    .map((e) => ({ name, kind, as: asWritten(e.path ?? e) }))));
  const { 'x-paths': paths } = await ask([JSON.stringify({ services: { a: { image: 'a' } }, 'x-paths': found.map((f) => f.as) })], ['config']);
  if (paths?.length !== found.length) return false;
  for (const [i, { name, kind }] of found.entries()) ((model.services[name] ??= {})[kind] ??= []).push(path.resolve(path.dirname(files[0]), paths[i].replace(/^~/, '/~')));
  return true;
}

/** A database of another machine named in an env_file, which docker did not write out. Only its name is said. */
async function remoteFile(model) {
  for (const [service, s] of Object.entries(model.services)) {
    for (const e of s.env_file ?? []) {
      const name = remoteIn(envLines(await readFile(e.path ?? e, 'utf8').catch(() => '')), s.environment);
      if (name) return { code: 'compose_remote_data', params: { service, name }, why: `the service ${service} uses a database of another machine (${name})` };
    }
  }
  return null;
}
