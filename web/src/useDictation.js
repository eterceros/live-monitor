import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { fill, strings } from './i18n/index.js';
import { gentleEngine, mic, TIMING } from './mic.js';
import { hushVoices, voiceQuietFor } from './speechOwner.js';

export const Recognition = typeof window !== 'undefined'
  && (window.SpeechRecognition || window.webkitSpeechRecognition);

/**
 * Why the browser's own recogniser and not an API: it costs nothing and needs
 * no key, which is the whole point of running this board on a subscription.
 *
 * It only works in a secure context, so the microphone is available on
 * localhost but not over plain http from the phone — `isSecureContext` is what
 * the button uses to explain itself instead of failing silently.
 */
/** The language the microphone listens in: the browser's own, for the dictation and the voice commands alike. */
export const recognitionLang = () => (typeof navigator !== 'undefined' && navigator.language) || 'es-ES';

export const dictationSupport = () => {
  if (!Recognition) return { ok: false, reason: strings().app.dictation.unsupported };
  if (!window.isSecureContext) {
    return { ok: false, reason: strings().app.dictation.insecure };
  }
  return { ok: true, reason: '' };
};

/** Whether the device's microphone is on with nobody dictating (an iPhone keeps its session open: mic.js). */
const never = () => false;
export const useMicOpen = () => useSyncExternalStore(mic.subscribe, mic.lingering, never);

// What to say when the microphone listens and hears nothing: an iPhone gets what is known of its fault.
const quietKey = () => (gentleEngine() ? 'quietPhone' : 'quiet');

/** After a voice stops, the audio needs a moment before a microphone opens on it. */
export const SETTLE_MS = 400;

// Whether the browser has already been given the microphone: with a banner
// possibly waiting for a tap, the watchdog gives `start` much longer. Asked
// once and kept up to date; a browser that cannot say counts as «not yet».
let permission = null;
let permissionAsked = false;
const watchPermission = () => {
  if (permissionAsked || typeof navigator === 'undefined') return;
  permissionAsked = true;
  try {
    navigator.permissions?.query({ name: 'microphone' }).then((status) => {
      permission = status.state;
      status.onchange = () => { permission = status.state; };
    }).catch(() => {});
  } catch { /* no such permission name here */ }
};

/**
 * Dictates into a text field: keeps whatever was typed before as a prefix and
 * appends what is heard, so speaking never eats an existing draft.
 *
 * Gives back `stop` (polite) and `abort` (blunt), besides the `toggle` the
 * button uses; after either, nothing else is written. `listening` is «the
 * microphone is yours» and `hearing` is «the engine says it is capturing»:
 * the button is only fully lit with both, so a microphone that has not started
 * yet does not look as if it listened. `notice` is said while it listens and
 * nothing has sounded for a while.
 *
 * The microphone itself is the page's (`mic.js`): it admits a single live
 * recogniser, and the boxes that dictate are mounted from different parents
 * (the chat's composer, and the plan and question dialogs, which are portals).
 * Whoever starts last keeps it; the previous owner is told at once (`by:
 * 'cut'`), so it repaints as stopped in the same commit.
 */
export function useDictation({ onText, lang }) {
  const [listening, setListening] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const [error, setError] = useState(null);
  const session = useRef(null);
  const prefix = useRef('');
  const alive = useRef(true);
  // How the last session ended: `'self'` (a silence, the network, the browser's cap) or `'user'` (stopped, aborted or cut). The hands-free loop sends only what ended by itself.
  const lastEnd = useRef(null);

  // Unmounting gives the microphone back: the page's owner must not point at
  // a component that is gone.
  useEffect(() => {
    alive.current = true;
    watchPermission();
    return () => {
      alive.current = false;
      session.current?.abort();
      session.current = null;
    };
  }, []);

  const finish = (hard) => {
    const s = session.current;
    session.current = null;
    if (s) { if (hard) s.abort(); else s.stop(); }
    setListening(false);
  };

  const stop = () => finish(false);
  const abort = () => finish(true);

  const start = (currentText) => {
    const support = dictationSupport();
    if (!support.ok) { setError({ key: 'support' }); return; }

    prefix.current = currentText ? `${currentText.replace(/\s+$/, '')} ` : '';
    setError(null);
    setQuiet(false);
    setHearing(false);

    // Opening the microphone is an order: whatever the page is saying stops,
    // and the audio gets a moment to settle before the recogniser takes it.
    const hushed = hushVoices();
    const settle = hushed ? SETTLE_MS : Math.max(0, SETTLE_MS - voiceQuietFor());

    let s = null;
    const mine = () => s !== null && session.current === s;
    s = mic.open({
      kind: 'dictation',
      settle,
      startMs: () => (permission === 'granted' ? TIMING.START_MS : TIMING.START_SLOW_MS),
      create: () => {
        const rec = new Recognition();
        rec.lang = lang || recognitionLang();
        rec.continuous = true;      // dictating a prompt, not a single command
        rec.interimResults = true;  // show words as they land
        return rec;
      },
      // `text` is what this dictation has heard: on an iPhone the session is
      // shared and stays open (mic.js), and what it heard before is not ours.
      onResult: (event, { text: heard }) => {
        // A recogniser that was stopped or cut has nothing more to say here.
        if (!mine()) return;
        onText(prefix.current + heard.trimStart());
      },
      onHearing: (on) => { if (alive.current && mine()) setHearing(on); },
      onQuiet: (kind) => { if (alive.current && mine()) setQuiet(kind); },
      // A session also ends on its own — a silence, the network, Chrome's own
      // cap of about a minute — or because another box took the microphone,
      // and either has to give it back as thoroughly as `stop()` does.
      // Guarded on «is this still the live one»: one that was stopped here
      // has already been repainted, and a newer one must not be turned off.
      onEnd: ({ by, error: why }) => {
        if (by === 'self') lastEnd.current = 'self';
        else lastEnd.current = 'user';
        // `s === null`: it ended inside `open()` itself (the engine refused to start).
        if (s !== null && !mine()) return;
        session.current = null;
        if (!alive.current) return;
        setListening(false);
        setHearing(false);
        setQuiet(false);
        if (why === 'not-allowed' || why === 'service-not-allowed') setError({ key: 'denied' });
        else if (why === 'deaf' || why === 'interrupted') setError({ key: why });
        // It listened and heard nothing: the same advice as while it listened.
        else if (why === 'no-speech') setError({ key: quietKey() });
        else if (why) setError({ key: 'failed', detail: why });
      },
    });
    if (s.ended) return;
    session.current = s;
    setListening(true);
    // A session taken over is capturing already, and one started too soon
    // after another may be deaf: both were said before `s` existed.
    if (s.state === 'hearing') setHearing(true);
    if (s.quiet) setQuiet(s.quiet);
  };

  // The ref, not the state: two taps before a repaint, or a tap right after
  // an `abort()`, must see what the microphone is doing now.
  const toggle = (text) => (session.current ? stop() : start(text));
  const notice = listening && quiet ? strings().app.dictation[quiet === 'rest' ? 'restPhone' : quiet === 'lull' ? 'quiet' : quietKey()] : null;

  return { listening, hearing: listening && hearing, lastEnd, error: errorText(error), notice, stop, abort, toggle };
}

/**
 * Whether a keydown in a dictated box is the person typing: a printable key
 * (no Ctrl/Meta/Alt), Backspace or Delete, outside an IME composition. Typing
 * over a dictation makes the microphone step aside, or its next result would
 * put its words over what was typed. The chat composer, the question dialog
 * and the plan review all use it, so the three behave the same.
 */
export const typingKey = (e) => !e.nativeEvent?.isComposing
  && ((e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) || e.key === 'Backspace' || e.key === 'Delete'); // i18n-ok: KeyboardEvent.key

/**
 * Escape stops the dictation instead of closing the dialog around it, so the
 * first Escape keeps what you dictated and only the second one closes.
 *
 * It has to listen on `window` in the capture phase: `Dialog.jsx` listens in
 * the bubble phase and, being the child, registers its effect first — in the
 * bubble phase the dialog would always win. Same trick, for the same reason,
 * as `viewer/FileViewer.jsx`. Registered only while listening, so an idle
 * dialog still closes at the first Escape.
 */
export function useStopDictationOnEscape(dictation) {
  const { listening } = dictation;

  // `stop` from whichever render this closed over does the same thing as any
  // other: it only reads refs and sets state, so it is never stale and the
  // effect can hang on `listening` alone.
  useEffect(() => {
    if (!listening) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      // The file viewer opens from the Markdown of these very dialogs and
      // listens in the capture phase too. `stopPropagation` does not stop a
      // sibling listener on the same node in the same phase, so without this
      // one Escape would close the viewer *and* stop the microphone
      // underneath it. The viewer is on top: the key is its.
      if (document.querySelector('.viewer-backdrop')) return;
      e.stopPropagation();
      dictation.stop();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening]);
}

// The error is kept as `{ key, detail }` and said at render, so a language
// chosen after it happened still reads it.
function errorText(error) {
  if (!error) return null;
  if (error.key === 'support') return dictationSupport().reason;
  return fill(strings().app.dictation[error.key], { detail: error.detail });
}
