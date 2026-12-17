import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Static guards for the Windows scripts; they run everywhere (no PowerShell needed).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

describe('windows scripts (static guards)', () => {
  test('rollback and repair do not override core.autocrlf', () => {
    for (const f of ['upgrade.ps1', 'start.ps1', 'restart.ps1']) {
      assert.doesNotMatch(read(f), /-c\s+core\.autocrlf=false/, f);
    }
  });

  test('rolledBack is only true when nothing went wrong', () => {
    assert.match(read('upgrade.ps1'), /rolledBack\s*=\s*\(\$problems\.Count -eq 0\)/);
  });

  test('start.ps1 clears the marker only for phase start; restart.ps1 owns its marker', () => {
    assert.match(read('start.ps1'), /phase.{0,40}-eq 'start'/);
    const r = read('restart.ps1');
    assert.match(r, /Set-Marker \$before/);
    assert.match(r, /ownMarker/);
  });

  test('the crash cause pattern picks the error line, not a throw statement', () => {
    const m = read('upgrade.ps1').match(/\$_ -match '(\^\\s\*\(\[A-Za-z_\.\]\*Error[^']*)'/);
    assert.ok(m, 'pattern found');
    const re = new RegExp(m[1]);
    for (const ok of ['Error: boom', 'TypeError [ERR_X]: bad', 'Error [ERR_MODULE_NOT_FOUND]: nope']) assert.match(ok, re);
    assert.doesNotMatch('throw new Error(zzWhy);', re);
  });
});
