// A fake `gh` first on PATH, for tests that must answer as GitHub would. Not a
// test file of its own. Windows cannot execute a shebang script, so there `gh`
// is a copy of node (as in `gh-failure.test.mjs`) and a preload runs the fake.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PROBE = 'fake-gh-probe';

/**
 * Puts a `gh` that runs `source` (CommonJS; its arguments are
 * `process.argv.slice(2)`, and it must exit by itself) first on PATH. Throws
 * if `gh` then resolves to anything else, so no call can reach the real one.
 *
 * @returns {() => void} puts PATH and NODE_OPTIONS back.
 */
export function installFakeGh(dir, source) {
  const script = path.join(dir, 'fake-gh.cjs');
  writeFileSync(script, `if (process.argv[2] === '${PROBE}') { process.stdout.write('${PROBE}'); process.exit(0); }
${source}
`);
  // A fake that returns without exiting is a failure, never a silent success.
  const main = `require(${JSON.stringify(script)});\n`;
  const saved = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, path.join(dir, 'gh.exe'));
    const preload = path.join(dir, 'preload.cjs');
    // NODE_OPTIONS reaches every node child: act only in the one named `gh`.
    // Node has already made the first argument an absolute path; undo that.
    writeFileSync(preload, `const path = require('node:path');
if (path.basename(process.execPath).toLowerCase() === 'gh.exe') {
  const [first = '', ...rest] = process.argv.slice(1);
  process.argv = [process.execPath, __filename, path.basename(first), ...rest];
  ${main}  process.stderr.write('fake gh: did not exit\\n');
  process.exit(70);
}
`);
    process.env.NODE_OPTIONS = `${saved.NODE_OPTIONS ?? ''} --require "${preload.replaceAll('\\', '/')}"`.trim();
  } else {
    writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}\n${main}`);
    chmodSync(path.join(dir, 'gh'), 0o755);
  }
  process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  if (execFileSync('gh', [PROBE], { encoding: 'utf8' }) !== PROBE) {
    restore();
    throw new Error('the fake gh is not the gh on PATH');
  }
  return restore;
}
