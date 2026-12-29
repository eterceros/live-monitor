// The phone window in every language: which address comes picked, and what it
// says while the phone has not arrived, when it is late and once it is there.
// The API is answered here; no port is opened.
import { test, expect } from '@playwright/test';
import { LOCALES, applyLocale, fill, strings } from '../../src/i18n/index.js';

const WIFI = { address: '192.168.1.20', name: 'Wi-Fi', kind: 'lan', network: 'public' };
const TAILNET = { address: '100.101.1.2', name: 'Tailscale', kind: 'tailnet', network: null };
const UNTIL = Date.UTC(2030, 0, 1);
const base = {
  running: true, services: [{ name: 'web', label: 'Web', healthy: true, port: 5173, forward: 'localhost:5173' }],
  addresses: [TAILNET, WIFI], minutes: [15, 60, 240], defaultMinutes: 60, platform: 'linux', share: null,
};

/** Answers the API from one state, as the server would. */
async function board(page, lang, addresses) {
  applyLocale(lang);
  const b = { state: { ...base, addresses }, sent: [] };
  await page.clock.install();
  await page.route(/\/tasks\/5\/phone(\?wait=1)?$/, (r) => {
    if (r.request().method() === 'POST') {
      const choice = r.request().postDataJSON();
      b.sent.push(choice);
      const { kind, network } = addresses.find((a) => a.address === choice.address);
      b.state = { ...b.state, share: { service: 'web', label: 'Web', address: choice.address, kind, network, port: 18150, url: `http://${choice.address}:18150/__phone/k`, until: UNTIL, openPort: false, arrived: false } };
    }
    return r.fulfill({ json: b.state });
  });
  await page.route('**/tasks/5/phone/stop', (r) => { b.state = { ...b.state, share: null }; return r.fulfill({ json: b.state }); });
  await page.goto(`/test/browser/phone.html?lang=${lang}`);
  return b;
}

for (const lang of LOCALES) {
  test(`${lang}: Tailscale first, late, the other address, arrived`, async ({ page }) => {
    const b = await board(page, lang, [TAILNET, WIFI]);
    const t = strings().card.phone;
    await expect(page.getByRole('radio').first()).toBeChecked();
    await page.getByRole('button', { name: t.enable }).click();
    await expect.poll(() => b.sent[0]?.address).toBe(TAILNET.address);
    await expect(page.getByText(t.waiting)).toBeVisible();
    await page.clock.runFor(19_000);
    await expect(page.getByText(t.waiting)).toBeVisible();
    await page.clock.runFor(2_000);
    await expect(page.getByText(t.late.tailnet)).toBeVisible();

    // The other one is only picked: its network is public, so its warning must be accepted.
    await page.getByRole('button', { name: fill(t.tryOther, WIFI) }).click();
    await expect(page.getByRole('radio').nth(1)).toBeChecked();
    await expect(page.getByRole('button', { name: t.enable })).toBeDisabled();
    expect(b.sent).toHaveLength(1);
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: t.enable }).click();
    await expect(page.getByText(t.waiting)).toBeVisible();
    await page.clock.runFor(21_000);
    await expect(page.getByText(t.late.lan)).toBeVisible();

    b.state = { ...b.state, share: { ...b.state.share, arrived: true } };
    await page.evaluate((until) => window.push({ service: 'web', until, arrived: true }), UNTIL);
    await expect(page.getByText(t.arrived)).toBeVisible();
    await expect(page.getByText(t.late.lan)).toHaveCount(0);
    await expect(page.getByRole('button', { name: fill(t.tryOther, TAILNET) })).toHaveCount(0);
  });
}

test('with one address there is no other to offer', async ({ page }) => {
  await board(page, 'en', [{ ...WIFI, network: 'private' }]);
  const t = strings().card.phone;
  await page.getByRole('button', { name: t.enable }).click();
  // The 20 seconds count from the code on screen, not from the click.
  await expect(page.getByText(t.waiting)).toBeVisible();
  await page.clock.runFor(21_000);
  await expect(page.getByText(t.late.lan)).toBeVisible();
  await expect(page.getByRole('button', { name: /192\.168|100\./ })).toHaveCount(0);
});
