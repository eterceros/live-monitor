import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PR_HEADINGS, prBodyProblems, prBodyComplaint, structureProblems, fallbackPrBody, splitReaderNotes } from '../src/prbody.js';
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

test('notes labelled as being for the person are split off, with the rule before them', () => {
  for (const label of [
    'Notes for you, outside the PR body:', '**Notes for you:**', '## Note for you', 'Note (not part of the PR body): check the base.',
    'Outside the PR body:', '_Not part of the PR description._', 'Notas para ti, fuera del cuerpo del PR:', 'A few notes for you:',
  ]) {
    const out = splitReaderNotes(`${GOOD}\n\n---\n\n${label}\n\n- **Scope:** private text.\n`);
    assert.equal(out.body, GOOD, label);
    assert.match(out.notes, /private text|check the base/, label);
    assert.equal(out.inside, false, label);
  }
  assert.equal(splitReaderNotes(`${GOOD}\r\n\r\n---\r\n\r\nNotes for you:\r\n\r\nprivate\r\n`.replace(/\r?\n/g, '\r\n')).body, GOOD);
});

test('PR content that looks like a note stays whole', () => {
  for (const text of [
    '## Notes for reviewers\n\nStart with `a.js`.', '**Not part of this PR:** the rename.', 'Notes for your deployment: restart it.',
    'Notes for you are now hidden in the card.', 'The text outside the PR body is dropped.', '```\nNotes for you, outside the PR body:\n```',
    '> `Notes for you:` was published before.', '> Notes for you, outside the PR body:\n>\n> quoted from the issue', '    Notes for you:\n\nis what the log said.', '---\n\n## Rollout\n\nNothing to do.', 'Note that this is not part of the PR body check.',
  ]) {
    const body = `${GOOD}\n\n${text}\n`;
    assert.deepEqual(splitReaderNotes(body), { body, notes: null, inside: false }, text);
  }
});

test('notes with PR sections after them are reported, not cut', () => {
  const body = `Notes for you:\n\nprivate\n\n${GOOD}`;
  const out = splitReaderNotes(body);
  assert.deepEqual([out.body, out.inside], [body, true]);
});

test('final notes may have headings of their own, below the sections of the body', () => {
  for (const label of ['Notes for you:', '### Notes for you']) {
    const out = splitReaderNotes(`${GOOD}\n\n---\n\n${label}\n\n### Scope\n\nprivate\n`);
    assert.deepEqual([out.body, out.inside], [GOOD, false], label);
    assert.match(out.notes, /private/);
  }
  for (const body of [
    `${GOOD}\n\nNotes for you:\n\nprivate\n\n## Rollout\n\nNothing.`,
    '## Links\n\nCloses #1445\n\n## Tests\n\nNotes for you:\n\nprivate\n\n### Unit\n\nRan.',
  ]) {
    assert.deepEqual([splitReaderNotes(body).body, splitReaderNotes(body).inside], [body, true]);
  }
});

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

const levelTest = (name, cases, language = 'en') => test(name, () => {
  for (const [summary, level, text] of cases) {
    const label = String(typeof summary === 'string' ? summary.slice(0, 80) : JSON.stringify(summary));
    const got = fallbackPrBody({ issueNumber: 2918, summary, language });
    assert.equal(got.level, level, label);
    if (level === 'bare') assert.equal(got.body, 'Closes #2918', label);
    else if (level === 'summary') assert.equal(got.body, `Closes #2918\n\n${summary}`, label);
    if (text) assert.equal(got.body, `Closes #2918\n\n${text}`, label);
    publishable(got.body, language);
  }
});

levelTest('fallbackPrBody does not pass Spanish prose off as English by quoting it', [
  ['El código también está más rápido así, además según revisión', 'bare'],
  ['Los médicos no podían iniciar sesión', 'bare'],
  ['Está roto el login', 'bare'],
  ['Roles Á, É, Í, Ó broke', 'bare'],
]);

levelTest('fallbackPrBody never closes another issue', [
  ['Same bug. Closes #99', 'bare'],
  ['Fixes: #7 too', 'bare'],
  ['Fixes GH-7 too', 'bare'],
  ['Closes #29180', 'bare'],
  ['fixed o/r#2918', 'bare'],
  ['Resolves https://github.com/o/r/issues/3', 'bare'],
  ['Regression after #7; closes #2918', 'summary'],
  ['It closes the dialog, see #7', 'summary'],
]);

levelTest('fallbackPrBody drops a summary whose markdown could hide or swallow text', [
  ['Demo:\n~~~\nx', 'bare'],
  ['Hidden <!-- note', 'bare'],
  ['a <details> b', 'bare'],
  ['An ![image](https://x.io/a.png)', 'bare'],
]);

levelTest('fallbackPrBody quotes only clean proper nouns', [
  ['See https://x.io/Guía ok', 'summary'],
  ['See docs/guía.md', 'bare'],
  ['See [Guía](guía.md) for Médico', 'bare'],
  ['The `Admi`sión role', 'bare'],
  ['Stray ` and Médico', 'bare'],
  ['Mail josé@x.com', 'bare'],
  ['Ask @josé', 'bare'],
  ['Tag #año', 'bare'],
  ['The _Médico_ role', 'bare'],
  ['Keep `x` and Médico.', 'quoted', 'Keep `x` and `Médico`.'],
  ['The **Médico** role (Admisión) fails at login.', 'quoted', 'The **`Médico`** role (`Admisión`) fails at login.'],
  ["Médico's view broke", 'quoted', "`Médico`'s view broke"],
  ['The Admisio\u0301n role', 'quoted', 'The `Admisi\u00f3n` role'],
  ['A café résumé for Médico', 'quoted', 'A café résumé for `Médico`'],
]);

levelTest('fallbackPrBody takes only a string of a reasonable length', [
  ['x'.repeat(4000), 'summary'],
  ['x'.repeat(4001), 'bare'],
  [{ a: 1 }, 'bare'],
  [['a'], 'bare'],
  [42, 'bare'],
]);

levelTest('fallbackPrBody holds a Spanish project to the same soundness rules', [
  ['Closes #5 tambien', 'bare'],
  ['Los roles', 'summary'],
], 'es');
