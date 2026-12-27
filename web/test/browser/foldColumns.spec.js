import { test, expect } from '@playwright/test';
import { mockSnapshot, mockSocket } from './mockBoard.js';

// An empty phase column folds into a rail: it opens with a click and folds back
// with the chevron in its header. The board gets one task from a mock of
// GET /api/tasks; the rest of /api answers 503 and /ws is idle, so no board on this machine is touched.

const task = {
  project: 'demo', issue: 1, state: 'assigned', mode: 'auto',
  title: 'A task', labels: [], chats: [], history: [],
};

async function openBoard(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('hfsmon-lang', 'en'));
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
  await mockSnapshot(page, {
    tasks: [task], projects: [{ id: 'demo', name: 'Demo' }],
    activeProject: 'demo', settings: {}, models: [], machines: [],
    github: { repo: 'acme/demo', assignee: 'dev' }, project: 'demo',
  });
  await page.goto('/');
  return errors;
}

const lane = (page, key) => page.locator(`.bd-main > [data-lane="${key}"]`);
const shot = (page, name) => (process.env.SHOTS
  ? page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })
  : null);

async function openAndFold(page, press) {
  const col = lane(page, 'triage');
  await expect(col).toHaveClass(/is-rail/);
  const folded = (await col.boundingBox()).width;
  await press(col.locator('.bd-rail'));
  await expect(col).not.toHaveClass(/is-rail/);
  const fold = col.locator('.bd-fold');
  await expect(fold).toBeVisible();
  await shot(page, `open-${page.viewportSize().width}`);
  await press(fold);
  await expect(col).toHaveClass(/is-rail/);
  expect((await col.boundingBox()).width).toBe(folded);
  await shot(page, `folded-${page.viewportSize().width}`);
}

test('an opened empty column folds back, by mouse and by keyboard', async ({ page }) => {
  const errors = await openBoard(page);
  await openAndFold(page, (el) => el.click());
  // A column with cards has nothing to fold.
  await expect(lane(page, 'assigned').locator('.bd-fold')).toHaveCount(0);
  // Keyboard: the focus follows the toggle instead of falling to the page.
  const col = lane(page, 'fixing');
  await col.locator('.bd-rail').focus();
  await page.keyboard.press('Enter');
  await expect(col.locator('.bd-fold')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(col.locator('.bd-rail')).toBeFocused();
  // The hint of a column shares the header with the button.
  const qa = lane(page, 'browser_qa');
  await qa.locator('.bd-rail').click();
  const [head, btn] = [await qa.boundingBox(), await qa.locator('.bd-fold').boundingBox()];
  expect(btn.x + btn.width).toBeLessThanOrEqual(head.x + head.width);
  await qa.scrollIntoViewIfNeeded();
  await shot(page, 'hint');
  expect(errors).toEqual([]);
});

test.describe('tablet, touch', () => {
  test.use({ viewport: { width: 820, height: 1180 }, hasTouch: true });

  test('a tap opens the column and a tap folds it', async ({ page }) => {
    const errors = await openBoard(page);
    await openAndFold(page, (el) => el.tap());
    expect(errors).toEqual([]);
  });
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('one lane at a time: no rails and no fold button', async ({ page }) => {
    const errors = await openBoard(page);
    await expect(lane(page, 'triage')).toBeAttached();
    await expect(page.locator('.bd-col.is-rail')).toHaveCount(0);
    await expect(page.locator('.bd-fold')).toHaveCount(0);
    await page.locator('.bd-tab', { hasText: 'Triag' }).tap();
    await expect(lane(page, 'triage')).toBeInViewport({ ratio: 0.9 });
    await shot(page, 'phone');
    expect(errors).toEqual([]);
  });
});
