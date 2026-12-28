/**
 * The accessibility check itself, run by Node on the machine of the task: the
 * board writes this file next to its `job.json` and starts it through `npx`,
 * which supplies axe-core and the Playwright of Browser QA (see `a11y.js`).
 * It imports nothing of the board. It only opens pages and reads them: no
 * clicks, no forms, no session. Answers in `raw.json`; `A11Y n/total` lines
 * say how far it is.
 */
import { readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const PAGE_MS = 30_000;
const MAX_SHOTS = 60;
const SIZES = {
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 } },
};
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

const fail = (code, message) => Object.assign(new Error(message), { code });
const firstLine = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 300);

/** `npx -p` puts the packages' `.bin` first on PATH: the packages are next to it. */
function toolbox() {
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    if (!/node_modules[\\/]\.bin[\\/]?$/.test(dir)) continue;
    try {
      const require = createRequire(path.join(realpathSync(path.dirname(dir)), 'x.js'));
      return { axe: require.resolve('axe-core'), chromium: require('playwright-core').chromium };
    } catch { /* another project's .bin */ }
  }
  throw fail('a11y_tools', 'axe-core or Playwright could not be loaded');
}

/** The installed Chrome first, as Browser QA does; always headless, with a profile of its own. */
async function openBrowser(chromium) {
  const why = [];
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ headless: true, ...(channel && { channel }) }); } catch (e) { why.push(firstLine(e)); }
  }
  throw fail('a11y_no_browser', why.join(' | '));
}

const selectorOf = (target) => target.map((t) => (Array.isArray(t) ? t.join(' >>> ') : t)).join(' >>> ');

function nodeOf(node) {
  const checks = [...node.any, ...node.all, ...node.none];
  const colour = checks.find((c) => c.data?.fgColor && c.data?.bgColor)?.data;
  return {
    selector: selectorOf(node.target),
    html: node.html.slice(0, 300),
    messages: [...new Set(checks.map((c) => c.message).filter(Boolean))].slice(0, 4),
    ...(colour && {
      contrast: { fg: colour.fgColor, bg: colour.bgColor, ratio: colour.contrastRatio, needed: parseFloat(colour.expectedContrastRatio) || null },
    }),
  };
}

const ruleOf = (r) => ({
  id: r.id, impact: r.impact ?? null, tags: r.tags, helpUrl: r.helpUrl, nodes: r.nodes.map(nodeOf),
});

/** The element with a red frame and what surrounds it; null when it cannot be shown. */
async function shoot(page, selector, file) {
  if (selector.includes('>>>') || /^(html|body|head|:root)\b[^ ]*$/.test(selector)) return null;
  try {
    const el = page.locator(`css=${selector}`).first();
    await el.scrollIntoViewIfNeeded({ timeout: 1500 });
    const box = await el.boundingBox({ timeout: 1500 });
    if (!box || box.width < 1 || box.height < 1) return null;
    const { width, height } = page.viewportSize();
    const x = Math.max(0, Math.min(box.x - 32, width - 40));
    const y = Math.max(0, Math.min(box.y - 32, height - 40));
    const clip = { x, y, width: Math.min(width - x, Math.min(box.width + 64, 640)), height: Math.min(height - y, Math.min(box.height + 64, 360)) };
    const before = await el.evaluate((n) => {
      const old = n.getAttribute('style');
      n.style.setProperty('outline', '3px solid #d7263d', 'important');
      n.style.setProperty('outline-offset', '2px', 'important');
      return old;
    });
    try {
      await page.screenshot({ path: file, clip, timeout: 5000 });
    } finally {
      await el.evaluate((n, old) => { if (old === null) n.removeAttribute('style'); else n.setAttribute('style', old); }, before);
    }
    return path.basename(file);
  } catch { return null; }
}

/** What each rule asks for, in every language of the board that axe-core speaks. */
function helpsOf(tools, read, pages) {
  const english = new Map(createRequire(tools.axe)(tools.axe).getRules().map((r) => [r.ruleId, r.help]));
  const tables = ['es', 'fr', 'de'].map((lang) => [lang, read(lang)?.rules ?? {}]);
  const ids = new Set(pages.flatMap((p) => [...(p.violations ?? []), ...(p.incomplete ?? [])]).map((r) => r.id));
  return Object.fromEntries([...ids].map((id) => [id, Object.fromEntries([
    ['en', english.get(id)], ...tables.map(([lang, rules]) => [lang, rules[id]?.help]),
  ].filter(([, text]) => text))]));
}

const settle = async (page) => {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); // a page that never rests
  await page.waitForTimeout(300);
};

async function inspect(page, axeSource, locale) {
  await settle(page);
  for (const frame of page.frames()) {
    await frame.evaluate(axeSource).catch(() => {}); // a frame that went away or refuses scripts
  }
  if (locale) await page.evaluate((l) => window.axe.configure({ locale: l }), locale);
  return page.evaluate((tags) => window.axe.run(document, {
    runOnly: { type: 'tag', values: tags }, rules: { 'target-size': { enabled: true } }, resultTypes: ['violations', 'incomplete'],
  }), TAGS);
}

const inTime = (work, ms) => {
  let timer;
  return Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new Error('the page took too long to examine')), ms); })]).finally(() => clearTimeout(timer));
};

const LOGIN_PATH = /(log-?in|sign-?in|auth|sso|acceso|entrar|connexion|anmeld)/i;
/** A path without its queries, a `#/route` included. */
const screenOf = (p) => { const [at, hash = ''] = p.split('#'); return `${at.split('?')[0]}#${/^!?\//.test(hash) ? hash.split('?')[0] : ''}`.replace(/#\/?$/, ''); };
const pathOf = (url) => { const u = new URL(url); return `${u.pathname}${u.search}${u.hash}`; };

async function checkPage(browser, job, target, size, ctx) {
  const out = { page: target.page, size, outcome: 'ok' };
  const context = await browser.newContext({ ...SIZES[size], locale: job.language, reducedMotion: 'reduce', ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    const answer = await page.goto(target.url, { waitUntil: 'load', timeout: PAGE_MS });
    if (answer && answer.status() >= 400) return { ...out, outcome: 'http', detail: String(answer.status()) };
    await settle(page);
    const landed = pathOf(page.url());
    const asksPassword = await page.locator('input[type="password"]:visible').count() > 0;
    // A redirect may leave the application, even to the same path elsewhere: that site is not examined.
    const left = () => new URL(page.url()).origin !== new URL(target.url).origin;
    const outside = () => ({ page: target.page, size, outcome: asksPassword || LOGIN_PATH.test(page.url()) ? 'login' : 'outside', landed: page.url() });
    if (left()) return outside();
    if (screenOf(landed) !== screenOf(pathOf(target.url))) {
      out.landed = landed;
      if (asksPassword) return { ...out, outcome: 'login' };
    } else if (asksPassword && !LOGIN_PATH.test(landed)) out.signIn = true;
    // A dev server may reload the page once while it prepares its modules.
    const look = () => inTime(inspect(page, ctx.axeSource, ctx.locale), PAGE_MS * 2);
    const found = await look().catch((e) => { if (left()) return null; if (/context was destroyed|navigation/i.test(e.message)) return look(); throw e; });
    if (left()) return outside(); // it went away by itself while it was being looked at
    out.violations = found.violations.map(ruleOf);
    out.incomplete = found.incomplete.map(ruleOf);
    // One capture per rule and colour pair of each page and size.
    for (const rule of out.violations) {
      const seen = new Set();
      for (const node of rule.nodes) {
        const colours = node.contrast ? `${node.contrast.fg}/${node.contrast.bg}` : '';
        if (seen.has(colours) || ctx.shots >= MAX_SHOTS) continue;
        seen.add(colours);
        // What was found still counts; a picture of another site does not.
        if (left()) return out;
        const shot = await shoot(page, node.selector, `shot-${ctx.shots + 1}.png`);
        if (left()) { if (shot) rmSync(shot, { force: true }); return out; }
        if (shot) { node.shot = shot; ctx.shots += 1; }
      }
    }
    return out;
  } catch (e) {
    return { page: target.page, size, outcome: 'error', detail: firstLine(e) };
  } finally {
    await context.close().catch(() => {});
  }
}

const job = JSON.parse(readFileSync('job.json', 'utf8'));
let result;
let browser;
try {
  const tools = toolbox();
  const read = (lang) => { try { return JSON.parse(readFileSync(path.join(path.dirname(tools.axe), 'locales', `${lang}.json`), 'utf8')); } catch { return null; } };
  const ctx = { axeSource: readFileSync(tools.axe, 'utf8'), locale: read(job.language), shots: 0 };
  browser = await openBrowser(tools.chromium);
  const pages = [];
  const total = job.targets.length * job.sizes.length;
  const deadline = Date.now() + job.timeoutMs;
  for (const target of job.targets) {
    for (const size of job.sizes) {
      console.log(`A11Y ${pages.length}/${total}`);
      pages.push(Date.now() > deadline
        ? { page: target.page, size, outcome: 'timeout' }
        : await checkPage(browser, job, target, size, ctx));
    }
  }
  result = { ok: true, axe: createRequire(tools.axe)('axe-core/package.json').version, browser: browser.version(), helps: helpsOf(tools, read, pages), pages };
} catch (e) {
  result = { ok: false, code: e.code ?? 'a11y_failed', message: firstLine(e) };
} finally {
  await browser?.close().catch(() => {});
}
writeFileSync('raw.json', JSON.stringify(result));
