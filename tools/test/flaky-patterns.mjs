// Patterns that have made tests fail now and then. `server/test/flaky-patterns.test.mjs`
// fails when a test file has more of them than `flaky-baseline.json` says it had.
//
//   node tools/test/flaky-patterns.mjs            how many there are of each
//   node tools/test/flaky-patterns.mjs --write    writes the baseline from what is there now
//
// A line that is right as it is says why, on the line or on the one above it:
// `flaky-ok: <reason>` in a comment.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASELINE = path.join(import.meta.dirname, 'flaky-baseline.json');
const HELPER = 'server/test/free-port.mjs';

const LOOP = /\b(?:while|for) *\((?!const )|\bdo \{/;
const indent = (line) => line.search(/\S/);

/** The pause between two looks at a condition, in a loop on its line or right around it. */
function isPolling(lines, i) {
  if (LOOP.test(lines[i])) return true;
  for (let j = i - 1; j >= 0; j -= 1) {
    if (lines[j].trim() && indent(lines[j]) < indent(lines[i])) return LOOP.test(lines[j]);
  }
  return false;
}

/** Hands out the port of a server it has just closed: `address()` here or a few lines above. */
const givesClosedPort = (lines, i) => /\.close\(\(\) => \w+\(\w/.test(lines[i])
  && lines.slice(Math.max(0, i - 5), i + 1).some((l) => l.includes('.address()'));

/**
 * Reads the port of a server the system chose, closes it and goes on with the number:
 * `address()` a few lines above in the same block, and the number used after the close
 * (or kept in a variable from outside, for whoever uses it later).
 */
function usesClosedPort(lines, i) {
  const [, viaMethod, viaHelper] = /(?:\b(\w+)\.close\(|\bclose\w*\((\w+)\))/.exec(lines[i]) ?? [];
  const server = viaMethod ?? viaHelper;
  if (!server) return false;
  const reads = new RegExp(`^\\s*(const |let )?(?:(\\w+) = ${server}\\.address\\(\\)\\.port|\\{ port(?:: (\\w+))? \\} = ${server}\\.address\\(\\))`);
  const choosesPort = new RegExp(`\\b${server}\\b.*(?:\\blisten\\(0\\b|= await listen\\((?!\\w*[pP]ort))|\\blisten\\(${server}\\)`);
  const near = lines.slice(Math.max(0, i - 12), i);
  const at = near.findLastIndex((l) => reads.test(l) && indent(l) === indent(lines[i]));
  const sameBlock = !near.slice(at + 1).some((l) => l.trim() && indent(l) < indent(lines[i]));
  if (at < 0 || !sameBlock || !near.slice(0, at).some((l) => choosesPort.test(l))) return false;
  const [, declared, name, renamed] = reads.exec(near[at]);
  if (!declared) return true;
  const used = new RegExp(`(?<![.\\w])${name ?? renamed ?? 'port'}\\b(?!:)`);
  for (let j = i + 1; j < lines.length && !(lines[j].trim() && indent(lines[j]) < indent(lines[i])); j += 1) {
    if (used.test(lines[j])) return true;
  }
  return false;
}

/** An upper bound on a variable that the message of the assert gives in ms, or that a clock was subtracted for. */
function boundsTime(lines, i) {
  const name = /\bassert(?:\.\w+)?\(.*?(?<![.\w])([a-z]\w*) *<=? *(?:\d|[A-Z][A-Z\d_]+\b)/.exec(lines[i])?.[1];
  // `cpu` is what the process used, not what the clock said; a limit is a setting.
  if (!name || /^cpu|limit|timeout/i.test(name)) return false;
  if (new RegExp(`\\$\\{[^}]*\\b${name}\\b[^}]*\\} ms\\b`).test(lines[i])) return true;
  const measured = new RegExp(`\\b${name} = .*\\.now\\(\\) - \\w`);
  return lines.slice(Math.max(0, i - 40), i).some((l) => measured.test(l));
}

const definesFreePort = (line) => /\bfunction freePort\b|\bfreePort = (?:async )?(?:\(|function\b)/.test(line);

export const RULES = {
  'own-free-port': {
    advice: 'import freePort from ./free-port.mjs',
    // The definition already counts for the `close` inside it.
    test: (lines, i) => definesFreePort(lines[i])
      || (givesClosedPort(lines, i) && !lines.slice(Math.max(0, i - 8), i).some(definesFreePort)),
  },
  'closed-port': {
    advice: 'the system may give that port to somebody else once it is closed: take it from freePort in server/test/free-port.mjs',
    test: (lines, i) => !givesClosedPort(lines, i) && usesClosedPort(lines, i),
  },
  'kill-by-pid': {
    advice: 'Windows reuses pids within seconds: a pid read from a file may now be another test\'s process; '
      + 'kill the ChildProcess you hold, or check its start time',
    test: (lines, i) => /\bprocess\.kill\((?!process\.pid\b)(?![^,;]*, *0 *\))/.test(lines[i])
      || /\b(?:exec|spawn)\w*\(.*(?:taskkill|Stop-Process)/.test(lines[i]),
  },
  'pid-liveness': {
    advice: 'a pid being alive or different proves nothing after the process ended; '
      + 'wait for the ChildProcess `exit` event or check what the process does',
    test: (lines, i) => /\bprocess\.kill\([^,;]*, *0 *\)|(?<!function )\b(?:alive|isAlive)\(/.test(lines[i]),
  },
  'fixed-sleep': {
    advice: 'wait for the condition, not for a time',
    test: (lines, i) => /\bawait (?:delay|sleep|wait)\( *\d[\d_]{2,} *\)|\bsetTimeout\((?:r|res|resolve|done), *\d[\d_]{2,} *\)/.test(lines[i])
      && !isPolling(lines, i),
  },
  'elapsed-bound': {
    advice: 'an upper bound on time fails on a slow runner',
    test: (lines, i) => /\bassert(?:\.\w+)?\(.*(?:\b(?:ms|elapsed|took|duration)|\w(?:Ms|_ms)|\.now\(\) - [\w.]+)\)? *<=? *\d/.test(lines[i]),
  },
  'elapsed-variable': {
    advice: 'an upper bound on time fails on a slow runner, whatever the variable is called',
    test: (lines, i) => !RULES['elapsed-bound'].test(lines, i) && boundsTime(lines, i),
  },
  'page-sleep': {
    advice: 'wait for what the page has to show (`expect(...)`, `waitForFunction`), not for a time',
    test: (lines, i) => /\.waitForTimeout\(/.test(lines[i]) && !isPolling(lines, i),
  },
};

/** @returns {{ rule: string, line: number }[]} */
export function scan(text) {
  const lines = text.split(/\r?\n/);
  const isComment = (l) => /^\s*(?:\/\/|\/?\*)/.test(l);
  const allowed = (l) => /\bflaky-ok: *\S/.test(l);
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (isComment(lines[i]) || allowed(lines[i]) || (i && isComment(lines[i - 1]) && allowed(lines[i - 1]))) continue;
    for (const [rule, { test }] of Object.entries(RULES)) if (test(lines, i)) found.push({ rule, line: i + 1 });
  }
  return found;
}

/** What every file of the server and browser tests has: `{ file: [{ rule, line }] }`, only files with something. */
export function scanSuite(root = ROOT) {
  const out = {};
  const files = ['server/test', 'web/test'].flatMap((dir) => readdirSync(path.join(root, dir), { recursive: true })
    .map((f) => `${dir}/${f.replaceAll('\\', '/')}`).filter((f) => /\.(?:mjs|js|jsx)$/.test(f)).sort());
  for (const file of files) {
    const found = scan(readFileSync(path.join(root, file), 'utf8')).filter((f) => file !== HELPER || f.rule !== 'own-free-port');
    if (found.length) out[file] = found;
  }
  return out;
}

export function countRules(found) {
  const counts = {};
  for (const rule of Object.keys(RULES)) {
    const n = found.filter((f) => f.rule === rule).length;
    if (n) counts[rule] = n;
  }
  return counts;
}

/** One message per file and rule that has more than the baseline. Fewer is always fine. */
export function newInstances(suite, baseline) {
  const out = [];
  for (const [file, found] of Object.entries(suite)) {
    for (const [rule, n] of Object.entries(countRules(found))) {
      const before = baseline[file]?.[rule] ?? 0;
      if (n <= before) continue;
      const lines = found.filter((f) => f.rule === rule).map((f) => f.line).join(', ');
      out.push(`${file}: ${rule}, ${n} now and ${before} in the baseline (lines ${lines}): ${RULES[rule].advice}`);
    }
  }
  return out;
}

export const readBaseline = () => JSON.parse(readFileSync(BASELINE, 'utf8'));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suite = scanSuite();
  console.log(countRules(Object.values(suite).flat()));
  if (process.argv.includes('--write')) {
    const baseline = Object.fromEntries(Object.entries(suite).map(([file, found]) => [file, countRules(found)]));
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  }
}
