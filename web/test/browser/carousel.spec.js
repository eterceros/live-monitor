import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// The full-screen evidence viewer of the Browser QA panel, on a desktop and on
// a touch phone. `SHOTS=1` also writes screenshots.
const SHOTS = process.env.SHOTS
  ? 'C:/Users/edson/AppData/Local/Temp/claude/s/696587227247/scratchpad/shots' : null;
const WEBM = readFileSync(new URL('./carousel.webm', import.meta.url));

const STEPS = [
  { id: 's1', scenario: 'Sign in', what: 'Open the form', expect: 'The form shows' },
  { id: 's2', scenario: 'Sign in', what: 'Read the terms', expect: 'The terms are complete' },
  { id: 's3', scenario: 'Checkout', what: 'Pay the order', expect: 'A receipt appears' },
  { id: 's4', scenario: 'Checkout', what: 'Get the email', expect: 'The email arrives' },
];
const RESULTS = [
  { id: 's1', status: 'pass', note: 'Form shown' },
  { id: 's2', status: 'pass', note: 'Terms complete' },
  { id: 's3', status: 'fail', note: 'No receipt after paying' },
  { id: 's4', status: 'unverified', note: 'No mailbox to look into' },
];
// Listed out of order on purpose: the viewer walks the plan.
const EVIDENCE = [
  { path: 'loose.png', name: 'loose.png', kind: 'image' },
  { path: 's4.png', name: 's4.png', kind: 'image', steps: ['s4'] },
  { path: 's3.png', name: 's3.png', kind: 'image', steps: ['s3'] },
  { path: 'signin.webm', name: 'signin.webm', kind: 'video', steps: ['s1', 's2'] },
  { path: 'tall.png', name: 'tall.png', kind: 'image', steps: ['s2'] },
  { path: 's1.png', name: 's1.png', kind: 'image', steps: ['s1'] },
];
const ORDER = ['s1.png', 'tall.png', 'signin.webm', 's3.png', 's4.png', 'loose.png'];

// SVG served under the .png name: the <img> goes by the content type.
function picture(name) {
  const [w, h] = name === 'tall.png' ? [1280, 7000] : [1280, 800];
  const rows = Array.from({ length: Math.floor(h / 200) }, (_, i) => (
    `<rect x="60" y="${i * 200 + 120}" width="1160" height="140" rx="12" fill="hsl(${i * 37} 45% 82%)"/>`
    + `<text x="90" y="${i * 200 + 205}" font-size="44" font-family="sans-serif">${name} · row ${i + 1}</text>`)).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#f4f4f6"/>${rows}</svg>`;
}

async function open(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('hfsmon-lang', '"en"'));
  await mockSocket(page);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    const file = pathname.split('/qa/evidence/')[1];
    if (file?.endsWith('.webm')) {
      // Ranges, or Chromium cannot seek.
      const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '');
      const from = m ? Number(m[1]) : 0;
      const to = m && m[2] ? Number(m[2]) : WEBM.length - 1;
      return route.fulfill({
        status: m ? 206 : 200, contentType: 'video/webm', body: WEBM.subarray(from, to + 1),
        headers: { 'accept-ranges': 'bytes', ...(m ? { 'content-range': `bytes ${from}-${to}/${WEBM.length}` } : {}) },
      });
    }
    if (file) return route.fulfill({ contentType: 'image/svg+xml', body: picture(file) });
    if (pathname.endsWith('/qa')) {
      return route.fulfill({ json: {
        globalOn: true,
        qa: {
          ui: true, runId: 'r1', plan: { steps: STEPS }, evidence: EVIDENCE,
          results: { steps: RESULTS, verdict: 'fail', counts: { failed: 1, unverified: 1 }, summary: 'Payment is broken.' },
        },
      } });
    }
    return route.fulfill({ json: {} });
  });
  // A page before this one, so a Back that goes too far is seen.
  await page.goto('/test/browser/carousel.html?before');
  await page.goto('/test/browser/carousel.html');
  await expect(page.locator('[data-ev="s1.png"]')).toBeVisible();
  return errors;
}

const viewer = (page) => page.locator('.qac');
const count = (page) => page.locator('.qac-count');
const shown = (page) => page.locator('.qac-stage img, .qac-stage video');
const at = async (page, name) => {
  await expect(count(page)).toHaveText(`${ORDER.indexOf(name) + 1} / ${ORDER.length}`);
  await expect(shown(page)).toHaveAttribute('src', new RegExp(`/qa/evidence/${name.replace('.', '\\.')}\\?`));
};
const openOn = async (page, name) => {
  await page.locator(`[data-ev="${name}"]`).first().click();
  await expect(viewer(page)).toBeVisible();
  await at(page, name);
  if (!name.endsWith('webm')) await expect(shown(page)).toHaveAttribute('style', /width/);
};
const stageBox = (page) => page.locator('.qac-stage').boundingBox();
const point = async (page, fx, fy = 0.5) => {
  const b = await stageBox(page);
  return { x: b.x + b.width * fx, y: b.y + b.height * fy };
};
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/qac-${name}.png` }); };
const onHarness = async (page) => {
  await expect(page).toHaveURL(/carousel\.html$/);
  await expect(page.locator('.subpanel-qa')).toBeVisible();
};

/** A one- or two-finger gesture through CDP, so touch-action and pointer events are real. */
async function fingers(page, from, to, steps = 8) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map((p, id) => ({ ...p, id })) });
  await send('touchStart', from);
  for (let k = 1; k <= steps; k++) {
    await send('touchMove', from.map((p, i) => ({ x: p.x + (to[i].x - p.x) * k / steps, y: p.y + (to[i].y - p.y) * k / steps })));
  }
  await send('touchEnd', []);
  await cdp.detach();
}

/** Where the scroll comes to rest: a flick keeps moving after the finger lifts. */
const restingTop = (scroller) => scroller.evaluate((n) => new Promise((resolve) => {
  let last = n.scrollTop;
  let still = 0;
  const frame = () => {
    still = n.scrollTop === last ? still + 1 : 0;
    last = n.scrollTop;
    if (still >= 15) resolve(last);
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}));

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
for (const [mode, options] of [['desktop', {}], ['phone', PHONE]]) {
  const phone = mode === 'phone';
  test.describe(mode, () => {
    test.use(options);
    const tap = async (page, fx, fy) => {
      const p = await point(page, fx, fy);
      if (phone) await page.touchscreen.tap(p.x, p.y);
      else await page.mouse.click(p.x, p.y);
    };
    const drag = async (page, a, b) => {
      const from = await point(page, ...a);
      const to = await point(page, ...b);
      if (phone) return fingers(page, [from], [to]);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await page.mouse.up();
    };

    test('opens from a thumbnail, walks the plan order, closes with Escape and focus returns', async ({ page }) => {
      const errors = await open(page);
      await shot(page, `${mode}-panel`);
      await openOn(page, 's1.png');
      await expect(page.locator('.qac-thumb')).toHaveCount(ORDER.length);
      await expect(page.locator('.qac-status')).toContainText('Passed');
      await shot(page, `${mode}-open`);

      await page.keyboard.press('ArrowLeft');
      await expect(page.locator('.qac-notice')).toHaveText('First evidence');
      await page.keyboard.press('ArrowRight');
      await at(page, 'tall.png');
      await page.keyboard.press('ArrowRight');
      await at(page, 'signin.webm');
      await page.keyboard.press('End');
      await at(page, 'loose.png');
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('.qac-notice')).toHaveText('Last evidence');
      await page.keyboard.press('Home');
      await at(page, 's1.png');
      const arrows = page.locator('.qac-arrow');
      if (phone) {
        await expect(arrows.first()).toBeHidden();
      } else {
        await page.locator('.qac-next').click();
        await at(page, 'tall.png');
        await page.locator('.qac-prev').click();
        await at(page, 's1.png');
        await expect(page.locator('.qac-prev')).toBeDisabled();
      }
      await page.keyboard.press('i');
      await expect(page.locator('.qac-details')).toContainText('The form shows');
      await shot(page, `${mode}-details`);

      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await expect(viewer(page)).toHaveCount(0);
      await expect(page.locator('[data-ev="tall.png"]')).toBeFocused();
      await expect.poll(() => page.evaluate(() => Boolean(window.history.state?.qaViewer))).toBe(false);
      await onHarness(page);
      expect(errors).toEqual([]);
    });

    test('Back closes the viewer and stays on the page; so does the close button', async ({ page }) => {
      const errors = await open(page);
      await openOn(page, 's3.png');
      await page.goBack();
      await expect(viewer(page)).toHaveCount(0);
      await onHarness(page);
      await expect(page.locator('[data-ev="s3.png"]')).toBeFocused();
      await openOn(page, 's3.png');
      await page.locator('.qac-close').click();
      await expect(viewer(page)).toHaveCount(0);
      await onHarness(page);
      expect(errors).toEqual([]);
    });

    test('closing twice in a row does not leave the page', async ({ page }) => {
      await open(page);
      await openOn(page, 's1.png');
      // Two Escapes before the first history.back() has landed (a double press).
      await page.evaluate(() => {
        for (let k = 0; k < 2; k++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      await expect(viewer(page)).toHaveCount(0);
      await page.waitForTimeout(500);
      await onHarness(page);
    });

    test('side quarters walk, the middle hides the bars', async ({ page }) => {
      const errors = await open(page);
      await openOn(page, 's3.png');
      await tap(page, 0.9);
      await at(page, 's4.png');
      await page.waitForTimeout(350);
      await tap(page, 0.1);
      await at(page, 's3.png');
      await page.waitForTimeout(350);
      await tap(page, 0.5);
      await expect(viewer(page)).toHaveClass(/is-bare/);
      await expect(page.locator('.qac-top')).toBeHidden();
      await at(page, 's3.png');
      await shot(page, `${mode}-bare`);
      await page.waitForTimeout(350);
      await tap(page, 0.5);
      await expect(page.locator('.qac-top')).toBeVisible();
      expect(errors).toEqual([]);
    });

    test('swipes left and right walk, swipe down closes', async ({ page }) => {
      const errors = await open(page);
      await openOn(page, 's3.png');
      await drag(page, [0.8, 0.5], [0.2, 0.5]);
      await at(page, 's4.png');
      await drag(page, [0.2, 0.5], [0.8, 0.5]);
      await at(page, 's3.png');
      await drag(page, [0.5, 0.2], [0.5, 0.8]);
      await expect(viewer(page)).toHaveCount(0);
      await onHarness(page);
      await expect(page.locator('[data-ev="s3.png"]')).toBeFocused();
      expect(errors).toEqual([]);
    });

    test('zoomed, the side zones and swipes do not walk', async ({ page }) => {
      const errors = await open(page);
      await openOn(page, 's3.png');
      const before = (await shown(page).boundingBox()).width;
      await page.locator('[aria-label="Zoom in"]').click();
      await expect.poll(async () => (await shown(page).boundingBox()).width).toBeGreaterThan(before * 1.4);
      await shot(page, `${mode}-zoomed`);
      await tap(page, 0.9);
      await page.waitForTimeout(350);
      await tap(page, 0.1);
      await drag(page, [0.8, 0.5], [0.2, 0.5]);
      await drag(page, [0.5, 0.2], [0.5, 0.8]);
      await at(page, 's3.png');
      await expect(viewer(page)).toBeVisible();
      await page.keyboard.press('0');
      await expect(viewer(page)).not.toHaveClass(/is-zoomed/);
      // Double tap in the middle zooms, and again returns.
      await page.waitForTimeout(350);
      await tap(page, 0.5);
      await tap(page, 0.5);
      await expect(viewer(page)).toHaveClass(/is-zoomed/);
      await page.waitForTimeout(350);
      await tap(page, 0.5);
      await tap(page, 0.5);
      await expect(viewer(page)).not.toHaveClass(/is-zoomed/);
      if (phone) {
        const mid = await point(page, 0.5);
        const pair = (d) => [{ x: mid.x - d, y: mid.y }, { x: mid.x + d, y: mid.y }];
        await fingers(page, pair(30), pair(90));
        await expect(viewer(page)).toHaveClass(/is-zoomed/);
        await fingers(page, pair(150), pair(20));
        await expect(viewer(page)).not.toHaveClass(/is-zoomed/);
      }
      expect(errors).toEqual([]);
    });

    test('a tall capture fits the width, the toggle shows it whole, and it scrolls', async ({ page }) => {
      const errors = await open(page);
      await openOn(page, 'tall.png');
      const stage = await stageBox(page);
      const fitted = Math.min(stage.width, 1100);
      const width = async () => (await shown(page).boundingBox()).width;
      await expect.poll(width).toBeCloseTo(fitted, -0.5);
      await shot(page, `${mode}-tall`);
      // A drag up reads further; the drag back down scrolls instead of closing.
      const top = () => page.locator('.qac-scroll').evaluate((n) => n.scrollTop);
      await drag(page, [0.5, 0.8], [0.5, 0.2]);
      await expect.poll(top).toBeGreaterThan(100);
      await drag(page, [0.5, 0.2], [0.5, 0.5]);
      await expect(viewer(page)).toBeVisible();
      await page.getByRole('button', { name: 'View whole' }).click();
      await expect.poll(async () => (await shown(page).boundingBox()).height).toBeLessThanOrEqual((await stageBox(page)).height + 2);
      await shot(page, `${mode}-tall-whole`);
      await page.getByRole('button', { name: 'Fit width' }).click();
      await expect.poll(width).toBeCloseTo(fitted, -0.5);
      expect(errors).toEqual([]);
    });

    test('choosing the thumbnail already shown keeps the tall capture fitted', async ({ page }) => {
      await open(page);
      await openOn(page, 'tall.png');
      const before = (await shown(page).boundingBox()).width;
      await page.locator('.qac-thumb[aria-current="true"]').click();
      await page.waitForTimeout(300);
      expect((await shown(page).boundingBox()).width).toBeCloseTo(before, 0);
      await expect(page.getByRole('button', { name: 'View whole' })).toBeVisible();
    });

    test('next failure goes through the failed and the unverified, and wraps', async ({ page }) => {
      const errors = await open(page);
      await openOn(page, 's1.png');
      const next = page.locator('.qac-fail.qac-btn');
      await next.click();
      await at(page, 's3.png');
      await expect(page.locator('.qac-status')).toContainText('Failed');
      await shot(page, `${mode}-fail`);
      await next.click();
      await at(page, 's4.png');
      await expect(page.locator('.qac-status')).toContainText('Unverified');
      await page.keyboard.press('f');
      await at(page, 's3.png');
      expect(errors).toEqual([]);
    });

    test('the download link names the file and points at this run', async ({ page }) => {
      await open(page);
      await openOn(page, 's1.png');
      const link = page.locator('a.qac-download');
      for (const name of ['s1.png', 'tall.png', 'signin.webm']) {
        await at(page, name);
        await expect(link).toHaveAttribute('download', name);
        await expect(link).toHaveAttribute('href', `/api/projects/demo/tasks/7/qa/evidence/${name}?run=r1`);
        await page.keyboard.press('ArrowRight');
      }
    });

    test('the video keeps its position both ways, and a swipe over it walks', async ({ page }) => {
      const errors = await open(page);
      const small = page.locator('.subpanel-qa video').first();
      await expect.poll(() => small.evaluate((v) => v.readyState)).toBeGreaterThan(0);
      await small.evaluate((v) => { v.currentTime = 2; });
      await openOn(page, 'signin.webm');
      const big = page.locator('.qac video');
      await expect.poll(() => big.evaluate((v) => v.currentTime)).toBeCloseTo(2, 0);
      await shot(page, `${mode}-video`);
      await big.evaluate((v) => { v.currentTime = 4; });
      await expect.poll(() => big.evaluate((v) => v.currentTime)).toBeCloseTo(4, 0);
      await page.waitForTimeout(300);
      await page.keyboard.press('Escape');
      await expect(viewer(page)).toHaveCount(0);
      await expect.poll(() => small.evaluate((v) => v.currentTime)).toBeCloseTo(4, 0);
      await openOn(page, 'signin.webm');
      const v = await big.boundingBox();
      const s = await stageBox(page);
      const fy = (v.y + v.height * 0.3 - s.y) / s.height;
      await drag(page, [0.8, fy], [0.2, fy]);
      await at(page, 's3.png');
      expect(errors).toEqual([]);
    });

    test('focus returns to a thumbnail inside the folded «other screenshots»', async ({ page }) => {
      await open(page);
      await openOn(page, 's1.png');
      await page.keyboard.press('End');
      await at(page, 'loose.png');
      await page.keyboard.press('Escape');
      await expect(viewer(page)).toHaveCount(0);
      await expect(page.locator('[data-ev="loose.png"]')).toBeFocused();
    });
  });
}

test.describe('phone, after review', () => {
  test.use(PHONE);

  test('at the top of a tall capture a finger swiping down closes; lower down it scrolls', async ({ page }) => {
    await open(page);
    await openOn(page, 'tall.png');
    const scroller = page.locator('.qac-scroll');
    await fingers(page, [await point(page, 0.5, 0.8)], [await point(page, 0.5, 0.2)]);
    await expect.poll(() => scroller.evaluate((n) => n.scrollTop)).toBeGreaterThan(0);
    await expect(viewer(page)).toBeVisible();
    // Reset during the flick, the capture would move off its top again and the
    // next swipe would rightly scroll instead of closing.
    expect(await restingTop(scroller)).toBeGreaterThan(0);
    await scroller.evaluate((n) => { n.scrollTop = 0; });
    expect(await restingTop(scroller)).toBe(0);
    await fingers(page, [await point(page, 0.5, 0.2)], [await point(page, 0.5, 0.8)]);
    await expect(viewer(page)).toHaveCount(0);
    await onHarness(page);
  });
});

test('a click on the video reaches the video', async ({ page }) => {
  await open(page);
  await openOn(page, 'signin.webm');
  await page.evaluate(() => document.querySelector('.qac video').addEventListener('click', () => { window.videoClicked = true; }));
  await page.locator('.qac video').click({ position: { x: 100, y: 40 } });
  expect(await page.evaluate(() => window.videoClicked)).toBe(true);
});
