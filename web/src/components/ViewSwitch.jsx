import React, { useState } from 'react';
import { read, write } from '../storage.js';
import { useStrings } from '../i18n/useStrings.js';

/** Shared by the replies window and the point-by-point one: one choice for both. */
export const VIEW_KEY = 'hfsmon-review-view';

/** `['one' | 'all', set]`, remembered in this browser. */
export function useViewMode() {
  const [mode, setMode] = useState(() => (read(VIEW_KEY, 'one') === 'all' ? 'all' : 'one'));
  return [mode, (next) => { setMode(next); write(VIEW_KEY, next); }];
}

export default function ViewSwitch({ mode, onChange }) {
  const t = useStrings().dialogs.replies;
  return (
    <div className="view-switch" role="group" aria-label={t.view}>
      {['one', 'all'].map((m) => (
        <button type="button" key={m} className={`btn btn-sm ${mode === m ? 'is-on' : ''}`} aria-pressed={mode === m}
          onClick={() => onChange(m)}>{m === 'one' ? t.oneByOne : t.all}</button>
      ))}
    </div>
  );
}
