import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { boardFilePath, readBoardFile, removeBoardFile, writeBoardFile } from '../src/boardfile.js';
import { restartSibling } from '../src/siblingrunner.js';
import { tempDir } from './teardown.mjs';

test('board.json: written, read while its process lives, removed only by its owner', () => {
  const dir = tempDir('hfsmon-boardfile-');
  assert.equal(readBoardFile(dir), null);
  writeBoardFile(dir, { port: 7420, unit: 'x.service', root: '/r' });
  assert.deepEqual(readBoardFile(dir), { pid: process.pid, port: 7420, unit: 'x.service', root: '/r' });
  removeBoardFile(dir, process.pid + 1);
  assert.ok(existsSync(boardFilePath(dir)));
  removeBoardFile(dir);
  assert.equal(existsSync(boardFilePath(dir)), false);
});

test('board.json: a dead PID or a garbled file reads as no board', () => {
  const dir = tempDir('hfsmon-boardfile-');
  writeFileSync(boardFilePath(dir), JSON.stringify({ pid: 2 ** 30, port: 1, root: '/r' }));
  assert.equal(readBoardFile(dir), null);
  writeFileSync(boardFilePath(dir), '{');
  assert.equal(readBoardFile(dir), null);
});

test('sibling runner: no process from server/ means nothing is asked of systemd', async () => {
  const calls = [];
  const r = await restartSibling({ root: tempDir('hfsmon-nosibling-'), boardUnit: 'b.service', run: async (...a) => { calls.push(a); return { code: 1, stdout: '' }; }, force: true });
  assert.equal(r.status, 'absent');
  assert.deepEqual(calls, []);
});
