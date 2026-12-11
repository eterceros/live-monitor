/**
 * What the watched repository says about the shape of its pull requests.
 *
 * Two things are looked up, both in the project's **main checkout**
 * (`repoPath`), never in a task's worktree: a session working in the worktree
 * can edit any file there, and the text that describes how its PR body is
 * judged must not be something it can rewrite (same rule as
 * `project-context.js`).
 *
 * - The PR templates, in GitHub's standard locations: a single
 *   `pull_request_template.md` or a `PULL_REQUEST_TEMPLATE/` folder with
 *   several, in the repository root, in `.github/` or in `docs/`. File and
 *   folder names are matched without regard to case.
 * - The contributor and agent guides (`AGENTS.md`, `CLAUDE.md`,
 *   `CONTRIBUTING*`) that exist, as relative paths. Only the names are
 *   returned: the guides have no size limit and the agent reads them itself.
 *
 * Nothing here is keyed to one project or one file name beyond GitHub's own
 * conventions. Answers are cached by `mtimeMs` of every file involved, so
 * editing a template shows up on the next render without a restart.
 *
 * @module pr-template
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { scanMarkdown } from './prbody.js';

/** Where GitHub looks for templates and guides, relative to the checkout. */
const LOCATIONS = ['', '.github', 'docs'];

/** Longest template text handed back, in characters. */
export const MAX_TEMPLATE_CHARS = 8 * 1024;

const TEMPLATE_FILE = /^pull_request_template\.md$/i;
const TEMPLATE_DIR = /^pull_request_template$/i;
const GUIDE_FILE = /^(?:agents\.md|claude\.md|contributing(?:\.[a-z0-9]+)?)$/i;

/** `dir` -> its entries, or `[]` when it cannot be read. */
function entries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return -1;
  }
}

/** Paths (relative, forward slashes) of every template file under `repoPath`. */
function templateFiles(repoPath) {
  const found = [];
  for (const loc of LOCATIONS) {
    const base = path.join(repoPath, loc);
    for (const entry of entries(base)) {
      const rel = [loc, entry.name].filter(Boolean).join('/');
      if (TEMPLATE_FILE.test(entry.name) && isFile(path.join(base, entry.name))) {
        found.push(rel);
      } else if (TEMPLATE_DIR.test(entry.name)) {
        const names = entries(path.join(base, entry.name))
          .filter((e) => /\.md$/i.test(e.name) && isFile(path.join(base, entry.name, e.name)))
          .map((e) => e.name)
          .sort();
        for (const name of names) found.push(`${rel}/${name}`);
      }
    }
  }
  return found;
}

/** Cache: repoPath -> { key, value }, where key lists every file with its mtime. */
const templateCache = new Map();

/**
 * The PR templates of a repository.
 *
 * @param {{repoPath?: string}} [options] the project's **main checkout**.
 * @returns {{path: string, text: string, headings: {level: number, title: string}[]}[]}
 *   `path` is relative to the checkout; `text` is capped at
 *   {@link MAX_TEMPLATE_CHARS}; `headings` are those of the whole file, outside
 *   code blocks and HTML comments. `[]` when there is none.
 */
export function prTemplatesFor({ repoPath } = {}) {
  if (typeof repoPath !== 'string' || repoPath === '') return [];

  const files = templateFiles(repoPath);
  if (!files.length) {
    templateCache.delete(repoPath);
    return [];
  }
  const key = files.map((rel) => `${rel}@${mtimeOf(path.join(repoPath, rel))}`).join('|');
  const cached = templateCache.get(repoPath);
  if (cached && cached.key === key) return cached.value;

  const value = [];
  for (const rel of files) {
    let raw;
    try {
      raw = readFileSync(path.join(repoPath, rel), 'utf8');
    } catch {
      continue;   // vanished or unreadable: leave it out
    }
    const headings = scanMarkdown(raw).headings.map((h) => {
      const m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(h.title);
      return { level: m ? m[1].length : 0, title: m ? m[2] : h.title };
    });
    value.push({ path: rel, text: raw.slice(0, MAX_TEMPLATE_CHARS), headings });
  }
  templateCache.set(repoPath, { key, value });
  return value;
}

/**
 * The contributor and agent guides that exist in a repository.
 *
 * @param {{repoPath?: string}} [options] the project's **main checkout**.
 * @returns {string[]} relative paths, forward slashes, in a stable order.
 */
export function guideFilesFor({ repoPath } = {}) {
  if (typeof repoPath !== 'string' || repoPath === '') return [];
  const found = [];
  for (const loc of LOCATIONS) {
    const base = path.join(repoPath, loc);
    const names = entries(base)
      .filter((e) => GUIDE_FILE.test(e.name) && isFile(path.join(base, e.name)))
      .map((e) => e.name)
      .sort();
    for (const name of names) found.push([loc, name].filter(Boolean).join('/'));
  }
  return found;
}
