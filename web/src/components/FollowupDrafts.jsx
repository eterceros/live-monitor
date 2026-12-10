import React, { useState } from 'react';
import Icon from './Icon.jsx';
import Markdown from './Markdown.jsx';
import { useStrings } from '../i18n/useStrings.js';

const OPEN = ['ready', 'sending'];

/**
 * The reply and the issue a decision left as drafts. The person reads them, may
 * edit them, and only their click sends them: what goes out is what is shown.
 */
export default function FollowupDrafts({ cr, onFollowup }) {
  const t = useStrings();
  const d = t.dialogs.decide.drafts;
  const [edits, setEdits] = useState({});
  const followups = Object.entries(cr.followups ?? {});
  if (!followups.length) return null;

  return (
    <div className="cr-drafts">
      {followups.map(([kind, f]) => {
        const value = (field) => edits[`${kind}.${field}`] ?? f[field] ?? '';
        const field = (name, rows, label) => (
          <>
            <label htmlFor={`fu-${kind}-${name}`}>{label}</label>
            <textarea id={`fu-${kind}-${name}`} className="fu-input" rows={rows} value={value(name)} disabled={f.status === 'sending'}
              onChange={(e) => setEdits((prev) => ({ ...prev, [`${kind}.${name}`]: e.target.value }))} />
          </>
        );
        const send = () => onFollowup(cr.reviewId, kind, 'send', kind === 'reply' ? { text: value('text') } : { title: value('title'), body: value('body') });
        const redraft = () => { setEdits({}); onFollowup(cr.reviewId, kind, 'redraft'); };
        return (
          <div className="cr-draft" key={kind}>
            <span className="cr-comment-where">{d[kind]}</span>
            {f.status === 'drafting' && <p className="muted"><span className="spinner" /> {d.drafting}</p>}
            {f.status === 'failed' && <p className="muted">{d.failed}</p>}
            {OPEN.includes(f.status) && (kind === 'reply'
              ? field('text', 6, d.bodyLabel)
              : <>{field('title', 1, d.titleLabel)}{field('body', 8, d.bodyLabel)}</>)}
            {f.status === 'discarded' && <p className="muted">{d.discarded}</p>}
            {f.status === 'done' && (
              <>
                <p className="muted">{f.url ? <a href={f.url} target="_blank" rel="noreferrer"><Icon name="external" /> {d.done}</a> : d.done}</p>
                <Markdown text={kind === 'reply' ? f.text : `**${f.title}**\n\n${f.body}`} />
              </>
            )}
            {(f.status === 'ready' || f.status === 'failed') && (
              <div className="cr-draft-actions">
                {f.status === 'ready' && (
                  <button type="button" className="btn btn-primary btn-md" onClick={send}>
                    <Icon name="check-circle" /> {kind === 'reply' ? d.sendReply : d.sendIssue}
                  </button>
                )}
                <button type="button" className="btn btn-md" onClick={redraft}><Icon name="refresh" /> {d.redraft}</button>
                <button type="button" className="btn btn-danger btn-sm" onClick={() => onFollowup(cr.reviewId, kind, 'discard')}>{d.discard}</button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
