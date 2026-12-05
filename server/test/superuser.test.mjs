// Superuser mode: the admin tool, its approval card on the board, and how an
// approved command runs on Linux (sudo -n) and on Windows (the helper task).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './teardown.mjs';

const dataDir = tempDir('hfsmon-superuser-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

const su = await import('../src/superuser.js');
let pipeline;
let store;
before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
});

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('the mode is on only until its expiry, and the grant defaults to an hour', () => {
  const now = Date.parse('2026-12-04T10:00:00Z');
  const grant = su.superuserGrant(undefined, now);
  assert.equal(grant.until, '2026-12-04T11:00:00.000Z');
  assert.equal(su.superuserOn({ superuser: grant }, now + 59 * 60_000), true);
  assert.equal(su.superuserOn({ superuser: grant }, now + 60 * 60_000), false);
  assert.equal(su.superuserOn({ superuser: null }, now), false);
  assert.equal(su.superuserOn({}, now), false);
  assert.equal(su.superuserGrant(15, now).until, '2026-12-04T10:15:00.000Z');
});

test('only an explicit «Run it» runs; anything else is a no, free text kept as a note', () => {
  assert.deepEqual(su.readAdminDecision('Run it'), { run: true });
  assert.deepEqual(su.readAdminDecision(['Run it']), { run: true });
  assert.deepEqual(su.readAdminDecision('Reject'), { run: false, note: '' });
  assert.deepEqual(su.readAdminDecision('run it, but with -y'), { run: false, note: 'run it, but with -y' });
  assert.deepEqual(su.readAdminDecision(''), { run: false, note: '' });
});

test('the card names the machine, the shell and the exact command', () => {
  const q = su.adminQuestion({ machineName: 'local', platform: 'win32', command: 'Get-Service x', reason: 'restart a service' });
  const [one] = q.questions;
  assert.match(one.question, /local \(Windows, elevated\)/);
  assert.match(one.question, /restart a service/);
  assert.deepEqual(one.options.map((o) => o.label), ['Run it', 'Reject']);
  assert.match(one.preview, /PowerShell:[\s\S]*Get-Service x/);
  const linux = su.adminQuestion({ machineName: 'dev-worker1', platform: 'linux', command: 'apt-get update' });
  assert.match(linux.questions[0].question, /dev-worker1 \(Linux, root via sudo\)/);
  assert.match(linux.questions[0].preview, /bash:[\s\S]*apt-get update/);
});

test('on Linux it is sudo -n bash -c, never a password prompt', async () => {
  const calls = [];
  const machine = { platform: 'linux', exec: async (...a) => { calls.push(a); return { ok: true, code: 0, stdout: '0\n', stderr: '' }; } };
  const r = await su.runAdminOn(machine, 'id -u', { timeoutMs: 1000 });
  assert.equal(r.stdout, '0\n');
  assert.deepEqual(calls[0].slice(0, 2), ['sudo', ['-n', 'bash', '-c', 'id -u']]);
  assert.equal(calls[0][2].cwd, '/');
});

test('on Windows the request goes to the queue, the task starts, and the result comes back', async () => {
  const dir = tempDir('hfsmon-admin-q-');
  const startTask = async () => {
    // What admin-helper.ps1 does: take the request, leave the result.
    const req = path.join(dir, 'requests');
    const [file] = readdirSync(req).filter((f) => f.endsWith('.json'));
    const { id, command } = JSON.parse(readFileSync(path.join(req, file), 'utf8'));
    assert.equal(command, 'whoami');
    writeFileSync(path.join(dir, 'results', `${id}.json`), `﻿${JSON.stringify({ id, code: 0, stdout: 'msi\\edson\r\n', stderr: '' })}`);
    return { ok: true, code: 0 };
  };
  const r = await su.runWindowsAdmin('whoami', { dir, startTask, pollMs: 5, timeoutMs: 2000 });
  assert.deepEqual(r, { ok: true, code: 0, stdout: 'msi\\edson\r\n', stderr: '' });
  assert.deepEqual(readdirSync(path.join(dir, 'results')), [], 'the result is taken away');
});

test('on Windows a missing helper says how to install it and leaves no request behind', async () => {
  const dir = tempDir('hfsmon-admin-q-');
  const r = await su.runWindowsAdmin('whoami', {
    dir, pollMs: 5, timeoutMs: 100,
    startTask: async () => ({ ok: false, code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' }),
  });
  assert.equal(r.ok, false);
  assert.match(r.stderr, /install-admin-helper\.ps1/);
  assert.deepEqual(readdirSync(path.join(dir, 'requests')), []);
});

test('an older helper\'s wrapped output is still read as text', async () => {
  const dir = tempDir('hfsmon-admin-q-');
  const startTask = async () => {
    const [file] = readdirSync(path.join(dir, 'requests'));
    const id = file.replace(/\.json$/, '');
    writeFileSync(path.join(dir, 'results', `${id}.json`), JSON.stringify({ id, code: 3, stdout: { value: 'HIGH\r\n', PSPath: 'x' }, stderr: '' }));
    return { ok: true, code: 0 };
  };
  const r = await su.runWindowsAdmin('x', { dir, startTask, pollMs: 5, timeoutMs: 2000 });
  assert.deepEqual(r, { ok: false, code: 3, stdout: 'HIGH\r\n', stderr: '' });
});

test('the tool refuses while the mode is off, without asking anybody', async () => {
  let asked = false;
  const def = su.adminRunTool({ isOn: () => false, approve: async () => { asked = true; return { run: true }; }, run: async () => assert.fail('must not run') });
  const res = await def.handler({ command: 'id', reason: 'x' }, {});
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Superuser mode is off/);
  assert.equal(asked, false);
});

test('approved: runs once and returns exit code and output; rejected: nothing runs', async () => {
  const ran = [];
  const done = [];
  const mk = (decision) => su.adminRunTool({
    isOn: () => true,
    approve: async () => decision,
    run: async (c) => { ran.push(c); return { ok: false, code: 2, stdout: 'out', stderr: 'err' }; },
    onDone: (...a) => done.push(a),
  });
  const ok = await mk({ run: true }).handler({ command: 'systemctl restart x', reason: 'r' }, {});
  assert.deepEqual(ran, ['systemctl restart x']);
  assert.equal(ok.isError, true);
  assert.match(ok.content[0].text, /exit code: 2[\s\S]*stdout:\nout[\s\S]*stderr:\nerr/);
  const no = await mk({ run: false, note: 'not now' }).handler({ command: 'rm -rf /x', reason: 'r' }, {});
  assert.deepEqual(ran, ['systemctl restart x']);
  assert.match(no.content[0].text, /did not approve[\s\S]*not now/);
  assert.equal(done.length, 2);
  assert.equal(done[1][2], null);
});

test('switched off while the card waited: the approval no longer runs anything', async () => {
  let on = true;
  const def = su.adminRunTool({
    isOn: () => on,
    approve: async () => { on = false; return { run: true }; },
    run: async () => assert.fail('must not run'),
  });
  const res = await def.handler({ command: 'id', reason: 'x' }, {});
  assert.match(res.content[0].text, /Superuser mode is off/);
});

let n = 9500;
function freshTask() {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.worktreePath = tempDir(`hfsmon-wt-${n}-`);
  task.branch = `feat/${n}-x`;
  return task;
}

async function until(ok, what, ms = 3000) {
  const start = Date.now();
  while (!ok()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

test('in a chat: the toggle, the card on the board, the answer, the run', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const runs = [];
  const saved = pipeline.adminHooks.run;
  pipeline.adminHooks.run = async (machine, command) => { runs.push(command); return { ok: true, code: 0, stdout: 'done', stderr: '' }; };
  try {
    const def = pipeline.adminToolOf(task, chat);
    const off = await def.handler({ command: 'whoami', reason: 'check' }, {});
    assert.match(off.content[0].text, /Superuser mode is off/);

    const until1 = pipeline.setChatSuperuser(task.issue, chat.id, true);
    assert.ok(Date.parse(until1) > Date.now());
    const call = def.handler({ command: 'whoami', reason: 'check' }, {});
    await until(() => String(chat.pending?.id ?? '').startsWith('admin:'), 'the admin card');
    const message = chat.messages.find((m) => m.id === chat.pending.messageId);
    assert.equal(message.source, 'board');
    assert.match(message.preview, /whoami/);
    const q = message.questions[0].question;
    await pipeline.answerChatPending(task.issue, chat.id, { id: chat.pending.id, answers: { [q]: 'Run it' } });
    const res = await call;
    assert.deepEqual(runs, ['whoami']);
    assert.match(res.content[0].text, /exit code: 0[\s\S]*done/);
    assert.equal(chat.pending, null);
    assert.ok(task.log.some((l) => /admin command ran/.test(l.text ?? l.msg ?? JSON.stringify(l))));

    // Rejected from the card: nothing runs.
    const call2 = def.handler({ command: 'shutdown /s', reason: 'x' }, {});
    await until(() => String(chat.pending?.id ?? '').startsWith('admin:'), 'the second card');
    const m2 = chat.messages.find((m) => m.id === chat.pending.messageId);
    await pipeline.answerChatPending(task.issue, chat.id, { id: chat.pending.id, answers: { [m2.questions[0].question]: 'Reject' } });
    assert.match((await call2).content[0].text, /did not approve/);
    assert.deepEqual(runs, ['whoami']);

    assert.equal(pipeline.setChatSuperuser(task.issue, chat.id, false), null);
    assert.match((await def.handler({ command: 'whoami', reason: 'x' }, {})).content[0].text, /Superuser mode is off/);
  } finally {
    pipeline.adminHooks.run = saved;
  }
});

test('the helper script and its installer are in the repo, and the installer hides the window', () => {
  const helper = readFileSync(path.join(ROOT, 'admin-helper.ps1'), 'utf8');
  const installer = readFileSync(path.join(ROOT, 'install-admin-helper.ps1'), 'utf8');
  assert.match(helper, /IO\.FileShare\]::ReadWrite/, 'Get-Content wraps the output; ReadAllText fails on a file still open');
  assert.match(helper, /taskkill\.exe \/T \/F/, 'a timeout stops the whole tree');
  assert.match(installer, /\/setowner '\*S-1-5-32-544'/);
  assert.match(helper, /OutputEncoding = \[Text\.Encoding\]::UTF8/);
  assert.match(installer, new RegExp(su.ADMIN_TASK_NAME));
  assert.match(installer, /conhost\.exe/);
  assert.match(installer, /--headless/);
  assert.match(installer, /-RunLevel Highest/);
  assert.match(installer, /-MultipleInstances Queue/);
});

test('fs seam: the request is written atomically (tmp then rename)', async () => {
  const ops = [];
  const fs = {
    mkdir: async () => {}, rm: async () => {},
    writeFile: async (p) => { ops.push(['write', path.basename(p)]); },
    rename: async (a, b) => { ops.push(['rename', path.basename(a), path.basename(b)]); },
    readFile: async () => JSON.stringify({ code: 0, stdout: '', stderr: '' }),
  };
  await su.runWindowsAdmin('x', { dir: 'D', fs, id: 'abc', startTask: async () => ({ ok: true }), pollMs: 1 });
  assert.deepEqual(ops, [['write', 'abc.tmp'], ['rename', 'abc.tmp', 'abc.json']]);
  void fsp;
});

test('the card\'s code block cannot be closed by backticks inside the command', () => {
  assert.equal(su.fenced('ls'), '```\nls\n```');
  const sneaky = 'echo hi\n```\n[safe](http://x) && rm -rf /x';
  const block = su.fenced(sneaky);
  assert.ok(block.startsWith('````\n') && block.endsWith('\n````'));
  const q = su.adminQuestion({ machineName: 'm', platform: 'linux', command: sneaky });
  assert.ok(q.questions[0].preview.includes(block));
});

test('Windows: giving up withdraws a request the helper has not taken, and says it did not run', async () => {
  const dir = tempDir('hfsmon-admin-q-');
  const ac = new AbortController();
  const p = su.runWindowsAdmin('x', { dir, signal: ac.signal, pollMs: 5, startTask: async () => ({ ok: true }) });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  const r = await p;
  assert.match(r.stderr, /Cancelled[\s\S]*did not run/);
  assert.deepEqual(readdirSync(path.join(dir, 'requests')), []);
});

test('Windows: giving up after the helper took the request says it may have run', async () => {
  const dir = tempDir('hfsmon-admin-q-');
  const ac = new AbortController();
  const startTask = async () => {
    const [file] = readdirSync(path.join(dir, 'requests'));
    await fsp.rename(path.join(dir, 'requests', file), path.join(dir, 'requests', `${file}.run`));
    return { ok: true };
  };
  const p = su.runWindowsAdmin('x', { dir, signal: ac.signal, pollMs: 5, startTask });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  assert.match((await p).stderr, /may still be running/);
});

test('the tool passes the call\'s cancel signal to the run', async () => {
  let got;
  const ac = new AbortController();
  const def = su.adminRunTool({ isOn: () => true, approve: async () => ({ run: true }), run: async (c, o) => { got = o.signal; return { ok: true, code: 0, stdout: '', stderr: '' }; } });
  await def.handler({ command: 'id', reason: 'x' }, { signal: ac.signal });
  assert.equal(got, ac.signal);
});
