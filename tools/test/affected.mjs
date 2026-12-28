// Which test files a change can affect. Conservative on purpose: running a test
// for nothing costs seconds, missing one costs a red CI.
//
// An edge is any quoted text that names a file of the repo, not only an import:
// many tests read a source file as text, or start it as a process. Tests that list
// folders can depend on anything, so they run on every change. What the graph
// cannot place falls back to the full suite, with the reason.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const TEST = /^server\/test\/[^/]+\.test\.mjs$/;
const CODE = /\.(?:m?js|jsx)$/;

// Everything depends on these.
const FULL = [
  /(?:^|\/)package(?:-lock)?\.json$/, /^config[^/]*\.json$/, /^\.gitattributes$/,
  /^tools\/test\//, /^server\/test\/tmp-guard\.mjs$/, /^server\/test\/fixtures\//,
];
// Files that may be named by no test without that being a surprise.
const NO_TEST_NEEDED = [
  /^docs\//, /^[^/]+\.md$/, /^LICENSE$/, /^\.gitignore$/, /^\.github\//,
  /^web\/test\//, /^web\/playwright\.config\.js$/,
];
// Dependencies no quoted text shows: [who depends, on what].
const HIDDEN = [
  ['server/src/prompts.js', /^server\/prompts\//],
  ['server/test/web-build.test.mjs', /^web\/(?:src|public)\/|^web\/(?:index\.html|vite\.config\.js)$/],
];
// Listing a folder, asking git for files, or `${name}.js` with no folder in sight.
const LISTS = /\b(?:readdir|readdirSync|opendir|opendirSync|globSync|cpSync)\s*\(|['"](?:ls-files|grep)['"]|[`]\$\{[^}`]*\}\.(?:m?js|jsx|css|md|ps1)[`]/;

const withoutCommentLines = (src) => src.replace(/^[ \t]*(?:\/\/|\/?\*).*$/gm, '');
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function edgesOf(file, src, all, byName) {
  const out = new Set();
  const dir = path.posix.dirname(file);
  // The lookahead tries every quote as an opening one, so an apostrophe in a text
  // cannot hide the path that follows it.
  for (const [, , raw] of src.matchAll(/(?=(['"`])((?:(?!\1)[^\n\\]){1,200})\1)/g)) {
    const text = raw.replace(/[?#].*$/, (m) => (m.includes('${') && m.includes('/') ? m : ''));
    if (/^\.\.?\//.test(text) && !text.includes('${')) {
      const at = path.posix.join(dir, text);
      const hit = [at, `${at}.js`, `${at}.jsx`, `${at}.mjs`, `${at}/index.js`, `${at}/index.jsx`].find((f) => all.has(f));
      if (hit) { out.add(hit); continue; }
    }
    const tail = text.replace(/^(?:\.\.?\/|\/)+/, '');
    if (!/\.\w+$/.test(tail) || /\s/.test(tail.replace(/\$\{[^}]*\}/g, ''))) continue;
    if (tail.includes('${')) {
      if (!tail.replace(/\$\{[^}]*\}/g, '').replace(/^\/+/, '').includes('/')) continue; // LISTS covers it
      const re = new RegExp(`(?:^|/)${tail.split(/\$\{[^}]*\}/).map(escape).join('.*')}$`);
      for (const f of all) if (re.test(f)) out.add(f);
    } else {
      for (const f of byName.get(path.posix.basename(tail)) ?? []) {
        if (f === tail || f.endsWith(`/${tail}`)) out.add(f);
      }
    }
  }
  return out;
}

/**
 * @param {object} o
 * @param {string[]} o.files every file of the repo, `/`-separated
 * @param {string[]} o.changed changed files, deleted ones included
 * @param {(file: string) => string} o.read
 * @returns {{ full: string|null, tests: string[] }} `full` is why everything must run
 */
export function selectAffected({ files, changed, read }) {
  const existing = new Set(files);
  const tests = files.filter((f) => TEST.test(f)).sort();
  if (!changed.length) return { full: null, tests: [] };
  const everything = changed.find((f) => FULL.some((re) => re.test(f)));
  if (everything) return { full: `${everything} affects every test`, tests };

  const all = new Set([...files, ...changed]); // a deleted file still has dependents
  const byName = new Map();
  for (const f of all) {
    const name = path.posix.basename(f);
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  const users = new Map([...all].map((f) => [f, new Set()]));
  const listing = [];
  for (const f of files) {
    if (!CODE.test(f)) continue;
    const src = withoutCommentLines(read(f));
    // tmp-guard lists the temp folder, and every test loads it.
    if (/^(?:server\/test|tools)\//.test(f) && !f.endsWith('/tmp-guard.mjs') && LISTS.test(src)) listing.push(f);
    for (const to of edgesOf(f, src, all, byName)) users.get(to).add(f);
  }
  for (const [from, on] of HIDDEN) {
    if (!existing.has(from)) continue;
    for (const f of all) if (on.test(f)) users.get(f).add(from);
  }

  const reach = (starts) => {
    const seen = new Set(starts);
    for (const f of seen) for (const u of users.get(f)) seen.add(u);
    return [...seen].filter((f) => TEST.test(f) && existing.has(f));
  };
  const picked = new Set(reach(listing));
  for (const f of changed) {
    const hit = reach([f]);
    if (!hit.length && !TEST.test(f) && !NO_TEST_NEEDED.some((re) => re.test(f))) {
      return { full: `no test is known to cover ${f}`, tests };
    }
    for (const t of hit) picked.add(t);
  }
  return { full: null, tests: [...picked].sort() };
}

/** `selectAffected` for the working tree of `root` against where it left `base`. */
export function affectedTests(root, base = 'origin/main') {
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const list = (...args) => git(...args).split('\0').filter(Boolean);
  const untracked = list('ls-files', '-z', '--others', '--exclude-standard');
  const known = [...new Set([...list('ls-files', '-z'), ...untracked])];
  let from;
  try {
    from = git('merge-base', base, 'HEAD').trim();
  } catch {
    return { full: `${base} cannot be compared with this branch`, tests: [], changed: [] };
  }
  const changed = [...new Set([...list('diff', '--name-only', '--no-renames', '-z', from), ...untracked])];
  const text = new Map();
  for (const f of known) {
    try { text.set(f, CODE.test(f) ? readFileSync(path.join(root, f), 'utf8') : ''); } catch { /* deleted */ }
  }
  return { ...selectAffected({ files: [...text.keys()], changed, read: (f) => text.get(f) }), changed };
}
