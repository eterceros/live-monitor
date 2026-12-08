import React, { useCallback, useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import { formatNumber } from '../i18n/format.js';
import { api } from '../api.js';

const GROUPS = ['finished', 'worktree', 'process', 'container', 'volume', 'image'];
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const SIZED = ['finished', 'worktree', 'volume'];

function bytes(n) {
  let i = 0;
  let v = n;
  while (v >= 1000 && i < UNITS.length - 1) { v /= 1000; i += 1; }
  return `${formatNumber(v, { maximumFractionDigits: v < 10 && i ? 1 : 0 })} ${UNITS[i]}`;
}

/**
 * What no live task owns. Nothing is selected and nothing is deleted in bulk:
 * each row asks on its own, and one that can lose data needs a tick first.
 */
export default function LeftoversDialog({ onClose }) {
  const t = useStrings();
  const l = t.dialogs.leftovers;
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [sizes, setSizes] = useState({});
  const [asking, setAsking] = useState(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = useRef(0);

  const load = useCallback(async () => {
    const mine = ++run.current;
    setData(null);
    setError(null);
    try {
      const next = await api.leftovers();
      if (mine !== run.current) return;
      setData(next);
      // One at a time: a disk walk must not become ten at once.
      for (const item of next.items) {
        if (!SIZED.includes(item.kind) || item.missing) continue;
        const r = await api.leftoverSize(item.id).catch(() => ({ size: null }));
        if (mine !== run.current) return;
        setSizes((now) => ({ ...now, [item.id]: r.size }));
      }
    } catch (e) {
      if (mine === run.current) setError(e.message);
    }
  }, []);
  useEffect(() => { load(); return () => { run.current += 1; }; }, [load]);

  const ask = (item) => { setUnderstood(false); setError(null); setAsking(item); };
  const confirm = async () => {
    setBusy(true);
    try {
      await api.deleteLeftover(asking.id, asking.risks.length > 0);
      setAsking(null);
      await load();
    } catch (e) {
      setAsking(null);
      await load();
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const sizeText = (item) => {
    const size = item.size ?? sizes[item.id];
    if (size != null) return bytes(size);
    return SIZED.includes(item.kind) && !item.missing && !(item.id in sizes) ? l.measuring : '';
  };
  const owner = (item) => {
    if (item.task) return fill(l.ofTask, { project: item.project, issue: item.task.issue });
    return item.project ? fill(l.ofProject, { project: item.project }) : l.unattributed;
  };

  return (
    <>
      <Dialog title={l.title} icon="trash" wide className="lo-dialog" onDismiss={onClose}
        footer={(
          <>
            <button type="button" className="btn btn-md" disabled={!data && !error} onClick={load}>{l.reload}</button>
            <span className="modal-spacer" />
            <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{l.close}</button>
          </>
        )}>
        <p className="lo-note">{l.note}</p>
        {error && <p className="lo-error" role="alert">{error}</p>}
        {!data && !error && <p className="lo-note" aria-live="polite">{l.loading}</p>}
        {data?.errors.map((e, i) => <p className="lo-error" key={i}>{fill(l.scanFailed, { machine: e.machine, message: e.message })}</p>)}
        {data && data.items.length === 0 && <p>{l.empty}</p>}
        {data && GROUPS.map((kind) => {
          const items = data.items.filter((i) => i.kind === kind);
          if (!items.length) return null;
          return (
            <section key={kind} aria-label={l.groups[kind]}>
              <h3 className="lo-group">{l.groups[kind]}</h3>
              <ul className="lo-list">
                {items.map((item) => (
                  <li key={item.id} className="lo-item">
                    <div className="lo-main">
                      <span className="lo-name" title={item.name}>{item.name}</span>
                      <span className="lo-meta">
                        {[item.machine, owner(item), item.pid && `PID ${item.pid}`, sizeText(item)].filter(Boolean).join(' · ')}
                      </span>
                      {item.path && <span className="lo-meta lo-path" title={item.path}>{item.path}</span>}
                      <span className="lo-flags">
                        {item.locked && <span className="lo-flag lo-flag-danger">{l.locked}</span>}
                        {item.missing && <span className="lo-flag">{l.missing}</span>}
                        {item.risks.map((r) => <span key={r} className="lo-flag lo-flag-warn">{l.risks[r]}</span>)}
                      </span>
                    </div>
                    <button type="button" className="btn btn-sm"
                      disabled={busy || item.locked || item.risks.includes('nested_worktrees')}
                      aria-label={`${kind === 'process' ? l.end : l.delete}: ${item.name}`}
                      onClick={() => ask(item)}>
                      {kind === 'process' ? l.end : l.delete}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </Dialog>
      {asking && (
        <Dialog title={asking.kind === 'process' ? l.confirmEnd : l.confirmDelete} icon="trash" tone="danger" role="alertdialog"
          onDismiss={busy ? null : () => setAsking(null)}
          footer={(
            <>
              <button type="button" className="btn btn-md" disabled={busy} onClick={() => setAsking(null)}>{t.common.cancel}</button>
              <span className="modal-spacer" />
              <button type="button" className="btn btn-danger-solid btn-md"
                disabled={busy || (asking.risks.length > 0 && !understood)} onClick={confirm}>
                {asking.kind === 'process' ? l.end : l.delete}
              </button>
            </>
          )}>
          <p className="modal-text lo-path">{asking.name}</p>
          {asking.path && <p className="modal-text lo-path">{asking.path}</p>}
          {asking.risks.length > 0 && (
            <>
              <ul>{asking.risks.map((r) => <li key={r}>{l.risks[r]}</li>)}</ul>
              <label className="lo-understood">
                <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
                {l.understood}
              </label>
            </>
          )}
        </Dialog>
      )}
    </>
  );
}
