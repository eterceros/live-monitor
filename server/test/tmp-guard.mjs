// Everything a test file puts in the OS temp folder goes inside one folder of its
// own, removed when the file ends, so a test that forgets to clean up (or a board
// it started) leaks nothing. `npm test` loads this with `--import`, which under
// `node --test` runs in the process of each file, not in the one that starts them;
// `teardown.mjs` imports it for files run on their own. The process that makes
// the folder removes it; its children inherit it through the environment.
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PREFIX = 'hfsmon-run-';
const STALE_MS = 24 * 60 * 60 * 1000;

const drop = (dir) => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* held: the next run takes it */ }
};

if (!process.env.HFSMON_TEST_TMP) {
  const base = tmpdir();
  // What a run that was killed left behind. Only folders this guard made.
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = path.join(base, name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > STALE_MS) drop(dir);
    } catch { /* gone meanwhile */ }
  }
  const root = mkdtempSync(path.join(base, PREFIX));
  process.env.HFSMON_TEST_TMP = root;
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
  // Never the person's own stack recipes (`repo-stack.js`).
  process.env.HFSMON_STACKS_DIR = path.join(root, 'no-stacks');
  process.on('exit', () => drop(root));
}
