// A code-only update names its steps for what they do: no SDK install, no claude.exe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { upgradeStepLabel } from '../../web/src/status.js';

test('code-only jobs relabel the install and verify steps, others keep theirs', () => {
  assert.notEqual(upgradeStepLabel('laptop_install', null, true), upgradeStepLabel('laptop_install'));
  assert.notEqual(upgradeStepLabel('laptop_verify', null, true), upgradeStepLabel('laptop_verify'));
  assert.doesNotMatch(upgradeStepLabel('laptop_install', null, true), /SDK instal|install the SDK/i);
  assert.doesNotMatch(upgradeStepLabel('laptop_verify', 'follow', true), /claude\.exe/);
  assert.equal(upgradeStepLabel('laptop_pull', null, true), upgradeStepLabel('laptop_pull'));
});
