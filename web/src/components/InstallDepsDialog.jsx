import React, { useCallback, useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { api } from '../api.js';
import { fill } from '../i18n/index.js';
import MachinesTable, { explainMachineError } from './MachinesTable.jsx';
import { isBusy, hostsProject, initialDraft, changesOf, isAllowed } from '../projectMachines.js';

/**
 * The per-machine rows of one project (`GET /api/projects/:p/machines`), kept
 * live by the `checkout` messages App forwards as `board-checkout`. A finished
 * job re-reads the rows, because it changes what is on disk there.
 *
 * @param {string} project
 * @param {boolean} [enabled] false asks nothing
 * @returns {{ rows: object[]|null, error: string|null, reload: () => Promise<void> }}
 */
export function useProjectMachines(project, enabled = true) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  // Only the latest read is applied; the ref also silences reads after unmount.
  const latest = useRef(0);
  const known = useRef([]);
  known.current = rows ?? [];

  const reload = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const r = await api.projectMachines(project);
      if (seq !== latest.current) return;
      setRows(Array.isArray(r?.machines) ? r.machines : []);
      setError(null);
    } catch (e) {
      if (seq === latest.current) setError(e.message);
    }
  }, [project]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onCheckout = (event) => {
      const msg = event.detail;
      if (msg?.project !== project) return;
      const job = { status: msg.status, step: msg.step, error: msg.error, code: msg.code, skipped: msg.skipped };
      const listed = known.current.some((row) => row.machine === msg.machine);
      setRows((list) => list && list.map((row) => (row.machine === msg.machine ? { ...row, job } : row)));
      // A read still in flight may predate this message, so it is asked again.
      if (!listed || !isBusy(job)) reload();
    };
    window.addEventListener('board-checkout', onCheckout);
    window.addEventListener('board-connected', reload);
    // A permission confirmed in the dialog changes rows without any job starting.
    window.addEventListener('board-authorised', reload);
    reload();
    return () => {
      latest.current += 1;
      window.removeEventListener('board-checkout', onCheckout);
      window.removeEventListener('board-connected', reload);
      window.removeEventListener('board-authorised', reload);
    };
  }, [project, enabled, reload]);

  return { rows, error, reload };
}

/**
 * Which machines may take the project and where its dependencies are installed.
 * The same window after an import, from «Manage projects» and where a use was
 * blocked for lack of permission; nothing happens until Confirm, which sends
 * only what was changed here (and the ticked «take» of the blocked runner).
 *
 * @param {object} props
 * @param {string} props.project project id
 * @param {string} props.name how the project is called on screen
 * @param {string|null} [props.focusMachine] the blocked runner: shown first, with «take» ticked
 * @param {() => void} props.onClose
 * @param {(response: object) => void} [props.onApplied] what waited for this confirmation
 */
export default function InstallDepsDialog({ project, name, focusMachine = null, onClose, onApplied }) {
  const t = useStrings();
  const d = t.dialogs.installDeps;
  const { rows, error, reload } = useProjectMachines(project);
  const [draft, setDraft] = useState(() => initialDraft(focusMachine));
  // The preselection is sent once: after it is confirmed it is a saved answer.
  const [preselected, setPreselected] = useState(focusMachine);
  const [results, setResults] = useState(null);
  const [failure, setFailure] = useState(null);
  const [saving, setSaving] = useState(false);

  const shown = (rows ?? []).filter(hostsProject);
  const changes = changesOf(shown, draft, preselected);
  const changed = Object.keys(changes).length > 0;
  // Someone else may have allowed the blocked runner meanwhile: confirming still lets what waits go on.
  const alreadyAllowed = Boolean(onApplied) && !results && isAllowed(shown.find((row) => row.machine === focusMachine));

  const send = async (body) => {
    setSaving(true);
    setFailure(null);
    try {
      const response = await api.applyMachines(project, body);
      const answered = response?.results ?? {};
      const refused = (machine) => answered[machine]?.outcome === 'refused';
      // A refused machine keeps what was asked, so it can be confirmed again.
      setDraft((now) => Object.fromEntries(Object.entries(now).filter(([m]) => !(m in body) || refused(m))));
      if (preselected in body && !refused(preselected)) setPreselected(null);
      setResults(answered);
      window.dispatchEvent(new CustomEvent('board-authorised', { detail: { project } }));
      onApplied?.(response);
    } catch (e) {
      setFailure(explainMachineError(d, e.data?.code, e.message));
      await reload();
    }
    setSaving(false);
  };

  const confirm = () => {
    if (changed) { send(changes); return; }
    onApplied?.({ results: {}, machines: shown });
    onClose();
  };

  const resultText = (r) => (r.outcome === 'refused' ? explainMachineError(d, r.code, r.error) : d.outcome[r.outcome] ?? r.outcome);
  // «Started» stops being news once that machine's job is over: its row then says how it ended.
  const answers = Object.entries(results ?? {})
    .filter(([machine, r]) => r.outcome !== 'started' || isBusy(shown.find((row) => row.machine === machine)?.job));

  return (
    <Dialog
      title={fill(d.title, { project: name })} icon="folder-git" wide className="pm-install-deps"
      onDismiss={onClose}
      footer={(
        <>
          <span className="modal-caption pm-note">{d.neverDeletes}</span>
          <span className="modal-spacer" />
          <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{t.common.close}</button>
          <button type="button" className="btn btn-primary btn-md" disabled={saving || !(changed || alreadyAllowed)} data-primary onClick={confirm}>
            {saving ? d.saving : d.confirm}
          </button>
        </>
      )}
    >
      <p>{d.intro}</p>
      {focusMachine && <p className="modal-text">{fill(d.focusHint, { machine: focusMachine })}</p>}
      <p className="modal-caption">{d.scope}</p>
      {error && <p className="pm-account-note" aria-live="polite">{fill(d.loadFailed, { message: error })}</p>}
      {!rows && !error && <p><span className="spinner" /> {t.common.loading}</p>}
      {shown.length > 0 && (
        <MachinesTable
          rows={shown} draft={draft} onDraft={setDraft} focusMachine={focusMachine} disabled={saving}
          onRerun={(machine, body) => send({ [machine]: body })}
        />
      )}
      <div role="status">
        {failure && <p className="pm-account-note">{failure}</p>}
        {answers.length > 0 && (
          <ul className="pm-mt-results">
            {answers.map(([machine, r]) => (
              <li key={machine} className={r.outcome === 'refused' ? 'pm-mt-refused' : undefined}>
                <b>{machine}</b>: {resultText(r)}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
