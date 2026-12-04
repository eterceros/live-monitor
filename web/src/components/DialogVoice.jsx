import React, { useEffect, useState } from 'react';
import { useSpeech, speechSupport, primeSpeech } from '../useSpeech.js';
import { VoiceReplayContext } from '../voiceReplay.js';
import { readVoiceDefault } from '../voicePrefs.js';

/**
 * A voice for a dialog that opens outside any chat (a task's own question, in
 * App): the same `VoiceReplayContext` the chat panel provides, so the dialog's
 * «listen» buttons work there too. With no chat to ask, «reads aloud on
 * opening» follows the browser's default speaker setting.
 */
export default function DialogVoice({ children }) {
  const speech = useSpeech();
  const [replayId, setReplayId] = useState(null);
  useEffect(() => { if (!speech.speaking) setReplayId(null); }, [speech.speaking]);
  const supported = speechSupport();
  const value = {
    supported,
    speaking: speech.speaking,
    replayId,
    replay: (id, blocks) => {
      primeSpeech();
      speech.stop();
      setReplayId(id);
      speech.speak(blocks);
    },
    stop: speech.stop,
    voiceOn: supported && readVoiceDefault(),
  };
  return <VoiceReplayContext.Provider value={value}>{children}</VoiceReplayContext.Provider>;
}
