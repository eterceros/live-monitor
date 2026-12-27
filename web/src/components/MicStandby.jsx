import React from 'react';
import Icon from './Icon.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { useMicOpen } from '../useDictation.js';
import { mic } from '../mic.js';

/**
 * Says that the device's microphone is still on although nobody is dictating.
 * Only an iPhone or iPad ever shows it: there the recogniser is kept open
 * between dictations (ending it leaves the next ones deaf; see mic.js), and a
 * microphone that is on must not look off. What it hears meanwhile is thrown
 * away, it closes by itself, and the button closes it now.
 */
export default function MicStandby({ listening, as: Tag = 'p' }) {
  const t = useStrings();
  const open = useMicOpen();
  if (!open || listening) return null;
  return (
    <Tag className="dictation-error mic-standby" role="status">
      <Icon name="mic" /> {t.app.dictation.standby}{' '}
      <button type="button" className="btn btn-sm" onClick={() => mic.closeNow()}>{t.app.dictation.closeNow}</button>
    </Tag>
  );
}
