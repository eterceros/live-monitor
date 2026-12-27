// The page's one microphone: who holds it, and how a recogniser is started,
// watched and ended. Pure (no React, no DOM): `useDictation.js` and
// `useSpeech.js` use the instance at the bottom, and the tests run
// `createMic` against a fake engine.
//
// Why it exists. The microphone button used to turn red as soon as `start()`
// returned, and nothing checked that the engine ever listened. Several things
// made a session deaf, with no error at all:
//
//  1. `start()` in the same tick as the `abort()` of the session before it.
//     An engine ends asynchronously: until its `end` arrives the old session
//     still holds the audio. So a recogniser told to end is kept in `dying`,
//     and the next one starts only once that set is empty (or a cap passes).
//  2. Nothing noticed a session that never said `start` or `audiostart`. A
//     watchdog does now: it starts the session again, once, and when that
//     fails too the session ends with the error `deaf`, which the button says.
//  3. The synthesiser still held something when the microphone opened. That
//     is not decided here: `useDictation` silences the page first
//     (`hushVoices`) and passes `settle`.
//  4. An iPhone or iPad (iOS 27; WebKit bugs 321436 and 326069): once ANY
//     session has ended — cut with `stop()` or `abort()`, or by itself — the
//     sessions after it say `start` and `audiostart` and hear nothing, for a
//     minute or more. Measured on a real iPhone: one continuous recogniser
//     heard at once, after five minutes of silence and after three spoken
//     replies; closed and rested 90 s, a fresh one heard; three sessions cut
//     with `stop()` were all deaf.
//
// So there the microphone is `gentle`: ONE session is kept open and shared.
// «Stop», send, a change of box and the voice commands never end the engine:
// the session is let go (nobody owns it, what it hears is thrown away) and the
// next dictation or command takes it over, from the words spoken after that
// moment on. It is closed after `IDLE_MS` without an owner, and at once when
// the page is hidden — an open session nobody watches would go on transcribing
// the room. After a close or an end, a new session inside `RECOVERY_MS` is
// started anyway but the owner is told it may not hear (`onQuiet(…, 'rest')`),
// and nothing is ever cut and retried in a loop there.
//
// A session that listens and hears nothing for a while is not ended (the
// person may just be thinking): `onQuiet` lets the box say so.

export const TIMING = {
  END_WAIT_MS: 1000,       // how long a new session waits for the `end` of the one that was cut
  STOP_WAIT_MS: 4000,      // the same, for one stopped politely: its last result may take a while
  RETRY_MS: 250,           // the pause before the one second attempt
  START_MS: 3000,          // `start` has to arrive within this, with the permission already granted…
  START_SLOW_MS: 12000,    // …or within this, when a permission banner may be waiting for a tap
  AUDIO_MS: 2500,          // from `start` to `audiostart`
  QUIET_MS: 7000,          // listening, and no sound, speech or words yet
  QUIET_GENTLE_MS: 5000,   // the same on an iPhone, where a deaf session is the likely reason
  LULL_MS: 15000,          // the same after words: an engine whose audio dies says nothing at all, not even `end`
  DEAF_MS: 15000,          // gentle: listened through this long without a single word ever: the session is hopeless
  IDLE_MS: 90000,          // gentle: how long the shared session stays open with nobody using it
  RECOVERY_MS: 90000,      // gentle: how long after a session ended the next one may be deaf
  FRESH_MS: 3000,          // gentle: a result this recent when a session is taken over: the engine is still writing that phrase…
  LATE_MS: 1200,           // …and what it adds to it for this long is still the old speech (words said now cannot be written sooner)
};

/** iPhone and iPad (also an iPad that says it is a Mac): every browser there is WebKit, whose recogniser must not be ended. */
export const gentleEngine = () => {
  const n = globalThis.navigator;
  if (!n) return false;
  return /iP(hone|ad|od)/.test(n.userAgent || '') || (n.platform === 'MacIntel' && n.maxTouchPoints > 1);
};

const words = (text) => text.trim().split(/\s+/).filter(Boolean);
// A word as it is compared: no case, no punctuation.
const bare = (word) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * What of `text` belongs to a session that took over while the phrase `old` was
 * still being written. An iPhone writes a second or two behind the voice, and
 * may rewrite a phrase when it finishes it, so it is compared by words:
 *   - another first word: the engine began a new phrase, all of it is ours;
 *   - `late` (just taken over, the engine still busy): all of it is the old speech;
 *   - otherwise only the words beyond the ones the old phrase had.
 * Returns `null` for the first case.
 */
export const ownWords = (text, old, late) => {
  const mine = words(text);
  const was = words(old);
  if (!was.length || (mine.length && bare(mine[0]) !== bare(was[0]))) return null;
  return late ? '' : mine.slice(was.length).join(' ');
};

// The phrases of one dictation, as one text: WebKit gives them with no space between.
const joined = (parts) => parts.reduce((all, part) => (
  all && part && !/\s$/.test(all) && !/^\s/.test(part) ? `${all} ${part}` : all + part), '');

/**
 * A microphone. `open(spec)` gives a session `{ stop(), abort(), state, quiet }`;
 * the spec is
 *
 *   kind       'dictation' | 'command'
 *   create     ({ gentle }) => a configured recogniser (no handlers: they are the microphone's)
 *   onResult   (event, { text, from }) — `text` is what THIS session has heard,
 *              `from` the first of `event.results` that is its own: a session
 *              that took over an open one never sees what was said before
 *   onEnd      ({ by: 'self' | 'user' | 'cut', error }) — exactly once
 *   onHearing  (bool) — the engine says it is capturing audio
 *   onQuiet    (false | 'quiet' | 'lull' | 'rest') — it listens and nothing has
 *              sounded for a while; (`lull`) the same on an iPhone session that
 *              has heard before; or (`rest`) it was started too soon after
 *              another ended and may be deaf
 *   watch      false to leave the watchdog out
 *   settle     ms to wait before starting (a voice was just silenced)
 *   startMs    () => ms the engine gets to say `start`
 */
export function createMic({ timing = {}, gentle = gentleEngine, now = () => Date.now() } = {}) {
  const T = { ...TIMING, ...timing };
  let live = null;            // the session that owns the microphone
  const dying = new Set();    // recognisers told to end that have not said `end` yet
  let spare = null;           // gentle: the open recogniser nobody owns right now
  let audioSeen = false;      // this engine does say `audiostart`
  let lastCutAt = 0;
  let lastEndedAt = 0;        // when a recogniser was last told to end, or ended by itself
  const listeners = new Set();
  const trace = [];
  const note = (ev, extra) => {
    trace.push({ t: now(), ev, ...extra });
    if (trace.length > 80) trace.shift();
  };
  const changed = () => { for (const fn of [...listeners]) { try { fn(); } catch { /* a listener's own problem */ } } };
  const setSpare = (host) => {
    if (spare === host) return;
    spare = host;
    changed();
  };

  const clear = (s) => { clearTimeout(s.timer); s.timer = null; clearTimeout(s.quietTimer); s.quietTimer = null; };

  const setQuiet = (s, kind) => {
    if (s.quiet === kind) return;
    s.quiet = kind;
    s.spec.onQuiet?.(kind);
  };

  // Gentle, on a session that has delivered words before: a silence is the
  // person pausing, not the iPhone's fault, so it is waited out longer and
  // never explained as a deaf microphone.
  const proven = (s) => s.gentle && Boolean(s.host?.everHeard);

  // Armed when the session starts to capture and again after every sound: an
  // engine whose audio source dies goes on «listening» without a result, an
  // error or an `end` (seen in Chrome), so silence is all there is to go by.
  const armQuiet = (s, ms) => {
    clearTimeout(s.quietTimer);
    if (!s.spec.onQuiet || s.ended) return;
    s.quietTimer = setTimeout(() => {
      if (s.ended) return;
      note('quiet');
      setQuiet(s, proven(s) ? 'lull' : 'quiet');
    }, ms ?? (proven(s) ? T.LULL_MS : s.gentle ? T.QUIET_GENTLE_MS : T.QUIET_MS));
  };

  const markHearing = (s) => {
    clearTimeout(s.timer);
    s.timer = null;
    if (s.state === 'hearing') return;
    s.state = 'hearing';
    if (s.host && !s.host.ownedAt) s.host.ownedAt = now();
    note('hearing');
    s.spec.onHearing?.(true);
    armQuiet(s);
  };

  // Tell a recogniser to end, and remember it until it has.
  const retire = (host, hard) => {
    if (!host.alive) return;
    const already = dying.has(host);
    if (already && (host.aborted || !hard)) return;
    dying.add(host);
    host.aborted = hard;
    lastCutAt = now();
    lastEndedAt = now();
    note(hard ? 'abort' : 'stop');
    clearTimeout(host.cap);
    host.cap = setTimeout(() => { note('end-timeout'); dying.delete(host); pump(); }, hard ? T.END_WAIT_MS : T.STOP_WAIT_MS);
    try { if (hard) host.rec.abort(); else host.rec.stop(); } catch { /* already gone */ }
  };

  const dropSpare = () => {
    const host = spare;
    if (!host) return;
    clearTimeout(host.idle);
    setSpare(null);
    retire(host, true);
  };

  // The session is over for its owner. `hard` says how its recogniser is told.
  const close = (s, by, { hard = true, error = null, force = false } = {}) => {
    if (s.ended) return;
    s.ended = true;
    s.state = 'ended';
    clear(s);
    if (live === s) live = null;
    const host = s.host;
    s.host = null;
    if (host?.alive) {
      host.session = null;
      // How long someone has listened through it, for `hopeless` below.
      if (host.ownedAt) { host.listened += now() - host.ownedAt; host.ownedAt = 0; }
      // Gentle: the engine is not ended, it is let go — unless it never
      // started, or is hopeless: it has never delivered a word in its life
      // although someone listened through it for a clearly long time (kept, it
      // would be taken over deaf again and again). One that has ever delivered
      // a result is proven healthy and is kept whatever silence came after: a
      // person who says nothing for a few seconds and stops must not close it,
      // because closing is what leaves the next dictation deaf.
      const hopeless = !host.everHeard && host.listened >= T.DEAF_MS;
      if (s.gentle && !force && host.started && !hopeless && !spare) {
        note('let-go');
        host.idle = setTimeout(() => { if (spare === host) { note('idle-timeout'); dropSpare(); } }, T.IDLE_MS);
        setSpare(host);
      } else retire(host, hard);
    }
    note('closed', { by, error });
    s.spec.onEnd?.({ by, error });
  };

  const recover = (s, why) => {
    note('recover', { why });
    s.retried = true;
    clear(s);
    const host = s.host;
    s.host = null;
    if (host) { host.session = null; retire(host, true); }
    s.state = 'waiting';
    s.notBefore = now() + T.RETRY_MS;
    s.spec.onHearing?.(false);
    pump();
  };

  // The session did not start listening: once more, or say so. Never once more
  // on a gentle engine: cutting is what makes it deaf.
  const deaf = (s, why) => {
    if (s.ended) return;
    if (!s.retried && !s.gentle) recover(s, why);
    else { note('deaf', { why }); close(s, 'self', { error: 'deaf', force: true }); }
  };

  const ended = (host) => {
    host.alive = false;
    clearTimeout(host.cap);
    clearTimeout(host.idle);
    dying.delete(host);
    lastEndedAt = now();
    if (spare === host) setSpare(null);
    note('end', { error: host.error });
    const s = host.session;
    host.session = null;
    if (s && !s.ended) {
      s.host = null;
      const early = !host.error && !host.started;
      if (s.watch && !s.heard && !s.retried && !s.gentle && (early || host.error === 'audio-capture')) {
        recover(s, early ? 'ended-early' : 'audio-capture');
      } else {
        // `aborted` on a session nobody here ended: the browser took it away
        // (another tab that starts to dictate does exactly this).
        close(s, 'self', { error: host.error === 'aborted' ? 'interrupted' : host.error });
      }
    }
    pump();
  };

  // What `s` has heard: the results from its own first one on, without what
  // was already being said when it took the session over.
  const heardBy = (s, event) => {
    const results = event?.results ?? [];
    const late = now() <= s.lateUntil;
    const parts = [];
    for (let i = s.from; i < results.length; i++) {
      let t = results[i][0]?.transcript ?? '';
      if (s.old.has(i)) {
        const rest = ownWords(t, s.old.get(i), late);
        if (rest === null) s.old.delete(i);
        else {
          if (late) s.old.set(i, t);
          t = rest;
        }
      }
      parts.push(t);
    }
    return joined(parts);
  };

  const wire = (rec) => {
    const host = {
      rec, session: null, alive: true, started: false, audio: false, sound: false, aborted: false,
      everHeard: false, listened: 0, ownedAt: 0,
      error: null, finals: 0, pending: [], resultAt: 0, cap: null, idle: null,
    };
    rec.onstart = () => {
      host.started = true;
      note('start');
      const s = host.session;
      if (!s || s.state !== 'starting') return;
      clearTimeout(s.timer);
      s.timer = null;
      if (!s.watch) { markHearing(s); return; }
      // An engine that has said `audiostart` before and does not now is deaf;
      // one that never has may simply not say it.
      s.timer = setTimeout(() => { if (audioSeen) deaf(s, 'no-audio'); else markHearing(s); }, T.AUDIO_MS);
    };
    rec.onaudiostart = () => {
      audioSeen = true;
      host.audio = true;
      host.started = true;
      note('audiostart');
      if (host.session) markHearing(host.session);
    };
    const sounded = () => {
      host.sound = true;
      const s = host.session;
      if (s) { setQuiet(s, false); armQuiet(s, T.LULL_MS); }
    };
    rec.onsoundstart = sounded;
    rec.onspeechstart = sounded;
    rec.onresult = (event) => {
      // Kept for whoever takes the session over: how much of it is already said.
      const results = event?.results ?? [];
      let finals = 0;
      while (finals < results.length && results[finals].isFinal) finals += 1;
      host.finals = finals;
      host.pending = Array.from({ length: results.length - finals }, (_, i) => results[finals + i][0]?.transcript ?? '');
      host.resultAt = now();
      host.sound = true;
      host.everHeard = true;
      const s = host.session;
      if (!s || s.ended) return;   // nobody's: thrown away
      s.heard = true;
      markHearing(s);
      setQuiet(s, false);
      armQuiet(s, T.LULL_MS);
      s.spec.onResult?.(event, { text: heardBy(s, event), from: s.from });
    };
    rec.onerror = (event) => {
      host.error = event?.error ?? 'error';
      // An iPhone ends a session that heard nothing with `aborted` and this message.
      if (host.error === 'aborted' && /no speech/i.test(event?.message ?? '')) host.error = 'no-speech';
      note('error', { error: host.error });
    };
    rec.onend = () => ended(host);
    return host;
  };

  const begin = (s) => {
    s.state = 'starting';
    let host;
    try {
      host = wire(s.spec.create({ gentle: s.gentle }));
      host.session = s;
      s.host = host;
      note('start()', { retry: s.retried });
      host.rec.start();
    } catch (e) {
      note('start-threw', { name: e?.name });
      if (host) { host.alive = false; host.session = null; }
      s.host = null;
      if (!s.retried && !s.gentle) recover(s, 'start-threw');
      else close(s, 'self', { error: e?.name ?? 'error' });
      return;
    }
    if (s.watch) s.timer = setTimeout(() => deaf(s, 'no-start'), s.spec.startMs?.() ?? T.START_MS);
  };

  // Start the waiting session once nothing before it is still ending.
  function pump() {
    const s = live;
    if (!s || s.state !== 'waiting' || dying.size) return;
    clearTimeout(s.timer);
    s.timer = null;
    const wait = s.notBefore - now();
    if (wait > 0) { s.timer = setTimeout(pump, wait); return; }
    begin(s);
  }

  function open(spec) {
    const mild = Boolean(gentle());
    if (live) close(live, 'cut');
    // One stopped politely is still talking to its server: it is cut now.
    for (const host of [...dying]) retire(host, true);
    const s = {
      spec, gentle: mild, watch: spec.watch !== false, state: 'waiting', host: null, ended: false,
      retried: false, heard: false, quiet: false, timer: null, quietTimer: null, from: 0, old: new Map(), lateUntil: 0,
      notBefore: now() + (spec.settle ?? 0),
      stop: () => close(s, 'user', { hard: false }),
      abort: () => close(s, 'user', { hard: true }),
    };
    live = s;
    note('open', { kind: spec.kind, gentle: mild });
    if (spare && !mild) dropSpare();
    if (spare) {
      // Take over the open session instead of ending it and starting another:
      // from here on its words are this owner's, and none of the earlier ones.
      const host = spare;
      clearTimeout(host.idle);
      setSpare(null);
      host.session = s;
      host.sound = false;
      s.host = host;
      s.from = host.finals;
      s.old = new Map(host.pending.map((text, i) => [host.finals + i, text]));
      s.lateUntil = host.resultAt && now() - host.resultAt < T.FRESH_MS ? now() + T.LATE_MS : 0;
      s.state = 'starting';
      note('take-over');
      if (host.audio) markHearing(s);
      else s.timer = setTimeout(() => deaf(s, 'no-audio'), T.AUDIO_MS);
      return s;
    }
    // Gentle, and a recogniser ended a moment ago: this one may well be deaf.
    // It is started all the same — nothing here can tell — and the owner is told.
    if (mild && lastEndedAt && now() - lastEndedAt < T.RECOVERY_MS) { note('rest'); setQuiet(s, 'rest'); }
    pump();
    return s;
  }

  // Gentle: end everything now (the page is hidden, or the person asked).
  const closeAll = () => {
    if (live) close(live, 'user', { force: true });
    dropSpare();
  };

  return {
    open,
    /** A dictation holds the microphone, anywhere on the page. */
    dictating: () => live?.spec.kind === 'dictation',
    /** Cut whatever dictation is live: someone asked the page to speak. */
    cutDictation: () => { if (live?.spec.kind === 'dictation') close(live, 'cut'); },
    /** The page went to the background, or is being left: an open microphone nobody watches is closed. */
    hidden: () => { if (gentle()) closeAll(); },
    /** The shared session is open with nobody using it: the device's microphone is still on. */
    lingering: () => Boolean(spare),
    /** Close the open session now (the person does not want the microphone on). */
    closeNow: () => dropSpare(),
    /** Told whenever `lingering()` changes; gives back how to stop being told. */
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    /** Whether the engine is the one that must not be ended. */
    gentle: () => Boolean(gentle()),
    /** When a recogniser was last told to end, in `now()` time (0: never). */
    lastCutAt: () => lastCutAt,
    /** The last things that happened, for a diagnosis on a real device. */
    trace: () => [...trace],
  };
}

/** The page's microphone: gentle on an iPhone or iPad, as everywhere else it always was. */
export const mic = createMic();

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => { if (document.hidden) mic.hidden(); });
  window.addEventListener('pagehide', () => mic.hidden());
  globalThis.__micTrace = mic.trace;
}
