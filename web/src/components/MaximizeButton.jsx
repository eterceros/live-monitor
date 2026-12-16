import React from 'react';
import Icon from './Icon.jsx';
import { useStrings } from '../i18n/useStrings.js';

/**
 * Maximize / restore for a panel of the side column (the chat, Browser QA,
 * Demo). App holds which one is maximized; this only says it and asks. With
 * no `onToggle` (a panel drawn outside the column) it is not drawn.
 */
export default function MaximizeButton({ maximized = false, onToggle = null, className = '' }) {
  const t = useStrings();
  if (!onToggle) return null;
  const label = maximized ? t.app.side.restore : t.app.side.maximize;
  return (
    <button type="button" className={`btn btn-ghost btn-icon btn-sm sp-max${maximized ? ' is-on' : ''} ${className}`.trim()}
      aria-pressed={maximized} aria-label={label} title={label}
      onClick={(e) => { e.stopPropagation(); onToggle(); }}>
      <Icon name={maximized ? 'minimize' : 'maximize'} />
    </button>
  );
}
