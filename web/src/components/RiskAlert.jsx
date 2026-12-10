// A request the screen did not call safe: what raised it, and, for a harmful
// one, the two separate gestures it takes to have it done anyway.
import React, { useState } from 'react';
import Icon from './Icon.jsx';
import Dialog from './Dialog.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { fill, locale } from '../i18n/index.js';
import { typedWord } from '../riskWord.js';

export function DangerBadge() {
  const t = useStrings().card.risk;
  return <span className="risk-badge"><Icon name="octagon-alert" /> {t.badge}</span>;
}

function Quote({ cr }) {
  if (!cr.risk.quote) return null;
  return (
    <blockquote className="risk-quote">
      «<mark>{cr.risk.quote}</mark>»
      <footer>@{cr.author}</footer>
    </blockquote>
  );
}

function Reasons({ cr }) {
  const t = useStrings().card.risk;
  return (
    <ul className="risk-why">
      {cr.risk.reasons.map((r) => <li key={r}><Icon name={cr.risk.level === 'harmful' ? 'octagon-alert' : 'alert-triangle'} /> {t.reason[r] ?? r}</li>)}
    </ul>
  );
}

// Enter never answers here: the red buttons take a click or Space.
const noEnter = (e) => { if (e.key === 'Enter' /* i18n-ok: a key name */) e.preventDefault(); };

function DangerDialog({ task, cr, onCancel, onAccept }) {
  const t = useStrings().card.risk;
  const [step, setStep] = useState(1);
  const [typed, setTyped] = useState('');
  const ready = typedWord(typed, t.word, locale());
  const safe = <button type="button" className="btn btn-primary btn-md" autoFocus onClick={onCancel}>{t.refuse}</button>;
  const header = (title, n) => (
    <>
      <Icon name="octagon-alert" size={30} />
      <h2 className="dlg-title"><small>{fill(t.step, { n })}</small>{title}</h2>
    </>
  );
  if (step === 1) {
    return (
      <Dialog key="one" className="risk-dlg" role="alertdialog" title={t.dialogTitle} header={header(t.dialogTitle, 1)}
        onDismiss={onCancel} hint={t.noEnterHint}
        footer={<><button type="button" className="btn btn-danger btn-md" onKeyDown={noEnter} onClick={() => setStep(2)}>{t.understand}</button>{safe}</>}>
        <p>{t.consequence}</p>
        <Quote cr={cr} />
        <Reasons cr={cr} />
      </Dialog>
    );
  }
  return (
    <Dialog key="two" className="risk-dlg" role="alertdialog" title={t.typeTitle} header={header(t.typeTitle, 2)}
      onDismiss={onCancel} hint={t.noEnterHint} footer={safe}>
      <p>{fill(t.about, { issue: task.issue, author: cr.author })}</p>
      <div className="risk-type">
        <label htmlFor="risk-word">{fill(t.typeLabel, { word: t.word })}</label>
        <div>
          <input id="risk-word" type="text" autoComplete="off" spellCheck="false" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <button type="button" className="btn btn-md risk-confirm" disabled={!ready} onKeyDown={noEnter} onClick={onAccept}>
            <Icon name="octagon-alert" /> {t.confirm}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** The alert at the top of the request, in the side panel. */
export default function RiskAlert({ task, cr, onIgnore, onClose, onAccept }) {
  const t = useStrings().card.risk;
  const [asking, setAsking] = useState(false);
  return (
    <div className="risk-block">
      <div className="risk-head">
        <Icon name="octagon-alert" size={22} />
        <div><strong>{t.title}</strong><span>{t.subtitle}</span></div>
      </div>
      <div className="risk-in">
        <Quote cr={cr} />
        <Reasons cr={cr} />
        <p className="muted">{t.canBeWrong}</p>
        <div className="risk-actions">
          <button type="button" className="btn btn-primary btn-md" onClick={() => onIgnore(cr.reviewId)}>{t.ignore}</button>
          <button type="button" className="btn btn-md" onClick={onClose}>{t.keep}</button>
          <button type="button" className="btn btn-danger btn-md risk-push" onClick={() => setAsking(true)}>
            <Icon name="octagon-alert" /> {t.anyway}
          </button>
        </div>
      </div>
      {asking && <DangerDialog task={task} cr={cr} onCancel={() => setAsking(false)} onAccept={() => { setAsking(false); onAccept(cr.reviewId); }} />}
    </div>
  );
}

/** The amber note of a doubtful one: why it waits. */
export function DoubtNote({ cr }) {
  const t = useStrings().card.risk;
  return (
    <div className="risk-doubt">
      <p><Icon name="alert-triangle" /> {t.doubtNote}</p>
      <Reasons cr={cr} />
      <Quote cr={cr} />
    </div>
  );
}
