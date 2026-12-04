import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { silenceKnownWarnings, SILENCED_WARNINGS } from '../src/sdkwarnings.js';

/** A stand-in for `process`: records what reaches the real `emitWarning`. */
function fakeProcess() {
  const emitted = [];
  return { emitted, emitWarning(warning, ...rest) { emitted.push([warning, ...rest]); } };
}

test('the SDK warning about canUseTool under bypass is dropped, in the form the SDK emits it', () => {
  const proc = fakeProcess();
  silenceKnownWarnings(proc);
  proc.emitWarning('canUseTool will not be invoked: …', { code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED' });
  proc.emitWarning('same, positional', 'Warning', 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED');
  proc.emitWarning(Object.assign(new Error('as an Error'), { code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED' }));
  assert.deepEqual(proc.emitted, []);
});

test('every other warning still goes out, unchanged', () => {
  const proc = fakeProcess();
  silenceKnownWarnings(proc);
  proc.emitWarning('a real one', { code: 'SOMETHING_ELSE' });
  proc.emitWarning('no code at all');
  proc.emitWarning('deprecated', 'DeprecationWarning', 'DEP0001');
  assert.deepEqual(proc.emitted.map((e) => e[0]), ['a real one', 'no code at all', 'deprecated']);
  assert.deepEqual(proc.emitted[0][1], { code: 'SOMETHING_ELSE' });
});

test('wrapping twice does not stack, and only the one code is silenced', () => {
  const proc = fakeProcess();
  silenceKnownWarnings(proc);
  const once = proc.emitWarning;
  silenceKnownWarnings(proc);
  assert.equal(proc.emitWarning, once);
  assert.deepEqual([...SILENCED_WARNINGS], ['CLAUDE_SDK_CAN_USE_TOOL_SHADOWED']);
});

test('the board silences it at start-up, and the SDK it ships still emits that very code', () => {
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(index, /\nsilenceKnownWarnings\(\);\r?\n/);
  const sdk = readFileSync(new URL('../node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs', import.meta.url), 'utf8');
  assert.ok(sdk.includes('CLAUDE_SDK_CAN_USE_TOOL_SHADOWED'), 'if the SDK renames the code, this silences nothing: update SILENCED_WARNINGS');
});
