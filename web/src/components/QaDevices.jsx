import React, { useState } from 'react';
import Icon from './Icon.jsx';
import SegmentedControl from './ui/SegmentedControl.jsx';
import { replayRows, variantsOf } from './qaReplay.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';

/** «Phone · Light», and with a side «Phone · Light · Before». */
export const placeLabel = (t, e, side = e.side) => [
  t.card.qa.devices.names[e.device], t.card.qa.devices.themes[e.theme], side && t.card.qa.devices[side],
].filter(Boolean).join(' · ');

/**
 * Browser QA on the devices the project chose: one device and appearance at a
 * time, its captures step by step, and next to each one the same screen on the
 * base when the project asked for before/after.
 */
export default function QaDevices({ evidence, replay, steps, url, onOpen, player }) {
  const t = useStrings();
  const w = t.card.qa.devices;
  const variants = variantsOf(evidence, replay);
  const [chosen, setChosen] = useState(null);
  if (!variants.length && !replay?.problem) return null;
  const variant = variants.find((v) => v.id === chosen) ?? variants[0] ?? null;
  // Files carried from an earlier pass may have a «before» of their own.
  const compare = Boolean(replay?.compare) || evidence.some((e) => e.side === 'before');
  const { rows, videos } = variant ? replayRows(evidence, variant.id, steps, { compare }) : { rows: [], videos: [] };
  const base = replay?.base;

  const why = (code, detail) => `${w.problems[code] ?? w.problems.replay_failed}${detail ? ` (${detail})` : ''}`;
  const notes = [
    replay?.problem && why(replay.problem.code, replay.problem.detail),
    variant?.after?.status === 'partial' && fill(w.partial, { detail: variant.after.detail || '—' }),
    variant?.after?.status === 'error' && why(variant.after.code, variant.after.detail),
    variant?.before?.status === 'partial' && fill(w.partialBefore, { detail: variant.before.detail }),
    variant?.before?.status === 'error' && `${w.before}: ${why(variant.before.code, variant.before.detail)}`,
  ].filter(Boolean);
  // The whole «before» side is missing for a reason said above, or just this screen.
  const missingText = (side) => (side === 'after' ? w.noAfter : ['ok', 'partial'].includes(variant.before?.status) ? w.noBefore : w.noBeforeRun);

  const cell = (shot, side, content) => (
    <figure key={side} className="qa-pair-cell">
      {compare && <figcaption>{w[side]}</figcaption>}
      {shot ? content(shot) : <p className="qa-pair-none"><Icon name="image" /> {missingText(side)}</p>}
    </figure>
  );
  const pair = (p, content) => {
    const sides = ['before', 'after'].filter((side) => p[side] || p.missing === side);
    return (
      <div key={(p.after ?? p.before).path} className={`qa-pair${sides.length === 2 ? ' is-two' : ''}`}>
        {sides.map((side) => cell(p[side], side, content))}
      </div>
    );
  };
  const image = (e) => {
    const label = `${e.name} · ${placeLabel(t, e)}`;
    return (
      <button type="button" className="qa-shot" data-ev={e.path} title={label}
        aria-label={fill(t.card.qa.viewer.open, { name: label })} onClick={() => onOpen(e.path)}>
        <img src={url(e.path)} alt={label} loading="lazy" />
      </button>
    );
  };

  return (
    <section className="qa-devices" aria-labelledby="qa-devices-h">
      <h4 id="qa-devices-h">{compare ? w.titleCompare : w.title}</h4>
      <p className="muted">
        {compare && base ? fill(w.compareHint, { branch: base.branch, sha: base.sha.slice(0, 7) }) : w.hint}
      </p>
      {variants.length > 0 && (
        <SegmentedControl label={w.choose} value={variant.id} onChange={setChosen} className="qa-devices-pick"
          options={variants.map((v) => ({ value: v.id, label: placeLabel(t, v, null) }))} />
      )}
      {notes.map((n) => <p key={n} className="sp-note"><Icon name="alert-triangle" /> <span>{n}</span></p>)}
      {rows.length > 0 && (
        <ul className="qa-devices-steps">
          {rows.map(({ step, shots }) => (
            <li key={step?.id ?? 'loose'}>
              <div className="qa-step-head">
                {step ? <><code>{step.id}</code><span className="qa-what">{step.what}</span></> : <span className="qa-what">{w.otherShots}</span>}
              </div>
              {shots.map((p) => pair(p, image))}
            </li>
          ))}
        </ul>
      )}
      {videos.length > 0 && (
        <>
          <h5>{w.videos}</h5>
          {videos.map((p) => pair(p, (e) => player(e, (
            <span className="muted">{(e.steps ?? []).join(', ')}</span>
          ), `replay-${e.side}`)))}
        </>
      )}
    </section>
  );
}
