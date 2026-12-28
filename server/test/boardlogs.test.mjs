import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_TOOL_NAMES, MAX_TASKS, DEFAULT_TAIL, MAX_TAIL, MAX_CHARS, MAX_LINE_CHARS,
  listTasks, readTaskLog, boardTools, boardMcpServers,
} from '../src/boardlogs.js';
import { redact } from '../src/secrets.js';

const entry = (line, over = {}) => ({ ts: '2026-01-01T00:00:00.000Z', phase: 'fix', line, ...over });
const task = (issue, over = {}) => ({
  issue, project: 'alpha', state: 'fixing', title: `Title ${issue}`,
  updatedAt: `2026-01-0${(issue % 9) + 1}T00:00:00.000Z`, log: [entry(`line of ${issue}`)], ...over,
});
const many = (n, make = (i) => entry(`row-${i}`)) => Array.from({ length: n }, (_, i) => make(i));

/** A chat of task #1 in `alpha`, next to another project and a project-chat holder. */
const world = (over = {}) => {
  const all = [
    task(1),
    task(2),
    task(3, { project: 'beta', title: 'Beta secret', log: [entry('beta only')] }),
    task(4, { kind: 'project', title: 'Holder', log: [entry('holder only')] }),
  ];
  return { self: all[0], tasks: () => all, ...over };
};
const projectChat = () => world({ self: { kind: 'project', project: 'alpha', issue: null } });
const withLog = (log, over = {}) => {
  const t = task(1, { log, ...over });
  return { self: t, tasks: () => [t] };
};
/** The log lines of an answer, without its header. */
const body = (text) => {
  const lines = text.split('\n');
  return lines.slice(lines.findIndex((l) => l.endsWith('matching lines (newest last).')) + 1);
};

test('list_tasks shows only the tasks of the chat\'s project, never a project holder', () => {
  const text = listTasks(world());
  assert.match(text, /^#1 /m);
  assert.match(text, /^#2 /m);
  assert.doesNotMatch(text, /#3|#4|Beta secret|Holder/);
});

test('list_tasks marks the chat\'s own task and sorts by last activity, newest first', () => {
  const rows = listTasks(world()).split('\n');
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^#2 /);
  assert.doesNotMatch(rows[0], /this chat's task/);
  assert.match(rows[1], /^#1 \[fixing\] \(this chat's task\) Title 1 — last activity \S+, 1 log lines$/);
});

test('list_tasks puts finished tasks last and caps the list', () => {
  const all = [
    task(1, { state: 'done', updatedAt: '2030-01-01' }),
    ...many(MAX_TASKS, (i) => task(i + 2)),
  ];
  const rows = listTasks({ self: all[1], tasks: () => all }).split('\n');
  assert.equal(rows.length, MAX_TASKS + 1);
  assert.equal(rows.at(-1), '… and 1 older tasks.');
  assert.ok(!rows.some((r) => r.startsWith('#1 ')), 'the finished task is the one left out');
});

test('list_tasks copes with missing fields and an empty project', () => {
  const bare = { issue: 7, project: 'alpha', state: 'queued' };
  assert.match(listTasks({ self: { project: 'alpha' }, tasks: () => [bare] }), /last activity never, 0 log lines/);
  assert.match(listTasks({ self: { project: 'gamma' }, tasks: () => [bare] }), /gamma has no tasks/);
});

test('another project\'s task and a project holder cannot be read', () => {
  for (const issue of [3, 4, 99]) {
    assert.throws(() => readTaskLog(world(), { issue }), new RegExp(`No task #${issue} in the project alpha`));
    assert.throws(() => readTaskLog(projectChat(), { issue }), /No task #/);
  }
});

test('the same issue number in another project does not leak', () => {
  const own = task(5, { log: [entry('alpha five')] });
  const other = task(5, { project: 'beta', log: [entry('beta five')] });
  const text = readTaskLog({ self: own, tasks: () => [other, own] });
  assert.match(text, /alpha five/);
  assert.doesNotMatch(text, /beta five/);
});

test('a task chat reads its own issue by default, and others on request', () => {
  assert.match(readTaskLog(world()), /^Task #1 \[fixing\] Title 1\n[\s\S]*line of 1/);
  assert.match(readTaskLog(world(), {}), /line of 1/);
  assert.match(readTaskLog(world(), { issue: 2 }), /^Task #2 [\s\S]*line of 2/);
});

test('a project chat must name an issue', () => {
  assert.throws(() => readTaskLog(projectChat()), /pass `issue`/);
  assert.throws(() => readTaskLog(projectChat(), {}), /pass `issue`/);
  assert.match(readTaskLog(projectChat(), { issue: 2 }), /line of 2/);
});

test('grep is a plain substring, case ignored', () => {
  const w = withLog([entry('Error: boom'), entry('all good'), entry('an ERROR again'), entry('a.*b literal')]);
  const text = readTaskLog(w, { grep: 'error' });
  assert.match(text, /2 of 2 matching lines/);
  assert.doesNotMatch(text, /all good/);
  assert.deepEqual(body(readTaskLog(w, { grep: '.*' })).map((l) => l.replace(/^\S+ \[fix\] /, '')), ['a.*b literal']);
  assert.match(readTaskLog(w, { grep: '(' }), /0 of 0 matching lines/);
});

test('phase and run filters keep exact matches and combine with grep', () => {
  const w = withLog([
    entry('plan step', { phase: 'plan' }),
    entry('qa one', { phase: 'qa', run: 'r1' }),
    entry('qa two', { phase: 'qa', run: 'r2' }),
    entry('qa one again', { phase: 'qa', run: 'r1' }),
  ]);
  assert.deepEqual(body(readTaskLog(w, { phase: 'plan' })), ['2026-01-01T00:00:00.000Z [plan] plan step']);
  assert.equal(body(readTaskLog(w, { run: 'r1' })).length, 2);
  assert.equal(body(readTaskLog(w, { phase: 'qa', run: 'r1', grep: 'AGAIN' })).length, 1);
  assert.equal(body(readTaskLog(w, { phase: 'plan', run: 'r1' })).length, 0);
  assert.equal(body(readTaskLog(w, { phase: 'pla' })).length, 0);
});

test('tail keeps the newest matches, oldest first', () => {
  const w = withLog(many(10, (i) => entry(`row-${i}`, { phase: i % 2 ? 'fix' : 'plan' })));
  const text = readTaskLog(w, { phase: 'fix', tail: 2 });
  assert.match(text, /2 of 5 matching lines/);
  assert.deepEqual(body(text).map((l) => l.split(' ').pop()), ['row-7', 'row-9']);
});

test('tail has a default and is clamped', () => {
  const w = withLog(many(MAX_TAIL + 50));
  assert.equal(body(readTaskLog(w)).length, DEFAULT_TAIL);
  assert.equal(body(readTaskLog(w, { tail: 10 ** 9 })).length, MAX_TAIL);
  for (const tail of [0, -5, 1.9]) {
    const lines = body(readTaskLog(w, { tail }));
    assert.equal(lines.length, 1, `tail ${tail}`);
    assert.match(lines[0], new RegExp(`row-${MAX_TAIL + 49}$`));
  }
});

test('a task without a log, or with no match, answers with the header only', () => {
  const t = task(1, { log: undefined, title: undefined });
  const text = readTaskLog({ self: t, tasks: () => [t] });
  assert.equal(text, 'Task #1 [fixing] \n0 of 0 matching lines (newest last).');
});

test('the header carries the error, the stack, the last five runs and the log extent', () => {
  const w = withLog([entry('first', { ts: 't0' }), entry('second')], {
    error: `push failed ${SECRETS[0]}`,
    stack: { status: 'failed', error: 'port busy', services: { web: { exitCode: 1 }, api: {} } },
    runs: many(7, (i) => ({ id: `r${i}`, kind: 'qa', outcome: 'passed', startedAt: 's' })),
  });
  const text = readTaskLog(w, { grep: 'nothing matches' });
  assert.match(text, /^Error: push failed ghp_\*\*\*$/m);
  assert.match(text, /^Stack: failed \(web exited 1, api\) — port busy$/m);
  assert.deepEqual(text.match(/^Run r\d/gm), ['Run r2', 'Run r3', 'Run r4', 'Run r5', 'Run r6']);
  assert.match(text, /^The log holds 2 lines, the oldest from t0\.$/m);
});

test('a huge error in the header is cut', () => {
  const text = readTaskLog(withLog([], { error: 'z'.repeat(MAX_LINE_CHARS * 3) }));
  assert.ok(text.length < MAX_LINE_CHARS + 200);
});

test('a long line is cut', () => {
  const [line] = body(readTaskLog(withLog([entry('x'.repeat(MAX_LINE_CHARS + 500))])));
  assert.ok(line.endsWith(`${'x'.repeat(20)}… (cut)`));
  assert.equal(line.match(/xx+/)[0].length, MAX_LINE_CHARS);
});

test('the whole answer is bounded, dropping the oldest lines', () => {
  const w = withLog(many(100, (i) => entry(`row-${i} ${'y'.repeat(1500)}`)));
  const text = readTaskLog(w, { tail: MAX_TAIL });
  const lines = body(text);
  assert.ok(lines.join('\n').length <= MAX_CHARS);
  assert.ok(lines.length > 1 && lines.length < 100);
  assert.match(lines.at(-1), /row-99 /);
  assert.match(lines[0], new RegExp(`row-${100 - lines.length} `));
  assert.match(text, new RegExp(`${lines.length} of 100 matching lines`));
});

const SECRETS = [
  'ghp_abcdefgh12345678', 'gho_abcdefgh12345678', 'ghu_abcdefgh12345678', 'ghs_abcdefgh12345678',
  'ghr_abcdefgh12345678', 'github_pat_11ABCDEFG_abcdefgh', 'sk-ant-api03-abcdefgh_12345678',
];

test('redact hides tokens and URL credentials and keeps the rest', () => {
  for (const s of SECRETS) {
    const out = redact(`token=${s} done`);
    assert.ok(!out.includes(s), s);
    assert.match(out, /^token=(gh[pousr]_|github_pat_|sk-ant-)\*\*\* done$/);
  }
  assert.equal(redact('git push https://x-access-token:s3cret@github.com/o/r'), 'git push https://***@github.com/o/r');
  assert.equal(redact('Authorization: Bearer abc.def-ghi_jkl'), 'Authorization: Bearer ***');
  assert.equal(redact('see https://github.com/o/r and a@b.com'), 'see https://github.com/o/r and a@b.com');
  assert.equal(redact(undefined), '');
  assert.equal(redact(null), '');
});

test('log lines and titles come out redacted', () => {
  const t = task(1, { title: `T ${SECRETS[0]}`, log: [entry(`remote https://u:pw123@host/r ${SECRETS[6]}`)] });
  const w = { self: t, tasks: () => [t] };
  for (const text of [readTaskLog(w), listTasks(w)]) {
    assert.doesNotMatch(text, /pw123|abcdefgh/);
  }
});

test('a secret is redacted before the line is cut, so no part of it survives', () => {
  const [line] = body(readTaskLog(withLog([entry(`${'x '.repeat(MAX_LINE_CHARS / 2 - 5)}${SECRETS[0]}`)])));
  assert.doesNotMatch(line, /abcdefgh/);
});

const handlers = (deps) => Object.fromEntries(boardTools(deps).map((t) => [t.name, t]));

test('the two tools are read only', () => {
  const tools = boardTools(world());
  assert.deepEqual(tools.map((t) => t.name), ['list_tasks', 'task_log']);
  assert.deepEqual(BOARD_TOOL_NAMES, tools.map((t) => `mcp__board__${t.name}`));
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);
});

test('the handlers answer with text', async () => {
  const h = handlers(world());
  const list = await h.list_tasks.handler({}, {});
  assert.ok(!list.isError);
  assert.equal(list.content[0].type, 'text');
  assert.match(list.content[0].text, /#1 /);
  const log = await h.task_log.handler({ issue: 2 }, {});
  assert.ok(!log.isError);
  assert.match(log.content[0].text, /line of 2/);
});

test('the handlers return isError instead of throwing', async () => {
  const noIssue = await handlers(projectChat()).task_log.handler({}, {});
  assert.equal(noIssue.isError, true);
  assert.match(noIssue.content[0].text, /pass `issue`/);

  const foreign = await handlers(world()).task_log.handler({ issue: 3 }, {});
  assert.equal(foreign.isError, true);
  assert.match(foreign.content[0].text, /No task #3/);

  const broken = handlers({ self: { project: 'alpha' }, tasks: () => { throw new Error('store down'); } });
  for (const name of ['list_tasks', 'task_log']) {
    const res = await broken[name].handler({ issue: 1 }, {});
    assert.deepEqual(res, { isError: true, content: [{ type: 'text', text: 'store down' }] });
  }
});

test('the server is offered to a chat under the name board', () => {
  const { board } = boardMcpServers(world());
  assert.equal(board.type, 'sdk');
  assert.equal(board.name, 'board');
});

test('a masked secret cannot be probed with grep, and more key shapes are masked', () => {
  const tasks = () => [{ project: 'p', issue: 1, state: 'fixing', log: [{ ts: 't', phase: 'fix', line: 'token ghp_SECRETsecret123' }] }];
  assert.match(readTaskLog({ self: { project: 'p', issue: 1 }, tasks }, { grep: 'ghp_SECRETs' }), /0 of 0 matching/);
  assert.equal(redact('postgres://u:p@ss@host/db'), 'postgres://***@host/db');
  assert.equal(redact('sk-proj-abcdefgh1234 AKIAABCDEFGHIJKLMNOP'), 'sk-proj-*** AKIA***');
  assert.equal(redact('http://h/x?access_token=abc123&y=1'), 'http://h/x?access_token=***&y=1');
});
