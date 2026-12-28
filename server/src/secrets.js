/**
 * What a credential looks like in a text, and what to put in its place: one list
 * for the logs a chat reads (`boardlogs.js`) and for start recipes (`recipefile.js`).
 */
const SECRETS = [
  // Greedy to the last «@» before the path: a password may hold one.
  [/:\/\/[^/\s]+@/g, '://***@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer ***'],
  [/\b(gh[pousr]_|github_pat_|glpat-|npm_|sk-ant-|sk-proj-|sk[-_]|xox[a-z]-|AIza)[A-Za-z0-9_-]{8,}/g, '$1***'],
  [/\bAKIA[A-Z0-9]{16}\b/g, 'AKIA***'],
  [/\beyJ[\w-]{8,}\.[\w.-]*/g, 'eyJ***'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*-----|$)/g, '***'],
  [/([?&](?:access_token|token|api_key|apikey)=)[^&\s]+/gi, '$1***'],
];

/** A text with its credentials hidden. */
export const redact = (text) => SECRETS.reduce((out, [what, instead]) => out.replace(what, instead), String(text ?? ''));
