import React from 'react';
import Icon from './Icon.jsx';
import { useStrings } from '../i18n/useStrings.js';

/**
 * One «listen» button: reads through the voice of the nearest
 * `VoiceReplayContext` (the chat panel's, or `DialogVoice`'s) and turns into
 * «stop» while it is the one being read. Outside a provider, or in a browser
 * with no synthesiser, it is not drawn.
 *
 * `text` is one block; `blocks` is several, each read with the language it is
 * written in (a step in English under Spanish labels gets an English voice).
 * Empty blocks are dropped, and with nothing left to read there is no button.
 */
export default function ListenButton({ voice, id, text = null, blocks = null, label, className = '', onStart = null }) {
  const t = useStrings();
  const said = (blocks ?? [text]).filter((b) => typeof b === 'string' && b.trim() !== '');
  if (!voice?.supported || !said.length) return null;
  const on = voice.speaking && voice.replayId === id;
  const name = on ? t.chat.question.listenStop : label;
  return (
    <button type="button" className={`btn btn-icon btn-sm q-listen${on ? ' is-on' : ''} ${className}`.trim()}
      aria-pressed={on} aria-label={name} title={name}
      onClick={(e) => { e.stopPropagation(); if (on) voice.stop(); else { onStart?.(); voice.replay(id, said); } }}>
      <Icon name={on ? 'stop' : 'play'} />
    </button>
  );
}
