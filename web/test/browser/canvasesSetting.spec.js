// «Lienzos de diseño» in the settings menu: on unless somebody turns it off, per
// project or back to following the board. The board is mocked like in
// qaPhoneSetting.spec.js; what the menu saves is recorded.
import { test, expect } from '@playwright/test';
import { mockSnapshot, mockSocket } from './mockBoard.js';

async function openMenu(page) {
  const saved = [];
  await page.addInitScript(() => localStorage.setItem('hfsmon-lang', '"es"'));
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/**/settings', (r) => {
    saved.push([r.request().method(), new URL(r.request().url()).pathname, r.request().postDataJSON()]);
    return r.fulfill({ json: {} });
  });
  await mockSnapshot(page, {
    tasks: [], projects: [{ id: 'demo', name: 'Demo' }], activeProject: 'demo', settings: {},
    models: [], machines: [], github: { repo: 'acme/demo', assignee: 'dev' }, project: 'demo',
  });
  await page.goto('/');
  await page.locator('.sm-trigger').click();
  const group = page.getByRole('group', { name: 'Lienzos de diseño', exact: true });
  await expect(group).toBeVisible();
  const row = page.locator('.ui-setting', { has: group });
  return { saved, group, status: row.locator('.ui-setting-status'), row };
}

const pressed = (group) => group.locator('[aria-pressed="true"]');
const PATH = '/api/projects/demo/settings';

test('with nothing set the canvases are on, as the board says', async ({ page }) => {
  const { saved, group, status, row } = await openMenu(page);
  await expect(group.getByRole('button')).toHaveText(['Activar', 'Desactivar', 'Automático']);
  await expect(pressed(group)).toHaveText('Automático');
  await expect(status).toHaveClass(/is-yes/);
  await expect(row).toContainText('según el tablero');
  expect(saved).toEqual([]);
});

test('Desactivar turns them off for the project and Automático follows the board again', async ({ page }) => {
  const { saved, group, status } = await openMenu(page);

  await group.getByRole('button', { name: 'Desactivar' }).click();
  await expect(pressed(group)).toHaveText('Desactivar');
  await expect(status).toHaveClass(/is-no/);
  await expect.poll(() => saved).toEqual([['POST', PATH, { canvases: false }]]);

  await group.getByRole('button', { name: 'Automático' }).click();
  await expect(pressed(group)).toHaveText('Automático');
  await expect(status).toHaveClass(/is-yes/);
  await expect.poll(() => saved).toEqual([['POST', PATH, { canvases: false }], ['POST', PATH, { canvases: null }]]);

  await group.getByRole('button', { name: 'Activar', exact: true }).click();
  await expect(pressed(group)).toHaveText('Activar');
  await expect.poll(() => saved.at(-1)).toEqual(['POST', PATH, { canvases: true }]);
});
