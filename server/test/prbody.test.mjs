import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PR_HEADINGS, prBodyProblems, prBodyComplaint, structureProblems, fallbackPrBody } from '../src/prbody.js';
import { publishProblems } from '../src/language.js';

/**
 * The body is written by an agent now, so what is checked here is the frame a
 * reviewer depends on whatever the format: the issue closed outside code and
 * fences that actually close. The structure is a separate, soft check.
 */

const AT_A_GLANCE_HEADING = '## At a glance: before vs. after';

const GOOD = `${AT_A_GLANCE_HEADING}

Before, a search with \`:in\` against a ValueSet the server does not know
returned \`200\` and an empty bundle, which reads as "no matching patients".
After, it returns a \`400\` with an OperationOutcome naming the missing
ValueSet.

## What changed

| | Before | After |
|---|---|---|
| Unknown ValueSet in \`:in\` | \`200\` with an empty bundle | \`400\` with an OperationOutcome |

| Crate | Change |
|---|---|
| \`helios-rest\` | fails the search instead of swallowing it |

Closes #1445`;

test('un cuerpo bien formado pasa', () => {
  assert.deepEqual(prBodyProblems(GOOD, 1445), []);
});

test('a body with any first heading passes: the format is not the board\'s to fix', () => {
  assert.deepEqual(prBodyProblems('## What changes\n\nSomething.\n\nCloses #1445', 1445), []);
  assert.deepEqual(prBodyProblems('Just some prose.\n\nCloses #1445', 1445), []);
});

test('media is not a hard problem any more', () => {
  for (const media of ['![screenshot](x.png)', '<video src="x.mp4"></video>', 'https://github.com/user-attachments/assets/abc']) {
    assert.deepEqual(prBodyProblems(`${GOOD}\n\n${media}`, 1445), [], media);
  }
});

test('una valla de código sin cerrar se caza', () => {
  const body = `${AT_A_GLANCE_HEADING}\n\nBefore, after.\n\n\`\`\`mermaid\nflowchart LR\n  A --> B\n\nCloses #1445`;
  const problems = prBodyProblems(body, 1445);
  // The Closes line after the open fence is swallowed into the block too.
  assert.equal(problems.length, 2, problems.join(' | '));
  assert.ok(problems.some((p) => /sin cerrar/.test(p)));
});

test('el Closes tiene que nombrar la issue de la tarea', () => {
  assert.deepEqual(prBodyProblems(GOOD.replace('Closes #1445', 'closes #1445'), 1445), [], 'GitHub no mira las mayúsculas');
  const other = prBodyProblems(GOOD.replace('Closes #1445', 'Closes #14450'), 1445);
  assert.equal(other.length, 1);
  assert.match(other[0], /Closes #1445/);
  const missing = prBodyProblems(GOOD.replace('\n\nCloses #1445', ''), 1445);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /no cerrará la issue/);
});

test('sin número de issue no se inventa el Closes', () => {
  assert.deepEqual(prBodyProblems(GOOD.replace('\n\nCloses #1445', '')), []);
});

test('un cuerpo vacío es un solo problema, no cinco', () => {
  assert.deepEqual(prBodyProblems('', 1445), ['el cuerpo está vacío']);
  assert.deepEqual(prBodyProblems(null, 1445), ['el cuerpo está vacío']);
});

test('varios fallos se cuentan todos', () => {
  const body = '## Summary\n\n```rust\nlet x = 1;';
  const problems = prBodyProblems(body, 1445);
  assert.equal(problems.length, 2, problems.join(' | '));
});

// ---------------------------------------------------------------------------
// (20) Una plantilla de PR viene comentada, y lo comentado no es el documento

test('los comentarios HTML no cuentan: ni sus cabeceras ni su `Closes`', () => {
  const body = `<!--\n## Template heading\nWrite the summary here.\n-->\n\n${GOOD}`;
  assert.deepEqual(prBodyProblems(body, 1445), [], 'a heading inside the comment is not the document\'s');

  const commented = `${AT_A_GLANCE_HEADING}\n\nBefore, after.\n\n<!-- Closes #1445 -->`;
  const problems = prBodyProblems(commented, 1445);
  assert.equal(problems.length, 1, problems.join(' | '));
  assert.match(problems[0], /no cerrará la issue/, 'un Closes comentado no cierra nada');
});

// ---------------------------------------------------------------------------
// (21) GitHub cierra con tres verbos, no con uno

test('`Fixes` y `Resolves` cierran igual que `Closes`', () => {
  for (const keyword of ['Closes', 'Fixes', 'Resolves', 'fixes', 'resolved', 'Closed']) {
    const body = GOOD.replace('Closes #1445', `${keyword} #1445`);
    assert.deepEqual(prBodyProblems(body, 1445), [], keyword);
  }
  assert.equal(prBodyProblems(GOOD.replace('Closes #1445', 'See #1445'), 1445).length, 1, 'mencionarla no es cerrarla');
});

// ---------------------------------------------------------------------------
// (23) Una valla que no abre no puede quedarse sin cerrar

test('un renglón que cita ```` ```rust ```` entre backticks no abre ninguna valla', () => {
  const body = `${AT_A_GLANCE_HEADING}\n\n\`\`\`rust\`\`\` is the fence the docs use now.\n\nCloses #1445`;
  assert.deepEqual(prBodyProblems(body, 1445), [], 'el info string de una valla no puede llevar backticks');
});

test('la queja dice qué arreglar sin tocar el código y no impone un formato', () => {
  const message = prBodyComplaint(['no sigue la estructura: ## Summary']);
  assert.match(message, /## Summary/);
  assert.match(message, /plantilla de PR/);
  assert.match(message, /No rehagas el trabajo/);
  assert.doesNotMatch(message, /At a glance|imágenes/);
});

test('`Closes #N` inside a code fence is still a problem', () => {
  const body = '## What changes\n\n```\nCloses #1445\n```\n';
  const problems = prBodyProblems(body, 1445);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no cerrará la issue/);
});

// ---------------------------------------------------------------------------
// ensureClosesLine

test('ensureClosesLine appends the closing line when the body lacks it', async () => {
  const { ensureClosesLine } = await import('../src/prbody.js');
  const fixed = ensureClosesLine(GOOD.replace(/Closes #\d+/gi, ''), 942);
  assert.match(fixed, /\n\nCloses #942\n$/);
  assert.deepEqual(prBodyProblems(fixed, 942).filter((p) => /Closes/.test(p)), []);
});

test('ensureClosesLine leaves a body alone when any closing keyword already names the issue', async () => {
  const { ensureClosesLine } = await import('../src/prbody.js');
  for (const line of ['Closes #7', 'fixes #7', 'Resolved #7']) {
    const body = `${AT_A_GLANCE_HEADING}\n\nText.\n\n${line}\n`;
    assert.equal(ensureClosesLine(body, 7), body, line);
  }
  // #70 is not #7
  assert.match(ensureClosesLine(`${AT_A_GLANCE_HEADING}\n\nCloses #70\n`, 7), /Closes #7\n$/);
  assert.equal(ensureClosesLine('body', 'nope'), 'body');
  assert.equal(ensureClosesLine(null, 3), 'Closes #3\n');
});

test('the missing-Closes error says exactly what to add', () => {
  const problems = prBodyProblems(`${AT_A_GLANCE_HEADING}\n\nText.\n`, 12);
  const about = problems.find((p) => /Closes #12/.test(p));
  assert.ok(about, problems.join(' | '));
  assert.match(about, /añade una línea propia con exactamente `Closes #12`/);
});

// ---------------------------------------------------------------------------
// structureProblems: the soft check against the structure that applies

const H = (...titles) => titles.map((t) => ({ level: 2, title: t }));
const TITRATION = H('What changes', 'In plain words', 'Architecture decisions', 'Side effects checked', 'How to verify', 'Links');
const TITRATION_BODY = `## What changes

x

## In plain words

x

## Architecture decisions

x

## Side effects checked

x

## How to verify

\`\`\`bash
# not a heading
npm test
\`\`\`

## Links

- Closes #1445
`;

test('structureProblems: a body in the project template structure is accepted', () => {
  assert.deepEqual(structureProblems(TITRATION_BODY, [TITRATION]), []);
  assert.deepEqual(prBodyProblems(TITRATION_BODY, 1445), []);
});

test('structureProblems: with no template the default format applies', () => {
  assert.equal(structureProblems(GOOD, null).length, 1, 'GOOD has At a glance but not Problem/Fix/Tests');
});

test('structureProblems: default format accepted and a foreign one reported', () => {
  const full = `${DEFAULT_PR_HEADINGS.map((h) => `## ${h.title}\n\ntext`).join('\n\n')}\n\nCloses #1`;
  assert.deepEqual(structureProblems(full, []), []);
  assert.deepEqual(structureProblems(full, undefined), []);
  const problems = structureProblems(TITRATION_BODY, []);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /At a glance: before vs\. after → ## Problem → ## Fix → ## Tests/);
});

test('structureProblems: order, level and missing headings matter; extras do not', () => {
  const reversed = '## Links\n\n## How to verify\n\n## Side effects checked\n\n## Architecture decisions\n\n## In plain words\n\n## What changes\n';
  assert.equal(structureProblems(reversed, [TITRATION]).length, 1);
  assert.equal(structureProblems(TITRATION_BODY.replace('## Links', '### Links'), [TITRATION]).length, 1);
  assert.match(structureProblems(TITRATION_BODY.replace('## Links', ''), [TITRATION])[0], /falta `## Links`/);
  const extra = TITRATION_BODY.replace('## In plain words', '## Extra\n\n## In plain words');
  assert.deepEqual(structureProblems(extra, [TITRATION]), []);
});

test('structureProblems: titles compare without case, emphasis or trailing punctuation', () => {
  assert.deepEqual(structureProblems('## **what changes:**\n\n## LINKS.\n', [H('What changes', 'Links')]), []);
});

test('structureProblems: with several templates, matching any one is enough', () => {
  const other = H('Summary', 'Task link', 'Not in this PR', 'Validation');
  const body = '## Summary\n\n## Task link\n\n## Not in this PR\n\n## Validation\n';
  assert.deepEqual(structureProblems(body, [TITRATION, other]), []);
  assert.deepEqual(structureProblems(TITRATION_BODY, [other, TITRATION]), []);
  assert.equal(structureProblems('## Nothing\n', [TITRATION, other]).length, 1);
});

test('structureProblems: headings inside code fences or HTML comments do not count', () => {
  const body = '<!--\n## What changes\n-->\n\n```\n## Links\n```\n';
  assert.equal(structureProblems(body, [H('What changes', 'Links')]).length, 1);
});

test('structureProblems: a template with no headings asks for no structure', () => {
  assert.deepEqual(structureProblems('Plain text', [[]]), []);
});

test('ensureClosesLine fills an empty `Closes #` slot of a template in place', async () => {
  const { ensureClosesLine, prBodyProblems } = await import('../src/prbody.js');
  const body = '## What changes\n\nx\n\n## Links\n\n- Closes #\n';
  const fixed = ensureClosesLine(body, 106);
  assert.equal(fixed, '## What changes\n\nx\n\n## Links\n\n- Closes #106\n');
  assert.deepEqual(prBodyProblems(fixed, 106), []);
  // an empty slot inside a code block is not a slot: the line goes at the end
  const fenced = '## A\n\n```\nCloses #\n```\n';
  assert.match(ensureClosesLine(fenced, 106), /```\n\nCloses #106\n$/);
  assert.match(ensureClosesLine(fenced, 106), /^## A\n\n```\nCloses #\n```/);
});

test('the complaint names the rejected words and asks for backticks only when there are words', () => {
  const message = prBodyComplaint(['contiene vocales acentuadas: é ó'], { words: ['Admisión', 'Médico'] });
  assert.match(message, /`Admisión`, `Médico`/);
  assert.match(message, /backticks/);
  assert.match(message, /No rehagas el trabajo/);
  assert.doesNotMatch(prBodyComplaint(['el cuerpo está vacío']), /backticks|rechazadas/);
});

const publishable = (body, language = 'en') => {
  assert.deepEqual(prBodyProblems(body, 2918), []);
  assert.deepEqual(publishProblems(body, { maxChars: 60_000, language }), []);
};

test('fallbackPrBody keeps a clean summary as it is', () => {
  const { body, level } = fallbackPrBody({ issueNumber: 2918, summary: 'The log never refreshed' });
  assert.equal(level, 'summary');
  assert.equal(body, 'Closes #2918\n\nThe log never refreshed');
  publishable(body);
});

test('fallbackPrBody quotes bare accented role names so the PR can still open', () => {
  const { body, level } = fallbackPrBody({ issueNumber: 2918, summary: 'The Admisión and Médico roles could not log in' });
  assert.equal(level, 'quoted');
  assert.match(body, /^Closes #2918\n\nThe `Admisión` and `Médico` roles could not log in$/);
  publishable(body);
});

test('fallbackPrBody drops a Spanish or broken summary and keeps only Closes #N', () => {
  for (const summary of [
    'Los roles Admisión y Médico no pueden entrar porque el login falla desde ayer',
    'The fix:\n```js\nconst a = 1;',
    '',
    null,
  ]) {
    const { body, level } = fallbackPrBody({ issueNumber: 2918, summary });
    assert.equal(level, 'bare', String(summary));
    assert.equal(body, 'Closes #2918');
    publishable(body);
  }
});

test('fallbackPrBody leaves the summary of a Spanish project untouched', () => {
  const summary = 'Los roles Admisión y Médico no pueden entrar';
  const { body, level } = fallbackPrBody({ issueNumber: 2918, summary, language: 'es' });
  assert.equal(level, 'summary');
  assert.equal(body, `Closes #2918\n\n${summary}`);
  publishable(body, 'es');
});
