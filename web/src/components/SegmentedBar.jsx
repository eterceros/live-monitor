import React from 'react';

/**
 * A bar with one segment per step: the ones before `current` done, `current`
 * running, the rest pending; `stateOf` says otherwise when the order is not
 * the whole story ('done', 'now' or nothing). Only the drawing (styles/card.css); what it says
 * to a screen reader is the caller's, through the other props.
 */
export default function SegmentedBar({ segments, current, stateOf = (_, i) => (i < current ? 'done' : i === current ? 'now' : null), ...rest }) {
  return (
    <span className="tc-prog-bar" {...rest}>
      {segments.map((s, i) => (
        <i key={s} className={stateOf(s, i) ? `is-${stateOf(s, i)}` : undefined} />
      ))}
    </span>
  );
}
