import { test, expect } from '@playwright/test';

// What the file viewer promises about a document, checked in a real browser:
// what DOMPurify strips or keeps, how marked's output is reshaped, and how
// mermaid draws (or fails to draw) a diagram. These are the behaviours a
// dompurify, marked or mermaid upgrade can change without any build error.

test.beforeEach(async ({ page }) => {
  await page.goto('/test/browser/harness.html');
  await page.waitForFunction(() => window.harnessReady === true);
});

const render = (page, text, options) => page.evaluate(
  ([t, o]) => window.harness.render(t, o),
  [text, options ?? {}],
);
const out = (page) => page.locator('#out');

test('scripts, frames, styles, forms and event handlers are stripped', async ({ page }) => {
  const { html } = await render(page, [
    '# Title',
    '',
    '<script>window.pwned = 1</script>',
    '<iframe src="https://example.com"></iframe>',
    '<style>body { display: none }</style>',
    '<form action="/x"><input name="a"></form>',
    '<p onclick="window.pwned = 2" style="color:red">para</p>',
    '<img src="https://example.com/a.png" onerror="window.pwned = 3">',
    '<video src="https://example.com/v.mp4"></video>',
    '<p><button popovertarget="x">pop</button></p>',
  ].join('\n'));
  expect(html).not.toMatch(/<script|<iframe|<style|<form|<video|onclick|onerror|style=|popovertarget/i);
  expect(await page.evaluate(() => window.pwned)).toBeUndefined();
  await expect(out(page).locator('p', { hasText: 'para' })).toHaveCount(1);
});

test('only generated ids and classes survive; forged placeholders are dropped', async ({ page }) => {
  await render(page, [
    '<div id="root" class="board evil hljs-keyword">x</div>',
    '<a href="#" data-open-path="open-guess-0">forged open</a>',
    '<div class="mermaid-src" data-code="mermaid-guess-0"></div>',
    '<p data-anything="1">d</p>',
  ].join('\n'));
  const div = out(page).locator('div', { hasText: /^x$/ });
  await expect(div).not.toHaveAttribute('id', /.*/);
  await expect(div).toHaveAttribute('class', 'hljs-keyword');
  await expect(out(page).locator('[data-open-path]')).toHaveCount(0);
  await expect(out(page).locator('[data-code]')).toHaveCount(0);
  await expect(out(page).locator('[data-anything]')).toHaveCount(0);
});

test('headings get namespaced, de-duplicated ids and fill the table of contents', async ({ page }) => {
  const { toc } = await render(page, '# Intro\n\n## Intro\n\n##### Deep\n\n[jump](#intro)');
  expect(toc).toEqual([
    { id: 'doc-intro', level: 1, text: 'Intro' },
    { id: 'doc-intro-1', level: 2, text: 'Intro' },
  ]);
  await expect(out(page).locator('h1')).toHaveAttribute('id', 'doc-intro');
  await expect(out(page).locator('h2')).toHaveAttribute('id', 'doc-intro-1');
  await expect(out(page).locator('a', { hasText: 'jump' })).toHaveAttribute('href', '#doc-intro');
});

test('links: external opens a new tab, local paths open in the viewer, the rest is inert', async ({ page }) => {
  await render(page, [
    '[ext](https://example.com/page "Title")',
    '[mail](mailto:a@example.com)',
    '[file](files/src/a%20b.js)',
    '[unknown](docs/other.md)',
    '[js](javascript:alert(1))',
    '<a href="//evil.example.com">proto</a> <a href="data:text/html,x">data</a> <a href="#">bare</a>',
  ].join('\n\n'));
  const ext = out(page).locator('a', { hasText: 'ext' });
  await expect(ext).toHaveAttribute('href', 'https://example.com/page');
  await expect(ext).toHaveAttribute('target', '_blank');
  await expect(ext).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(ext).toHaveAttribute('title', 'Title');
  await expect(out(page).locator('a', { hasText: 'mail' })).toHaveAttribute('target', '_blank');

  const file = out(page).locator('a', { hasText: 'file' });
  await expect(file).toHaveAttribute('href', '#');
  await expect(file).toHaveAttribute('data-open-path', 'C:\\repo\\src\\a b.js');

  await expect(out(page).locator('span.link-unresolved', { hasText: 'unknown' })).toHaveCount(1);
  for (const text of ['js', 'proto', 'data', 'bare']) {
    const node = out(page).locator('a, span', { hasText: new RegExp(`^${text}$`) });
    await expect(node).toHaveCount(1); // the text is still there...
    await expect(node).not.toHaveAttribute('href', /.+/); // ...but goes nowhere
  }
});

test('images: allowed sources stay, anything else becomes its alt text', async ({ page }) => {
  await render(page, [
    '![abs](https://example.com/a.png)',
    '![rel](img/b.png)',
    '![nope](other/c.png)',
    '<img src="https://example.com/raw.png" alt="raw-ok">',
    '<img src="/api/files/content?path=x.png" alt="api-ok">',
    '<img src="javascript:alert(1)" alt="raw-js">',
    '<img src="../secret.png" alt="raw-rel">',
  ].join('\n\n'));
  await expect(out(page).locator('img[alt="abs"]')).toHaveAttribute('src', 'https://example.com/a.png');
  await expect(out(page).locator('img[alt="rel"]')).toHaveAttribute('src', '/api/files/content?path=img%2Fb.png');
  await expect(out(page).locator('img[alt="raw-ok"]')).toHaveCount(1);
  await expect(out(page).locator('img[alt="api-ok"]')).toHaveCount(1);
  for (const alt of ['nope', 'raw-js', 'raw-rel']) {
    await expect(out(page).locator(`img[alt="${alt}"]`)).toHaveCount(0);
    await expect(out(page)).toContainText(alt);
  }
});

test('SVG links and images lose their URLs', async ({ page }) => {
  await render(page, '<svg><a href="https://example.com"><text>t</text></a><image href="https://example.com/i.png"/></svg>');
  await expect(out(page).locator('svg a')).not.toHaveAttribute('href', /.*/);
  const hrefs = await page.evaluate(() => [...document.querySelectorAll('#out svg *')]
    .flatMap((n) => [n.getAttribute('href'), n.getAttribute('xlink:href')]).filter(Boolean));
  expect(hrefs).toEqual([]);
});

test('code fences are highlighted and tables are wrapped', async ({ page }) => {
  await render(page, '```rust\nfn main() {}\n```\n\n```nolang\n<b>raw</b>\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  await expect(out(page).locator('pre code.hljs.language-rust .hljs-keyword').first()).toHaveText('fn');
  await expect(out(page).locator('pre code.hljs').nth(1)).toHaveText('<b>raw</b>');
  await expect(out(page).locator('div.table-wrap > table td')).toHaveText(['1', '2']);
});

test('front matter shows as YAML at line 1 and blocks carry their source line', async ({ page }) => {
  await render(page, '---\ntitle: x\n---\n# Head\n\ntext');
  await expect(out(page).locator('pre code.language-yaml')).toContainText('title: x');
  await expect(out(page).locator('hr')).toHaveCount(0);
  const marks = await page.evaluate(() => [...document.querySelectorAll('#out .line-mark')].map((m) => m.dataset.line));
  expect(marks).toEqual(['1', '4', '6']);
});

test('text view: one element per line, spans balanced across a multi-line comment', async ({ page }) => {
  await render(page, '/* a\n b */\nconst x = 1;\n', { kind: 'text', lang: 'javascript' });
  const lines = out(page).locator('pre.code-view .code-line');
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(1).locator('.hljs-comment')).toHaveText(' b */');
  await expect(out(page).locator('pre.code-view')).toHaveClass(/digits-2/);
});

test('mermaid: a flowchart keeps its `-->` source and draws an SVG', async ({ page }) => {
  const { hasMermaid } = await render(page, '```mermaid\nflowchart LR\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n```');
  expect(hasMermaid).toBe(true);
  await expect(out(page).locator('.mermaid-src')).toHaveAttribute('data-code', /A\[Start\] --> B\{Ok\?\}/);
  await page.evaluate(() => window.harness.drawMermaid(true));
  const src = out(page).locator('.mermaid-src.is-rendered');
  await expect(src.locator('svg')).toHaveCount(1);
  await expect(src).toContainText('Start');
  await expect(src).toContainText('Done');
});

test('mermaid: links in a diagram only keep http(s), in a new tab', async ({ page }) => {
  await render(page, [
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '  click A href "https://example.com" _self',
    '  click B href "javascript:alert(1)"',
    '```',
  ].join('\n'));
  await page.evaluate(() => window.harness.drawMermaid(false));
  await expect(out(page).locator('.mermaid-src svg')).toHaveCount(1);
  const links = await page.evaluate(() => [...document.querySelectorAll('#out svg a')].map((a) => ({
    href: a.getAttribute('href') ?? a.getAttribute('xlink:href'),
    target: a.getAttribute('target'),
  })));
  for (const l of links) {
    if (l.href) {
      expect(l.href).toMatch(/^https?:/);
      expect(l.target).toBe('_blank');
    }
  }
  expect(links).toHaveLength(2);
  // mermaid normalizes the URL (trailing slash); the javascript: one is left without any href
  expect(links.filter((l) => l.href).map((l) => l.href)).toEqual([expect.stringMatching(/^https:\/\/example\.com\/?$/)]);
});

test('mermaid: a broken diagram shows its error and leaves nothing behind in <body>', async ({ page }) => {
  await render(page, '```mermaid\nflowchart LR\n  A --> ((((\n```');
  await page.evaluate(() => window.harness.drawMermaid(true));
  const err = out(page).locator('.mermaid-src.is-rendered pre.mermaid-error');
  await expect(err).toHaveCount(1);
  await expect(err).toContainText('A --> ((((');
  const strays = await page.evaluate(() => [...document.body.children]
    .filter((n) => n.id !== 'out' && n.tagName !== 'SCRIPT').map((n) => n.outerHTML.slice(0, 80)));
  expect(strays).toEqual([]);
});

test('mermaid: switching theme redraws new diagrams without errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const dark of [true, false, true]) {
    await render(page, '```mermaid\nsequenceDiagram\n  A->>B: hi\n```');
    await page.evaluate((d) => window.harness.drawMermaid(d), dark);
    await expect(out(page).locator('.mermaid-src.is-rendered svg')).toHaveCount(1);
  }
  expect(errors).toEqual([]);
});
