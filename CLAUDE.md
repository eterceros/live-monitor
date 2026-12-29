# Working on this repo

Several agents work here at once, each in its own git worktree. Full test suites
side by side slow each other down and fail on timing.

## Tests

- While you work, run what your change affects: `npm run test:affected`, or name the
  files: `npm test -- server/test/<name>.test.mjs`. Neither waits for other
  agents, unless the change affects most of the suite.
- The full suite (`npm test`) runs in CI. Do not run it locally to confirm a change.
  If you must, only one runs at a time on this machine; the others wait their turn.
- A test that needs quiet timing goes in `SERIAL` in `tools/test/run.mjs`.
- `npm test -- --deadline-min=<n>` ends a run that hangs and names the files that had
  not finished.
- A test that fails only now and then: `node tools/test/repeat.mjs --times=<n> -- <files>`
  says in how many runs it failed. The `Flaky hunt` workflow does it every night.
- A test that starts a server takes its port from `freePort` in
  `server/test/free-port.mjs`.
- `flaky-patterns.test.mjs` fails on new copies of patterns that made tests fail now and
  then (fixed waits, killing by pid...). If one is right, say why on its line:
  `flaky-ok: <reason>`. After removing some, lower the count with
  `node tools/test/flaky-patterns.mjs --write`.
- Browser tests: `npm run test:browser --prefix web`. They pick a free port per
  worktree; set `LIVEMON_BROWSER_TEST_PORT` only to fix one.
- Never use ports 7420, 8080 or 8090 in a test, and never run the start, stop,
  restart or upgrade scripts to try something: they act on the live board.
