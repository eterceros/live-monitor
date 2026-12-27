// The page's microphone (web/src/mic.js) against an engine that behaves like
// the real ones (web/test/browser/speechFakes.js): it ends asynchronously, a
// session started on top of another is deaf, and WebKit on iOS 27 leaves every
// session deaf once one has been cut. Each test names the fault it pins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window = globalThis;
const { SPEECH_FAKES } = await import('../../web/test/browser/speechFakes.js');
const { createMic, ownWords, gentleEngine, TIMING } = await import('../../web/src/mic.js');
const owner = await import('../../web/src/speechOwner.js');
const src = (p) => readFileSync(new URL(`../../web/src/${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// A box that dictates, as `useDictation` does it.
function box(mic, { kind = 'dictation', watch = true, settle = 0 } = {}) {
  const b = { text: '', from: 0, results: 0, hearing: false, quiet: false, end: null, ends: 0, session: null };
  b.session = mic.open({
    kind, watch, settle,
    create: () => {
      const rec = new window.SpeechRecognition();
      rec.continuous = true;
      rec.interimResults = true;
      return rec;
    },
    onResult: (event, { text, from }) => { b.text = text.trim(); b.from = from; b.results += 1; },
    onHearing: (on) => { b.hearing = on; },
    onQuiet: (kind) => { b.quiet = kind; },
    onEnd: (how) => { b.end = how; b.ends += 1; },
  });
  return b;
}

function setup(t, { engine = {}, gentle = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  SPEECH_FAKES(engine);
  const mic = createMic({ gentle: () => gentle });
  // One millisecond at a time: a timer set from inside a timer must be due relative to when it was set.
  const tick = (ms) => { for (let i = 0; i < ms; i += 1) t.mock.timers.tick(1); };
  return { mic, tick, recs: () => window.__recs, stats: window.__mic, hear: (text) => window.__hear(text) };
}

test('a session says it is hearing only once the engine captures audio', (t) => {
  const { mic, tick, hear } = setup(t);
  const a = box(mic);
  assert.equal(a.hearing, false, 'start() returning is not listening');
  assert.equal(hear('too early'), false);
  tick(40);
  assert.equal(a.hearing, true);
  assert.equal(hear('hello'), true);
  assert.equal(a.text, 'hello');
});

test('the next session starts only after the one it cut has ended (start right after abort was deaf)', (t) => {
  const { mic, tick, hear, recs, stats } = setup(t);
  const a = box(mic);
  tick(40);
  const b = box(mic);
  assert.deepEqual(a.end, { by: 'cut', error: null }, 'the loser is told at once');
  assert.equal(recs().length, 1, 'the new recogniser is not even created while the old one is ending');
  tick(29);
  assert.equal(recs().length, 1);
  tick(1);
  assert.equal(recs().length, 2, 'started on the `end` of the old one');
  tick(40);
  assert.equal(stats.overlaps, 0);
  assert.equal(b.hearing, true);
  assert.equal(hear('second'), true);
  assert.equal(b.text, 'second');
  assert.equal(a.text, '', 'nothing lands in the box that was left');
  assert.equal(a.ends, 1);
});

test('abort and start again in the same tick, as a hand-over between two boxes does', (t) => {
  const { mic, tick, hear, stats } = setup(t);
  const a = box(mic);
  tick(40);
  a.session.abort();
  const b = box(mic);
  tick(100);
  assert.equal(stats.overlaps, 0);
  assert.equal(stats.deafStarts, 0);
  assert.equal(hear('again'), true);
  assert.equal(b.text, 'again');
});

test('a polite stop is still ending when the next session opens: it is cut and waited for', (t) => {
  const { mic, tick, hear, recs, stats } = setup(t);
  const a = box(mic);
  tick(40);
  a.session.stop();
  assert.deepEqual(a.end, { by: 'user', error: null });
  const b = box(mic);
  assert.equal(recs()[0].aborted, true);
  tick(100);
  assert.equal(stats.overlaps, 0);
  assert.equal(hear('next'), true);
  assert.equal(b.text, 'next');
});

test('an engine that never says `end` does not block the microphone for ever', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { endMs: 10 ** 9 } });
  box(mic);
  tick(40);
  const b = box(mic);
  tick(TIMING.END_WAIT_MS - 1);
  assert.equal(recs().length, 1);
  tick(1);
  assert.equal(recs().length, 2);
  assert.equal(b.end, null);
});

test('watchdog: a session that never starts is started again, once, and then listens', (t) => {
  const { mic, tick, hear, recs } = setup(t, { engine: { silentNext: 1 } });
  const a = box(mic);
  tick(TIMING.START_MS - 1);
  assert.equal(recs().length, 1);
  assert.equal(a.hearing, false);
  tick(1 + 30 + TIMING.RETRY_MS + 40);
  assert.equal(recs().length, 2, 'one second attempt');
  assert.equal(recs()[0].aborted, true);
  assert.equal(a.hearing, true);
  assert.equal(a.end, null, 'the box never saw it fail');
  assert.equal(hear('recovered'), true);
  assert.equal(a.text, 'recovered');
});

test('watchdog: when the second attempt is deaf too, it says so and gives the microphone back', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { silentNext: 2 } });
  const a = box(mic);
  tick(TIMING.START_MS * 2 + 1000);
  assert.equal(recs().length, 2, 'never a third attempt');
  assert.deepEqual(a.end, { by: 'self', error: 'deaf' });
  assert.equal(a.ends, 1);
  assert.equal(mic.dictating(), false);
  tick(60000);
  assert.equal(recs().length, 2);
});

test('watchdog: `start` without `audiostart` is deaf on an engine that does say `audiostart`', (t) => {
  const { mic, tick, hear, recs } = setup(t);
  const first = box(mic);
  tick(40);
  first.session.abort();
  tick(40);
  window.__engine.noAudioNext = 1;
  const a = box(mic);
  tick(TIMING.AUDIO_MS + 20 + 30 + TIMING.RETRY_MS + 40);
  assert.equal(recs().length, 3);
  assert.equal(a.hearing, true);
  assert.equal(hear('there'), true);
});

test('watchdog: an engine that has never said `audiostart` is not taken for deaf', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { noAudioNext: 5 } });
  const a = box(mic);
  tick(TIMING.AUDIO_MS + 100);
  assert.equal(recs().length, 1);
  assert.equal(a.hearing, true);
  assert.equal(a.end, null);
});

test('watchdog: `start()` throwing is tried once more', (t) => {
  const { mic, tick, hear } = setup(t, { engine: { throwNext: 1 } });
  const a = box(mic);
  tick(TIMING.RETRY_MS + 40);
  assert.equal(a.hearing, true);
  assert.equal(hear('ok'), true);
  window.__engine.throwNext = 2;
  const b = box(mic);
  tick(2000);
  assert.equal(b.end.by, 'self');
  assert.equal(b.end.error, 'InvalidStateError');
});

test('watchdog: a session that ends before it started, or for want of the audio device, is tried once more', (t) => {
  const { mic, tick, hear, recs } = setup(t);
  const a = box(mic);
  tick(5);
  window.__end();
  tick(TIMING.RETRY_MS + 40);
  assert.equal(recs().length, 2);
  assert.equal(a.end, null);
  assert.equal(hear('ok'), true);
  const b = box(mic);
  tick(100);
  window.__end('audio-capture');
  tick(TIMING.RETRY_MS + 40);
  assert.equal(b.end, null);
  window.__end('audio-capture');
  assert.deepEqual(b.end, { by: 'self', error: 'audio-capture' });
});

test('a session that ends by itself says so, with the engine\'s error', (t) => {
  const { mic, tick, hear } = setup(t);
  const a = box(mic);
  tick(40);
  hear('words');
  window.__end();
  assert.deepEqual(a.end, { by: 'self', error: null });
  const b = box(mic);
  tick(40);
  hear('words');
  window.__end('network');
  assert.deepEqual(b.end, { by: 'self', error: 'network' });
  const c = box(mic);
  tick(40);
  window.__end('not-allowed');
  assert.deepEqual(c.end, { by: 'self', error: 'not-allowed' }, 'a refusal is not retried');
});

test('listening and nothing sounds: the box is told, and told again when words come', (t) => {
  const { mic, tick, hear } = setup(t);
  const a = box(mic);
  tick(25 + TIMING.QUIET_MS - 1);   // 25 ms: when the engine said `audiostart`
  assert.equal(a.quiet, false);
  tick(1);
  assert.equal(a.quiet, 'quiet');
  assert.equal(a.end, null, 'it goes on listening: the person may be thinking');
  hear('at last');
  assert.equal(a.quiet, false);
  // The audio source dies under a live session: no result, no error, no `end` (Chrome).
  tick(TIMING.LULL_MS - 1);
  assert.equal(a.quiet, false);
  tick(1);
  assert.equal(a.quiet, 'quiet', 'silence is all there is to go by');
  assert.equal(a.end, null);
  hear('it was only a pause');
  assert.equal(a.quiet, false);
});

test('a session the browser takes away (another tab starts to dictate) says so', (t) => {
  const { mic, tick, hear } = setup(t);
  const a = box(mic);
  tick(40);
  hear('words');
  window.__end('aborted');
  assert.deepEqual(a.end, { by: 'self', error: 'interrupted' });
  // An iPhone ends a session that heard nothing with `aborted` and a message: that is not another tab.
  const c = box(mic);
  tick(40);
  window.__end('aborted', 'No speech detected');
  assert.deepEqual(c.end, { by: 'self', error: 'no-speech' });
  // One ended here ends with `aborted` too, and that is no error.
  const b = box(mic);
  tick(40);
  b.session.abort();
  tick(100);
  assert.deepEqual(b.end, { by: 'user', error: null });
});

test('the watchdog can be left out: the command microphone', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { silentNext: 1 } });
  const a = box(mic, { kind: 'command', watch: false });
  tick(60000);
  assert.equal(recs().length, 1);
  assert.equal(a.end, null);
  assert.equal(mic.dictating(), false, 'a command microphone is not a dictation');
});

test('who dictates: a voice someone asked for cuts the dictation', (t) => {
  const { mic, tick } = setup(t);
  const a = box(mic);
  tick(40);
  assert.equal(mic.dictating(), true);
  mic.cutDictation();
  assert.deepEqual(a.end, { by: 'cut', error: null });
  assert.equal(mic.dictating(), false);
});

test('`settle`: the microphone opens a moment after a voice was silenced, not on top of it', (t) => {
  const { mic, tick, hear, recs, stats } = setup(t);
  window.speechSynthesis.speak({ text: 'the chat is talking' });
  window.speechSynthesis.cancel();
  const a = box(mic, { settle: 400 });
  assert.equal(recs().length, 0);
  tick(399);
  assert.equal(recs().length, 0);
  tick(41);
  assert.equal(stats.deafStarts, 0);
  assert.equal(a.hearing, true);
  assert.equal(hear('now'), true);
});

// --- an iPhone (iOS 27; WebKit bugs 321436 and 326069) -----------------------
// The engine: once ANY session has ended, the ones after it hear nothing for
// `poisonMs`. Measured on the owner's iPhone; one session left open hears.

test('iPhone, reproduced: any ended session leaves the next one deaf — cut or ended by itself', (t) => {
  const { mic, tick, hear } = setup(t, { engine: { webkit: true } });
  const a = box(mic);
  tick(40);
  assert.equal(hear('first'), true);
  a.session.abort();
  tick(100);
  const b = box(mic);
  tick(100);
  assert.equal(b.hearing, true, 'it says start and audiostart…');
  assert.equal(hear('second'), false, '…and hears nothing');
  b.session.abort();
  tick(91_000);
  const c = box(mic);
  tick(100);
  assert.equal(hear('rested'), true, 'a rest cures it');
  window.__end();            // by itself
  const d = box(mic);
  tick(100);
  assert.equal(hear('after a self-end'), false);
});

test('gentle: stop, send and a change of box never end the engine; one session is shared', (t) => {
  const { mic, tick, hear, recs, stats } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  assert.equal(recs()[0].continuous, true);
  assert.equal(hear('first message'), true);
  assert.equal(a.text, 'first message');
  a.session.abort();                                  // Enter, Send, the ✕, typing over it…
  assert.deepEqual(a.end, { by: 'user', error: null });
  assert.equal(mic.lingering(), true, 'the device\'s microphone is still on, and the page can say so');
  for (const how of ['stop', 'abort']) {
    const b = box(mic);
    assert.equal(b.hearing, true, 'taken over: it is capturing already');
    assert.equal(mic.lingering(), false);
    window.__final();
    assert.equal(hear(`by ${how}`), true);
    assert.equal(b.text, `by ${how}`);
    b.session[how]();
    window.__final();
  }
  const c = box(mic);
  const d = box(mic);                                 // another box takes the microphone
  assert.deepEqual(c.end, { by: 'cut', error: null });
  hear('for the last box');
  assert.equal(d.text, 'for the last box');
  assert.equal(c.text, '');
  assert.equal(recs().length, 1, 'one recogniser for all of it');
  assert.deepEqual([recs()[0].stopped, recs()[0].aborted, recs()[0].ended], [false, false, false]);
  assert.equal(stats.cuts, 0);
  assert.equal(stats.overlaps, 0);
});

test('gentle: what the open session hears while nobody dictates is thrown away, and never replayed', (t) => {
  const { mic, tick, hear } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  hear('hello');
  a.session.stop();
  const seen = a.results;
  // The room, finished phrases and one half said, while the microphone looks off.
  assert.equal(hear('hello and the family talks'), true, 'the engine does hear it');
  window.__final();
  hear('about dinner');
  window.__final();
  hear('and a phrase left half');
  assert.equal(a.results, seen, 'nothing reaches the box that was stopped');
  assert.equal(a.text, 'hello');
  const b = box(mic);
  assert.equal(b.text, '', 'nothing of it is written when the next dictation starts');
  tick(TIMING.LATE_MS + 1);
  hear('and a phrase left half said then my words');
  assert.equal(b.text, 'said then my words', 'of the phrase that was half said, only what came after');
  window.__final();
  hear('and more');
  assert.equal(b.text, 'said then my words and more', 'a space between two phrases');
  assert.equal(b.from, 2, 'the two finished phrases are not its own');
});

test('gentle: resuming over a half-said phrase — extended, reworded, or replaced by a new one', (t) => {
  // Each round: the room leaves `tail` half said while nobody dictates, a
  // dictation takes the session over, and the engine then delivers `then` in
  // that same result. `want` is what the box gets.
  const rounds = [
    // Extended: the same words, and more after them.
    { tail: 'the family talks', then: 'the family talks and now me', want: 'and now me' },
    // Reworded: only the words that are still the same are dropped.
    { tail: 'the family talks', then: 'The family talked, then me', want: 'then me' },
    { tail: 'the family talks', then: 'The family, talks. Then me', want: 'Then me' },
    // Replaced: the engine threw the stale phrase away and began another. All of it is the person's.
    { tail: 'the family talks about dinner', then: 'send this message now', want: 'send this message now' },
    { tail: 'the family talks about dinner', then: 'hello', want: 'hello' },
    // Shorter than the tail and shared: nothing new yet.
    { tail: 'the family talks', then: 'the family', want: '' },
  ];
  for (const { tail, then, want } of rounds) {
    const { mic, tick, hear } = setup(t, { engine: { webkit: true }, gentle: true });
    const a = box(mic);
    tick(40);
    a.session.stop();
    hear(tail);
    const b = box(mic);
    assert.equal(b.text, '', `${tail}: nothing is written at the take-over`);
    tick(TIMING.LATE_MS + 1);
    hear(then);
    assert.equal(b.text, want, `«${tail}» → «${then}»`);
    // And the phrase after it is whole, round after round.
    window.__final();
    hear('and the next phrase');
    assert.equal(b.text, `${want} and the next phrase`.trim());
    t.mock.timers.reset();
  }
});

test('gentle: every resumed round writes, with an engine that replaces the stale interim each time', (t) => {
  const { mic, tick, hear, recs } = setup(t, { engine: { webkit: true }, gentle: true });
  const first = box(mic);
  tick(40);
  hear('round zero');
  first.session.stop();
  for (let i = 1; i <= 5; i += 1) {
    hear(`stale words nobody asked for ${i}`);        // while off: the interim is left half said
    const b = box(mic);
    hear(`message number ${i}`);                       // the engine replaces it with the new phrase
    assert.equal(b.text, `message number ${i}`, `round ${i} writes all of it`);
    b.session.abort();
  }
  assert.equal(recs().length, 1);
});

test('ownWords: by words, without case or punctuation; a new first word is a new phrase', () => {
  assert.equal(ownWords('Hola, mundo. Sigo yo', 'hola mundo', false), 'Sigo yo');
  assert.equal(ownWords('hola mundo', 'hola mundo', false), '');
  assert.equal(ownWords('hola mundo y algo tarde', 'hola mundo', true), '');
  assert.equal(ownWords('otra cosa', 'hola mundo', true), null);
  assert.equal(ownWords('algo', '', true), null);
});

// Measured on the iPhone: the page stops (or sends) while the engine is still
// a second behind the voice, and the next dictation is opened at once.
test('gentle: words that arrive late for the phrase of the dictation before are not written in the next', (t) => {
  const { mic, tick, hear } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  hear('three four five six');
  a.session.stop();
  tick(300);
  const b = box(mic);
  tick(120);
  hear('three four five six seven');
  assert.equal(b.text, '', 'the seventh was said before this dictation');
  tick(TIMING.LATE_MS);
  window.__final();
  hear('now me');
  assert.equal(b.text, 'now me');
});

test('gentle: the old phrase rewritten shorter as it is finished is not written again', (t) => {
  const { mic, tick, hear } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  hear('Hola esta es una una prueba');
  a.session.abort();
  const b = box(mic);
  tick(1000);
  hear('hola esta es una prueba.');
  window.__final();
  assert.equal(b.text, '');
});


test('gentle: a command microphone shares the session, and reads only what was said after it took it', (t) => {
  const { mic, tick, hear, recs } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  hear('a dictated message');
  window.__final();
  a.session.abort();
  const cmd = box(mic, { kind: 'command', watch: false });
  assert.equal(recs().length, 1);
  hear('stop');
  window.__final();
  assert.equal(cmd.text, 'stop');
  assert.equal(cmd.from, 1, 'the dictated message is not a command');
  cmd.session.abort();                                // the reading ended
  const b = box(mic);
  hear('next message');
  assert.equal(b.text, 'next message');
  assert.equal(recs().length, 1);
  assert.equal(recs()[0].aborted, false);
});

test('gentle: the open session is closed after 90 s with nobody using it', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { webkit: true }, gentle: true });
  const changes = [];
  mic.subscribe(() => changes.push(mic.lingering()));
  const a = box(mic);
  tick(40);
  a.session.abort();
  tick(TIMING.IDLE_MS - 1);
  assert.equal(recs()[0].aborted, false);
  assert.equal(mic.lingering(), true);
  tick(1);
  assert.equal(recs()[0].aborted, true, 'an open microphone nobody uses must not go on transcribing the room');
  assert.equal(mic.lingering(), false);
  assert.deepEqual(changes, [true, false], 'the page is told both times, so it can say the microphone is on');
  // Used again before that, the count starts over.
  tick(91_000);
  const b = box(mic);
  tick(40);
  b.session.stop();
  tick(60_000);
  const c = box(mic);
  c.session.stop();
  tick(60_000);
  assert.equal(recs()[1].aborted, false);
  tick(30_000);
  assert.equal(recs()[1].aborted, true);
});

test('gentle: a hidden page closes it at once — live or let go — and the person can close it too', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  mic.hidden();
  assert.deepEqual(a.end, { by: 'user', error: null });
  assert.equal(recs()[0].aborted, true);
  tick(91_000);
  const b = box(mic);
  tick(40);
  b.session.stop();
  mic.hidden();
  assert.equal(recs()[1].aborted, true);
  assert.equal(mic.lingering(), false);
  tick(91_000);
  const c = box(mic);
  tick(40);
  c.session.stop();
  mic.closeNow();
  assert.equal(recs()[2].aborted, true);
  assert.equal(mic.lingering(), false);
});

test('gentle: a session started too soon after one ended is started, and its owner told it may be deaf', (t) => {
  const { mic, tick, hear, recs } = setup(t, { engine: { webkit: true }, gentle: true });
  const a = box(mic);
  tick(40);
  assert.equal(a.quiet, false, 'the first of the page: nothing to warn about');
  a.session.abort();
  mic.closeNow();
  tick(10_000);
  const b = box(mic);
  assert.equal(b.quiet, 'rest', 'told at once');
  assert.equal(b.session.quiet, 'rest', 'and readable by a caller that was not listening yet');
  tick(40);
  assert.equal(recs().length, 2, 'started all the same');
  assert.equal(hear('anyone'), false);
  tick(TIMING.QUIET_GENTLE_MS);
  assert.equal(b.quiet, 'quiet', 'five seconds of audio and nothing heard');
  assert.equal(b.end, null, 'never cut and tried again by itself');
  assert.equal(recs().length, 2);
  // Stopped after a clearly long time without a single word in its life: it
  // is hopeless, and is not kept to be taken over deaf again.
  tick(TIMING.DEAF_MS);
  b.session.stop();
  assert.equal(mic.lingering(), false);
  assert.equal(recs()[1].stopped || recs()[1].aborted, true);
  // After a rest, no warning, and it hears.
  tick(91_000);
  const c = box(mic);
  assert.equal(c.quiet, false);
  tick(40);
  assert.equal(hear('rested'), true);
  // One that ended by itself opens the same window.
  window.__end();
  const d = box(mic);
  assert.equal(d.quiet, 'rest');
});

test('gentle: silent for five seconds and then stopped — the advice shows, and the session is NOT closed', (t) => {
  const { mic, tick, hear, recs, stats } = setup(t, { engine: { webkit: true }, gentle: true });
  // The very first session of the page, and the person says nothing.
  const a = box(mic);
  tick(40 + TIMING.QUIET_GENTLE_MS);
  assert.equal(a.quiet, 'quiet', 'the advice line can show');
  a.session.stop();
  assert.equal(mic.lingering(), true, 'kept: closing it is what would leave the next dictation deaf');
  assert.equal(recs()[0].stopped || recs()[0].aborted, false);
  const b = box(mic);
  assert.equal(b.quiet, false, 'and no warning: nothing was closed');
  assert.equal(hear('now I speak'), true);
  assert.equal(b.text, 'now I speak');
  // It has delivered a result: proven healthy, kept whatever silence comes after.
  b.session.stop();
  const c = box(mic);
  tick(TIMING.QUIET_GENTLE_MS + 40);
  assert.equal(c.quiet, false, 'it has heard before: a short pause is not a deaf microphone');
  tick(60_000);
  assert.equal(c.quiet, 'lull');
  c.session.stop();
  assert.equal(mic.lingering(), true);
  assert.equal(recs().length, 1);
  assert.equal(stats.cuts, 0);
});

test('gentle: only a session that never delivered a word after about 15 s of listening is closed on stop', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { webkit: true, deafNext: 1 }, gentle: true });
  // Short listens add up: 6 s, then 6 s more, is not yet «clearly long».
  const a = box(mic);
  tick(25 + 6000);
  a.session.stop();
  assert.equal(mic.lingering(), true);
  tick(30_000);                                // at rest: nobody listened, it does not count
  const b = box(mic);
  tick(6000);
  b.session.stop();
  assert.equal(mic.lingering(), true, '12 s listened in all');
  const c = box(mic);
  tick(3000);
  c.session.stop();
  assert.equal(mic.lingering(), false, '15 s listened and never a word: hopeless');
  assert.equal(recs()[0].stopped || recs()[0].aborted, true);
  assert.equal(recs().length, 1);
});

test('gentle: nothing is retried by cutting; a session that never starts just says so', (t) => {
  const { mic, tick, recs } = setup(t, { engine: { silentNext: 1 }, gentle: true });
  const a = box(mic);
  tick(TIMING.START_MS + 10);
  assert.equal(recs().length, 1);
  assert.deepEqual(a.end, { by: 'self', error: 'deaf' });
});

test('not gentle: nothing of this — stop ends the engine, a hidden page changes nothing, no warning', (t) => {
  const { mic, tick, recs } = setup(t);
  const a = box(mic);
  tick(40);
  mic.hidden();
  assert.equal(a.end, null, 'a computer goes on dictating in a background tab');
  a.session.stop();
  assert.equal(recs()[0].stopped, true);
  assert.equal(mic.lingering(), false);
  tick(100);
  const b = box(mic);
  assert.equal(b.quiet, false);
});

test('which devices are gentle: iPhone, iPad, and an iPad that says it is a Mac — not a Mac, not Android', () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const as = (nav) => { Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true }); return gentleEngine(); };
  try {
    assert.equal(as({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 Version/27.3 Mobile/15E148 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 }), true);
    assert.equal(as({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 CriOS/140.0 Mobile/15E148 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 }), true, 'Chrome on an iPhone is WebKit too');
    assert.equal(as({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 27_3 like Mac OS X) AppleWebKit/605.1.15', platform: 'iPad', maxTouchPoints: 5 }), true);
    assert.equal(as({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.3 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 }), true, 'iPadOS with the desktop site');
    assert.equal(as({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.3 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 }), false);
    assert.equal(as({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0', platform: 'Win32', maxTouchPoints: 10 }), false, 'a touch laptop');
    assert.equal(as({ userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile', platform: 'Linux armv81', maxTouchPoints: 5 }), false);
  } finally {
    if (real) Object.defineProperty(globalThis, 'navigator', real);
  }
});

// --- the voice and the microphone -------------------------------------------

test('hushVoices: opening the microphone silences the owner and whatever the synthesiser still holds', () => {
  const calls = [];
  const synth = { speaking: true, pending: false, cancel() { calls.push('cancel'); this.speaking = false; } };
  const me = { silence: () => calls.push('silence'), speaking: () => true };
  owner.claimVoice(me);
  assert.equal(owner.hushVoices(synth), true);
  assert.deepEqual(calls, ['silence', 'cancel']);
  assert.equal(owner.voiceOwner(), null);
  assert.ok(owner.voiceQuietFor() < 1000, 'and it remembers when, so the microphone lets the audio settle');
  // Nobody's: the silent word that unlocks a phone, left «speaking».
  const stuck = { speaking: false, pending: true, cancel() { calls.push('cancel2'); } };
  assert.equal(owner.hushVoices(stuck), true);
  assert.equal(owner.hushVoices({ speaking: false, pending: false, cancel() { throw new Error('nothing to cancel'); } }), false);
});

test('the wiring: the hooks go through the page\'s microphone and the four rules of voice and microphone', () => {
  const dict = src('useDictation.js');
  assert.match(dict, /const hushed = hushVoices\(\);/, 'a tap on the microphone silences the page first');
  assert.match(dict, /rec\.continuous = true;/);
  assert.match(dict, /onResult: \(event, \{ text: heard \}\) =>/, 'only what this dictation heard, as the microphone gives it');
  assert.match(dict, /const toggle = \(text\) => \(session\.current \? stop\(\) : start\(text\)\);/, 'the ref, not a state that may be a render old');
  assert.doesNotMatch(dict, /new Recognition\(\)[\s\S]{0,400}rec\.start\(\)/, 'nobody starts a recogniser by hand');
  const speech = src('useSpeech.js');
  assert.doesNotMatch(speech, /rec\.start\(\)|rec\.abort\(\)/);
  assert.match(speech, /if \(unasked && mic\.dictating\(\)\) return;/, 'what speaks by itself does not talk over a dictation');
  assert.match(speech, /if \(!unasked\) mic\.cutDictation\(\);/, 'what a tap asked for cuts it');
  assert.match(speech, /for \(let i = Math\.max\(event\.resultIndex \?\? 0, from\); i < event\.results\.length; i\+\+\)/, 'a command is only what was said after the voice took the session');
  assert.match(src('mic.js'), /export const mic = createMic\(\);/, 'gentle wherever the device is an iPhone or iPad');
  assert.match(src('mic.js'), /window\.addEventListener\('pagehide', \(\) => mic\.hidden\(\)\);/);
  const loop = src('useHandsFree.js');
  assert.match(loop, /if \(someoneSpeaking\(\) \|\| mic\.dictating\(\)\) \{ timer = setTimeout\(reopen, TAIL_MS\); return; \}/, 'the loop waits for another surface');
  assert.match(src('components/ChatPanel.jsx'), /speechRef\.current\.speak\(spoken, \{ unasked: true \}\)/);
  assert.match(src('components/MicButton.jsx'), /listening && !hearing \? 'opening' : ''/);
});
