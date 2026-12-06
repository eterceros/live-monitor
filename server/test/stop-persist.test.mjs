// «Detener» survives a restart: the request is written to disk the moment it is
// made, and the next boot honours it.
//
// The store is a singleton that reads its file once, at import, so each board
// "life" is its own process. This file is both the test and the child: run with
// STOP_PERSIST_CHILD set, it plays one life of the board against the data dir it
// inherits and never registers a test.
//
//  1. `stop`: a run that hangs forever is stopped, the store is flushed, and the
//     process dies (`process.exit`) before the run can end — the board killed
//     between «Detener» and the end of the run. A second task's stopped run DOES
//     end (control): its `finally` drops the mark before the flush.
//  2. The parent reads tasks.json raw: the mark is on disk for the first, gone for
//     the control.
//  3. `boot`: a fresh store loads the same dir and prints what it believes.
//  4. The parent reads tasks.json raw again: what boot settled was written back.
import './isolate.mjs';   // first: the children inherit this data directory
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './isolate.mjs';

const HUNG = 9101;     // stopped, the process dies before the run ends
const ENDED = 9102;    // stopped, and the run ends before the flush (control)
const CHILD = process.env.STOP_PERSIST_CHILD;

if (CHILD === 'stop') {
  const pipeline = await import('../src/pipeline.js');
  const { store } = await import('../src/store.js');
  const { settings } = await import('../src/settings.js');
  settings.update({ autoStart: false, maxActiveTasks: settings.ceiling });
  const add = (n) => Object.assign(
    store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs'),
    { branch: `feat/${n}-x`, worktreePath: null },
  );
  const hung = add(HUNG);
  const ended = add(ENDED);
  let release;
  const released = new Promise((r) => { release = r; });
  pipeline.pipelineHooks.run = (task) => (task.issue === ENDED ? released : new Promise(() => {}));
  pipeline.startPipelineOf(hung, 'fixing');
  pipeline.startPipelineOf(ended, 'fixing');
  pipeline.stopTask(`hfs#${HUNG}`);
  pipeline.stopTask(`hfs#${ENDED}`);
  if (!hung.stopRequestedAt || !ended.stopRequestedAt) throw new Error('stopTask did not mark the tasks');
  release();
  for (let i = 0; i < 200 && 'stopRequestedAt' in ended; i += 1) await new Promise((r) => { setTimeout(r, 5); });
  if ('stopRequestedAt' in ended) throw new Error('the ended run kept its stop mark');
  store.flush();
  process.exit(0);   // the hung run never reaches its finally
} else if (CHILD === 'boot') {
  const { store } = await import('../src/store.js');
  const pick = (t) => t && ({
    state: t.state, prevState: t.prevState, phase: t.phase, error: t.error,
    errorCode: t.errorCode, pending: t.pending, hasMark: 'stopRequestedAt' in t,
  });
  store.flush();
  process.stdout.write(JSON.stringify({ hung: pick(store.get(`hfs#${HUNG}`)), ended: pick(store.get(`hfs#${ENDED}`)) }));
  process.exit(0);
} else {
  const SELF = fileURLToPath(import.meta.url);
  const life = (mode) => {
    const r = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, STOP_PERSIST_CHILD: mode, HFSMON_DATA_DIR: DATA_DIR, HFSMON_NO_AUTOSTART: '1' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(r.status, 0, `child '${mode}' failed (status ${r.status}, signal ${r.signal}):\n${r.stderr}`);
    return r.stdout;
  };
  const onDisk = (issue) => {
    const all = JSON.parse(readFileSync(path.join(DATA_DIR, 'tasks.json'), 'utf8'));
    const t = Object.values(all).find((x) => x && x.issue === issue);
    assert.ok(t, `#${issue} is in tasks.json`);
    return t;
  };

  test('«Detener» is written to disk and honoured at the next boot', { timeout: 60_000 }, () => {
    life('stop');

    // On disk after the board died: the mark is there, and the state is still the run's.
    const hungRaw = onDisk(HUNG);
    assert.equal(typeof hungRaw.stopRequestedAt, 'string', 'the stop request reached tasks.json');
    assert.ok(!Number.isNaN(Date.parse(hungRaw.stopRequestedAt)));
    assert.notEqual(hungRaw.state, 'error', 'the hung run never settled before the process died');

    // Control: a stopped run that ended drops its mark before the flush.
    const endedRaw = onDisk(ENDED);
    assert.equal('stopRequestedAt' in endedRaw, false, 'a run that ended leaves no stop mark on disk');
    assert.equal(endedRaw.state, 'error');
    assert.equal(endedRaw.errorCode, 'stopped');

    // The next boot.
    const seen = JSON.parse(life('boot'));
    assert.equal(seen.hung.state, 'error');
    assert.equal(seen.hung.errorCode, 'stopped');
    assert.equal(seen.hung.phase, 'fixing');
    assert.match(seen.hung.error, /^Stopped by you at /);
    assert.equal(seen.hung.pending, null);
    assert.equal(seen.hung.hasMark, false, 'boot drops the mark');
    // The control is untouched by boot's stop branch.
    assert.equal(seen.ended.state, 'error');
    assert.equal(seen.ended.errorCode, 'stopped');
    assert.equal(seen.ended.hasMark, false);

    // And boot wrote what it settled back: a third boot would not see the mark either.
    const after = onDisk(HUNG);
    assert.equal('stopRequestedAt' in after, false);
    assert.equal(after.state, 'error');
    assert.equal(after.errorCode, 'stopped');
  });
}
