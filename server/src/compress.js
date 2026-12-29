import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

/**
 * Compression for the three things a board downloads: the web build, the task
 * list and the WebSocket. Only `node:zlib`, and only its asynchronous calls:
 * the work happens in the thread pool, never in the event loop.
 */
const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

/** Text files worth compressing. Anything else (fonts, images) goes out as it is. */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// Quality 9 and not 11: on the main bundle it is some 25 times faster for a
// result 8 % larger, and the first visitor waits for it.
const ENCODERS = {
  br: (body) => brotli(body, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  }),
  gzip: (body) => gzip(body, { level: 6 }),
  identity: async (body) => body,
};

// One entry per file and encoding. A build is about 100 files; the limit only
// drops what earlier builds left behind in a server that was never restarted.
const MAX_ENTRIES = 300;

// A file touched more recently than this may still be half written, however
// quiet it looks: a build can stall between two writes.
const SETTLED_MS = 10_000;

/** `br`, `gzip` or `identity`. Asked one by one: together, Express answers in the client's order (gzip first). */
const pickEncoding = (req) => ['br', 'gzip'].find((e) => req.acceptsEncodings(e)) ?? 'identity';

/**
 * URL path -> path inside the build, or null for anything that is not a plain
 * file name in plain folders. Backslash and colon are separators on Windows.
 */
function relativeFile(urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath); } catch { return null; }
  if (p === '/') return 'index.html';
  if (!p.startsWith('/') || /[\0\\:]/.test(p)) return null;
  const parts = p.slice(1).split('/');
  if (parts.some((s) => !s || s.startsWith('.'))) return null;   // '', '.', '..' and dotfiles
  return parts.join('/');
}

const versionOf = (st) => `${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}`;

/**
 * Whether the file has been left alone long enough to be taken for finished.
 * Both times count: a copy may restore an old mtime while it still writes. One
 * in the future (a clock that moved) counts as recent.
 */
const settled = (st) => st.size > 0 && Date.now() - Math.max(st.mtimeMs, st.ctimeMs) >= SETTLED_MS;

/**
 * Serves the files of `distDir`, the text ones compressed. Each is read the
 * first time somebody asks for it and kept in memory under its mtime and size,
 * so a web rebuilt under a running server is picked up. It always sends a
 * buffer it already holds: `express.static` announces the size it saw first,
 * and a build that writes meanwhile breaks the answer. Whatever is not a file
 * of the build goes to `next()`.
 */
export function staticAssets(distDir) {
  const root = path.resolve(distDir);
  const cache = new Map();   // `${encoding} ${rel}` -> { version, answer: Promise<{ body, encoding, whole }> }

  function load(rel, file, encoding, version) {
    const key = `${encoding} ${rel}`;
    const hit = cache.get(key);
    if (hit?.version === version) return hit.answer;
    const entry = { version };
    const forget = () => { if (cache.get(key) === entry) cache.delete(key); };
    entry.answer = (async () => {
      const raw = await fs.readFile(file);
      // Not the file that was asked about: a build is writing it. Good for this answer only.
      if (versionOf(await fs.stat(file)) !== version) {
        forget();
        return { body: raw, encoding: 'identity', whole: false };
      }
      return { body: await ENCODERS[encoding](raw), encoding, whole: true };
    })();
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
    entry.answer.catch(forget);
    return entry.answer;
  }

  return async function buildFiles(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const rel = relativeFile(req.path);
    if (!rel) return next();
    const ext = path.extname(rel).toLowerCase();
    const type = TYPES[ext];

    let st;
    let version;
    let answer;
    try {
      const file = path.join(root, rel);
      st = await fs.stat(file);
      if (!st.isFile()) return next();
      version = versionOf(st);
      answer = await load(rel, file, type && st.size > 0 ? pickEncoding(req) : 'identity', version);
    } catch {
      return next();   // missing, or gone while it was read
    }
    if (res.headersSent || res.destroyed) return undefined;

    const { body, encoding, whole } = answer;
    if (type) res.vary('Accept-Encoding');
    // The names under /assets/ carry a hash of their content, so a finished one
    // is good for a year. `private`: the page is behind the token, so no shared
    // cache should keep it.
    res.set('Cache-Control', whole && rel.startsWith('assets/') && settled(st)
      ? 'private, max-age=31536000, immutable'
      : 'no-cache');
    // A page of another port shares the board's cookie: it must not frame the board and steal clicks.
    if (ext === '.html') res.set('Content-Security-Policy', "frame-ancestors 'self'");
    if (whole) {
      res.set('ETag', `W/"${version}-${encoding}"`);
      if (req.fresh) return res.status(304).end();
    }
    if (type) res.set('Content-Type', type);
    else res.type(ext || 'application/octet-stream');
    res.set('Content-Length', String(body.length));
    if (encoding !== 'identity') res.set('Content-Encoding', encoding);
    return res.end(req.method === 'HEAD' ? undefined : body);
  };
}

/** Below this a compressed answer saves nothing worth the work. */
const JSON_MIN_BYTES = 1024;

/** `res.json(obj)` for large, always-changing answers: never stored, and gzipped when the client takes it. */
export async function sendJson(req, res, obj) {
  res.set('Cache-Control', 'no-store');
  res.vary('Accept-Encoding');
  const text = JSON.stringify(obj);
  res.type('json');
  if (text === undefined || Buffer.byteLength(text) < JSON_MIN_BYTES || !req.acceptsEncodings('gzip')) {
    return res.send(text);
  }
  let body;
  try {
    body = await gzip(text, { level: 5 });
  } catch {
    return res.headersSent || res.destroyed ? undefined : res.send(text);
  }
  if (res.headersSent || res.destroyed) return undefined;   // the client left meanwhile
  res.set('Content-Encoding', 'gzip');
  return res.send(body);
}

/**
 * `perMessageDeflate` of the WebSocket server. No context is kept between
 * messages: it would cost every open board its own zlib window. Two at a time,
 * so a broadcast leaves threads free for the disk.
 */
export const wsDeflate = {
  threshold: 8192,
  zlibDeflateOptions: { level: 3 },
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  concurrencyLimit: 2,
};
