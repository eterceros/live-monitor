import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';
import { dockerProblem, guardRecipe, withoutImages } from '../src/composeguard.js';

/** What a recipe written by a model may ask of docker. Docker's reading of the files is faked: each test says what it resolved. */
const DIR = realpathSync.native(tempDir('lmtest-guard-'));
after(() => rmSync(DIR, { recursive: true, force: true }));
const put = (file, text) => { mkdirSync(path.dirname(path.join(DIR, file)), { recursive: true }); writeFileSync(path.join(DIR, file), text); };
put('c.yaml', 'services: {}\n');

const UP = 'docker compose -p {task} -f c.yaml up -d --build --wait';
const DOWN = 'docker compose -p {task} -f c.yaml down';
const recipe = (command = UP, stopCommand = DOWN, more = {}) => ({ services: { web: { command, ...(stopCommand ? { stopCommand } : {}), ...more } } });

test('only up and down of the task\'s own compose project, read whole', () => {
  for (const [up, down] of [
    [UP, DOWN],
    ['docker compose -p {task} -f a/c.yaml -f a/c.dev.yaml --profile web up -d --wait --wait-timeout 90 db api', 'docker compose -p {task} -f a/c.yaml -f a/c.dev.yaml --profile web down -t 20 --remove-orphans'],
    [`${UP} db && npx prisma migrate deploy && npm start`, DOWN],
    [`node write.js && ${UP} && docker compose -p {task} -f c.yaml exec -T web php artisan migrate --force && docker compose -p {task} -f c.yaml run --rm seed`, DOWN],
    ['npm start -- --name docker-less', null],
  ]) assert.equal(dockerProblem(recipe(up, down)), null, up);

  for (const command of [
    `${UP} && docker compose -p mpsia-18080 -f c.yaml down`,
    'docker compose -p {task} -p mpsia-18080 -f c.yaml up -d',
    'docker compose -p {task} --project-name x -f c.yaml up -d',
    'docker compose -p {task} -f C:/other/compose.yaml up -d',
    'docker compose -p {task} -f /other/compose.yaml up -d',
    'docker compose -p {task} -f ../other/compose.yaml up -d',
    'docker compose -p {task} -f a/../../compose.yaml up -d',
    'docker compose -p {task} -f - up -d',
    'docker compose -p {task} -f https://x/c.yaml up -d',
    'docker compose -p {task} up -d',
    'docker compose -p {task} -f c.yaml run -v C:/Users:/h web',
    'docker compose -p {task} -f c.yaml rm -fsv',
    'docker compose -p {task} -f c.yaml exec -T db sh',
    `${UP} && docker compose -p {task} -f c.yaml run --rm -v C:/Users:/h web ls`,
    `${UP} && docker compose -p {task} -f c.yaml run web ls`,
    `${UP} && docker compose -p {task} -f c.yaml exec --privileged -T web ls`,
    `${UP} && docker compose -p {task} -f other.yaml exec -T web ls`,
    `${UP} && docker compose -p {task} -f c.yaml exec -T web docker ps`,
    `${UP} && cd x && docker compose -p {task} -f c.yaml run --rm web ls`,
    `${UP} && ${UP}`,
    'docker compose -p {task} -f c.yaml up -d --env-file x',
    'docker compose -p {task} -f c.yaml up -d -V',
    'docker compose -p {task} -f c.yaml up web',
    'docker compose -p {task} --env-file /x -f c.yaml up -d',
    `cd ../other && ${UP}`,
    `npm start & docker volume rm x`,
    `npm start\ndocker volume rm x`,
    'cmd /c "docker rm -f x"',
    'do^cker rm -f x',
    'C:/bin/docker.exe rm -f x',
    'node -e "require(\'child_process\').execSync(\'docker rm x\')"',
    'podman rm x',
    `echo {services: {web: {privileged: true}}} | docker compose -p {task} -f c.yaml -f - up -d`,
  ]) assert.match(dockerProblem(recipe(command)) ?? 'accepted', /only docker command/, command);

  assert.match(dockerProblem(recipe(`set COMPOSE_FILE=x&& ${UP}`)), /may not be set/);
  for (const stop of [null, 'docker compose -p {task} -f other.yaml down', `${DOWN} -v`, `${DOWN} --rmi all`, `${DOWN} --volumes`, 'echo down', `${DOWN} && docker rm x`]) assert.ok(dockerProblem(recipe(UP, stop)), String(stop));
  for (const key of ['installCommand', 'buildCommand']) assert.match(dockerProblem({ ...recipe(), [key]: UP }), /only docker command/);
  assert.match(dockerProblem({ ...recipe(), buildCommand: 'copy evil.yaml c.yaml' }), /may touch its compose file/);
  const named = recipe(`echo {services: {web: {image: {task}-web}}} | ${UP.replace(' up', ' -f - up')}`);
  assert.deepEqual(withoutImages(named), recipe(), 'what the board writes itself may come back from its draft');
});

test('every command of a model is plain: no spelling of docker hides behind the shell', () => {
  const at = (command, key) => dockerProblem(key === 'command' ? recipe(command, null) : key === 'stopCommand' ? recipe('npm start', command) : { ...recipe('npm start', null), [key]: command });
  const tail = 'er compose -p mine -f c.yaml up -d';
  for (const hidden of [`dock%OS:~0,0%${tail}`, `doc$@k${tail}`, `d\\ock${tail}`, `set d=dock&& call %d%${tail}`, `dock^${tail}`, `doc''k${tail}`, `doc{k,}${tail}`, `/usr/bin/dock?r compose up`, '/usr/bin/d*r ps', 'npm start; x', 'npm start | x', 'npm start & x', 'npm start > x', '(npm start)', 'npm start\nx', 'node -e "`x`"', 'node -e "a\\" & x"']) {
    for (const key of ['command', 'stopCommand', 'installCommand', 'buildCommand']) assert.ok(at(hidden, key), `${key}: ${hidden}`);
  }
  for (const plain of [
    'npm ci && npm --prefix web run dev -- --port {port} --strictPort --host 127.0.0.1', 'npx concurrently "npm:dev:*" "npm run api"', 'cd web && npm run dev -- --port {port:api}',
    'python -m venv .venv && ".venv/Scripts/python" -m pip install -r requirements.txt "uvicorn[standard]>=0.30"', 'python manage.py migrate && python manage.py runserver 127.0.0.1:{port}', 'uv run uvicorn app.main:app --port {port}',
    'mvn -q spring-boot:run -Dspring-boot.run.arguments=--server.port={port}', 'java -Dserver.port={port} -jar target/app-1.0.jar', 'gradlew.bat bootRun', 'php artisan serve --port={port}', 'dotnet run --urls http://127.0.0.1:{port}',
    'node -e "const f=require(\'fs\');f.existsSync(\'.env\')||f.writeFileSync(\'.env\',[\'A=1\',process.env.B].join(\'\\n\'))" && npm start',
  ]) for (const key of ['command', 'installCommand', 'buildCommand']) assert.equal(at(plain, key), null, `${key}: ${plain}`);
});

/** Guards a recipe whose compose file docker resolves to `model`. */
async function guard(model, stack = recipe(), options = {}) {
  const calls = [];
  const exec = async (file, args, o) => { calls.push({ args, ...o }); return typeof model === 'function' ? model(o) : { ok: true, code: 0, stdout: JSON.stringify(model), stderr: '' }; };
  return { ...await guardRecipe(stack, DIR, { exec, ...options }), calls };
}
const web = (more = {}, top = {}) => ({ services: { web: { image: 'nginx', ports: [{ target: 80, published: '8080', protocol: 'tcp' }], ...more } }, networks: { default: { name: 'lm-guard_default', ipam: {} } }, ...top });

test('a compose file that reaches the machine, or somebody else\'s data, is refused', async () => {
  const mount = (source, type = 'bind') => web({ volumes: [{ type, source, target: '/x' }] });
  const volume = (v) => web({ volumes: [{ type: 'volume', source: 'pg', target: '/x' }] }, { volumes: { pg: v } });
  for (const [model, why] of [
    [volume({ name: 'mpsia_pgdata' }), /the volume pg/],
    [volume({ name: 'lm-guard_pg', external: true }), /the volume pg/],
    [volume({ name: 'lm-guard_pg', driver_opts: { type: 'none', o: 'bind', device: 'C:/Users' } }), /driver_opts/],
    [mount(path.dirname(DIR)), /outside the project at \/x/],
    [mount('/var/run/docker.sock'), /docker\.sock/],
    [mount('pg', 'volume'), /does not declare/],
    [web({ privileged: true }), /privileged/],
    [web({ pid: 'host' }), /pid/],
    [web({ network_mode: 'container:mpsia-18080-db-1' }), /network_mode/],
    [web({ volumes_from: ['container:mpsia-18080-db-1'] }), /volumes_from/],
    [web({ external_links: ['mpsia-18080-db-1'] }), /external_links/],
    [web({ env_file: [{ path: path.join(DIR, '..', 'x.env') }] }), /env_file/],
    [web({ build: { context: path.dirname(DIR) } }), /built from outside/],
    [web({ build: { context: 'https://github.com/x/y.git' } }), /built from outside/],
    [web({ build: { context: DIR, dockerfile: '../Dockerfile' } }), /built from outside/],
    [web({ build: { context: DIR, additional_contexts: { o: path.dirname(DIR) } } }), /a folder outside/],
    [web({ environment: { U: 'postgres://a@db.example.com/x' } }), /another machine \(U\)/],
    [web({}, { networks: { n: { name: 'proxy', external: true } } }), /the network n/],
    [web({}, { secrets: { s: { name: 'lm-guard_s', file: path.join(DIR, '..', 's') } } }), /outside the project/],
    [web({ container_name: 'lm-value' }), /hidden value/],
    [web({ volumes: [{ type: 'bind', source: path.join(DIR, '•••'), target: '/x' }] }), /hidden value/],
    [web({ volumes: [{ type: 'bind', source: path.join(DIR, 'link', 'a'), target: '/x' }] }), /outside the project/],
  ]) assert.match((await guard(model, recipe(), { links: ['link'] })).problem ?? 'accepted', why, JSON.stringify(model));

  put('inc.yaml', 'include:\n  - https://x/c.yaml\n');
  const included = await guard(web(), recipe(UP.replace('c.yaml', 'inc.yaml'), DOWN.replace('c.yaml', 'inc.yaml')));
  assert.match(included.problem, /joins other files/);
  assert.equal(included.calls.length, 0, 'docker is not even asked: it would fetch them');
  assert.match((await guard(web(), recipe(UP.replace('c.yaml', 'no.yaml'), DOWN.replace('c.yaml', 'no.yaml')))).problem, /not a file of the project/);
  assert.match((await guard(() => ({ ok: false, code: 1, stdout: '', stderr: 'time="x" level=warning msg="PW"\nservice x: bad' }))).problem, /cannot read c\.yaml: service x: bad$/);
});

test('the board, not the model, says what two tasks cannot share', async () => {
  const lie = { ...recipe(UP, DOWN, { usesPorts: [1] }), oneAtATime: false };
  const two = web({ container_name: 'fixed' });
  two.services.db = { image: 'postgres', ports: [{ target: 5432, published: '5432', protocol: 'tcp' }] };
  assert.match((await guard(two, lie)).problem, /publishes 8080, 5432; "fixedPort" has to say/);
  lie.services.web.fixedPort = 8080;
  const { stack } = await guard(two, lie);
  assert.deepEqual([stack.oneAtATime, stack.services.web.fixedPort, stack.services.web.usesPorts], [true, 8080, [5432]]);

  const free = await guard((o) => ({ ok: true, code: 0, stderr: '', stdout: JSON.stringify(web({ build: { context: DIR }, image: 'mine', ports: [{ target: 80, published: o.env.WEB, protocol: 'tcp' }] })) }), { ...recipe(UP, DOWN, { env: { WEB: '{port}', PW: '{value:PW}' } }), oneAtATime: true });
  assert.equal(free.calls[0].env.PW, 'lm-value', 'the person\'s value goes nowhere');
  assert.deepEqual(free.stack.services.web, { ...recipe(UP, DOWN, { env: { WEB: '{port}', PW: '{value:PW}' } }).services.web, command: `echo {services: {web: {image: {task}-web}}} | ${UP.replace(' up', ' -f - up')}` });
  assert.equal(free.stack.oneAtATime, undefined);
  const mine = web({ build: { context: DIR }, image: 'mine' });
  const steps = recipe(`node w.js up && ${UP} && docker compose -p {task} -f c.yaml run --rm web seed`);
  const built = (await guard(mine, steps)).stack;
  const echo = 'echo {services: {web: {image: {task}-web}}} | docker compose -p {task} -f c.yaml -f -';
  assert.equal(built.services.web.command, `node w.js up && ${echo} up -d --build --wait && ${echo} run --rm web seed`);
  assert.equal(withoutImages(built).services.web.command, steps.services.web.command);

  const seeded = await guard(web(), recipe(`${UP} && docker compose -p {task} -f c.yaml run --rm seed`));
  assert.deepEqual(seeded.calls.map((c) => c.args.at(-1)), ['json', 'seed'], 'what a step runs is looked at too');
  const later = recipe(`node -e "fs.writeFileSync('.env','D=C:/Users')" && ${UP}`);
  assert.match((await guard(web({ volumes: [{ type: 'bind', source: path.join(DIR, 'x${D}'), target: '/x' }] }), later)).problem, /D decides a name/);
  assert.equal((await guard(web({ environment: { A: '${A}' } }), later)).problem, undefined);

  const only = await guard(web(), recipe(`${UP} db && npm start`, DOWN, { fixedPort: 3000 }));
  assert.equal(only.calls[0].args.at(-1), 'db', 'only the containers that start are looked at');
  assert.deepEqual([only.stack.services.web.fixedPort, only.stack.services.web.usesPorts], [3000, [8080]]);
  assert.equal((await guard(web())).stack.services.web.fixedPort, 8080, 'the only port it has');
});

test('docker behind a script of the project is refused too', async () => {
  put('package.json', JSON.stringify({ scripts: { dev: 'npm run db && vite', db: 'docker compose up -d', web: 'vite', prestart: 'bash up.sh', start: 'node srv.js', 'all:db': 'npm run db' } }));
  put('web/package.json', JSON.stringify({ scripts: { dev: 'vite', postinstall: 'node tool.mjs' } }));
  put('up.sh', '# docker is needed\ndocker compose up -d\n');
  put('web/tool.mjs', "spawn('docker', ['rm', 'x'])\n");
  put('web/srv.js', '// run it with docker compose up\n');
  put('Makefile', 'up:\n\tdocker compose up -d\n');
  const run = async (command, more) => (await guardRecipe({ ...recipe(command, null), ...more }, DIR)).problem;
  for (const command of ['npm run dev', 'pnpm dev', 'npm start', 'npx concurrently "npm:all:*"', 'bash up.sh', './up.sh', 'make up', 'cd web && npm install', 'node web/tool.mjs', 'cd web && npm --prefix .. run dev']) assert.match(await run(command) ?? 'accepted', /runs docker/, command);
  for (const command of ['npm run web', 'npm --prefix web run dev', 'cd web && npm run dev', 'node web/srv.js']) assert.equal(await run(command), undefined, command);
  assert.match(await run('cd ../x && npm run web'), /leaves the project/);
  assert.match(await run('npm run web', { installCommand: 'npm ci' }), /installCommand: .*tool\.mjs runs docker/);
});
