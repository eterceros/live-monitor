import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Markdown from './Markdown.jsx';
import MicButton from './MicButton.jsx';
import { useDictation, dictationSupport, useStopDictationOnEscape, typingKey } from '../useDictation.js';
import { useAutoGrow } from '../useAutoGrow.js';
import { useAttachments } from '../useAttachments.js';
import { VoiceReplayContext } from '../voiceReplay.js';
import Icon from './Icon.jsx';
import PublishConfirm from './PublishConfirm.jsx';
import { isPublishQuestion } from '../publishQuestion.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';

/** The label the model marks as its pick, in either language. */
const RECOMMENDED = /\s*\((recommended|recomendad[oa])\)\s*$/i;
const isRecommended = (label) => RECOMMENDED.test(label);
const bareLabel = (label) => label.replace(RECOMMENDED, '').trim();
const OTHER = '__other__';

/**
 * The gate's «publish this canvas?» question gets its own risk dialog; every
 * other question gets the choice dialog. Two components so the hooks of the
 * choice dialog never run conditionally.
 */
export default function QuestionDialog(props) {
  if (isPublishQuestion(props.questions)) return <PublishConfirm {...props} />;
  return <ChoiceDialog {...props} />;
}

/**
 * Questions with options, as the Claude Code extension shows them: one tab
 * per question, cards for the options with the recommended one first, a
 * free-text «Otro», Anterior/Siguiente and Enviar once every question has an
 * answer. `source` says who asks — Claude, or the board when a plan task
 * ran out of retries. `onSkip` hands the decision back to Claude.
 */
/** The ids this dialog reads under, so the chat's own replays never show «stop» here. */
const SPOKEN = 'question-dialog:';

/**
 * One «listen» button: reads `text` through the chat's voice (VoiceReplayContext)
 * and turns into «stop» while it is the one being read. Outside a provider, or
 * in a browser with no synthesiser, it is not drawn.
 */
function ListenButton({ voice, id, text, label, className = '', onStart = null }) {
  const t = useStrings();
  if (!voice?.supported) return null;
  const on = voice.speaking && voice.replayId === id;
  const name = on ? t.chat.question.listenStop : label;
  return (
    <button type="button" className={`btn btn-icon btn-sm q-listen${on ? ' is-on' : ''} ${className}`.trim()}
      aria-pressed={on} aria-label={name} title={name}
      onClick={(e) => { e.stopPropagation(); if (on) voice.stop(); else { onStart?.(); voice.replay(id, [text]); } }}>
      <Icon name={on ? 'stop' : 'play'} />
    </button>
  );
}

/** What is read for an option: its label without the «(Recomendado)» mark, then its description. */
const optionSpeech = (o, recommended) => [bareLabel(o.label) + (isRecommended(o.label) ? ` (${recommended})` : ''), o.description].filter(Boolean).join('. ');

function ChoiceDialog({
  questions, source = 'claude', who = '', preview = null, onSubmit, onSkip = null, onDismiss = null, submitting = false,
  attachOwner = null, autoRead = false,
}) {
  const t = useStrings();
  const voice = useContext(VoiceReplayContext);
  // Files go with the answer to Claude only: the board's own questions decide, they read nothing.
  const canAttach = Boolean(attachOwner) && source !== 'board';
  const [attachError, setAttachError] = useState(null);
  const attachments = useAttachments({ onProblem: setAttachError });
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef(null);
  const [tab, setTab] = useState(0);
  const [draft, setDraft] = useState(() => Object.fromEntries(questions.map((q) => [q.question, { picked: [], other: '', useOther: false }])));
  const [hover, setHover] = useState(null);

  const q = questions[tab];
  const options = useMemo(() => {
    const yes = q.options.filter((o) => isRecommended(o.label));
    const no = q.options.filter((o) => !isRecommended(o.label));
    return [...yes, ...no];
  }, [q]);
  const d = draft[q.question];

  const answerOf = (question) => {
    const x = draft[question.question];
    const picks = [...x.picked];
    if (x.useOther && x.other.trim()) picks.push(x.other.trim());
    if (question.multiSelect) return picks.length ? picks : null;
    return picks[0] ?? null;
  };
  const answered = (question) => answerOf(question) !== null;
  const allAnswered = questions.every(answered);

  // The option cards are not buttons, so their words can be selected and copied: a click that ends a drag over text picks nothing.
  const hasSelection = () => (window.getSelection?.()?.toString() ?? '') !== '';
  const pick = (label) => setDraft((prev) => {
    const cur = prev[q.question];
    if (label === OTHER) return { ...prev, [q.question]: { ...cur, useOther: !cur.useOther, picked: q.multiSelect ? cur.picked : [] } };
    if (q.multiSelect) {
      const picked = cur.picked.includes(label) ? cur.picked.filter((l) => l !== label) : [...cur.picked, label];
      return { ...prev, [q.question]: { ...cur, picked } };
    }
    return { ...prev, [q.question]: { ...cur, picked: [label], useOther: false } };
  });
  const setOther = (text) => setDraft((prev) => ({ ...prev, [q.question]: { ...prev[q.question], other: text, useOther: true } }));

  const dictation = useDictation({ onText: setOther });
  const micSupport = dictationSupport();
  const otherRef = useAutoGrow({ value: d.other });
  // Dictating, the first Escape stops the microphone and keeps the draft; the
  // second one closes the dialog.
  useStopDictationOnEscape(dictation);
  // `setOther` closes over the question this render is showing: a dictation
  // that outlived the tab — or the «Otro» box being put away — would write
  // its words into the previous question's answer.
  useEffect(() => { dictation.abort(); }, [tab]);
  useEffect(() => { if (!d.useOther) dictation.abort(); }, [d.useOther]);

  // Ctrl+V anywhere in the dialog attaches what the clipboard holds, as the
  // chat's box does. Text pasted into «Otro» stays text. A paste some field
  // already took (`defaultPrevented`) is not taken twice.
  const pasteRef = useRef(null);
  pasteRef.current = canAttach ? attachments.onPaste : null;
  useEffect(() => {
    const onPaste = (e) => { if (!e.defaultPrevented) pasteRef.current?.(e); };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, []);

  // `autoRead` (the owner speaks, and the question just arrived): the question
  // is said as the dialog opens, after whatever is being said. A question that
  // is gone is not read on; only the voice stops, the hands-free loop goes on.
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const v = voiceRef.current;
    if (autoRead && v?.supported) v.announce?.(`${SPOKEN}q0`, [questions[0].question]);
    return () => {
      alive.current = false;
      const now = voiceRef.current;
      if (now?.speaking && String(now.replayId ?? '').startsWith(SPOKEN)) now.quiet?.();
    };
  }, []);

  const submit = async () => {
    if (!allAnswered || submitting || uploading) return;
    // Sent: the microphone is done (its next result would write into the answer).
    dictation.abort();
    const answers = Object.fromEntries(questions.map((question) => [question.question, answerOf(question)]));
    if (!attachments.files.length) { onSubmit(answers); return; }
    setUploading(true);
    setAttachError(null);
    try {
      const uploaded = await attachments.upload(attachOwner);
      // Closed while the files went up: closing is not answering.
      if (alive.current) onSubmit(answers, uploaded);
    } catch (e) {
      if (alive.current) setAttachError(fill(t.chat.panel.attachFailed, { error: e.message }));
    } finally {
      if (alive.current) setUploading(false);
    }
  };
  const busy = submitting || uploading;

  const focused = hover ? options.find((o) => o.label === hover) : (options.find((o) => d.picked.includes(o.label)) ?? options[0]);
  const showPreview = options.some((o) => o.preview) || preview;
  const last = tab === questions.length - 1;
  const title = [source === 'board' ? t.chat.asker.board : t.chat.asker.claude, who].filter(Boolean).join(' · ');

  return (
    <Dialog title={title} icon="help-circle" onDismiss={onDismiss} wide className="qdialog" passive
      footer={(
        <>
          {onSkip && source !== 'board' && (
            <button className="btn btn-ghost btn-md" onClick={() => { dictation.abort(); onSkip(); }} disabled={busy} title={t.chat.question.skipTitle}>{t.chat.question.skip}</button>
          )}
          {canAttach && (
            <>
              <button type="button" className="btn btn-icon btn-md q-attach" disabled={busy}
                title={t.chat.question.attach} aria-label={t.chat.question.attach}
                onClick={() => fileInput.current?.click()}><Icon name="paperclip" /></button>
              <input ref={fileInput} type="file" multiple hidden data-testid="q-file-input"
                onChange={(e) => { attachments.addFiles([...e.target.files]); e.target.value = ''; }} />
            </>
          )}
          <span className="modal-spacer" />
          {questions.length > 1 && <button className="btn btn-ghost btn-md" onClick={() => setTab((t) => Math.max(0, t - 1))} disabled={tab === 0}>{t.chat.question.previous}</button>}
          {!last && <button className="btn btn-primary btn-md" data-primary onClick={() => setTab((t) => t + 1)} disabled={!answered(q)}>{t.chat.question.next} <Icon name="chevron-right" /></button>}
          {last && <button className="btn btn-primary btn-md" data-primary onClick={submit} disabled={!allAnswered || busy}>{busy ? t.chat.question.submitting : t.chat.question.submit}</button>}
        </>
      )}>
      {questions.length > 1 && (
        <div className="q-tabs" role="tablist">
          {questions.map((question, i) => (
            <button key={question.question} role="tab" aria-selected={i === tab}
              className={`q-tab ${i === tab ? 'is-active' : ''} ${answered(question) ? 'is-answered' : ''}`}
              onClick={() => setTab(i)}>
              <span className="q-dot" aria-hidden="true" />{question.header}
            </button>
          ))}
          <span className="q-count">{fill(t.chat.question.count, { n: tab + 1, total: questions.length })}</span>
        </div>
      )}

      <div className="q-question-row">
        <p className="q-question">{q.question}</p>
        <ListenButton voice={voice} id={`${SPOKEN}q${tab}`} text={q.question} label={t.chat.question.listenQuestion} onStart={dictation.abort} />
      </div>
      {q.multiSelect && <p className="q-hint">{t.chat.question.multiHint}</p>}

      <div className={`q-body ${showPreview ? 'with-preview' : ''}`}
        onDragOver={(e) => { if (canAttach) e.preventDefault(); }}
        onDrop={(e) => { if (!canAttach) return; e.preventDefault(); e.stopPropagation(); if (e.dataTransfer.files.length) attachments.addFiles([...e.dataTransfer.files]); }}>
        <div className="q-options" role={q.multiSelect ? 'group' : 'radiogroup'}>
          {options.map((o) => {
            const on = d.picked.includes(o.label);
            return (
              <div className="option-wrap" key={o.label}>
                <div tabIndex={0}
                  className={`option-card ${on ? 'is-on' : ''} ${isRecommended(o.label) ? 'is-recommended' : ''}`}
                  role={q.multiSelect ? 'checkbox' : 'radio'} aria-checked={on}
                  onClick={() => { if (!hasSelection()) pick(o.label); }}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(o.label); } }} /* i18n-ok: key names, not text for a person */
                  onMouseEnter={() => setHover(o.label)} onMouseLeave={() => setHover(null)}>
                  <span className={`option-mark ${q.multiSelect ? 'is-box' : ''}`} aria-hidden="true">{on ? (q.multiSelect ? <Icon name="check" /> : <Icon name="dot" />) : ''}</span>
                  <span className="option-text">
                    <span className="option-label">{bareLabel(o.label)}{isRecommended(o.label) && <span className="option-reco">{t.chat.question.recommended}</span>}</span>
                    {o.description && <span className="option-desc">{o.description}</span>}
                  </span>
                </div>
                <ListenButton voice={voice} id={`${SPOKEN}${tab}:${o.label}`} text={optionSpeech(o, t.chat.question.recommended)}
                  label={fill(t.chat.question.listenOption, { label: bareLabel(o.label) })} className="option-listen" onStart={dictation.abort} />
              </div>
            );
          })}
          <div className={`option-card option-other ${d.useOther ? 'is-on' : ''}`} onClick={() => { if (!d.useOther) pick(OTHER); }}>
            <span className={`option-mark ${q.multiSelect ? 'is-box' : ''}`} aria-hidden="true">{d.useOther ? (q.multiSelect ? <Icon name="check" /> : <Icon name="dot" />) : ''}</span>
            <span className="option-text">
              <span className="option-label">{t.chat.question.otherLabel}</span>
              {/* The mic goes outside `.option-label`, which is bold. */}
              {d.useOther ? (
                <span className="option-other-row">
                  <textarea
                    className="option-input" ref={otherRef} autoFocus rows={2}
                    placeholder={dictation.listening ? t.chat.listening : t.chat.question.otherPlaceholder}
                    value={d.other} onChange={(e) => setOther(e.target.value)} onClick={(e) => e.stopPropagation()}
                    // Typing over a dictation stops the microphone, as in the chat.
                    onKeyDown={(e) => { if (dictation.listening && typingKey(e)) dictation.abort(); }}
                  />
                  <MicButton
                    className="mic-inline" listening={dictation.listening} support={micSupport}
                    stopPropagation onToggle={() => dictation.toggle(d.other)}
                  />
                </span>
              ) : <span className="option-desc">{t.chat.question.otherHint}</span>}
              {/* A phone has no tooltips, so an unusable mic has to say why on screen. */}
              {d.useOther && !micSupport.ok && <span className="dictation-error"><Icon name="mic" /> {micSupport.reason}</span>}
              {d.useOther && dictation.error && <span className="dictation-error">{dictation.error}</span>}
            </span>
          </div>
        </div>
        {showPreview && (
          <div className="preview-box">
            {focused?.preview ? <Markdown text={focused.preview} /> : preview ? <Markdown text={preview} /> : <span className="muted">{t.chat.question.previewHint}</span>}
          </div>
        )}
      </div>
      {canAttach && (attachments.files.length > 0 || attachError) && (
        <div className="q-files cp-files">
          {attachments.files.map((f, i) => (
            <span className="cp-file" key={i}>
              <Icon name="paperclip" /> <span className="cp-file-name">{f.name}</span> <em>{Math.round(f.size / 1024)} KB</em>
              <button type="button" className="btn btn-close btn-xs" aria-label={t.chat.panel.removeFile} title={t.chat.panel.removeFile}
                disabled={busy} onClick={() => attachments.remove(i)}><Icon name="x" /></button>
            </span>
          ))}
          {attachError && <span className="dictation-error" role="alert">{attachError}</span>}
        </div>
      )}
    </Dialog>
  );
}
