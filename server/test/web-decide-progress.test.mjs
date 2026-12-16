import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROPOSAL_STAGES, STALL_MS, proposalProgressView, wholeTime } from '../../web/src/components/decideProgress.js';
import { boardSkew, noteBoardTime, resetBoardClock } from '../../web/src/boardClock.js';
import en from '../../web/src/i18n/strings/en.js';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const iso = (ms) => new Date(T0 + ms).toISOString();
const running = (over = {}) => ({
  stage: 'code', queueAhead: 0, startedAt: iso(0), runningAt: iso(10_000), at: iso(10_000),
  filesRead: 3, activity: { kind: 'read', target: 'a.js' }, estimateMs: 100_000, estimateRough: false, ...over,
});
const view = (progress, at, extra = {}) => proposalProgressView(progress, { now: T0 + at, seenAt: T0 + at, ...extra });

test('the percentage and the time left come from the time since it started running', () => {
  const v = view(running(), 50_000);
  assert.deepEqual([v.current, v.percent, v.leftMs, v.elapsedMs, v.over], [2, 40, 60_000, 50_000, false]);
});

test('the percentage stops at 95, never goes back, and past the estimate there is no time left', () => {
  assert.equal(view(running(), 109_000).percent, 95);
  const late = view(running(), 300_000);
  assert.deepEqual([late.percent, late.leftMs, late.over], [95, null, true]);
  // The estimate grew under us.
  assert.equal(view(running({ estimateMs: 1_000_000 }), 50_000, { floor: 40 }).percent, 40);
});

test('queued: no percentage, no stall warning, and how many are ahead', () => {
  const v = view(running({ stage: 'queued', queueAhead: 2, runningAt: null, activity: null }), 600_000);
  assert.deepEqual([v.current, v.queueAhead, v.percent, v.leftMs, v.stalled, v.rough], [0, 2, null, null, false, false]);
  assert.equal(v.elapsedMs, 600_000);
});

test('no activity for a while is said, and an update seen arriving clears it', () => {
  assert.equal(view(running(), 10_000 + STALL_MS - 1000).stalled, false);
  assert.equal(view(running(), 10_000 + STALL_MS).stalled, true);
  // This clock is ten minutes ahead of the board's: the first fresh update says so.
  const ahead = 600_000;
  const v = proposalProgressView(running({ at: iso(40_000) }), { now: T0 + 40_000 + ahead, seenAt: T0 + 40_000 + ahead, fresh: true });
  assert.deepEqual([v.stalled, v.percent, v.elapsedMs], [false, 30, 40_000]);
});

test('a clock behind the board never gives negative times', () => {
  const v = view(running({ at: iso(40_000) }), -500_000);
  assert.ok(v.elapsedMs > 0 && v.percent >= 0 && v.leftMs > 0 && !v.stalled);
  // The board being ahead is corrected from the first answer.
  assert.equal(v.elapsedMs, 40_000);
  const empty = view({ stage: 'changes' }, 0);
  assert.deepEqual([empty.elapsedMs, empty.percent, empty.stalled, empty.filesRead], [null, null, false, 0]);
});

test('the clock gap comes from sentAt as it arrives, and is null without it', () => {
  resetBoardClock();
  noteBoardTime(JSON.stringify({ type: 'task', task: { title: '"sentAt":"2000-01-01"' } }), T0);
  assert.equal(boardSkew(), null);
  noteBoardTime(JSON.stringify({ progress: { sentAt: iso(20_000) } }), T0 + 620_000);
  assert.equal(boardSkew(), 600_000);
  resetBoardClock();
});

test('a browser clock ahead does not warn on opening, and elapsed never steps back', () => {
  const ahead = 600_000;
  const opened = view(running(), 50_000 + ahead, { skew: ahead });
  assert.deepEqual([opened.stalled, opened.percent, opened.elapsedMs], [false, 40, 50_000]);
  // A slower message makes the gap look larger.
  assert.equal(view(running(), 50_000 + ahead, { skew: ahead + 3000, elapsedFloor: opened.elapsedMs }).elapsedMs, 50_000);
  // A silence measured with the gap is still said.
  assert.equal(view(running(), 10_000 + STALL_MS + ahead, { skew: ahead }).stalled, true);
});

test('times under ten seconds are whole', () => {
  assert.equal(wholeTime(3000), '3 s');
  assert.equal(wholeTime(75_000), '1 min 15 s');
});

test('every stage and activity has its words', () => {
  for (const s of PROPOSAL_STAGES) assert.ok(en.dialogs.decide.progress.stages[s]);
  for (const k of ['read', 'search', 'list']) assert.match(en.dialogs.decide.progress.activity[k], /\{target\}/);
});

test('the dialog keeps the old look without progress and can start over', () => {
  const dialog = fs.readFileSync(path.join(WEB, 'components/DecideDialog.jsx'), 'utf8');
  assert.match(dialog, /proposal\?\.status === 'running' && proposal\.progress/);
  assert.match(dialog, /d\.preparing/);
  assert.match(dialog, /propose\(false, true\)/);
});

test("the dialog re-arms its one request only when a running proposal disappears", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../web/src/components/DecideDialog.jsx", import.meta.url), "utf8");
  if (!src.includes("if (wasRunning.current && !proposal) asked.current = false;")) throw new Error("re-arm guard changed");
  if (/status === .running.\) asked\.current = false/.test(src)) throw new Error("re-arms while running: two languages loop");
});
