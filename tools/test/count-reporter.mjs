// A node:test reporter that writes one JSON line per failure plus the totals, for
// the combined summary of `run.mjs`. The person still sees the normal reporter.
export default async function* countReporter(source) {
  let files = 0;
  for await (const { type, data } of source) {
    if (type === 'test:summary') {
      if (data.file) files += 1;
      else yield `${JSON.stringify({ counts: data.counts, files })}\n`;
    } else if (type === 'test:fail' && data.todo === undefined
      // A parent fails because a child did; the child is the one to name.
      && data.details?.error?.failureType !== 'subtestsFailed') {
      yield `${JSON.stringify({ fail: { file: data.file, line: data.line, name: data.name } })}\n`;
    }
  }
}
