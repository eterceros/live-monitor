/**
 * Process warnings the board knows to be wrong for its own use, kept out of
 * `hfs-monitor.err.log` so the real errors there are not buried.
 *
 * `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`: the SDK warns, once per session, that
 * `canUseTool` is never invoked under `bypassPermissions`. The board passes
 * `canUseTool` only for the tools that need a person (`AskUserQuestion`, and
 * `ExitPlanMode` in plan mode), and those DO reach it under bypass: measured
 * on CLI 2.1.281, and again on SDK 0.3.335 (a bypass session asked to call
 * `AskUserQuestion` reached the callback, got its answer and finished). Every
 * gate on ordinary tool calls lives in a `PreToolUse` hook instead (see
 * `claude.js`), which is what the warning asks for. It printed a dozen lines
 * per start for nothing.
 *
 * Only these codes are dropped; any other warning goes out as before.
 */
export const SILENCED_WARNINGS = new Set(['CLAUDE_SDK_CAN_USE_TOOL_SHADOWED']);

/** The code of a warning, however `process.emitWarning` was called. */
function codeOf(warning, rest) {
  if (warning && typeof warning === 'object' && warning.code) return warning.code;
  const [typeOrOptions, code] = rest;
  if (typeOrOptions && typeof typeOrOptions === 'object') return typeOrOptions.code;
  return code;
}

/** Wraps `proc.emitWarning` once so that the silenced codes are not emitted. */
export function silenceKnownWarnings(proc = process) {
  const original = proc.emitWarning;
  if (original.silencesKnownWarnings) return;
  const wrapped = function emitWarning(warning, ...rest) {
    if (SILENCED_WARNINGS.has(codeOf(warning, rest))) return undefined;
    return original.call(proc, warning, ...rest);
  };
  wrapped.silencesKnownWarnings = true;
  proc.emitWarning = wrapped;
}
