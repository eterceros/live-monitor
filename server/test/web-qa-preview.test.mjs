import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import es from '../../web/src/i18n/strings/es.js';

// How the Browser QA panel opens its evidence, read as text; the viewer itself
// is exercised in web/test/browser/carousel.spec.js.

const WEB = path.resolve(import.meta.dirname, '..', '..', 'web', 'src');
const rd = (...p) => readFileSync(path.join(WEB, ...p), 'utf8').replace(/\r\n/g, '\n');

test('a screenshot and a video open in the viewer, not as a file in a new tab', () => {
  const panel = rd('components', 'BrowserQaPanel.jsx');
  assert.doesNotMatch(panel, /href=\{url\(e\.path\)\}/);
  assert.match(panel, /className="qa-shot"[\s\S]{0,200}onClick=\{\(\) => openViewer\(e\.path\)\}/);
  assert.match(panel, /className="qa-zoom" aria-label=\{t\.card\.qa\.zoomAria\}/);
  assert.match(panel, /<QaVideo [^>]*\bplaysInline\b/, 'iPhone plays in place');
  assert.equal(es.card.qa.zoomAria, 'Ampliar el vídeo');
});

test('downloading stays possible from the viewer, and Back closes it', () => {
  const viewer = rd('components', 'EvidenceCarousel.jsx');
  assert.match(viewer, /href=\{url\(item\.path\)\} download=\{item\.name\}/);
  assert.match(viewer, /addEventListener\('popstate'/);
  assert.match(viewer, /<QaVideo [^>]*\bplaysInline\b/);
});
