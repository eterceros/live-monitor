import React, { useCallback, useEffect, useRef, useState } from 'react';
import SegmentedControl from './ui/SegmentedControl.jsx';
import { read, write } from '../storage.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import { formatNumber } from '../i18n/format.js';

/** The Browser QA video player and its speed switch, shared by the panel and the viewer. */

/** The video speeds, and the one a condensed QA video needs to be watchable. */
export const SPEEDS = [0.25, 0.5, 1, 2];
export const DEFAULT_SPEED = 0.25;
const SPEED_KEY = 'hfsmon-qa-speed';
// «0,25×» or «0.25×» as the language writes it.
const speedLabel = (value) => `${formatNumber(value)}×`;

/**
 * The chosen speed, for the whole board: it is furniture, like the panel's
 * width. Validated against the list on the way in — a corrupt or negative
 * value makes `playbackRate` throw, and that would blank the panel.
 */
export function useQaSpeed() {
  const [rate, setRate] = useState(() => {
    const saved = read(SPEED_KEY, DEFAULT_SPEED);
    return SPEEDS.includes(saved) ? saved : DEFAULT_SPEED;
  });
  const choose = useCallback((value) => {
    if (!SPEEDS.includes(value)) return;
    setRate(value);
    write(SPEED_KEY, value);
  }, []);
  return [rate, choose];
}

/**
 * Both properties, always. The media load algorithm resets `playbackRate` from
 * `defaultPlaybackRate`, so setting only the first is lost on any reload of
 * the element — the video would silently go back to 1×.
 */
export function applyRate(el, rate) {
  if (!el) return;
  try {
    el.defaultPlaybackRate = rate;
    el.playbackRate = rate;
  } catch { /* a rate outside what this browser plays */ }
}

/** The segmented speed switch (the shared primitive, so it reads like the card's). */
export function SpeedBar({ rate, onRate, className = '' }) {
  const t = useStrings();
  return (
    <SegmentedControl
      label={t.card.speed.label}
      value={rate}
      onChange={onRate}
      options={SPEEDS.map((value) => ({ value, label: speedLabel(value), title: fill(t.card.speed.play, { speed: speedLabel(value) }) }))}
      context="menu"
      className={`sp-speed ${className}`.trim()}
    />
  );
}

/**
 * A `<video>` that always plays at the chosen speed: on the callback ref (so a
 * reload already starts slow, before anything is clicked), on every change of
 * speed or source, and again once the browser has the metadata.
 *
 * Never `load()`: that resets the position to zero, and the panel re-renders
 * every four seconds with what the poll brings. Setting the two rate
 * properties is all this does to the element.
 */
export function QaVideo({ src, rate, onEl = null, onLoadedMetadata = null, onEnded = null, ...rest }) {
  const el = useRef(null);
  // The mirror the callback ref and the handlers read. Written in the effect,
  // never during the render, which StrictMode runs twice.
  const rateRef = useRef(rate);

  const setEl = useCallback((node) => {
    el.current = node;
    applyRate(node, rateRef.current);
    onEl?.(node);
  }, [onEl]);

  useEffect(() => {
    rateRef.current = rate;
    applyRate(el.current, rate);
  }, [rate, src]);

  return (
    <video
      ref={setEl}
      src={src}
      onLoadedMetadata={(e) => { applyRate(e.currentTarget, rateRef.current); onLoadedMetadata?.(e); }}
      onEnded={(e) => {
        // It stays on the last frame instead of snapping back to the start:
        // what you were looking at when the run finished is usually the whole
        // point. No `loop`; pressing play again starting from the top is the
        // browser's own behaviour and stays that way.
        const node = e.currentTarget;
        if (Number.isFinite(node.duration) && node.duration > 0) {
          node.currentTime = Math.max(0, node.duration - 0.05);
        }
        onEnded?.(e);
      }}
      {...rest}
    />
  );
}
