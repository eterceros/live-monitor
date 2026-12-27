import { useCallback, useEffect, useRef, useState } from 'react';
import { Recognition, dictationSupport, recognitionLang } from './useDictation.js';
import { mic } from './mic.js';
import { detailCommand, isStopCommand, pickVoice, toUtterances } from './voice.js';
import { onVoicePrefsChange, readVoiceListen, readVoiceName, readVoiceRate } from './voicePrefs.js';
import { claimVoice, releaseVoice, someoneSpeaking, voiceOwner } from './speechOwner.js';

/**
 * Why the browser's own synthesiser: like the dictation, it costs nothing and
 * needs no key. The voice is whatever the system offers, so `pickVoice` prefers
 * the one the person chose, else one of the chat's language.
 */
export const speechSupport = () => typeof window !== 'undefined'
  && 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance !== 'undefined';

/**
 * Unlocks the synthesiser for what comes later. A phone's browser (iOS Safari
 * above all) only lets a page speak after a tap has made it speak once: a reply
 * that arrives over the socket, with no tap behind it, is silently dropped. So
 * the tap that turns the speaker on, and the one that sends a message, say one
 * silent word. It costs nothing and changes nothing on a computer.
 *
 * The silent word is kept out of the microphone's way. Measured on an iPhone
 * (iOS 27.3): a recogniser started after it says `start` and `audiostart` and
 * hears nothing, and cancelling the word first did not always cure it. So:
 *
 *  - at most once per page load, and never once a real sentence has sounded
 *    here (the page can speak already);
 *  - never from the microphone's own tap, never while a dictation is live, and
 *    not from the send that ends one (the next thing is often another dictation);
 *  - never queued behind a voice that is talking;
 *  - taken back a moment later, since a phone can leave it «speaking» for good.
 *
 * A tap that asks for a reading («listen», replay) does not need it: the
 * sentence it speaks, inside the tap, is the unlocking.
 */
export const PRIME_MS = 250;
let primed = false;      // the silent word was said in this page
let sounded = false;     // a real sentence has started to sound in this page
export function primeSpeech() {
  if (!speechSupport() || primed || sounded) return;
  if (mic.dictating() || mic.lingering() || someoneSpeaking()) return;
  try {
    const synth = window.speechSynthesis;
    const word = new window.SpeechSynthesisUtterance(' ');
    word.volume = 0;
    primed = true;
    synth.speak(word);
    setTimeout(() => {
      try { if (!someoneSpeaking() && (synth.speaking || synth.pending)) synth.cancel(); } catch { /* nothing to take back */ }
    }, PRIME_MS);
  } catch { /* a browser that refuses: the voice will say so by being silent */ }
}

/** Every voice of this system, by language and then name: the chat speaks whichever language its summary is in. */
export function listVoices() {
  if (!speechSupport()) return [];
  return [...window.speechSynthesis.getVoices()].sort((a, b) => `${a.lang} ${a.name}`.localeCompare(`${b.lang} ${b.name}`));
}

const BCP47 = { es: 'es-ES', en: 'en-US', fr: 'fr-FR', de: 'de-DE' };

/**
 * Says text aloud, one sentence at a time, and can be cut at once. `speak`
 * takes the blocks of a message and queues them behind what is being said;
 * `stop` clears the queue and silences the current sentence.
 *
 * While it talks, and only if this browser asked for it, a recogniser listens
 * for a whole spoken command: a stop («para», «stop»…) silences it, and a
 * request for more or less detail or a repeat silences it and is handed to
 * `onCommand`, which sends it. It listens in the language of the browser, like
 * the dictation, and it needs headphones, or the chat would hear itself.
 *
 * One voice per page (`speechOwner.js`): starting to speak here silences
 * whichever other `useSpeech` was talking, and its queue does not carry on
 * after ours. Every utterance belongs to a generation of this instance; a
 * stop, or being silenced, starts a new one, so the `end` the browser fires
 * for a cancelled sentence — late, after the next one has started — is
 * ignored instead of moving a queue that is no longer its own.
 */
export function useSpeech({ onCommand = null } = {}) {
  const commandRef = useRef(onCommand);
  commandRef.current = onCommand;
  const [speaking, setSpeaking] = useState(false);
  const queue = useRef([]);
  const alive = useRef(true);
  // Whether one of OUR sentences is in flight. `speechSynthesis.speaking` is not asked: a phone can leave the silent unlocking word «speaking» for good, and the reply would wait behind it forever.
  const playing = useRef(false);
  const listener = useRef(null);
  // Which run of sentences an utterance's callbacks belong to (see above).
  const gen = useRef(0);
  // This instance as the page's voice sees it. `silence` is filled in below,
  // once the functions it calls exist; the object itself never changes.
  const me = useRef(null);
  if (!me.current) me.current = { silence: () => {}, speaking: () => playing.current || queue.current.length > 0 };

  const stopListening = useCallback(() => {
    const entry = listener.current;
    listener.current = null;
    entry?.abort();
  }, []);

  const stop = useCallback(() => {
    gen.current += 1;
    const mine = playing.current || voiceOwner() === me.current;
    queue.current = [];
    playing.current = false;
    stopListening();
    releaseVoice(me.current);
    // Only our own sentence is cut: another panel may be the one talking, and
    // a stop here (a tab changing, a panel closing) is not a stop there.
    if (mine && speechSupport()) window.speechSynthesis.cancel();
    if (alive.current) setSpeaking(false);
  }, [stopListening]);

  // Another `useSpeech` took the voice: drop everything without touching the
  // synthesiser, which the new owner cancels as it starts.
  me.current.silence = () => {
    gen.current += 1;
    queue.current = [];
    playing.current = false;
    stopListening();
    if (alive.current) setSpeaking(false);
  };

  const listenForStop = useCallback(() => {
    if (listener.current || !readVoiceListen() || !dictationSupport().ok) return;
    let entry = null;
    entry = mic.open({
      kind: 'command',
      watch: false,
      create: ({ gentle }) => {
        const rec = new Recognition();
        rec.lang = recognitionLang();
        rec.continuous = true;
        // Finals only: a half-heard fragment of the chat's own voice proves
        // nothing. On an iPhone the session is the one the dictation shares
        // (mic.js), so it is opened as the dictation needs it; only finals are read here all the same.
        rec.interimResults = gentle;
        return rec;
      },
      onResult: (event, { from }) => {
        if (listener.current !== entry) return;
        // `from`: a session taken over had heard other things before, which are not commands to this voice.
        for (let i = Math.max(event.resultIndex ?? 0, from); i < event.results.length; i++) {
          const r = event.results[i];
          if (!r.isFinal) continue;
          const heard = r[0]?.transcript;
          if (isStopCommand(heard)) { stop(); return; }
          if (detailCommand(heard)) { stop(); commandRef.current?.(String(heard).trim()); return; }
        }
      },
      // A recogniser ends by itself after a silence: while the chat is still
      // talking it is started again, otherwise «para» would work for a minute
      // only. Not after a real error, nor when a dictation took the microphone.
      onEnd: ({ by, error }) => {
        if (entry !== null && listener.current !== entry) return;
        listener.current = null;
        if (by === 'self' && (!error || error === 'no-speech') && (queue.current.length || playing.current)) listenForStop();
      },
    });
    if (!entry.ended) listener.current = entry;
  }, [stop]);

  const next = useCallback(() => {
    if (!speechSupport()) return;
    const item = queue.current.shift();
    if (item === undefined) {
      playing.current = false;
      stopListening();
      releaseVoice(me.current);
      if (alive.current) setSpeaking(false);
      return;
    }
    playing.current = true;
    const mine = gen.current;
    const current = () => mine === gen.current;
    const utterance = new window.SpeechSynthesisUtterance(item.text);
    const voice = pickVoice(window.speechSynthesis.getVoices(), readVoiceName(), item.lang);
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; } else if (item.lang) utterance.lang = BCP47[item.lang] ?? item.lang;
    utterance.rate = readVoiceRate();
    // The command microphone opens once the voice is actually sounding, never
    // before: a phone that opens a microphone first switches its audio to the
    // call route and the reply is never heard. It is a no-op while it listens.
    utterance.onstart = () => { sounded = true; if (current()) listenForStop(); };
    utterance.onend = () => { if (current()) next(); };
    utterance.onerror = () => {
      if (!current()) return;
      if (queue.current.length) next();
      else { playing.current = false; releaseVoice(me.current); if (alive.current) setSpeaking(false); }
    };
    window.speechSynthesis.speak(utterance);
  }, [stopListening, listenForStop]);

  const speak = useCallback((blocks, { fallbackLang = null, unasked = false } = {}) => {
    if (!speechSupport()) return;
    // The voice and the microphone never share the audio. What speaks by
    // itself (a reply that arrives, a question that opens) says nothing while
    // someone dictates, anywhere on the page; what a tap asked for cuts the
    // dictation first.
    if (unasked && mic.dictating()) return;
    // A summary the detection cannot place is read in the browser's language,
    // unless the caller names another: the Browser QA and Demo panels name the
    // board's, since their short labels are the board's words.
    const parts = toUtterances(blocks, fallbackLang ?? recognitionLang().slice(0, 2).toLowerCase());
    if (!parts.length) return;
    if (!unasked) mic.cutDictation();
    // Ours from now on: whoever else was talking stops, queue and all.
    claimVoice(me.current);
    const idle = !playing.current;
    queue.current.push(...parts);
    setSpeaking(true);
    if (idle) {
      // Whatever the browser still holds is not ours (the unlocking word): clear it so this sentence is the next to be said.
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) window.speechSynthesis.cancel();
      next();
    }
  }, [next]);

  // A change of preferences (the listening switch, the voice) applies to what is said from now on.
  useEffect(() => onVoicePrefsChange(() => { if (!readVoiceListen()) stopListening(); }), [stopListening]);

  useEffect(() => {
    alive.current = true;
    // Only our own sentence is cut: the synthesiser is the page's, and another
    // voice (the chat's, under a dialog that closes) may be speaking.
    return () => {
      alive.current = false;
      gen.current += 1;
      queue.current = [];
      stopListening();
      releaseVoice(me.current);
      if (playing.current && speechSupport()) window.speechSynthesis.cancel();
      playing.current = false;
    };
  }, [stopListening]);

  return { speaking, speak, stop };
}
