import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { run } from './exec.js';
import { secretsIn } from './recipefile.js';

/**
 * A project's compose file as the way to start it. `readCompose` finds and reads
 * it with docker's own reader, which runs nothing of the project; `composeRecipe`
 * turns it into a start recipe, or says why it cannot. Neither says that anything
 * works: only a trial does. No value found in a file is answered, except harmless
 * ones a recipe needs.
 *
 * @module composestart
 */

const STANDARD = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const VARIANT = /^(docker-)?compose[.-](dev|development|local|e2e|full|all|app|stack|demo)\.ya?ml$/i;
/** Folders whose compose is not how the app starts. */
const ELSEWHERE = /(^|\/)(bench\w*|pocs?|deploy|tools?|legacy|tests?|examples?|docs?|node_modules|\.[^/]+)\//i;
const MAX_FILES = 6;
const MINUTES = 40;

const STORE = /(postgres|pgvector|postgis|mysql|mariadb|mongo|redis|valkey|mssql|oracle|cassandra|elasticsearch|opensearch|chroma|qdrant|minio|seaweedfs|rustfs|rabbitmq|kafka|nats)|(^|[-_])(db|database)($|[-_])/i;
const TOOL = /(grafana|tempo|loki|lgtm|otel|opentelemetry|prometheus|jaeger|zipkin|mailpit|mailhog|smtp|adminer|phpmyadmin|pgadmin|k6|playwright|toxiproxy|keycloak|ollama|storybook)/i;
const PROXY = /(^|[-_/])(nginx|caddy|traefik|haproxy|envoy|httpd|proxy|gateway|edge|ingress)($|[-_])/i;
const FRONT = /(^|[-_])(web|webapp|front|frontend|fe|ui|client|spa|portal|dashboard)($|[-_])/i;
const ONE_SHOT = /(^|[-_])(migrat\w*|migrar\w*|seed\w*|init|setup|tests?|semilla)($|[-_])/i;

const slash = (p) => p.replaceAll('\\', '/');
/** `${NAME:-x}` says x when nobody sets it. */
const orDefault = (text) => text.replace(/^\$\{\w+:?-([^${}]*)\}$/, '$1');
const uniq = (list) => [...new Set(list)];
/** A path that can stand in a command as it is, in cmd and in sh. */
export const plainPath = (p) => /^[\w./-]+$/.test(p) && !p.startsWith('-');

/** Whether a text names a server that is not this machine nor a neighbour of the same compose. */
export function pointsAway(text) {
  const local = (host) => !host.includes('.') || /^(127\.|0\.0\.0\.0$)|(^|\.)(localhost|local|test|internal)$/i.test(host);
  const hosts = [...String(text).matchAll(/:\/\/(?:[^/\s@"']*@)?([\w.-]+)/g)].map((m) => m[1]);
  const bare = /^([\w-]+(?:\.[\w-]+)+)(?::\d+)?$/.exec(String(text).trim());
  if (bare && (/^\d+(\.\d+){3}$/.test(bare[1]) || /\.[a-z]{2,}$/i.test(bare[1]))) hosts.push(bare[1]);
  return hosts.some((h) => !local(h));
}

/** `NAME=value` lines, quotes off. */
function envLines(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1.*$/, '$2').replace(/(^|\s)#.*$/, '').trim();
  }
  return out;
}

/**
 * The variables a text of the model takes: name -> `optional` (it has a default).
 * `$$` is a literal dollar.
 */
function variablesOf(text) {
  const out = new Map();
  for (const m of text.replaceAll('$$', '').matchAll(/\$(?:\{([A-Za-z_]\w*)(:?[-+?])?|([A-Za-z_]\w*))/g)) {
    const optional = /[-+]/.test(m[2] ?? '');
    const name = m[1] ?? m[3];
    out.set(name, { optional: optional && (out.get(name)?.optional ?? true), strict: /\?/.test(m[2] ?? '') || Boolean(out.get(name)?.strict) });
  }
  return out;
}

/** `ip:published:target/proto`, whose parts may be variables with colons of their own. */
function portOf(p) {
  let ip; let published; let target; let udp;
  if (typeof p === 'string') {
    const [address, proto] = p.split(/\/(?=\w+$)/);
    const parts = address.match(/(?:\$\{[^}]*\}|\[[^\]]*\]|[^:])+/g) ?? [];
    target = parts.at(-1); published = parts.at(-2); ip = parts.at(-3); udp = proto === 'udp';
  } else {
    ({ host_ip: ip, published, target } = p);
    udp = p.protocol === 'udp';
  }
  if (published === undefined || published === '' || udp) return null;
  const v = /^\$(?:\{([A-Za-z_]\w*)(?::?-(\d+))?\}|([A-Za-z_]\w*))$/.exec(String(published));
  const at = { target: Number(target) || null, loopback: /^(127\.|\[?::1)/.test(ip ?? '') };
  if (v) return { ...at, name: v[1] ?? v[3], number: v[2] ? Number(v[2]) : null };
  const range = /^(\d+)(?:-(\d+))?$/.exec(String(published));
  if (!range) return { ...at, odd: true };
  // `8000-9000:80`: docker looks for a free one, nothing is held.
  if (range[2] && !String(target).includes('-')) return null;
  const from = Number(range[1]);
  return { ...at, number: from, more: range[2] ? Array.from({ length: Math.min(200, Number(range[2]) - from) }, (_, i) => from + 1 + i) : [] };
}

/** Another file joined to this one: docker would fetch it, from the network even. */
export const joinsFiles = (text) => {
  const bare = text.replace(/^\s*#.*$/gm, '');
  return /(^|[\s{,])["']?include["']?\s*:/.test(bare) || /\\[xuU]/.test(bare)
    || (/(^|[\s{,])["']?extends["']?\s*:/.test(bare) && /(^|[\s{,])["']?file["']?\s*:/.test(bare));
};

/** On unless it is written off; a variable may turn it on. */
const isOn = (v) => (Array.isArray(v) || (v && typeof v === 'object') ? Object.keys(v).length > 0 : Boolean(v) && String(v) !== 'false');
/** What docker gives every container: a file that drops all of them adds some back. */
const USUAL_CAPS = /^(CAP_)?(AUDIT_WRITE|CHOWN|DAC_OVERRIDE|FOWNER|FSETID|KILL|MKNOD|NET_BIND_SERVICE|NET_RAW|SETFCAP|SETGID|SETPCAP|SETUID|SYS_CHROOT)$/i;
/** Another container's or this machine's own, or a variable that may say so. */
const elsewhere = (v) => /^(host$|container:)|\$/.test(String(v ?? ''));

/**
 * What a compose asks for that reaches past its own containers, into this
 * machine: `[{ service, what }]`, empty when nothing. Paths are looked at apart.
 */
export function risksOf(model, names = Object.keys(model.services ?? {})) {
  const out = [];
  for (const service of names) {
    const s = model.services[service];
    const found = [
      ...['privileged', 'devices', 'device_cgroup_rules', 'use_api_socket', 'provider', 'credential_spec', 'runtime', 'cgroup_parent'].filter((k) => isOn(s[k])),
      ...((s.cap_add ?? []).some((c) => !USUAL_CAPS.test(c)) ? ['cap_add'] : []),
      ...['network_mode', 'pid', 'ipc', 'uts', 'userns_mode', 'cgroup'].filter((k) => elsewhere(s[k])),
      ...(s.security_opt ?? []).some((o) => /unconfined|disable|\$/.test(o)) ? ['security_opt'] : [],
      ...(s.volumes_from ?? []).some(elsewhere) ? ['volumes_from'] : [],
      ...['privileged', 'entitlements', 'ssh'].filter((k) => isOn(s.build?.[k])).map((k) => `build.${k}`),
      ...(elsewhere(s.build?.network) ? ['build.network'] : []),
    ];
    for (const v of s.volumes ?? []) {
      const source = String(v.source ?? v);
      if (/docker(\.raw)?\.sock|docker_engine/i.test(source)) found.push('docker.sock');
      else if (['npipe', 'cluster', 'image'].includes(v.type)) found.push(`volumes: ${v.type}`);
      const volume = model.volumes?.[source.replace(/:.*$/, '')];
      if (isOn(volume?.driver_opts) || (volume?.driver && volume.driver !== 'local')) found.push('driver_opts');
    }
    out.push(...uniq(found).map((what) => ({ service, what })));
  }
  return out;
}

/**
 * The start of a command that gives each task's build a name of its own, or ''.
 * With the name the file fixes, a build would take that tag from whoever has it:
 * another task, or an image the person made by hand. It is piped as one more
 * compose file, written so that cmd and sh echo the same.
 *
 * @param {object} model
 * @param {string[]} [names] the services that start.
 */
export function ownImages(model, names = Object.keys(model.services ?? {})) {
  const of = (n) => model.services[n];
  const maker = new Map();
  for (const n of names) if (of(n).build && of(n).image && !maker.has(of(n).image)) maker.set(of(n).image, n);
  const lines = names.filter((n) => maker.has(of(n).image)).map((n) => `${n}: {image: {task}-${maker.get(of(n).image).toLowerCase()}}`);
  return lines.length ? `echo {services: {${lines.join(', ')}}} | ` : '';
}

// ---- reading

/** Reads one file: `{ model }` or `{ problem }`. */
async function readOne(repoPath, file, fronts, exec) {
  const fail = (code, params = {}) => ({ file, problem: { code, params, file } });
  if (!plainPath(file)) return fail('compose_path');
  const full = path.join(repoPath, file);
  try {
    if (!(await lstat(full)).isFile()) return fail('compose_path');
    if (joinsFiles(await readFile(full, 'utf8'))) return fail('compose_include');
  } catch { return fail('compose_unreadable'); }
  const r = await exec('docker', ['compose', '-f', full, 'config', '--no-interpolate', '--no-env-resolution', '--format', 'json'], { cwd: repoPath, timeoutMs: 15_000 });
  if (!r.ok) return fail(r.code === -1 ? 'docker_missing' : 'compose_unreadable');
  let model;
  try { model = JSON.parse(r.stdout); } catch { return fail('compose_unreadable'); }

  const inside = (p) => {
    if (typeof p !== 'string' || p.includes('$')) return null;
    if (/^[\w+.-]{2,}:\/\/|^git@/.test(p)) return undefined;
    const rel = path.relative(repoPath, path.resolve(repoPath, path.dirname(file), p));
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? undefined : slash(rel) || '.';
  };
  const built = new Set(Object.values(model.services ?? {}).filter((s) => s.build && s.image).map((s) => s.image));
  const services = Object.entries(model.services ?? {}).map(([name, s]) => {
    const context = s.build ? inside(s.build.context) : null;
    const named = orDefault(slash(String(s.build?.dockerfile ?? '')));
    const dockerfile = context && named && !named.includes('$') && !s.build.dockerfile_inline ? path.posix.join(context, named) : null;
    const dirs = [context, dockerfile && path.posix.dirname(dockerfile)].filter(Boolean);
    // The most specific folder: a build of the whole repository says it in its Dockerfile's.
    const dir = dirs.filter((d) => d !== '.').at(-1) ?? dirs[0] ?? null;
    const front = fronts.find((f) => dirs.includes(f.dir) && (f.dir !== '.' || dirs.every((d) => d === '.')));
    const image = s.build ? '' : String(s.image ?? '').replace(/[@:][^/]*$/, '');
    const oneShot = s.restart === 'no' || ONE_SHOT.test(name);
    let role = 'other';
    if (oneShot) role = 'other';
    else if (front) role = 'front';
    else if (STORE.test(name) || STORE.test(image)) role = 'db';
    else if (TOOL.test(name) || TOOL.test(image)) role = 'other';
    else if (PROXY.test(name) || PROXY.test(image)) role = 'proxy';
    else if (s.build && FRONT.test(name)) role = 'front';
    else if (s.build || built.has(s.image)) role = 'back';
    return { name, spec: s, role, oneShot, dir: front?.dir ?? dir, label: front?.label ?? name, context, dockerfile, profiles: s.profiles ?? [], ports: (s.ports ?? []).map(portOf).filter(Boolean) };
  });

  // What starts: the services with no profile, or those plus the one profile that has the page.
  const activeWith = (profile) => services.filter((s) => !s.profiles.length || s.profiles.includes(profile));
  const pagesOf = (list) => {
    const web = list.filter((s) => s.role === 'front');
    // A proxy as it was downloaded, with nothing of the project behind it, serves no page of it.
    const proxies = list.filter((s) => s.role === 'proxy' && s.ports.length && (s.spec.build || list.some((o) => o.role === 'front' || o.role === 'back')));
    // A proxy in front of nothing but an API does not bring the page of a front the project has.
    if (proxies.length && (web.length || !fronts.length)) return proxies.map((s) => ({ ...s, dir: web.length === 1 ? web[0].dir : null, label: web.length === 1 ? web[0].label : s.label }));
    // Built from a folder that is none of the fronts found: which one it brings is not known.
    return web.filter((s) => s.ports.length).map((s) => (fronts.some((f) => f.dir === s.dir) ? s : { ...s, dir: null }));
  };
  let profile = null;
  if (!activeWith(null).some((s) => s.role === 'front' || s.role === 'proxy')) {
    profile = uniq(services.flatMap((s) => s.profiles)).find((p) => plainPath(p) && pagesOf(activeWith(p)).length) ?? null;
  }
  const active = activeWith(profile);
  const pages = pagesOf(active);
  const backs = active.filter((s) => s.role === 'back' && s.ports.length);
  const brings = pages.length ? 'page' : active.some((s) => s.role === 'back') ? 'back' : active.length ? 'db' : null;
  return { file, model, services, active, profile, pages, backs, brings, inside };
}

/** The compose files that could start the project, best first. */
async function candidates(repoPath, exec) {
  const git = await exec('git', ['ls-files', '-z', '--', '*compose*.yml', '*compose*.yaml'], { cwd: repoPath, timeoutMs: 15_000 });
  const all = git.ok ? git.stdout.split('\0').filter(Boolean) : await readdir(repoPath).catch(() => []);
  const rank = (f) => {
    const at = STANDARD.indexOf(path.posix.basename(f));
    return at === -1 ? STANDARD.length : at;
  };
  const fit = all.filter((f) => !ELSEWHERE.test(f) && (rank(f) < STANDARD.length || VARIANT.test(path.posix.basename(f))));
  const root = fit.filter((f) => !f.includes('/'));
  return (root.length ? root : fit.filter((f) => f.split('/').length <= 4)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, MAX_FILES);
}

/**
 * Finds and reads the project's compose. Never throws.
 *
 * @param {string} repoPath
 * @param {{ file?: string, fronts?: { dir: string, label: string }[], exec?: typeof run }} [options]
 *   `file`: the one the person chose; `fronts`: the fronts found by the scan.
 */
export async function readCompose(repoPath, { file, fronts = [], exec = run } = {}) {
  const none = { docker: 'ok', files: [], file: null, ask: false, problem: null, services: [], pages: [], brings: null, private: null };
  try {
    const found = await candidates(repoPath, exec);
    if (!found.length) return none;
    const [ps, ...read] = await Promise.all([
      exec('docker', ['ps', '-a', '--format', '{{.Names}}'], { cwd: repoPath, timeoutMs: 10_000 }),
      ...found.map((f) => readOne(repoPath, f, fronts, exec)),
    ]);
    const whole = read.filter((r) => r.brings === 'page' && !r.profile);
    const chosen = read.find((r) => r.file === file);
    const one = chosen ?? whole[0] ?? ['page', 'back', 'db'].map((b) => read.find((r) => r.brings === b)).find(Boolean) ?? read[0];
    const facts = one.problem ? null : await lookAround(repoPath, one, exec);
    return {
      docker: ps.ok ? 'ok' : ps.code === -1 ? 'missing' : 'stopped',
      files: found.map((f) => ({ value: f, label: f })),
      file: one.file,
      ask: !chosen && whole.length > 1,
      problem: one.problem ?? null,
      services: (one.active ?? []).map(({ name, role, dir, label }) => ({ name, role, dir, label })),
      pages: (one.pages ?? []).map(({ name, dir, label }) => ({ service: name, dir, label })),
      brings: one.brings ?? null,
      private: facts && { ...one, ...facts, names: ps.ok ? ps.stdout.split(/\r?\n/).filter(Boolean) : [] },
    };
  } catch (e) {
    return { ...none, problem: { code: 'compose_unreadable', params: {}, file: file ?? null }, error: e.message };
  }
}

/** What the recipe has to know of the files around: which are in the repository, and the example values. */
async function lookAround(repoPath, one, exec) {
  const git = await exec('git', ['ls-files', '-z'], { cwd: repoPath, timeoutMs: 15_000 });
  const tracked = git.ok ? new Set(git.stdout.split('\0').filter(Boolean)) : null;
  // A task and a trial see what is in the repository, not what this folder happens to hold.
  const folders = tracked && new Set([...tracked].flatMap((f) => f.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  const has = (rel) => (tracked ? rel === '.' || tracked.has(rel) || folders.has(rel) : null);
  const read = async (rel) => envLines(await readFile(path.join(repoPath, rel), 'utf8').catch(() => ''));
  const base = path.posix.dirname(one.file);
  const at = (name) => path.posix.join(base, name);
  const exampleOf = (rel) => [`${rel}.example`, `${rel}.sample`, `${rel}.template`, `${rel}.dist`].find((f) => has(f)) ?? null;

  const envFiles = [];
  for (const s of one.active) {
    for (const e of [s.spec.env_file ?? []].flat()) {
      const rel = one.inside(e.path ?? e);
      if (!rel) { envFiles.push({ outside: true }); continue; }
      if ((e.required ?? true) === false || has(rel) !== false || envFiles.some((x) => x.file === rel)) continue;
      const example = exampleOf(rel);
      const ignored = (await exec('git', ['check-ignore', '-q', '--no-index', rel], { cwd: repoPath, timeoutMs: 10_000 })).ok;
      envFiles.push({ file: rel, example, ignored, values: example ? await read(example) : {} });
    }
  }
  const example = exampleOf(at('.env')) ?? exampleOf('.env');
  return { has, envFiles, dotenv: has(at('.env')) ? await read(at('.env')) : {}, example: example ? { file: example, values: await read(example) } : { file: null, values: {} } };
}

// ---- the recipe

/** What a browser cannot call. Any other port may be written inside the page, so it stays where it is. */
const DATABASE_PORTS = [5432, 3306, 27017, 6379, 1433, 1521, 5672];
export const DATABASE = /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|oracle)[\w:+]*:\/\//i;
/** Blank, these stop the program that reads them. */
const NEEDED = /PASSW|SECRET|ISSUER/i;
const PLACEHOLDER = /change|cambia|your|tu[-_ ]|example|ejemplo|xxx|todo|<|>|\$/i;

/**
 * The start recipe of a compose that was read. Never throws.
 *
 * @param {Awaited<ReturnType<typeof readCompose>>} compose
 * @param {{ front?: string|null, native?: object|null, filled?: string[] }} [options]
 *   `front`: the chosen front's folder; `native`: the recipe of that front alone,
 *   used when the compose does not bring it; `filled`: names that have a value already.
 */
export function composeRecipe(compose, { front = null, native = null, filled = [] } = {}) {
  const out = { how: null, stack: null, fixedPorts: [], values: [], reasons: [], notes: [] };
  if (compose.docker !== 'ok') out.notes.push({ code: `docker_${compose.docker}`, params: {} });
  const c = compose.private;
  if (!c) {
    if (compose.problem) out.reasons.push(compose.problem);
    return out;
  }
  const reason = (code, params = {}) => out.reasons.push({ code, params, file: c.file });
  const note = (code, params = {}) => out.notes.push({ code, params });

  const page = c.pages.find((p) => front !== null && p.dir === front) ?? (front === null ? c.pages[0] : c.pages.find((p) => p.dir === null));
  const main = page ?? c.backs.find((s) => /^(api|backend|app|server)$/i.test(s.name)) ?? c.backs[0];
  if (!main) {
    if (c.active.some((s) => s.role !== 'db' && s.role !== 'other')) reason('compose_no_port');
    else reason('compose_only_infra');
    return out;
  }
  if (!page && front !== null && !native) { reason('compose_no_front'); return out; }
  const mixed = !page && Boolean(native);

  // ---- what makes it unsafe, or sure to fail
  const missing = [];
  const outside = [];
  const external = [];
  const shared = [];
  // A task and a trial get what git has, and docker would make an empty folder of the rest.
  const resolved = (p) => String(p).replace(/\$(?:\{(\w+)(?::?-([^${}]*))?\}|(\w+))/g, (all, a, otherwise, b) => c.dotenv[a ?? b] ?? otherwise ?? all);
  const check = (path_) => {
    const p = resolved(path_);
    const rel = c.inside(p);
    // With a variable still in it, where it leads is not known.
    if (!rel) outside.push(p);
    else if (c.has(rel) === false) missing.push(rel);
  };
  const own = (kind, key) => {
    const o = c.model[kind]?.[key];
    if (!o) return;
    if (o.external) external.push(o.name ?? key);
    else if (o.name && o.name !== `${c.model.name}_${key}`) {
      if (kind === 'volumes') shared.push(o.name);
      else note('compose_network_name', { name: o.name });
    }
  };
  for (const s of c.active) {
    if (s.spec.build) {
      check(s.spec.build.context);
      for (const p of Object.values(s.spec.build.additional_contexts ?? {})) if (!/^service:/.test(p)) check(String(p).replace(/^\w+=/, ''));
      if (s.dockerfile && c.has(s.dockerfile) === false) missing.push(s.dockerfile);
    }
    for (const v of s.spec.volumes ?? []) {
      const source = orDefault(String(v.source ?? (typeof v === 'string' ? v : v.target ?? '').replace(/:(?!-)[^}]*$/, '')));
      // No source and no `source:target` text: a volume without a name, which is each task's own.
      if (v.type === 'tmpfs' || (!v.source && !/:/.test(v.target ?? v))) continue;
      if (c.model.volumes?.[source]) own('volumes', source);
      else if (v.type === 'bind' || /^[./~]/.test(source)) check(source.startsWith('~') ? '/~' : source);
    }
    for (const key of Object.keys(s.spec.networks ?? {})) own('networks', key);
    for (const kind of ['secrets', 'configs']) {
      for (const used of [...s.spec[kind] ?? [], ...s.spec.build?.[kind] ?? []]) {
        const o = c.model[kind]?.[used.source ?? used];
        if (o?.external) external.push(used.source ?? used);
        else if (o?.file) check(o.file);
      }
    }
    for (const [name, value] of Object.entries(s.spec.environment ?? {})) {
      if (DATABASE.test(String(value)) && pointsAway(value)) reason('compose_remote_data', { service: s.name, name });
    }
  }
  outside.push(...c.envFiles.filter((e) => e.outside));
  const risks = risksOf(c.model, c.active.map((s) => s.name));
  if (risks.length) reason('compose_unsafe', { service: uniq(risks.map((r) => r.service)), what: uniq(risks.map((r) => r.what)) });
  if (missing.length) reason('compose_missing_file', { files: uniq(missing) });
  if (outside.length) reason('compose_outside', { count: uniq(outside).length });
  if (external.length) reason('compose_external', { names: uniq(external) });
  if (shared.length) reason('compose_shared_volume', { names: uniq(shared) });

  const steps = [];
  const dotenv = { ...c.dotenv };
  const cwd = mixed ? native.cwd ?? '.' : '.';
  const from = (file) => path.posix.relative(cwd, file);
  for (const e of c.envFiles.filter((x) => !x.outside)) {
    // An example that names a server somewhere else is never used: that line stays out.
    const away = Object.keys(e.values).filter((n) => pointsAway(e.values[n]));
    if (!e.example || !e.ignored || !plainPath(e.file) || !plainPath(e.example)) {
      reason('compose_env_file', { file: e.file, why: e.example ? 'not_ignored' : 'no_example' });
      continue;
    }
    const lines = away.length ? `.split('\\n').filter(l=>!/^\\s*(export\\s+)?(${away.join('|')})\\s*=/.test(l)).join('\\n')` : '';
    steps.push(`node -e "fs.existsSync('${from(e.file)}')||fs.writeFileSync('${from(e.file)}',fs.readFileSync('${from(e.example)}','utf8')${lines})"`);
    note('compose_env_copied', { file: e.file, example: e.example, left: away, blank: Object.keys(e.values).filter((n) => !e.values[n]) });
    for (const n of away) delete e.values[n];
    if (e.file === path.posix.join(path.posix.dirname(c.file), '.env')) Object.assign(dotenv, e.values);
  }

  // ---- ports
  const env = {};
  const spec = {};
  const uses = [];
  const text = JSON.stringify(c.active.map((s) => s.spec));
  const timesUsed = (name) => (text.match(new RegExp(`\\$\\{?${name}\\b`, 'g')) ?? []).length;
  const numberOf = (p) => p.number ?? (Number(dotenv[p.name]) || null);
  const mine = main.ports.find((p) => !p.odd && [80, 8080, 3000].includes(p.target)) ?? main.ports.find((p) => !p.odd);
  if (!mine) reason('compose_no_port');
  for (const s of c.active) {
    for (const p of s.ports) {
      if (p.odd) continue;
      const number = numberOf(p);
      if (p === mine) {
        // Mixed: the front looks for the back where its compose says.
        if (p.name && !(mixed && number)) env[p.name] = '{port}';
        else spec.fixedPort = number;
        if (p.loopback) note('compose_loopback');
        uses.push(...(p.more ?? []));
      } else if (p.name && timesUsed(p.name) === 1 && DATABASE_PORTS.includes(p.target)) {
        env[p.name] = '0';   // docker picks a free one: no page talks to a database
      } else if (number) uses.push(number, ...(p.more ?? []));
    }
  }
  if (uses.length) spec.usesPorts = uniq(uses).filter((n) => n !== spec.fixedPort).sort((a, b) => a - b);
  if (!spec.usesPorts?.length) delete spec.usesPorts;
  out.fixedPorts = [spec.fixedPort, ...(spec.usesPorts ?? [])].filter(Boolean);

  // ---- names the machine has one of
  const names = c.active.map((s) => s.spec.container_name).filter((n) => n && !n.includes('$'));
  if (names.length) note('compose_container_name', { names, taken: names.filter((n) => c.names.includes(n)) });
  const alone = names.length > 0 || out.notes.some((n) => n.code === 'compose_network_name');

  // ---- what has no value
  const stores = variablesOf(JSON.stringify(c.active.filter((s) => s.role === 'db').map((s) => s.spec)));
  for (const [name, { optional, strict }] of variablesOf(text)) {
    if (optional || env[name] !== undefined || dotenv[name]) continue;
    const example = c.example.values[name];
    if (example && !pointsAway(example) && !PLACEHOLDER.test(example) && !secretsIn({ env: { [name]: example } }).length) { env[name] = example; continue; }
    // A blank in the example and no demand in the compose: it may stay blank.
    if (example === '' && !strict && !NEEDED.test(name) && !stores.has(name)) continue;
    env[name] = `{value:${name}}`;
    out.values.push({ name, file: example === undefined ? null : c.example.file, filled: filled.includes(name) });
  }

  if (out.reasons.length) return out;
  const completed = new Set(c.active.flatMap((s) => Object.entries(s.spec.depends_on ?? {}).filter(([, d]) => d.condition === 'service_completed_successfully').map(([n]) => n)));
  // `--wait` takes for a failure the clean end of a service nobody waits for.
  const wait = c.active.every((s) => !s.oneShot || completed.has(s.name));
  const launcher = `docker compose -p {task} -f ${from(c.file)}${c.profile ? ` --profile ${c.profile}` : ''}`;
  const images = ownImages(c.model, c.active.map((s) => s.name));
  const service = {
    label: main.label,
    command: `${images}${launcher}${images && ' -f -'} up -d --build${wait ? ' --wait' : ''}`,
    stopCommand: `${launcher} down`,
    stopTimeoutSeconds: 180,
    ...(page ? { healthPath: '/' } : { healthAny: true }),
    ...spec,
    ...(Object.keys(env).length ? { env } : {}),
  };
  if (!page && !mixed) note('compose_api_only');
  out.how = mixed ? 'mixed' : 'compose';
  const build = [...steps, ...(mixed && native.buildCommand ? [native.buildCommand] : [])].join(' && ');
  out.stack = {
    ...(mixed ? native : {}),
    ...(build ? { buildCommand: build } : {}),
    healthTimeoutMinutes: MINUTES,
    // `--wait` says nothing of a service with no health check: the board asks its address.
    requireHealthy: true,
    ...(alone ? { oneAtATime: true } : {}),
    primary: mixed ? native.primary ?? Object.keys(native.services)[0] : 'web',
    services: mixed ? { compose: service, ...native.services } : { web: service },
  };
  if (mixed) out.fixedPorts = uniq([...out.fixedPorts, ...Object.values(native.services).map((s) => s.fixedPort).filter(Boolean)]);
  return out;
}
