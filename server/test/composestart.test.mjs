import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeTreeReported } from './teardown.mjs';

/** Docker is never run: each file's model is what `docker compose config` would answer. */
const DIR = mkdtempSync(path.join(tmpdir(), 'hfsmon-compose-'));
process.env.HFSMON_DATA_DIR = path.join(DIR, 'data');
const { readCompose, composeRecipe, pointsAway } = await import('../src/composestart.js');
after(() => removeTreeReported('composestart', DIR));

const FRONT = [{ dir: 'web', label: 'web' }];
let n = 0;

/** A project: `models` by compose file (or `{ text, model }`), other tracked files with their text. */
function project(models, files = {}, { docker = 'ok', names = [], ignored = [] } = {}) {
  const repo = path.join(DIR, `p${n++}`);
  const put = (f, text) => { mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); writeFileSync(path.join(repo, f), text); };
  const answers = {};
  for (const [file, m] of Object.entries(models)) {
    put(file, m.text ?? 'services: {}\n');
    const model = structuredClone(m.model ?? m);
    for (const s of Object.values(model.services ?? {})) if (s.build) s.build.context = path.resolve(repo, path.dirname(file), s.build.context);
    answers[path.join(repo, file)] = { name: 'own', ...model };
  }
  for (const [f, text] of Object.entries(files)) put(f, text);
  const tracked = [...Object.keys(models), ...Object.keys(files)];
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
    const no = (code = 1) => ({ ok: false, code, stdout: '', stderr: '' });
    if (cmd === 'git') {
      if (args[0] === 'check-ignore') return ignored.includes(args.at(-1)) ? ok() : no();
      return ok(tracked.filter((f) => args.length < 4 || /compose[^/]*\.ya?ml$/.test(f)).join('\0'));
    }
    if (docker === 'missing') return no(-1);
    if (args[0] === 'ps') return docker === 'stopped' ? no() : ok(names.join('\n'));
    return ok(JSON.stringify(answers[args[2]]));
  };
  return { repo, exec, calls };
}
const recipe = async (p, { fronts = FRONT, front = fronts[0]?.dir ?? null, file, ...rest } = {}) => {
  const compose = await readCompose(p.repo, { fronts, file, exec: p.exec });
  assert.equal(compose.error, undefined);
  return { compose, ...composeRecipe(compose, { front, ...rest }) };
};
const web = (ports, more = {}) => ({ build: { context: 'web', dockerfile: 'Dockerfile' }, ports, ...more });
const DOCKERFILES = { 'web/Dockerfile': '', 'api/Dockerfile': '' };
const api = (more = {}) => ({ build: { context: 'api', dockerfile: 'Dockerfile' }, ...more });
const codes = (list) => list.map((r) => r.code);

test('a compose with the page and a port in a variable: one service, the board gives the port', async () => {
  const p = project({ 'compose.yaml': { services: { web: web(['127.0.0.1:${WEB_PORT:-8080}:80']), api: api(), db: { image: 'postgres:17', ports: ['${DB_PORT:-5432}:5432'], volumes: [{ type: 'volume', target: '/var/lib/data' }] } } } }, DOCKERFILES);
  const r = await recipe(p);
  assert.equal(r.how, 'compose');
  assert.deepEqual(r.fixedPorts, []);
  assert.deepEqual(r.stack.services, { web: {
    label: 'web', command: 'docker compose -p {task} -f compose.yaml up -d --build --wait', stopCommand: 'docker compose -p {task} -f compose.yaml down',
    stopTimeoutSeconds: 180, healthPath: '/', env: { WEB_PORT: '{port}', DB_PORT: '0' },
  } });
  assert.deepEqual(codes(r.notes), ['compose_loopback']);
  assert.ok(p.calls.filter((c) => c.startsWith('docker')).every((c) => /^docker (ps|compose -f \S+ config) /.test(c)), 'only reads');
});

test('ports written as numbers, ranges and objects are fixed; a port nobody names is not', async () => {
  const p = project({ 'compose.yaml': { services: {
    web: web([{ published: '3000', target: 3000, protocol: 'tcp' }]),
    api: api({ ports: ['9000-9002:9000-9002', '90', '5000-5100:80', '53:53/udp', '[::1]:7001:7000'] }),
  } } }, DOCKERFILES);
  const r = await recipe(p);
  assert.equal(r.stack.services.web.fixedPort, 3000);
  assert.deepEqual(r.stack.services.web.usesPorts, [7001, 9000, 9001, 9002]);
  assert.deepEqual(r.fixedPorts, [3000, 7001, 9000, 9001, 9002]);
});

test('the port of an API the page calls from the browser stays where the page looks for it', async () => {
  const model = (url) => ({ services: { web: web(['${WEB_PORT:-3000}:3000'], { environment: { API: url } }), api: api({ ports: ['${API_PORT:-3001}:3001'] }) } });
  assert.deepEqual((await recipe(project({ 'compose.yaml': model('http://localhost:3001') }, DOCKERFILES))).fixedPorts, [3001]);
  assert.deepEqual((await recipe(project({ 'compose.yaml': model('http://api:3001') }, DOCKERFILES))).fixedPorts, [3001], 'its address may be written in the page');
});

test('a published proxy is the page; one in front of an API alone is not the page of a front it lacks', async () => {
  const proxy = { image: 'nginx:1.30', ports: ['8088:8080'] };
  const whole = await recipe(project({ 'compose.yaml': { services: { proxy, web: web(undefined), api: api() } } }, DOCKERFILES));
  assert.deepEqual(whole.compose.pages, [{ service: 'proxy', dir: 'web', label: 'web' }]);
  assert.deepEqual(whole.fixedPorts, [8088]);
  const bare = await recipe(project({ 'compose.yaml': { services: { proxy } } }), { fronts: [] });
  assert.equal(bare.compose.brings, 'db');
  const partial = await recipe(project({ 'compose.yaml': { services: { proxy, api: api({ ports: ['8000:8000'] }) } } }, DOCKERFILES));
  assert.equal(partial.compose.brings, 'back');
  assert.deepEqual(codes(partial.reasons), ['compose_no_front']);
});

test('mixed: compose for the back where it documents it, the front with its own command', async () => {
  const p = project({ 'infra/compose.yaml': { services: { api: { ...api(), build: { context: '../api', dockerfile: 'Dockerfile' }, ports: ['${API_PORT:-8080}:8080'] }, db: { image: 'postgres:17' } } } }, DOCKERFILES);
  const native = { cwd: 'web', installCommand: 'npm ci', services: { web: { command: 'npm run dev -- --port {port}', fixedPort: 5173 } } };
  const r = await recipe(p, { native });
  assert.equal(r.how, 'mixed');
  assert.equal(r.stack.primary, 'web');
  assert.equal(r.stack.services.compose.fixedPort, 8080);
  assert.equal(r.stack.services.compose.healthAny, true);
  assert.match(r.stack.services.compose.command, / -f \.\.\/infra\/compose\.yaml /);
  assert.deepEqual(r.stack.services.web, native.services.web);
  assert.deepEqual(r.fixedPorts, [8080, 5173]);
  assert.deepEqual(codes((await recipe(project({ 'compose.yaml': { services: { db: { image: 'postgres' } } } }), { native })).reasons), ['compose_only_infra']);
});

test('which file: the standard one; a question only when several bring the page', async () => {
  const whole = { services: { web: web(['80:80']) } };
  const infra = { services: { db: { image: 'postgres' } } };
  const files = { 'bench/compose.yaml': '', ...DOCKERFILES };
  const both = await recipe(project({ 'docker-compose.e2e.yml': whole, 'compose.yaml': whole, 'compose.observability.yaml': whole }, files));
  assert.equal(both.compose.ask, true);
  assert.deepEqual(both.compose.files.map((f) => f.value), ['compose.yaml', 'docker-compose.e2e.yml']);
  const one = project({ 'docker-compose.e2e.yml': whole, 'compose.yaml': infra }, files);
  assert.deepEqual([(await recipe(one)).compose.file, (await recipe(one)).compose.ask], ['docker-compose.e2e.yml', false]);
  assert.equal((await recipe(one, { file: 'compose.yaml' })).compose.file, 'compose.yaml');
  assert.equal((await recipe(one, { file: '../../else.yaml' })).compose.file, 'docker-compose.e2e.yml');
});

test('values: asked by name, an example is used only when it is harmless, and never shown', async () => {
  const p = project({ 'compose.yaml': { services: { web: web(['80:80'], { environment: {
    A: '${JWT:?set it}', B: '${DB_USER}', C: '${DB_HOST}', D: '${DB_PASSWORD}', E: '${OPTIONAL:-}', F: '$${LITERAL}', G: '${BLANK}', H: '${PLACE}',
  } }) } } }, { ...DOCKERFILES, '.env.example': 'DB_USER=casa\nDB_HOST=db.remote-host.com\nDB_PASSWORD=hunter2secret\nBLANK=\nPLACE=change-me\n' });
  const r = await recipe(p, { filled: ['JWT'] });
  assert.deepEqual(r.values, [
    { name: 'JWT', file: null, filled: true }, { name: 'DB_HOST', file: '.env.example', filled: false },
    { name: 'DB_PASSWORD', file: '.env.example', filled: false }, { name: 'PLACE', file: '.env.example', filled: false },
  ]);
  assert.equal(r.stack.services.web.env.DB_USER, 'casa');
  assert.equal(r.stack.services.web.env.JWT, '{value:JWT}');
  assert.doesNotMatch(JSON.stringify({ ...r, compose: { ...r.compose, private: null } }), /hunter2|remote-host/);
});

test('a blank example is asked for when a database takes it or its name says it is needed', async () => {
  const p = project({ 'compose.yaml': { services: {
    web: web(['80:80'], { environment: { A: '${THEME}', B: '${KC_ISSUER}' } }), db: { image: 'postgres:17', environment: { POSTGRES_PASSWORD: '${PG_PW}' } },
  } } }, { ...DOCKERFILES, '.env.example': 'THEME=\nKC_ISSUER=\nPG_PW=\n' });
  assert.deepEqual((await recipe(p)).values.map((v) => v.name), ['KC_ISSUER', 'PG_PW']);
});

test('an env_file that is not in the repository: copied when git ignores it, without the lines that lead away', async () => {
  const model = { 'compose.yaml': { services: { web: web(['80:80'], { env_file: [{ path: '.env', required: true }, { path: 'no.env', required: false }] }) } } };
  const example = { ...DOCKERFILES, '.env.example': 'LOCAL=1\nREMOTE_URL=https://api.remote-host.com/v1\nEMPTY=\n' };
  const r = await recipe(project(model, example, { ignored: ['.env'] }));
  assert.match(r.stack.buildCommand, /^node -e "fs\.existsSync\('\.env'\)\|\|fs\.writeFileSync\('\.env'/);
  assert.match(r.stack.buildCommand, /\(REMOTE_URL\)/);
  assert.deepEqual(r.notes[0], { code: 'compose_env_copied', params: { file: '.env', example: '.env.example', left: ['REMOTE_URL'], blank: ['EMPTY'] } });
  assert.equal((await recipe(project(model, example))).reasons[0].params.why, 'not_ignored');
  assert.equal((await recipe(project(model, DOCKERFILES, { ignored: ['.env'] }))).reasons[0].params.why, 'no_example');
});

test('what a task cannot have for itself, or would reach outside, is left to AI', async () => {
  const p = project({ 'compose.yaml': { services: { web: web(['80:80'], {
    environment: { DATABASE_URL: 'postgresql://u:p4ss@db.remote-host.com:5432/x' },
    volumes: [{ type: 'volume', source: 'data' }, { type: 'volume', source: 'theirs' }, { type: 'bind', source: '/var/run/docker.sock' }, { type: 'bind', source: 'conf/a.yml' }, { type: 'bind', source: './certs', read_only: true }, { type: 'bind', source: './made' }, { type: 'volume', source: 'fine' }],
    networks: { net: null }, secrets: [{ source: 'key' }], container_name: 'mine',
  }) },
  volumes: { data: { name: 'fixed-data' }, theirs: { external: true, name: 'theirs' }, fine: { name: 'own_fine' } }, networks: { net: { name: 'fixed-net' } }, secrets: { key: { file: 'secrets/key' } } } }, DOCKERFILES, { names: ['mine'] });
  const r = await recipe(p);
  assert.equal(r.stack, null);
  assert.deepEqual(codes(r.reasons), ['compose_remote_data', 'compose_missing_file', 'compose_outside', 'compose_external', 'compose_shared_volume']);
  assert.deepEqual(r.reasons[1].params.files, ['conf/a.yml', 'certs', 'made', 'secrets/key']);
  assert.deepEqual(r.notes, [{ code: 'compose_network_name', params: { name: 'fixed-net' } }, { code: 'compose_container_name', params: { names: ['mine'], taken: ['mine'] } }]);
  assert.doesNotMatch(JSON.stringify(r.reasons), /p4ss|remote-host/);
});

test('files joined from elsewhere are not even handed to docker', async () => {
  for (const text of ['include:\n  - https://x.test/a.git\nservices: {}\n', 'services:\n  a:\n    extends:\n      file: ../b.yaml\n      service: b\n', '{"incl\\u0075de": ["a.yaml"]}']) {
    const p = project({ 'compose.yaml': { text, model: {} } });
    assert.deepEqual(codes((await recipe(p)).reasons), ['compose_include'], text);
    assert.ok(!p.calls.some((c) => c.includes(' config ')), text);
  }
  const p = project({ 'compose.yaml': { text: '# include: nothing\nservices: {}\n', model: { services: { web: web(['80:80']) } } } }, DOCKERFILES);
  assert.equal((await recipe(p)).how, 'compose');
});

test('profiles: only what starts counts, and the one that holds the page is asked for', async () => {
  const p = project({ 'compose.yaml': { services: { api: api({ ports: ['8000:8000'] }), web: web(['3000:3000'], { profiles: ['front'] }), graf: { image: 'grafana/grafana', ports: ['3030:3000'], profiles: ['obs'] } } } }, DOCKERFILES);
  const r = await recipe(p);
  assert.match(r.stack.services.web.command, /--profile front up/);
  assert.match(r.stack.services.web.stopCommand, /--profile front down/);
  assert.deepEqual(r.fixedPorts, [3000, 8000]);
});

test('--wait is left out when a one-shot service ends with nobody waiting for it', async () => {
  const model = (dep) => ({ 'compose.yaml': { services: { web: web(['80:80'], dep), migrate: api() } } });
  assert.match((await recipe(project(model({ depends_on: { migrate: { condition: 'service_completed_successfully' } } }), DOCKERFILES))).stack.services.web.command, /--wait$/);
  assert.match((await recipe(project(model({}), DOCKERFILES))).stack.services.web.command, /--build$/);
});

test('no page and no front: the API alone; no docker, docker stopped, no compose', async () => {
  const model = { 'compose.yaml': { services: { api: api({ ports: ['${API_PORT:-8080}:8080'] }) } } };
  const alone = await recipe(project(model, DOCKERFILES), { fronts: [] });
  assert.equal(alone.stack.services.web.healthAny, true);
  assert.deepEqual(codes(alone.notes), ['compose_api_only']);
  const stopped = await recipe(project(model, DOCKERFILES, { docker: 'stopped' }), { fronts: [] });
  assert.deepEqual([stopped.how, stopped.notes[0].code], ['compose', 'docker_stopped']);
  const missing = await recipe(project(model, DOCKERFILES, { docker: 'missing' }), { fronts: [] });
  assert.deepEqual([missing.how, codes(missing.reasons)], [null, ['docker_missing']]);
  const none = await recipe(project({}, DOCKERFILES));
  assert.deepEqual([none.compose.files, none.how, none.reasons], [[], null, []]);
});

test('a name the machine has one of means one task at a time', async () => {
  const of = async (more) => (await recipe(project({ 'compose.yaml': { services: { web: web(['${P:-80}:80'], more) } } }, DOCKERFILES))).stack.oneAtATime;
  assert.equal(await of({}), undefined);
  assert.equal(await of({ container_name: 'x' }), true);
  assert.equal(await of({ image: 'x:1' }), true);
});

test('pointsAway', () => {
  for (const t of ['postgresql://u:p@db.casa.com/x', '10.1.2.3:5432', 'db.casa.com', 'mongodb+srv://a@c.mongodb.net']) assert.equal(pointsAway(t), true, t);
  for (const t of ['http://localhost:3000', 'redis://cache:6379', '127.0.0.1', 'postgres', 'x@y.com', '15m', '1.0', 'http://host.docker.internal:1']) assert.equal(pointsAway(t), false, t);
});
