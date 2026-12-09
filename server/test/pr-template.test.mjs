// PR templates and guides of the watched repository: where they are found.
// Everything happens in temporary directories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { prTemplatesFor, guideFilesFor, MAX_TEMPLATE_CHARS } from '../src/pr-template.js';

function fakeRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hfsmon-prtpl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(repo, rel, text) {
  const file = path.join(repo, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const TITRATION = '## What changes\n\n## In plain words\n\n## Architecture decisions\n\n'
  + '## Side effects checked\n\n## How to verify\n\n**Tested by hand**\n\n## Links\n- Closes #\n';

test('no template, no repoPath: empty answers', (t) => {
  const repo = fakeRepo(t);
  assert.deepEqual(prTemplatesFor({ repoPath: repo }), []);
  assert.deepEqual(prTemplatesFor({}), []);
  assert.deepEqual(prTemplatesFor(), []);
  assert.deepEqual(guideFilesFor({ repoPath: repo }), []);
  assert.deepEqual(guideFilesFor(), []);
});

test('finds an upper-case template in .github and reads its headings', (t) => {
  const repo = fakeRepo(t);
  write(repo, '.github/PULL_REQUEST_TEMPLATE.md', TITRATION);
  const [tpl, ...rest] = prTemplatesFor({ repoPath: repo });
  assert.equal(rest.length, 0);
  assert.equal(tpl.path, '.github/PULL_REQUEST_TEMPLATE.md');
  assert.equal(tpl.text, TITRATION);
  assert.deepEqual(tpl.headings.map((h) => h.title), [
    'What changes', 'In plain words', 'Architecture decisions',
    'Side effects checked', 'How to verify', 'Links',
  ]);
  assert.ok(tpl.headings.every((h) => h.level === 2), 'bold text is not a heading');
});

test('finds a lower-case template in .github, in the root and in docs', (t) => {
  for (const rel of ['.github/pull_request_template.md', 'pull_request_template.md', 'docs/pull_request_template.md']) {
    const repo = fakeRepo(t);
    write(repo, rel, '## Summary\n');
    const found = prTemplatesFor({ repoPath: repo });
    assert.deepEqual(found.map((f) => f.path), [rel]);
  }
});

test('a PULL_REQUEST_TEMPLATE folder yields every .md template, sorted', (t) => {
  const repo = fakeRepo(t);
  write(repo, '.github/PULL_REQUEST_TEMPLATE/feature.md', '## Feature\n');
  write(repo, '.github/PULL_REQUEST_TEMPLATE/bugfix.md', '## Bug\n## Fix\n');
  write(repo, '.github/PULL_REQUEST_TEMPLATE/notes.txt', 'not markdown');
  const found = prTemplatesFor({ repoPath: repo });
  assert.deepEqual(found.map((f) => f.path), [
    '.github/PULL_REQUEST_TEMPLATE/bugfix.md',
    '.github/PULL_REQUEST_TEMPLATE/feature.md',
  ]);
  assert.deepEqual(found[0].headings.map((h) => h.title), ['Bug', 'Fix']);
});

test('headings inside HTML comments and code fences are not the template\'s', (t) => {
  const repo = fakeRepo(t);
  write(repo, '.github/pull_request_template.md',
    '<!-- ## Hidden -->\n## Real\n\n```bash\n# shell comment\n```\n### Sub\n');
  const [tpl] = prTemplatesFor({ repoPath: repo });
  assert.deepEqual(tpl.headings, [{ level: 2, title: 'Real' }, { level: 3, title: 'Sub' }]);
});

test('the text is capped', (t) => {
  const repo = fakeRepo(t);
  write(repo, 'pull_request_template.md', `## A\n${'x'.repeat(MAX_TEMPLATE_CHARS * 2)}`);
  const [tpl] = prTemplatesFor({ repoPath: repo });
  assert.equal(tpl.text.length, MAX_TEMPLATE_CHARS);
});

test('an edited template is read again; a deleted one stops being served', (t) => {
  const repo = fakeRepo(t);
  const file = write(repo, '.github/pull_request_template.md', '## One\n');
  assert.deepEqual(prTemplatesFor({ repoPath: repo })[0].headings.map((h) => h.title), ['One']);

  writeFileSync(file, '## Two\n');
  const later = new Date(statSync(file).mtimeMs + 5000);
  utimesSync(file, later, later);
  assert.deepEqual(prTemplatesFor({ repoPath: repo })[0].headings.map((h) => h.title), ['Two']);

  rmSync(file);
  assert.deepEqual(prTemplatesFor({ repoPath: repo }), []);
});

test('guideFilesFor lists AGENTS, CLAUDE and CONTRIBUTING wherever they are', (t) => {
  const repo = fakeRepo(t);
  write(repo, 'AGENTS.md', 'rules');
  write(repo, 'claude.md', 'more');
  write(repo, 'CONTRIBUTING.md', 'how');
  write(repo, '.github/CONTRIBUTING', 'how');
  write(repo, 'docs/AGENTS.md', 'docs rules');
  write(repo, 'README.md', 'not a guide');
  const found = guideFilesFor({ repoPath: repo });
  assert.deepEqual([...found].sort(), [
    '.github/CONTRIBUTING', 'AGENTS.md', 'CONTRIBUTING.md', 'claude.md', 'docs/AGENTS.md',
  ].sort());
});
