import React, { useEffect, useId, useRef, useState } from 'react';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import { arrangeRows, cellOf, headerOf, isBusy, rerunOf, restingNote, setCell, setColumn } from '../projectMachines.js';

/** More runners than this and the table can be searched. */
const SEARCH_FROM = 6;

const COLUMNS = ['take', 'install'];

/** What a refusal or a failed job says, by its code; one without words of its own shows the server's. */
export function explainMachineError(d, code, message) {
  if (code === 'upgrading') return d.deferred;
  if (code === 'partial_install') return d.partialInstall;
  if (code === 'not_authorised') return d.notAuthorised;
  return fill(d.failed, { message });
}

/** A column's «All»: indeterminate is a property of the input, never an attribute. */
function AllBox({ state, disabled, label, text, onChange }) {
  const box = useRef(null);
  useEffect(() => { if (box.current) box.current.indeterminate = state.indeterminate; });
  return (
    <label className="pm-mt-check">
      <input
        ref={box} type="checkbox" checked={state.checked} disabled={disabled || state.disabled}
        aria-label={label} onChange={(e) => onChange(e.target.checked)}
      />
      <span>{text}</span>
    </label>
  );
}

/**
 * Which machines may take a project and where its dependencies are installed:
 * one row per runner, with an «All» box per column, and the board's own machine
 * apart (it can only install). It changes nothing but `draft`; what each box
 * shows is `cellOf`'s decision.
 *
 * @param {object} props
 * @param {object[]} props.rows the machines that can host the project
 * @param {object} props.draft changes on screen, not yet confirmed
 * @param {(draft: object) => void} props.onDraft
 * @param {string|null} [props.focusMachine] the blocked runner: first and highlighted
 * @param {boolean} [props.disabled] a confirmation is in flight
 * @param {(machine: string, body: object) => void} props.onRerun runs a saved answer again
 */
export default function MachinesTable({ rows, draft, onDraft, focusMachine = null, disabled = false, onRerun }) {
  const t = useStrings();
  const d = t.dialogs.installDeps;
  const ids = useId();
  const [query, setQuery] = useState('');
  const { runners, local } = arrangeRows(rows, focusMachine, query);
  // «All» is about every runner the project has now, also those a search hides.
  const everyRunner = rows.filter((row) => row.kind !== 'local');
  const columnName = { take: d.take, install: d.install };

  const noteText = (row, cell) => {
    if (cell.note === 'progress') return d.step[row.job?.step] ?? d.working;
    if (cell.note === 'elsewhere') return fill(d.note.elsewhere, { path: row.repoPath ?? '?' });
    return cell.note ? d.note[cell.note] : null;
  };

  const status = (row) => {
    const { job } = row;
    if (isBusy(job)) return d.step[job.step] ?? d.working;
    if (job?.status === 'failed') return explainMachineError(d, job.code, job.error);
    const skipped = [
      job?.skipped?.take === 'present' ? d.skipped.take : null,
      job?.skipped?.install === 'present' ? d.skipped.installPresent : null,
      job?.skipped?.install === 'nothing' ? d.skipped.installNothing : null,
    ].filter(Boolean);
    if (skipped.length) return skipped.join(' ');
    return restingNote(row) ? d.installed : null;
  };

  const box = (row, column, label) => {
    const cell = cellOf(row, column, draft);
    if (!cell) {
      return (
        <td key={column}>
          <span aria-hidden="true">—</span>
          <span className="pm-mt-sr">{d.notApplicable}</span>
        </td>
      );
    }
    const note = noteText(row, cell);
    const noteId = `${ids}-${column}-${row.machine}`;
    return (
      <td key={column}>
        <label className="pm-mt-check">
          <input
            type="checkbox" checked={cell.checked} disabled={disabled || !cell.enabled}
            aria-label={`${columnName[column]}: ${label}`}
            aria-describedby={note ? noteId : undefined}
            onChange={(e) => onDraft(setCell(draft, row.machine, column, e.target.checked))}
          />
        </label>
        {note && <span id={noteId} className="pm-mt-note">{note}</span>}
      </td>
    );
  };

  const line = (row) => {
    const isLocal = row.kind === 'local';
    const label = isLocal ? fill(d.boardMachine, { machine: row.machine }) : row.machine;
    const focused = row.machine === focusMachine;
    const said = status(row);
    const rerun = rerunOf(row, draft);
    const failed = row.job?.status === 'failed';
    return (
      <tr key={row.machine} className={focused ? 'pm-mt-focus' : undefined}>
        <th scope="row">
          <span className="pm-mt-name">{label}</span>
          {focused && <span className="pm-badge pm-badge-restricted">{d.asked}</span>}
          {said && <span className="pm-mt-note" aria-live="polite">{isBusy(row.job) && <span className="spinner" />} {said}</span>}
          {rerun && (
            <button type="button" className="btn btn-sm" disabled={disabled}
              aria-label={`${failed ? t.common.retry : d.installNow}: ${label}`}
              onClick={() => onRerun(row.machine, rerun)}>
              {failed ? t.common.retry : d.installNow}
            </button>
          )}
        </th>
        {COLUMNS.map((column) => box(row, column, label))}
      </tr>
    );
  };

  return (
    <>
      {everyRunner.length > SEARCH_FROM && (
        <>
          <input
            type="search" className="pm-filter" value={query} placeholder={d.search} aria-label={d.search}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query.trim() && <p className="pm-mt-note">{d.allCoversHidden}</p>}
        </>
      )}
      <div className="pm-mt-scroll">
        <table className="pm-mt">
          <caption className="pm-mt-sr">{d.tableCaption}</caption>
          <thead>
            <tr>
              <th scope="col">{d.machineColumn}</th>
              {COLUMNS.map((column) => (
                <th scope="col" key={column}>
                  <span className="pm-mt-column">{columnName[column]}</span>
                  {everyRunner.length > 0 && (
                    <AllBox
                      state={headerOf(everyRunner, column, draft)} disabled={disabled}
                      label={`${d.all}: ${columnName[column]}`} text={d.all}
                      onChange={(checked) => onDraft(setColumn(everyRunner, column, draft, checked))}
                    />
                  )}
                </th>
              ))}
            </tr>
          </thead>
          {runners.length > 0 && <tbody>{runners.map(line)}</tbody>}
          {query.trim() && runners.length === 0 && (
            <tbody><tr><td colSpan={3}>{d.noMatch}</td></tr></tbody>
          )}
          {local.length > 0 && <tbody className="pm-mt-local">{local.map(line)}</tbody>}
        </table>
      </div>
    </>
  );
}
