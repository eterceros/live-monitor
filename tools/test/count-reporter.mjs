// A node:test reporter that writes one JSON line per failure plus the totals, for
// the combined summary of `run.mjs`. The person still sees the normal reporter.
//
// Every test file runs in a process of its own. When that process breaks, node
// only says `test failed`, so this also keeps what was known of the file until then.
//
// Node sends `enqueue`, `dequeue` and `complete` as they happen, and holds back the
// rest of a file until the files before it have ended. What is running now comes
// only from the first three.
import path from 'node:path';

const STDERR_LINES = 30;
const LATE = /asynchronous activity after the test ended/;

const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** The event is about the whole file, which node names by its path. */
const isWholeFile = (d) => Boolean(d.file) && d.nesting === 0 && typeof d.name === 'string'
  && fold(path.resolve(d.name)) === fold(path.resolve(d.file));
const keyOf = (d) => `${d.testId ?? ''}|${d.nesting}|${d.line}|${d.name}`;

const whyOf = (error) => String(error?.cause?.message ?? error?.message ?? '').trim().split(/\r?\n/)[0].slice(0, 200);

export default async function* countReporter(source) {
  let files = 0;
  const known = new Map();
  // Some events carry the path as it was typed, others the absolute one.
  const about = (typed) => {
    const file = fold(path.resolve(typed));
    if (!known.has(file)) known.set(file, { stderr: [], running: new Map(), reported: 0, finished: false, late: [] });
    return known.get(file);
  };
  const row = (o) => `${JSON.stringify(o)}\n`;

  for await (const { type, data } of source) {
    if (type === 'test:summary') {
      if (data.file) {
        files += 1;
        about(data.file).finished = true;
      } else yield row({ counts: data.counts, files });
    } else if (type === 'test:stderr' && data.file) {
      const { stderr } = about(data.file);
      stderr.push(...String(data.message).split(/\r?\n/).filter((l) => l.trim()));
      stderr.splice(0, stderr.length - STDERR_LINES);
    } else if (type === 'test:diagnostic' && data.file && LATE.test(data.message)) {
      const { late } = about(data.file);
      if (late.length < 3) late.push(data.message);
    } else if (type === 'test:dequeue' && data.file) {
      if (isWholeFile(data)) yield row({ open: data.file });
      else about(data.file).running.set(keyOf(data), { name: data.name, line: data.line, nesting: data.nesting });
    } else if (type === 'test:complete' && data.file) {
      if (!isWholeFile(data)) {
        const f = about(data.file);
        f.running.delete(keyOf(data));
        f.reported += 1;
      // Cancelled with the whole run: it had not finished.
      } else if (data.details?.error?.failureType !== 'cancelledByParent') yield row({ shut: data.file });
    } else if (type === 'test:fail' && data.todo === undefined
      // A parent fails because a child did; the child is the one to name.
      && data.details?.error?.failureType !== 'subtestsFailed') {
      const { error } = data.details ?? {};
      const fail = { file: data.file, line: data.line, name: data.name };
      if (isWholeFile(data) && error?.failureType === 'testCodeFailure') {
        const f = about(data.file);
        const running = [...f.running.values()];
        fail.exit = {
          code: error.exitCode ?? null,
          signal: error.signal ?? null,
          afterTests: f.finished,
          stderr: f.stderr,
          // A group whose test is running too only repeats it.
          running: running.filter((t, i) => !(running[i + 1]?.nesting > t.nesting)).map(({ name, line }) => ({ name, line })),
          reported: f.reported,
          late: f.late,
        };
      } else fail.why = whyOf(error);
      yield row({ fail });
    }
  }
}
