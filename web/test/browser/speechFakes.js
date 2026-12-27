// A recogniser and a synthesiser the tests drive, modelled on what the real
// engines do — which is where the microphone bugs lived, so a fake that
// answers at once and never fails proves nothing:
//
//  - An engine is asynchronous. `start`, then `audiostart`, come a little
//    after `start()`; `end` comes a little after `abort()` or `stop()`.
//  - `overlap: 'deaf'` — a session started while another has not said `end`
//    yet says nothing at all, ever: no `start`, no error.
//  - `synth: 'deaf'` — a session started while the synthesiser speaks or holds
//    something pending, or within `settleMs` of its last word, says `start`
//    and `audiostart` and hears nothing.
//  - `webkit: true` — an iPhone (iOS 27; WebKit bugs 321436 and 326069), as
//    measured on a real one: once ANY session has ended (`stop()`, `abort()`,
//    a start on top of it, or by itself), every session started in the next
//    `poisonMs` says `start` and `audiostart` and hears nothing. One session
//    left open goes on hearing, across silences and across the voice.
//  - `silentWord: 'deaf'` — what the owner's iPhone did: once a silent word
//    has been given to the synthesiser, every session hears nothing (cancelled
//    or not) until an audible sentence has sounded.
//  - `silentNext`, `noAudioNext`, `throwNext`, `deafNext`: the next N sessions
//    say nothing at all, say `start` but never `audiostart`, throw from
//    `start()`, or start as usual and hear nothing.
//
// `__hear(text)` speaks into the live session and says whether it was heard:
// it is the phrase being said so far (one interim result, replaced each time);
// `__final()` ends that phrase, so the next `__hear` begins another result, as
// a continuous session does. `__hearOpen(text)` speaks into whatever session
// is open, owned or not — the room, while the microphone looks off;
// `__pause()` is the person falling silent (a one-phrase session then ends by
// itself); `__end(error)` is the engine ending the session on its own.
// `__mic` counts what must never happen: `overlaps`, `cuts`, `deafStarts`, and
// `overVoice` (a start while the synthesiser held anything, even a silent word).
//
// Self-contained: Playwright serialises it into the page (`addInitScript`),
// and `server/test/web-mic.test.mjs` runs it in node against a bare `window`.
export function SPEECH_FAKES(config = {}) {
  const E = {
    startMs: 15, audioMs: 10, endMs: 30, stopMs: 60,
    overlap: 'deaf', synth: 'deaf', settleMs: 150,
    webkit: false, poisonMs: 90000, silentWord: 'ok',
    silentNext: 0, noAudioNext: 0, throwNext: 0, deafNext: 0, stuckPrime: false,
    ...config,
  };
  window.__engine = E;
  window.__recs = [];
  const stats = { overlaps: 0, cuts: 0, deafStarts: 0, overVoice: 0 };
  window.__mic = stats;
  let poisonedUntil = 0;
  let synthQuietAt = 0;
  let silentWordLast = false;
  const synthBusy = () => Boolean(window.speechSynthesis?.speaking || window.speechSynthesis?.pending);

  class FakeRecognition {
    constructor() {
      this.continuous = false;
      this.interimResults = false;
      this.started = false; this.begun = false; this.audio = false;
      this.aborted = false; this.stopped = false; this.ended = false;
      this.active = false; this.deaf = false; this.mode = 'ok'; this.heard = ''; this.said = [];
      this.fired = [];
      window.__recs.push(this);
    }
    fire(name, event = {}) { this.fired.push(name); this[`on${name}`]?.(event); }
    start() {
      if (this.started) throw new DOMException('already started', 'InvalidStateError');
      if (E.throwNext > 0) { E.throwNext -= 1; throw new DOMException('recognition has already started', 'InvalidStateError'); }
      this.started = true;
      if (synthBusy()) stats.overVoice += 1;
      const others = window.__recs.filter((r) => r !== this && r.active);
      this.active = true;
      if (others.length) {
        stats.overlaps += 1;
        if (E.webkit) { stats.cuts += 1; poisonedUntil = Date.now() + E.poisonMs; }
        if (E.overlap === 'deaf') this.mode = 'silent';
      }
      if (E.silentNext > 0) { E.silentNext -= 1; this.mode = 'silent'; }
      else if (E.noAudioNext > 0) { E.noAudioNext -= 1; this.mode = 'noaudio'; }
      if (E.synth === 'deaf' && (synthBusy() || Date.now() - synthQuietAt < E.settleMs)) this.deaf = true;
      if (E.webkit && Date.now() < poisonedUntil) this.deaf = true;
      if (E.deafNext > 0) { E.deafNext -= 1; this.deaf = true; }
      if (E.silentWord === 'deaf' && silentWordLast) this.deaf = true;
      if (this.deaf || this.mode !== 'ok') stats.deafStarts += 1;
      if (this.mode === 'silent') return;
      setTimeout(() => {
        if (!this.active) return;
        this.begun = true;
        this.fire('start');
        if (this.mode === 'noaudio') return;
        setTimeout(() => { if (this.active) { this.audio = true; this.fire('audiostart'); } }, E.audioMs);
      }, E.startMs);
    }
    finish(error, message) {
      if (!this.active) return;
      this.active = false;
      this.ended = true;
      if (E.webkit) poisonedUntil = Date.now() + E.poisonMs;
      if (error) this.fire('error', { error, message });
      this.fire('end');
    }
    cut() {
      if (!E.webkit) return;
      stats.cuts += 1;
      poisonedUntil = Date.now() + E.poisonMs;
    }
    stop() {
      if (!this.active || this.stopped || this.aborted) return;
      this.stopped = true;
      this.cut();
      setTimeout(() => this.finish(), E.stopMs);
    }
    abort() {
      if (!this.active || this.aborted) return;
      this.aborted = true;
      this.cut();
      setTimeout(() => this.finish('aborted'), E.endMs);
    }
  }
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;

  const result = (text, final) => {
    const r = [{ transcript: text }];
    r.isFinal = final;
    return { resultIndex: 0, results: [r] };
  };
  // Everything the session has heard: its finished phrases and the one being said.
  const event = (r) => ({
    resultIndex: Math.max(0, r.said.length - 1),
    results: r.said.map((x) => { const one = [{ transcript: x.text }]; one.isFinal = x.final; return one; }),
  });
  const speakInto = (r, text) => {
    if (!r.heard) { r.fire('soundstart'); r.fire('speechstart'); }
    r.heard = text;
    const last = r.said[r.said.length - 1];
    if (last && !last.final) last.text = text; else r.said.push({ text, final: false });
    r.fire('result', event(r));
  };
  // The session that really listens: started, capturing, not told to end, not deaf.
  window.__live = () => [...window.__recs].reverse().find((r) => r.active && r.audio && !r.aborted && !r.stopped && !r.deaf);
  window.__hear = (text) => {
    const r = window.__live();
    if (!r) return false;
    speakInto(r, text);
    return true;
  };
  window.__hearOpen = window.__hear;
  // The phrase being said is finished: the next words begin another result.
  window.__final = () => {
    const r = window.__live();
    const last = r?.said[r.said.length - 1];
    if (!last || last.final) return false;
    last.final = true;
    r.fire('result', event(r));
    return true;
  };
  // To the newest recogniser, live or not: what a late result would do.
  window.__hearAny = (text) => {
    const r = window.__recs[window.__recs.length - 1];
    r?.onresult?.(result(text, false));
  };
  // The person falls silent: a one-phrase session delivers its final result and ends by itself.
  window.__pause = () => {
    for (const r of window.__recs) {
      if (!r.active || r.continuous || r.aborted || r.stopped) continue;
      if (r.heard && !r.deaf) r.fire('result', result(r.heard, true));
      r.finish();
    }
  };
  // The engine ends the live session on its own (a silence, the network).
  window.__end = (error, message) => {
    const r = [...window.__recs].reverse().find((x) => x.active);
    r?.finish(error, message);
  };

  // A synthesiser that records what it is asked to say; each sentence lasts
  // `window.__sayMs`, long enough to see a «stop» button. `stuckPrime`: the
  // silent unlocking word never ends, as on a phone.
  window.__spoken = [];
  window.__primes = 0;   // silent words asked of the synthesiser
  window.__cancels = 0;
  window.__sayMs = 1500;
  const quiet = () => { synthQuietAt = Date.now(); };
  const synth = {
    speaking: false, pending: false, current: null,
    speak(u) {
      const audible = Boolean(String(u.text).trim());
      if (audible) window.__spoken.push(u.text); else window.__primes += 1;
      silentWordLast = !audible;
      this.speaking = true;
      this.current = u;
      setTimeout(() => u.onstart?.(), 0);
      if (!audible && E.stuckPrime) return;
      u.__timer = setTimeout(() => {
        if (this.current === u) { this.speaking = false; this.current = null; quiet(); }
        u.onend?.();
      }, audible ? window.__sayMs : 0);
    },
    cancel() {
      window.__cancels += 1;
      const u = this.current;
      this.current = null;
      if (this.speaking) quiet();
      this.speaking = false;
      if (u) { clearTimeout(u.__timer); u.onerror?.({ error: 'interrupted' }); }
    },
    getVoices: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
}
