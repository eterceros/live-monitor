import React from 'react';
import Icon from '../Icon.jsx';
import SettingRow from '../ui/SettingRow.jsx';
import { useStrings } from '../../i18n/useStrings.js';

const DEVICES = ['phone', 'tablet', 'desktop'];
const THEMES = ['light', 'dark'];

/** Toggles where any number can be on, unlike `SegmentedControl` (one of many). */
function Choices({ label, all, names, value, onChange }) {
  return (
    <div className="ui-seg ui-seg-sm ui-seg-menu" role="group" aria-label={label}>
      {all.map((key) => {
        const on = value.includes(key);
        return (
          <button key={key} type="button" className={`ui-seg-btn sm-choice${on ? ' is-active' : ''}`} aria-pressed={on}
            onClick={() => onChange(on ? value.filter((v) => v !== key) : all.filter((v) => v === key || value.includes(v)))}>
            {on && <Icon name="check" />}
            <span>{names[key]}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Where else Browser QA is captured: devices and appearances. Nothing chosen is the usual desktop capture. */
export default function QaCaptureRow({ eff, save, note, reset }) {
  const t = useStrings();
  const w = t.topbar.settings.qaCapture;
  const row = (key, all, names) => (
    <SettingRow layout="inline" icon={key === 'qaDevices' ? 'image' : 'moon'} title={w.title}
      name={<span className="sm-named"><span>{w[key]}</span><span className="sm-sub">{(eff(key) ?? []).length ? note(key) : w.none}</span></span>}>
      <span className="sm-inline">
        <Choices label={w[key]} all={all} names={names} value={eff(key) ?? []} onChange={(v) => save({ [key]: v })} />
        {reset(key)}
      </span>
    </SettingRow>
  );
  return <>{row('qaDevices', DEVICES, w.devices)}{row('qaThemes', THEMES, w.themes)}</>;
}
