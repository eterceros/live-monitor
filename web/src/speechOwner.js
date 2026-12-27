/**
 * Who holds the page's one voice. The synthesiser is the page's, not a
 * component's: the chat, a question dialog and the Browser QA and Demo panels
 * each have their own `useSpeech`, and two of them talking over each other —
 * or the old one carrying on with its queue once the new one is done — is a
 * bug. So whoever starts speaking claims the voice here, and the one that had
 * it is silenced first: its queue emptied, its pending callbacks disowned.
 *
 * Pure (no React): `useSpeech.js` uses it, and the tests run it as it is.
 *
 * An owner is `{ silence(), speaking() }`: `silence` drops its queue without
 * cancelling the synthesiser (the new owner does that as it starts), and
 * `speaking` says whether it still has something in flight.
 */
let owner = null;
// When a voice was last heard on the page (it finished, or was silenced).
let lastVoiceAt = 0;

/** `me` starts speaking: the previous owner, if another, is silenced first. */
export function claimVoice(me) {
  const previous = owner;
  owner = me;
  if (previous && previous !== me) {
    try { previous.silence(); } catch { /* an owner that is gone has nothing to silence */ }
  }
}

/** `me` is done (its queue ran out, it was stopped, it unmounted). */
export function releaseVoice(me) {
  if (owner !== me) return;
  owner = null;
  lastVoiceAt = Date.now();
}

/**
 * The microphone is about to open because someone tapped it: every voice on
 * the page stops first, whoever owns it, and so does anything the synthesiser
 * still holds that is nobody's (the silent word of `primeSpeech`, which a
 * phone can leave «speaking» for good). A recogniser started while the
 * synthesiser holds the audio hears the voice, or on a phone nothing at all.
 * Says whether there was something to silence.
 */
export function hushVoices(synth = globalThis.speechSynthesis) {
  const previous = owner;
  owner = null;
  let was = false;
  if (previous) {
    try { was = Boolean(previous.speaking?.()); previous.silence(); } catch { /* an owner that is gone has nothing to silence */ }
  }
  try {
    if (synth && (synth.speaking || synth.pending)) { was = true; synth.cancel(); }
  } catch { /* a browser that refuses */ }
  if (was) lastVoiceAt = Date.now();
  return was;
}

/** How long the page has been silent, in ms (Infinity: nothing was ever said). */
export const voiceQuietFor = () => (lastVoiceAt ? Date.now() - lastVoiceAt : Infinity);

/** The current owner, or null. */
export const voiceOwner = () => owner;

/** Whether anything on the page is being read aloud right now. */
export const someoneSpeaking = () => Boolean(owner && owner.speaking?.());
