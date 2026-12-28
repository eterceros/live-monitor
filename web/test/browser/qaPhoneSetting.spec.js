import { test, expect } from '@playwright/test';
import { mockSnapshot, mockSocket } from './mockBoard.js';

// «Phone captures» in the settings menu: one switch, for the whole board or for
// the project on screen, which can also go back to following the board. The
// board is mocked like in foldColumns.spec.js; what the menu saves is recorded.

/** Opens the menu. `project`: the active one, or null for a board with none selected. */
async function openMenu(page, { project, settings }) {
  const saved = [];
  await page.addInitScript((none) => {
    localStorage.setItem('hfsmon-lang', '"en"');
    if (none) localStorage.setItem('hfsmon-active-project-none', '1');
  }, !project);
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/**/settings', (r) => {
    saved.push([new URL(r.request().url()).pathname, r.request().postDataJSON()]);
    return r.fulfill({ json: {} });
  });
  await mockSnapshot(page, {
    tasks: [], projects: [{ id: 'demo', name: 'Demo' }], activeProject: 'demo', settings,
    models: [], machines: [], github: { repo: 'acme/demo', assignee: 'dev' }, project: 'demo',
  });
  await page.goto('/');
  await page.locator('.sm-trigger').click();
  const group = page.getByRole('group', { name: 'Phone captures', exact: true });
  await expect(group).toBeVisible();
  return { saved, group, row: page.locator('.ui-setting', { has: group }) };
}

const pressed = (group) => group.locator('[aria-pressed="true"]');

test('with no project the switch is on or off, for the whole board', async ({ page }) => {
  const { saved, group, row } = await openMenu(page, { project: null, settings: { qaPhone: false } });
  await expect(group.getByRole('button')).toHaveText(['Enable', 'Disable']);
  await expect(pressed(group)).toHaveText('Disable');
  await expect(row).toHaveAttribute('title', /Off by default$/);

  await group.getByRole('button', { name: 'Enable' }).click();
  await expect(pressed(group)).toHaveText('Enable');
  await group.getByRole('button', { name: 'Disable' }).click();
  await expect(pressed(group)).toHaveText('Disable');
  await expect.poll(() => saved).toEqual([['/api/settings', { qaPhone: true }], ['/api/settings', { qaPhone: false }]]);
});

test('a project turns it on or off for itself, or follows the board again', async ({ page }) => {
  const { saved, group, row } = await openMenu(page, { project: 'demo', settings: { qaPhone: true } });
  const status = row.locator('.ui-setting-status');
  await expect(group.getByRole('button')).toHaveCount(3);
  await expect(pressed(group)).toHaveText('Automatic');
  await expect(status).toHaveClass(/is-yes/);   // the board's value
  const inherited = await status.textContent();

  await group.getByRole('button', { name: 'Disable' }).click();
  await expect(pressed(group)).toHaveText('Disable');
  await expect(status).toHaveClass(/is-no/);
  await group.getByRole('button', { name: 'Enable' }).click();
  await expect(pressed(group)).toHaveText('Enable');
  await expect(status).toHaveClass(/is-yes/);
  await expect(status).not.toHaveText(inherited);   // same value, now the project's own
  await group.getByRole('button', { name: 'Automatic' }).click();
  await expect(pressed(group)).toHaveText('Automatic');
  await expect(status).toHaveText(inherited);

  const path = '/api/projects/demo/settings';
  await expect.poll(() => saved).toEqual([[path, { qaPhone: false }], [path, { qaPhone: true }], [path, { qaPhone: null }]]);
});
