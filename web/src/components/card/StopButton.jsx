import React from 'react';
import Icon from '../Icon.jsx';
import { useStrings } from '../../i18n/useStrings.js';

/**
 * Whether «Detener» applies to a task: its pipeline run is in flight. The
 * server says so (`stoppable`, or `stopping` once you pressed it); a board
 * that does not send those yet falls back to the busy states and
 * `pipelineRunning`, minus a conflict resolution, which is not a pipeline run.
 */
export function canStopTask(task, busy) {
  if (task.stopping === true) return true;
  if (typeof task.stoppable === 'boolean') return task.stoppable;
  return (busy || task.pipelineRunning === true) && task.state !== 'resolving_conflicts';
}

/**
 * «Detener» for a task's pipeline run: red, and confirmed by the caller
 * (`onStopTask` asks first). While the run winds down it says «Deteniendo…»
 * and cannot be pressed again.
 */
export default function StopButton({ task, busy = false, onStopTask, size = 'sm', className = '' }) {
  const t = useStrings();
  if (!onStopTask || !canStopTask(task, busy)) return null;
  const stopping = task.stopping === true;
  return (
    <button type="button" className={`btn btn-danger${size === 'sm' ? ' btn-sm' : ''} tc-stop ${className}`.trim()}
      disabled={stopping}
      title={stopping ? t.card.decision.stoppingTitle : t.card.decision.stopTitle}
      onClick={(e) => { e.stopPropagation(); onStopTask(task.issue); }}>
      <Icon name="stop" /> {stopping ? t.card.decision.stopping : t.card.decision.stop}
    </button>
  );
}
