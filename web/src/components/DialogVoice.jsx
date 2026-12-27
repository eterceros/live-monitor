import React, { useEffect, useRef, useState } from 'react';
import { useSpeech, speechSupport } from '../useSpeech.js';
import { VoiceReplayContext } from '../voiceReplay.js';
import { locale } from '../i18n/index.js';
import { mic } from '../mic.js';

/**
 * A voice for a dialog that opens outside any chat (a task's own question, in
 * App): the same `VoiceReplayContext` the chat panel provides, so the dialog's
 * «listen» buttons work there too. Whether it reads on opening is the dialog's
 * `autoRead`, which App takes from the browser's default speaker setting.
 *
 * The Browser QA and Demo panels use it too, for their own «listen» buttons,
 * with `stopOnEscape`: there is no dialog around them to take the key, so
 * Escape silences the voice while it speaks, as it does in the chat.
 */
export default function DialogVoice({ children, stopOnEscape = false, boardLang = false }) {
  const speech = useSpeech();
  const [replayId, setReplayId] = useState(null);
  useEffect(() => { if (!speech.speaking) setReplayId(null); }, [speech.speaking]);
  const stopRef = useRef(speech.stop);
  stopRef.current = speech.stop;
  useEffect(() => {
    if (!stopOnEscape || !speech.speaking) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') stopRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stopOnEscape, speech.speaking]);
  const supported = speechSupport();
  // `boardLang`: what the detection cannot place (a short label: «Should
  // show», a verdict) is read in the board's language, not the browser's.
  // Without it — the question dialogs — the chat's rule stands.
  const say = (blocks, unasked = false) => speech.speak(blocks, { fallbackLang: boardLang ? locale() : null, unasked });
  const value = {
    supported,
    speaking: speech.speaking,
    replayId,
    replay: (id, blocks) => {
      speech.stop();
      setReplayId(id);
      say(blocks);
    },
    stop: speech.stop,
    // Said by itself as a dialog opens: not over a dictation (see useSpeech).
    announce: (id, blocks) => { if (mic.dictating()) return; setReplayId(id); say(blocks, true); },
    quiet: speech.stop,
  };
  return <VoiceReplayContext.Provider value={value}>{children}</VoiceReplayContext.Provider>;
}
