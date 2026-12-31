import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import es from '../../web/src/i18n/strings/es.js';

// No web test runner: the card's canvas warning is pinned by reading the
// sources as text, like web-card-settings.test.mjs does.
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const card = read('components/TaskCard.jsx');
const settings = read('components/card/SettingsGroup.jsx');

test('the card has no canvas switch of its own: the project decides', () => {
  for (const src of [card, settings, read('components/ChatPanel.jsx')]) {
    assert.doesNotMatch(src, /onSetDesign|task\.design\b/);
  }
  assert.equal('design' in es.card.settings, false);
});

test('a canvas that could not be opened shows as a warning line, on compact cards too', () => {
  assert.equal(es.board.card.canvasWarning, 'No se pudo abrir un lienzo de diseño ({stage})');
  // Not behind `rich`, and a stage with no label still names itself.
  assert.match(card, /\n\s+\{task\.canvasWarning && \(\s+<p className="tc-line tc-line-warn"/);
  assert.match(card, /fill\(t\.canvasWarning, \{ stage: phaseLabel\(task\.canvasWarning\.stage\) \?\? task\.canvasWarning\.stage \}\)/);
  // The reason is on the line itself: a phone has no tooltip.
  assert.match(card, /String\(task\.canvasWarning\.reason\)\.slice\(0, 160\)/);
});

test('«🎨 Diseño» is gone from the card sources', () => {
  const dir = path.join(WEB, 'components/card');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsx')).map((f) => path.join(dir, f));
  files.push(path.join(WEB, 'components/TaskCard.jsx'));
  for (const f of files) assert.equal(fs.readFileSync(f, 'utf8').includes('🎨 Diseño'), false, f);
});
