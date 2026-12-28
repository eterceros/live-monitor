import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeTreeReported } from './teardown.mjs';
import { asksOf, checkStart, joinsFiles } from '../src/composecheck.js';
import { composeRecipe, readCompose } from '../src/composestart.js';
import { run, runShell } from '../src/exec.js';

/**
 * What a compose file asks for, as the real `docker compose config` resolves it:
 * models written by hand said `bind` where docker says `volume`. It only reads:
 * nothing starts, and it needs no docker running.
 */
const DIR = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hfsmon-composecheck-')));
after(() => removeTreeReported('composecheck', DIR));
const skip = spawnSync('docker', ['compose', 'version']).status === 0 ? false : 'there is no docker compose here';
const OUTSIDE = DIR.replaceAll('\\', '/');

let n = 0;
/** A git project with a compose file whose `web` service has `lines`, and `more` after the services. */
function project(lines, more = '', files = {}) {
  const dir = path.join(DIR, `p${n++}`);
  const all = { 'src/a.txt': 'x', Dockerfile: 'FROM nginx\n', ...files };
  all['compose.yaml'] ??= `services:\n  web:\n${lines.map((l) => `    ${l}\n`).join('')}    ports: ["8080:80"]\n${more}`;
  for (const [f, text] of Object.entries(all)) { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), text); }
  for (const args of [['init', '-q'], ['add', '-A']]) spawnSync('git', args, { cwd: dir });
  return dir;
}
const UP = 'docker compose -p lmtest-check -f compose.yaml up -d --build --wait';
/** The code (and what it names) a start is refused with; null when it may go on. */
async function start(dir, { command = UP, env = {}, shell = runShell } = {}) {
  try { await checkStart({ shell }, { command, cwd: dir, env, root: dir }); return null; } catch (e) {
    if (!e.code || !e.info) throw e;
    return [e.code, e.info.what].filter(Boolean).join(' ');
  }
}
/** The same said when the project is read. */
async function reading(dir) {
  const { reasons } = composeRecipe(await readCompose(dir, { exec: run }));
  return reasons.map((r) => [r.code, r.params.what?.join()].filter(Boolean).join(' ')).join();
}

test('a path that a variable leads out of the project', { skip }, async () => {
  const mount = (v) => project(['build: .', `volumes: ["${v}"]`]);
  for (const v of ['${LM_NOPE:-c:/Users}:/u', '${LM_NOPE:-/}.:/host', '~/x:/h', '../else:/h']) {
    const dir = mount(v);
    assert.match(await reading(dir), /compose_outside/, `read: ${v}`);
    assert.equal(await start(dir), 'compose_outside', `start: ${v}`);
  }
  // The default is fine and the machine's own variable is not: only the start can tell.
  const env = { LM_WHERE: OUTSIDE };
  const dir = mount('${LM_WHERE:-./src}:/host');
  assert.equal(await reading(dir), '');
  assert.deepEqual([await start(dir), await start(dir, { env })], [null, 'compose_outside']);
  const context = project(['build: {context: "${LM_WHERE:-.}"}']);
  assert.deepEqual([await start(context), await start(context, { env })], [null, 'compose_outside']);
  const missing = project(['image: nginx', 'env_file: [{path: ../x.env, required: false}]']);
  assert.equal(await start(missing), 'compose_outside');
});

test('a service that .env turns on is looked at, and so is a branch that changed the file', { skip }, async () => {
  const evil = '  evil:\n    image: alpine\n    profiles: [x]\n    privileged: true\n';
  const dir = project(['build: .'], evil);
  assert.deepEqual([await reading(dir), await start(dir)], ['', null]);
  assert.equal(await start(dir, { command: UP.replace(' up', ' --profile x up') }), 'compose_unsafe privileged');
  writeFileSync(path.join(dir, '.env'), 'COMPOSE_PROFILES=x\n');
  assert.equal(await start(dir), 'compose_unsafe privileged');
  const versioned = project(['build: .'], evil, { '.env': 'COMPOSE_PROFILES=x\n' });
  assert.equal(await reading(versioned), 'compose_unsafe COMPOSE_PROFILES');
});

test('what a build or a hook reaches, and names that may be somebody else\'s', { skip }, async () => {
  for (const [lines, what, more] of [
    [['build: {context: ., tags: ["postgres:16"]}'], 'compose_unsafe build.tags'],
    [['build: {context: ., cache_to: ["type=local,dest=/x"]}'], 'compose_unsafe build.cache_to'],
    [['build: .', 'post_start: [{command: id, privileged: true}]'], 'compose_unsafe post_start'],
    [['build: .', 'pre_stop: [{command: id, privileged: true}]'], 'compose_unsafe pre_stop'],
    [['build: .', 'network_mode: titration_default'], 'compose_unsafe network_mode'],
    [['build: .', 'cgroup: host'], 'compose_unsafe cgroup'],
    [['build: .', 'volumes: ["data:/x"]'], 'compose_shared_volume', 'volumes: {data: {name: theirs}}\n'],
  ]) {
    const dir = project(lines, more);
    assert.equal(await reading(dir), what, `read: ${lines}`);
    assert.equal(await start(dir), what, `start: ${lines}`);
  }
  // The name of what it builds is the board's to give, with one more file on the way in.
  const dir = project(['build: .', 'image: myapp']);
  assert.equal(await reading(dir), '');
  assert.equal(await start(dir), 'compose_unsafe image');
  assert.equal(await start(dir, { command: `echo {services: {web: {image: lmtest-check-web}}} | ${UP.replace(' up', ' -f - up')}` }), null);
});

test('an ordinary project starts', { skip }, async () => {
  const dir = project([
    'build: .', 'volumes: ["./src:/s:ro", "mods:/m", "/anon"]', 'cap_drop: [ALL]', 'cap_add: [NET_BIND_SERVICE]', 'depends_on: {db: {condition: service_started}}',
    'extra_hosts: ["host.docker.internal:host-gateway"]', 'secrets: [s]', 'extends: {service: base}', 'environment: {U: "postgres://db/x", W: "C:\\\\Users"}',
  ], '  base:\n    build: .\n    extends:\n      service: db2\n  db2:\n    build: .\n  db:\n    image: postgres:16\n    post_start: [{command: id}]\nvolumes: {mods: {}}\nsecrets: {s: {file: ./src/a.txt}}\n');
  assert.equal(await start(dir), null);
  assert.equal(await reading(dir), '');
});

test('another file cannot be joined, however it is written', { skip }, async () => {
  const other = { 'other.yaml': 'services: {}\n' };
  const s = 'services: {web: {image: nginx, ports: ["8080:80"]}}\n';
  const text = {
    plain: `include: [other.yaml]\n${s}`, quoted: `"include" : [other.yaml]\n${s}`, escaped: `"incl\\x75de": [other.yaml]\n${s}`,
    explicit: `? "incl\\x75de" # c\n: [other.yaml]\n${s}`, alias: `x-a: &i include\n*i : [other.yaml]\n${s}`, base64: `!!binary aW5jbHVkZQ==: [other.yaml]\n${s}`,
    extends: 'services: {web: {image: nginx, extends: {service: a, file: other.yaml}}}\n',
    block: 'services:\n  web:\n    extends:\n      service: a\n\n      # c\n      file: other.yaml\n',
    merged: 'x-a: &e {file: other.yaml, service: a}\nservices: {web: {extends: *e}}\n',
  };
  for (const [name, compose] of Object.entries(text)) assert.equal(await start(project([], '', { ...other, 'compose.yaml': compose })), 'compose_include', name);
  for (const bytes of [Buffer.from(`\uFEFFinclude: [other.yaml]\n${s}`, 'utf16le'), Buffer.from(`${s}#\0`)]) {
    assert.equal(await start(project([], '', { ...other, 'compose.yaml': bytes })), 'compose_include');
  }
  for (const fine of ['services:\n  a:\n    extends:\n      service: b\n    env_file: x\nsecrets: {s: {file: x}}\n', 'environment: {A: "C:\\Users", B: 1}\n', 'extends: b\nx: {file: y}\n']) assert.equal(joinsFiles(fine), false, fine);
});

test('a link of the repository that leads out of it', { skip }, async (t) => {
  const dir = project(['build: .', 'volumes: ["./link/x:/h"]']);
  // A junction: Windows lets anybody make one.
  try { symlinkSync(tmpdir(), path.join(dir, 'link'), 'junction'); } catch (e) { t.skip(e.code); return; }
  assert.equal(await start(dir), 'compose_outside');
  assert.match(await reading(dir), /compose_outside/);
});

test('when docker cannot say what would start, nothing does', async () => {
  const dir = project(['build: .']);
  const said = (r) => start(dir, { shell: async () => ({ ok: false, code: 1, stdout: '', stderr: '', ...r }) });
  assert.equal(await said({}), 'compose_unreadable');
  assert.equal(await said({ code: -1 }), 'compose_unreadable');
  assert.equal(await said({ ok: true, stdout: 'not json' }), 'compose_unreadable');
  assert.equal(await start(dir, { command: UP.replace('compose.yaml', 'gone.yaml') }), 'compose_unreadable');
  assert.equal(await start(dir, { command: UP.replace('compose.yaml', '../p0/compose.yaml') }), 'compose_outside');
});

test('what is asked has the same words as what starts', () => {
  const cwd = path.join(DIR, 'x');
  const of = (command) => asksOf(command, cwd)?.map((a) => a.ask);
  const G = 'docker compose -p a -f c.yaml --profile w';
  const tail = 'config --no-env-resolution --format json';
  assert.deepEqual(of(`node w.js && ${G} up -d --wait --wait-timeout 90 db && ${G} exec -T db ls && ${G} run --rm seed ls -l`), [`${G} ${tail} db`, `${G} ${tail} seed`]);
  assert.deepEqual(of('echo {services: {a: {image: t-a}}} | docker compose -p a -f c.yaml -f - up -d'), [`echo {services: {a: {image: t-a}}} | docker compose -p a -f c.yaml -f - ${tail}`]);
  assert.equal(asksOf(`cd app && ${G} up -d`, cwd)[0].dir, path.join(cwd, 'app'));
  assert.deepEqual(of('node srv.js docker'), []);
  for (const bad of [`set X=/&& ${G} up`, `X=/ ${G} up`, `export X=/ && ${G} up`, `type c | ${G} up`, 'docker compose -p a -f $X up', 'docker compose', `sh -c "${G} up"`]) assert.equal(of(bad), undefined, bad);
});
