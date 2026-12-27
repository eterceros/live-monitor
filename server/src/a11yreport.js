/**
 * The accessibility check, without its browser: which pages it opens, and how
 * what axe-core found becomes something to read — one entry per cause, the
 * worst first, compared with the run before. Pure: data in, data out.
 *
 * It never adds up to a score or a verdict: an automatic check sees only part
 * of the problems, so «none found» must not read as «accessible».
 */

export const MAX_PAGES = 20;
export const SIZES = ['phone', 'desktop'];
/** Places of one cause sent to the page; the rest are a number. */
export const MAX_PLACES = 12;
const IMPACTS = ['critical', 'serious', 'moderate', 'minor'];

const refuse = (code, message, detail) => Object.assign(new Error(message), { code, status: 400, detail });

/** The service a bare path belongs to: the one that serves pages, else the first. */
export function mainService(services) {
  const isWeb = (s) => /(^|[^a-z])(web|front(end)?|ui|client|site|app)([^a-z]|$)/i.test(s.label ?? '');
  return services.find(isWeb) ?? services.find((s) => /hfs/i.test(s.label ?? '')) ?? services[0] ?? null;
}

/** Slashes and backslashes at the start are one: `//host/x` is another site when resolved. */
const pathOf = (u) => `${u.pathname.replace(/^[\\/]+/, '/')}${u.search}${/^#!?\//.test(u.hash) ? u.hash : ''}`;

/** `at` inside a service, or null when it would leave it. */
function addressIn(service, at) {
  const base = new URL(service.localUrl ?? service.url);
  const url = new URL(at, base);
  return url.origin === base.origin ? url.href : null;
}

/** A full address is matched by its port: the person's browser may reach the machine by another name. */
function serviceAt(url, services) {
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return services.find((s) => String(s.port) === port) ?? null;
}

/**
 * The pages to open, from what the person wrote (one per line: `/path`, or the
 * full address of a page of this task's application). Never another site.
 * @returns {{ page: string, url: string }[]} `page` names it across runs: a
 *   path, with the service in front when it is not the main one.
 */
export function targetsOf(lines, services) {
  const main = mainService(services);
  const out = new Map();
  for (const raw of (Array.isArray(lines) ? lines : []).map((l) => String(l).trim()).filter(Boolean)) {
    let url;
    let service = main;
    try {
      if (/^https?:\/\//i.test(raw)) {
        url = new URL(raw);
        service = serviceAt(url, services);
      } else url = new URL(`http://app/${raw.replace(/^\/+/, '')}`);
    } catch { throw refuse('a11y_bad_page', `not a page address: ${raw}`, raw); }
    if (!service) throw refuse('a11y_foreign_page', `not a page of this task's application: ${raw}`, raw);
    const at = pathOf(url);
    const address = addressIn(service, at);
    if (!address) throw refuse('a11y_foreign_page', `not a page of this task's application: ${raw}`, raw);
    const page = service === main ? at : `${service.label}: ${at}`;
    out.set(page, { page, url: address });
  }
  if (!out.size) throw refuse('a11y_no_pages', 'no pages to check');
  if (out.size > MAX_PAGES) throw refuse('a11y_too_many_pages', `more than ${MAX_PAGES} pages`, String(MAX_PAGES));
  return [...out.values()];
}

/**
 * The pages the last Browser QA opened: the `goto` of its spec and the
 * addresses its live browser went to (`log`, the lines of the phase). A port
 * of an earlier start of the app counts as the main service.
 */
export function visitedPages({ spec = '', log = [], services = [] }) {
  const main = mainService(services);
  const found = [
    ...[...String(spec).matchAll(/\.goto\(\s*(['"`])([^'"`$]+)\1/g)].map((m) => m[2]),
    ...log.flatMap((line) => (/browser_navigate\b/.test(line) ? line.match(/https?:\/\/[^\s"'`}\])]+/g) ?? [] : [])),
  ];
  const out = new Set();
  for (const raw of found) {
    try {
      const full = /^https?:/i.test(raw);
      const url = new URL(full ? raw : `http://app/${raw.replace(/^\/+/, '')}`);
      if (full && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname) && !services.some((s) => s.host === url.hostname)) continue;
      const service = full ? serviceAt(url, services) : main;
      const at = service && service !== main ? addressIn(service, pathOf(url)) : pathOf(url);
      if (at) out.add(at);
    } catch { /* not an address */ }
  }
  return [...out].slice(0, MAX_PAGES);
}

/** `wcag143` → `1.4.3`, `wcag2411` → `2.4.11`. */
export const criteriaOf = (tags) => (tags ?? []).map((t) => /^wcag(\d)(\d)(\d{1,2})$/.exec(t)).filter(Boolean).map((m) => m.slice(1).join('.'));

/** The same problem in the same place, whatever the size and the run. */
const placeKey = (rule, page, selector) => `${rule}\n${page}\n${selector}`;
const contrastKey = (c) => (c ? `${c.fg}/${c.bg}` : '');

/** Violations (or doubts) of every page and size, as causes with their places. */
function causesOf(pages, field) {
  const causes = new Map();
  for (const p of pages) {
    for (const rule of p[field] ?? []) {
      for (const node of rule.nodes) {
        const key = `${rule.id}|${contrastKey(node.contrast)}`;
        if (!causes.has(key)) {
          causes.set(key, {
            key, rule: rule.id, impact: rule.impact, helpUrl: rule.helpUrl, criteria: criteriaOf(rule.tags),
            bestPractice: (rule.tags ?? []).includes('best-practice'), contrast: node.contrast ?? null, places: new Map(),
          });
        }
        const cause = causes.get(key);
        if (IMPACTS.indexOf(rule.impact) >= 0 && IMPACTS.indexOf(rule.impact) < IMPACTS.indexOf(cause.impact)) cause.impact = rule.impact;
        const at = placeKey(rule.id, p.page, node.selector);
        const place = cause.places.get(at)
          ?? { key: at, page: p.page, selector: node.selector, html: node.html, messages: node.messages ?? [], sizes: [], shot: null };
        if (!place.sizes.includes(p.size)) place.sizes.push(p.size);
        place.shot ??= node.shot ?? null;
        cause.places.set(at, place);
      }
    }
  }
  const rank = (c) => { const i = IMPACTS.indexOf(c.impact); return i < 0 ? IMPACTS.length : i; };
  return [...causes.values()].map((c) => ({ ...c, places: [...c.places.values()] }))
    .sort((a, b) => rank(a) - rank(b) || Number(a.bestPractice) - Number(b.bestPractice) || b.places.length - a.places.length || a.key.localeCompare(b.key));
}

/** Pages opened at every size asked: only these can say a problem is gone. */
function completePages(pages, sizes) {
  const ok = new Map();
  for (const p of pages) if (p.outcome === 'ok') ok.set(p.page, [...(ok.get(p.page) ?? []), p.size]);
  return new Set([...ok].filter(([, seen]) => sizes.every((s) => seen.includes(s))).map(([page]) => page));
}

/**
 * The report of one run. `previous` is the report before it, or null.
 * `status` of a place: `new`, `same`, or null when its page has nothing to be
 * compared with. `solved` are places of the previous run that are gone from a
 * page both runs checked in full.
 */
export function buildReport({ id, at, raw, sizes = SIZES, previous = null }) {
  const causes = causesOf(raw.pages, 'violations');
  const complete = completePages(raw.pages, sizes);
  const before = previous ? new Map(previous.causes.flatMap((c) => c.places.map((p) => [p.key, { rule: c.rule, ...p }]))) : new Map();
  const compared = new Set([...complete].filter((p) => previous?.complete.includes(p)));
  const places = causes.flatMap((c) => c.places.map((place) => ({ rule: c.rule, place })));
  const gone = new Map(before);
  const counts = { new: 0, same: 0, solved: 0 };
  // Selectors count positions: something added above moves the element, not the
  // problem. So the same element in the same place is matched first, then the
  // same element elsewhere on the page, and last the same place rewritten.
  const passes = [
    (was, now) => was.key === now.key && was.html === now.html,
    (was, now) => was.html === now.html,
    (was, now) => was.key === now.key,
  ];
  for (const isSame of passes) {
    for (const { rule, place } of places) {
      if (place.status) continue;
      const match = [...gone].find(([, was]) => was.rule === rule && was.page === place.page && isSame(was, place));
      if (match) { gone.delete(match[0]); place.status = 'same'; }
    }
  }
  for (const { place } of places) {
    place.status ??= compared.has(place.page) ? 'new' : null;
    if (place.status) counts[place.status] += 1;
  }
  const solved = new Map();
  for (const was of gone.values()) {
    if (!compared.has(was.page)) continue;
    counts.solved += 1;
    if (!solved.has(was.rule)) solved.set(was.rule, { rule: was.rule, places: [] });
    solved.get(was.rule).places.push({ page: was.page, selector: was.selector });
  }
  return {
    id, at, axe: raw.axe, browser: raw.browser, sizes,
    helps: { ...Object.fromEntries([...solved.keys()].map((r) => [r, previous.helps?.[r]]).filter(([, h]) => h)), ...raw.helps },
    pages: raw.pages.map(({ violations, incomplete, ...p }) => p),
    complete: [...complete],
    causes,
    review: causesOf(raw.pages, 'incomplete'),
    solved: [...solved.values()],
    comparison: previous ? { with: previous.id, at: previous.at, pages: [...compared], ...counts } : null,
  };
}

/** What travels to the page: the places of each cause capped, their number kept. */
export function publicReport(report) {
  if (!report) return null;
  const cap = (list) => list.map(({ places, ...c }) => ({
    ...c, total: places.length, places: places.slice(0, MAX_PLACES).map(({ key, ...p }) => p),
    ...(places.some((p) => p.status) && { fresh: places.filter((p) => p.status === 'new').length }),
  }));
  const { complete, ...rest } = report;
  return { ...rest, causes: cap(report.causes), review: cap(report.review), solved: cap(report.solved) };
}
