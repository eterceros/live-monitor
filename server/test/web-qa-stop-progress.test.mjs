// «Stop» and the progress bar of a running Browser QA pass. The figures are
// `qaProgressView` (pure, run here); the wiring is read from the sources, like
// the other web-* tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import en from '../../web/src/i18n/strings/en.js';
import es from '../../web/src/i18n/strings/es.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';
import { qaStopErrorOf, qaRunErrorOf, STOP_ERROR_MS } from '../../web/src/components/qaNote.js';
import { qaProgressView, qaStepStates } from '../../web/src/components/qaProgress.js';

const src = (p) => readFileSync(new URL(`../../web/src/${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const panel = src('components/BrowserQaPanel.jsx');
const STAGES = ['stack', 'plan', 'explore', 'spec', 'verify', 'condense'];
const base = { stage: 'explore', stageIndex: 2, stages: STAGES, stepsTotal: 7, stepsSeen: 3, startedAt: 1000, etaMs: null };
const clock = { now: 66_000, seenAt: 66_000 };

test('qaProgressView: stage, steps and elapsed; no time left without etaMs', () => {
  assert.deepEqual(qaProgressView(base, clock), { stages: STAGES, current: 2, steps: { seen: 3, total: 7 }, elapsedMs: 65_000, leftMs: null });
  assert.equal(qaProgressView({ ...base, stage: 'stack', stageIndex: 0 }, clock).steps, null, 'no steps before exploring');
  assert.equal(qaProgressView({ ...base, startedAt: new Date(1000).toISOString() }, clock).elapsedMs, 65_000);
});

test('qaProgressView: etaMs ages from when the answer arrived, and vanishes once run out', () => {
  assert.equal(qaProgressView({ ...base, etaMs: 30_000 }, { now: 76_000, seenAt: 66_000 }).leftMs, 20_000);
  assert.equal(qaProgressView({ ...base, etaMs: 5_000 }, { now: 76_000, seenAt: 66_000 }).leftMs, null);
});

test('every stage, the stop texts and qa_stopped exist in the four languages', () => {
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    for (const stage of STAGES) assert.ok(s.card.qa.stages[stage], `${lang}.stages.${stage}`);
    for (const key of ['stopping', 'stopTitle', 'stopText', 'stopPipelineText', 'progressAria', 'progressSteps', 'elapsed', 'timeLeft']) {
      assert.ok(s.card.qa[key], `${lang}.${key}`);
    }
    assert.ok(s.card.qa.errors.qa_stopped, `${lang}.errors.qa_stopped`);
  }
});

test('Stop asks first, posts to the stop route and is disabled while stopping', () => {
  assert.match(src('api.js'), /stopQa: \(project, issue\) => send\(`\$\{T\(project, issue\)\}\/qa\/stop`\)/);
  assert.match(panel, /passing && \(info\?\.stoppable \|\| stopping\)/);
  assert.match(panel, /className="btn btn-stop btn-sm qa-stop" onClick=\{stop\} disabled=\{stopping\}/);
  assert.match(panel, /if \(!go\) return;\n\s*setStopSent\(true\);\n\s*api\.stopQa\(project, issue\)/);
  assert.match(panel, /pipeline \? t\.card\.qa\.stopPipelineText : t\.card\.qa\.stopText/);
  assert.match(src('styles/side-panels.css'), /\.qa-stop \{[^}]*min-height: 44px/);
});

test('the card and the panel draw the same segmented bar; the panel\'s is a progressbar', () => {
  assert.match(src('components/CardProgress.jsx'), /<SegmentedBar segments=\{eta\.phases\} current=\{eta\.current\} aria-hidden="true" \/>/);
  assert.match(src('components/QaProgress.jsx'), /<SegmentedBar segments=\{stages\} current=\{current\} role="progressbar"/);
  assert.match(panel, /<QaProgress progress=\{info\.progress\} \/>/);
});

test('qaStepStates: nothing without a seen list; the current step wins over seen', () => {
  assert.equal(qaStepStates(null), null);
  assert.equal(qaStepStates({ stage: 'explore', current: 's1' }), null);
  const of = qaStepStates({ seen: ['s1', 's2'], current: 's2' });
  assert.deepEqual(['s1', 's2', 's3'].map(of), ['visited', 'checking', 'pending']);
});

test('per section and per step: only while running, in words and icons, never as passed', () => {
  assert.match(panel, /const liveOf = busy \? qaStepStates\(info\?\.progress\) : null;/);
  assert.match(panel, /\{liveOf && sectionProgress\(group\.steps\)\}/);
  assert.match(panel, /const live = !r && liveOf \? liveOf\(step\.id\) : null;/);
  assert.match(panel, /<span className="qa-live">\{t\.card\.qa\[LIVE\[live\]\[1\]\]\}<\/span>/);
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    for (const key of ['stepPending', 'stepChecking', 'stepVisited', 'sectionVisited', 'sectionAria']) assert.ok(s.card.qa[key], `${lang}.${key}`);
  }
  assert.doesNotMatch(en.card.qa.stepVisited, /pass/i);
});

test('the overall count agrees with the sections: visited, not the one being checked', () => {
  const p = { ...base, stepsSeen: 3, seen: ['s1', 's2', 's3'], current: 's3' };
  assert.deepEqual(qaProgressView(p, clock).steps, { seen: 2, total: 7 });
  const of = qaStepStates(p);
  assert.equal(p.seen.filter((id) => of(id) === 'visited').length, 2);
});

test('a refused stop is always translated: by its code, else the general text', () => {
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    assert.ok(s.card.qa.errors.qa_not_running, lang);
    assert.ok(s.card.qa.stopFailed, lang);
  }
  const { errors, stopFailed } = es.card.qa;
  assert.equal(qaStopErrorOf({ data: { code: 'qa_not_running' } }, errors, stopFailed), errors.qa_not_running);
  const moving = Object.assign(new Error('The task is moving to another machine'), { data: {} });
  assert.equal(qaStopErrorOf(moving, errors, stopFailed), stopFailed);
  assert.equal(qaStopErrorOf(new Error('timeout'), errors, stopFailed), stopFailed);
  assert.match(panel, /setStopError\(qaStopErrorOf\(e, t\.card\.qa\.errors, t\.card\.qa\.stopFailed\)\)/);
});

test('a refused stop outlives busy changes: next Stop or Run, task change or timeout clear it', () => {
  assert.ok(STOP_ERROR_MS >= 10_000);
  assert.doesNotMatch(panel, /\[busy\][^\n]*setStopError|!busy[^\n]*setStopError/);
  assert.match(panel, /setTimeout\(\(\) => setStopError\(null\), STOP_ERROR_MS\)/);
  assert.match(panel, /setError\(null\);\n\s*setStopError\(null\);/, 'on Run');
  assert.match(panel, /setStopError\(null\);\n\s*(\/\/.*\n\s*)?const go = .*await ask/, 'on Stop');
  assert.match(panel, /setStopSent\(false\); setStopError\(null\); \}, \[task\.project, task\.issue\]\)/, 'another task');
});

test('a stopped pass says so once, without the server\'s English line', () => {
  const runError = { code: 'qa_stopped', message: 'Browser QA stopped by you' };
  for (const s of [en, es, fr, de]) {
    assert.deepEqual(qaRunErrorOf({ runError }, s.card.qa.errors), { text: s.card.qa.errors.qa_stopped, detail: null });
  }
  assert.equal(qaRunErrorOf({ runError: { code: 'qa_quota', message: 'x' } }, es.card.qa.errors).detail, 'x', 'other codes keep it');
  assert.match(panel, /setError\(qaRunErrorOf\(\{ runError: \{ code: e\.data\?\.code, message: e\.message \} \}, t\.card\.qa\.errors\)\)/, 'the click\'s own refusal too');
});

test('the confirm says the task is left stopped for a pipeline run or one waiting on the pass', () => {
  assert.match(panel, /const pipeline = task\.state === 'browser_qa' \|\| Boolean\(info\?\.stopsTask\);/);
  assert.match(panel, /title: fill\(pipeline \? t\.app\.stopTask\.title : t\.card\.qa\.stopTitle, \{ issue \}\)/);
  assert.match(panel, /pipeline \? t\.card\.qa\.stopPipelineText : t\.card\.qa\.stopText/);
});

test('right after Run the panel polls fast until the server reports progress', () => {
  assert.match(panel, /const starting = running && !replaying && !info\?\.progress;/);
  assert.match(panel, /setInterval\(load, starting \? 500 : 4000\)/);
});

test('on a phone run and stop are icons with their names kept', () => {
  assert.match(panel, /aria-label=\{runLabel\}/);
  assert.match(panel, /aria-label=\{stopLabel\}/);
  assert.match(src('styles/side-panels.css'), /@media \(max-width: 780px\) \{[\s\S]*\.subpanel > header \.qa-btn-text \{ display: none; \}/);
});
