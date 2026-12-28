import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeTreeReported, tempDir } from './teardown.mjs';
import { askOf, checkStart, dockerCalls, joinsFiles } from '../src/composecheck.js';
import { composeRecipe, readCompose } from '../src/composestart.js';
import { run, runShell } from '../src/exec.js';

/**
 * What a compose file asks for, as the real `docker compose config` resolves it:
 * models written by hand said `bind` where docker says `volume`. It only reads:
 * nothing starts, and it needs no docker running.
 */
const DIR = realpathSync.native(tempDir('hfsmon-composecheck-'));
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
const UP = 'docker compose -p {task} -f compose.yaml up -d --build --wait';
/** The code (and what it names) a start is refused with; null when it may go on. */
async function start(dir, { command = UP, stopCommand = '', env = {}, shell = runShell } = {}) {
  try { await checkStart({ shell, exec: run }, { command, stopCommand, fill: (text) => text.replaceAll('{task}', 'lmtest-check'), cwd: dir, env, root: dir }); return null; } catch (e) {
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
  // Outside Windows docker itself cannot read a drive letter there, so each system gets a path of its own.
  const away = process.platform === 'win32' ? 'c:/Users' : '/etc';
  for (const v of [`\${LM_NOPE:-${away}}:/u`, '${LM_NOPE:-/}.:/host', '~/x:/h', '../else:/h']) {
    const dir = mount(v);
    assert.match(await reading(dir), /compose_outside/, `read: ${v}`);
    assert.equal(await start(dir), 'compose_outside', `start: ${v}`);
  }
  // Docker compose before 5 cuts these at the colon of `:-` when it does not fill them in.
  const fine = project(['build: .', 'volumes: ["${LM_NOPE:-./src}:/a:ro", "${LM_NOPE:-./src}:/b:${LM_NOPE:-ro}", "${LM_NOPE:-data}:/c", "./src:${LM_NOPE:-/d}"]'], 'volumes: {data: {}}\n');
  assert.deepEqual([await reading(fine), await start(fine)], ['', null]);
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

test('an env_file out of the project is seen, also where docker leaves it out of its answer', { skip }, async () => {
  const at = (value, more = '', files = {}) => project(['build: .', `env_file: ${value}`], more, { 'app.env': 'A=1\n', ...files });
  writeFileSync(path.join(DIR, 'x.env'), 'A=1\n');
  for (const value of ['../x.env', '[app.env, "${LM_NOPE:-..}/x.env"]', '["${env_file:-../x.env}"]', `"${OUTSIDE}/x.env"`, '[{path: "~/x.env", required: false}]']) assert.equal(await start(at(value)), 'compose_outside', value);
  assert.deepEqual([await start(at('"${LM_WHERE:-.}/app.env"')), await start(at('"${LM_WHERE:-.}/x.env"'), { env: { LM_WHERE: OUTSIDE } })], [null, 'compose_outside']);
  assert.equal(await start(at('"${LM_WHERE:-../x.env}"'), { env: { LM_WHERE: '' } }), 'compose_outside', 'blank is not set');
  // The second file says it again: docker reads both.
  const two = at('../x.env', '', { 'b.yaml': 'services: {web: {env_file: app.env}}\n' });
  assert.equal(await start(two, { command: UP.replace(' up', ' -f b.yaml up') }), 'compose_outside');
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
  assert.equal(await start(dir, { command: `echo {services: {web: {image: {task}-web}}} | ${UP.replace(' up', ' -f - up')}` }), null);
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
  assert.equal(await start(dir, { command: UP.replace('compose.yaml', '../p0/compose.yaml') }), 'compose_command');
});

test('a network of the machine is refused; a graphics card is not', { skip }, async () => {
  for (const net of ['{driver: macvlan}', '{driver: ipvlan}', '{driver_opts: {parent: eth0}}']) {
    const dir = project(['build: .', 'networks: [n]'], `networks: {n: ${net}}\n`);
    assert.deepEqual([await reading(dir), await start(dir)], ['compose_unsafe networks.driver', 'compose_unsafe networks.driver'], net);
  }
  const fine = project(['build: .', 'gpus: all', 'networks: [n]'], 'networks: {n: {driver: bridge, driver_opts: {com.docker.network.driver.mtu: 1450}}}\n');
  assert.deepEqual([await reading(fine), await start(fine)], ['', null]);
});

test('a database of another machine named in an env_file is said by its name only', { skip }, async () => {
  const files = { 'app.env': 'A=1\nDB_URL="postgres://u:hidden-pw@db.example.com/x"\n' };
  const dir = project(['build: .', 'env_file: [app.env]'], '', files);
  assert.equal(await reading(dir), 'compose_remote_data');
  await assert.rejects(checkStart({ shell: runShell, exec: run }, { command: UP, fill: (t) => t.replaceAll('{task}', 'x'), cwd: dir, env: {}, root: dir }), (e) => {
    assert.doesNotMatch(JSON.stringify([e.message, e.info]), /hidden-pw/);
    return e.code === 'compose_remote_data' && e.info.name === 'DB_URL';
  });
  const over = project(['build: .', 'env_file: [app.env]', 'environment: {DB_URL: "postgres://db/x"}'], '', files);
  assert.deepEqual([await reading(over), await start(over)], ['', null]);
});

test('a variable of a container may be called include', () => {
  assert.equal(joinsFiles('services:\n  a:\n    environment:\n      B: 1\n      include: x\n    image: y\n'), false);
  for (const text of ['x: &e\n  include: [a.yaml]\n<<: *e\n', 'x:\n  environment: &e\n    include: [a.yaml]\n<<: *e\n', '  x: "\nenvironment:\n  "\n  include: [a.yaml]\n', 'environment:\n  A: 1\ninclude: [a.yaml]\n']) assert.equal(joinsFiles(text), true, text);
});

test('a line with docker is read whole or not at all, whatever the shell', async () => {
  const calls = (command, key = 'command') => dockerCalls(command, key)?.map((c) => c.verb) ?? null;
  const G = 'docker compose -p {task} -f c.yaml --profile w';
  const own = 'echo {services: {a: {image: {task}-a}}} | docker compose -p {task} -f c.yaml -f -';
  const js = "node -e \"fs.existsSync('.env')||fs.writeFileSync('.env',['A=1;(x)&&y'].join('\\n'))\"";
  const steps = dockerCalls(`${js} && ${G} up -d --wait --wait-timeout 90 db && ${G} exec -T db sh -c "ls && id" && ${G} run --rm seed ls -l`, 'command');
  assert.deepEqual(steps.map((c) => [c.verb, c.last]), [['up', false], ['exec', false], ['run', true]]);
  const tail = 'config --no-env-resolution --format json';
  assert.deepEqual(steps.filter((c) => c.verb !== 'exec').map(askOf), [`${G} ${tail} db`, `${G} ${tail} seed`], 'the same words');
  assert.equal(askOf(dockerCalls(`${own} up -d`, 'command')[0]), `${own} ${tail}`);
  for (const [command, verbs] of [[`${own} up -d && npx prisma migrate deploy && npm --prefix web run dev -- --port {port}`, ['up']], ['npm run dev -- --name docker-less', []], ['set A=1&& start', []], ['node a.js {task}', []]]) assert.deepEqual(calls(command), verbs, command);
  for (const p of ['python', 'python3', 'py', 'uv', 'php', 'composer', 'java', 'mvn', 'gradle', 'dotnet']) assert.deepEqual(calls(`${own} up -d && ${p} run x:y --port={port}`), ['up'], p);
  assert.deepEqual(calls(`${G} down -t 20`, 'stopCommand'), ['down']);

  const up = `${G} up -d`;
  const bad = [
    up.replace('docker compose', 'docker  compose'), up.replace('docker compose', 'docker\tcompose'), up.replace('compose -p', 'compose  -p'), up.replace(' -f', '  -f'), up.replace(' ', '\u00a0'),
    `"docker" compose -p {task} -f c.yaml up -d`, `do^cker compose -p {task} -f c.yaml up -d`, up.replace('docker', 'docker.exe'), up.replace('docker', '@docker'), up.replace('docker', './docker'), up.replace('docker', 'DOCKER'),
    ...['@cd sub', 'cd sub', '(cd sub)', 'call cd sub', 'cd /d sub', 'pushd sub', '@set X=c:/Users', 'set X=c:/Users', 'export X=/', 'X=/', '. ./x', 'eval x', 'cmd /c x', 'sh x', 'ruby x.rb', '"npm" ci', 'npm', ' '].filter((x) => x !== 'npm').map((x) => `${x} && ${up}`),
    `node a.js; ${up}`, `node a.js & ${up}`, `node a.js || ${up}`, `node a.js\n${up}`, `node a.js > x && ${up}`, `node %X% && ${up}`, `node $X && ${up}`, `node "$X" && ${up}`, `node "%X%" && ${up}`, 'node "a\\" & x" && ' + up, `node \`x\` && ${up}`, `node (x) && ${up}`, `node 'a' && ${up}`, `node a^ && ${up}`, `node "a && ${up}`,
    `(${up})`, `type c | ${up}`, `${up} | more`, `${up} && ${up}`, `${G} exec -T db ls`, `${G} up`, own.replace('image: {task}-a', 'privileged: true') + ' up -d', `${G} -f - up -d`, 'npm start && docker ps', 'node docker {task}', 'ruby x.rb {task}', `node {a,b} && ${up}`, `node *.js && ${up}`,
  ];
  for (const command of bad) assert.equal(calls(command), null, command);
  for (const command of [`${G} down -v`, up, `@cd x && ${G} down`, `docker  compose -p {task} -f c.yaml down`]) assert.equal(calls(command, 'stopCommand'), null, command);
  assert.equal(calls(up, 'buildCommand'), null);
  // Refused before docker, or anything, is run.
  const shell = async () => { throw new Error('nothing may run'); };
  for (const command of bad.filter((c) => c.includes('{task}'))) assert.equal(await start(DIR, { command, shell }), 'compose_command', command);
  assert.equal(await start(DIR, { stopCommand: `cd x && ${G} down`, shell }), 'compose_command');
});
