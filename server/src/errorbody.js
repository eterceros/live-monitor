/**
 * An error as the API answers it, with what the UI needs to offer the way out:
 * the message, and its `code` (the panel translates by it), `machine` and
 * `project` when the error carries them. Its own module so the shape is
 * tested without starting the board.
 *
 * @param {Error & { code?: string, machine?: string, project?: string, names?: string[] }} e
 * @returns {{ error: string, code?: string, machine?: string, project?: string, names?: string[] }}
 */
export function errorBody(e) {
  const body = { error: e.message };
  if (typeof e.code === 'string') body.code = e.code;
  if (e.machine) body.machine = e.machine;
  if (e.project) body.project = e.project;
  if (e.names) body.names = e.names;
  return body;
}
