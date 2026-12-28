import { lstatSync, realpathSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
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
export const DATABASE = /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|oracle)[\w:+]*:\/\//i;

/** `extends` of a service of the same file, on one line or in a block with nothing else in it. */
const OWN_EXTENDS = /(^|[\s{,])extends[ \t]*:[ \t]*(?:[\w.-]+[ \t]*(?=[\n,}]|$)|\{[ \t]*service[ \t]*:[ \t]*[\w.-]+[ \t]*\}|\n([ \t]+)service[ \t]*:[ \t]*[\w.-]+[ \t]*(?=\n(?!\2)|$))/g;
/**
 * Another file joined to this one: docker would fetch it, from the network even,
 * just to read it. The key may be written in ways that hide it (an escape, an
 * alias, base64, UTF-16), and those are refused too.
 */
export const joinsFiles = (text) => {
  if (/\0|\uFFFD/.test(text)) return true;
  const bare = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^[ \t]*#.*$/gm, '').replace(/\n(?:[ \t]*\n)+/g, '\n').replace(OWN_EXTENDS, '$1');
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

// ---- before a start

const refuse = (code, info, message) => Object.assign(new Error(message), { code, info });
/** Global options of `docker compose` with a value, and those of `up` and `run`. */
const WITH_VALUE = /^(-f|--file|-p|--project-name|--profile|--env-file|--project-directory|--ansi|--progress|--parallel)$/;
const UP_VALUE = /^(-t|--timeout|--wait-timeout|--scale|--pull|--exit-code-from|--attach|--no-attach)$/;
/** The verbs that make no container: what they act on was looked at when it started. */
const HARMLESS = /^(down|stop|kill|rm|exec|logs|ps|ls|wait|pull|config|version|images|top|port|events|cp|restart|pause|unpause)$/;
/** What docker reads when no `-f` says it. */
const DEFAULTS = ['compose', 'docker-compose'].flatMap((n) => ['yaml', 'yml'].flatMap((x) => [`${n}.${x}`, `${n}.override.${x}`]));

/**
 * Each `docker compose` in a command that will make containers, as the command
 * that asks docker what it would do: `[{ ask, dir, files }]`. Null when one
 * cannot be read: nobody could say what it starts.
 */
export function asksOf(command, cwd) {
  const asks = [];
  let dir = cwd;
  let setsEnv = false;
  for (const part of command.split(/&&|\|\||[;&\r\n]/).map((s) => s.trim())) {
    const cd = /^(?:cd|chdir|pushd)\s+(?:\/d\s+)?("[^"]*"|\S+)$/i.exec(part);
    if (cd) { dir = path.resolve(dir, cd[1].replaceAll('"', '')); continue; }
    if (/^(set|export|setx)\s|^\w+=/i.test(part)) setsEnv = true;
    if (!/\bdocker(\.exe)?[ -]compose\b/i.test(part)) continue;
    const [, piped = '', engine, rest] = /^(echo \{services: \{[\w.:{}, -]*\}\} \| )?(docker[ -]compose)\s+(.*)$/.exec(part) ?? [];
    if (!engine || setsEnv || /[|<>`$%^]/.test(rest)) return null;
    const words = rest.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
    const files = [];
    let at = 0;
    for (; words[at]?.startsWith('-'); at += 1) {
      const [flag, value] = words[at].split(/=(.*)/s);
      const said = value ?? (WITH_VALUE.test(flag) ? words[at += 1] : undefined);
      if (flag === '-f' || flag === '--file') files.push(String(said).replace(/["']/g, ''));
    }
    const verb = words[at];
    if (!verb) return null;
    if (HARMLESS.test(verb)) continue;
    const services = [];
    const more = words.slice(at + 1);
    if (verb === 'run') services.push(...more.filter((w) => !w.startsWith('-')).slice(0, 1));
    else if (verb === 'up') for (let i = 0; i < more.length; i += 1) { if (UP_VALUE.test(more[i])) i += 1; else if (!more[i].startsWith('-')) services.push(more[i]); }
    asks.push({ dir, files, ask: `${piped}${[engine, ...words.slice(0, at), 'config', '--no-env-resolution', '--format', 'json', ...services].join(' ')}` });
  }
  return asks;
}

/**
 * Asks docker what a command of a recipe would start, right before it does, and
 * throws (`code`, `info`) when that reaches out of the task's folder, or when it
 * cannot be told. Docker only reads: nothing is made. A command with no
 * `docker compose` in it is not looked at.
 *
 * @param {import('./machine.js').LocalMachine} machine
 * @param {{ command: string, cwd: string, env: object, root: string, signal?: AbortSignal }} start
 *   the same command, folder and environment as the start; `root`: the task's folder
 */
export async function checkStart(machine, { command, cwd, env, root, signal }) {
  const unread = (why) => refuse('compose_unreadable', { file: 'compose' }, `the compose file was not started, it could not be checked: ${why}`);
  const asks = asksOf(command, cwd);
  if (!asks) throw unread('the board does not understand the docker command');
  const inside = insideOf(root);
  for (const { ask, dir, files } of asks) {
    const said = files.filter((f) => f !== '-').map((f) => path.resolve(dir, f));
    const there = said.length ? said : DEFAULTS.map((f) => path.join(dir, f));
    let read = 0;
    for (const full of there) {
      if (!said.length && !(await lstat(full).catch(() => null))) continue;
      const file = path.relative(root, full).replaceAll('\\', '/');
      if (!inside(full)) throw refuse('compose_outside', { file }, `${file} is outside the task's folder`);
      let text;
      try { text = await readFile(full, 'utf8'); } catch (e) { throw refuse('compose_unreadable', { file }, `${file} cannot be read: ${e.code}`); }
      if (joinsFiles(text)) throw refuse('compose_include', { file }, `${file} joins other files (include or extends), or is written in a way that could hide it`);
      read += 1;
    }
    if (!read) throw unread('there is no compose file in its folder');
    const file = there.map((f) => path.relative(root, f).replaceAll('\\', '/'))[0];
    const r = await machine.shell(ask, { cwd: dir, env, timeoutMs: 30_000, signal });
    let model;
    try { model = r.ok ? JSON.parse(r.stdout) : null; } catch { /* said below */ }
    if (!model?.services) {
      const why = String(r.stderr ?? '').split(/\r?\n/).filter((l) => l.trim() && !/level=warning/.test(l)).join(' ').slice(-300);
      throw refuse('compose_unreadable', { file }, `docker cannot read ${file}: ${why || `code ${r.code}`}`);
    }
    // A name the file fixes for what it builds is taken from whoever has it.
    const [named] = Object.entries(model.services).find(([, s]) => s.build && s.image && !s.image.startsWith(`${model.name}-`)) ?? [];
    const no = reachOf(model, inside) ?? (named && { code: 'compose_unsafe', params: { service: named, what: 'image' }, why: `the service ${named} gives what it builds a name that others may use (${model.services[named].image})` });
    if (no) throw refuse(no.code, { ...no.params, file }, `${file} was not started: ${no.why}`);
  }
}
