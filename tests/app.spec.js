const { test, expect, waitLog } = require('./helpers');

test('start page shows the app and who is signed in', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'foreman' })).toBeVisible();
  await expect(page.locator('#who')).toHaveText('Signed in as tester@example.com');
  await expect(page.locator('#err')).toHaveText('');
});

test('reports a browser error to the logs without user data', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => setTimeout(() => { throw new Error('boom from the test'); }));
  const hit = await waitLog((l) => l.source === 'client' && l.message === 'boom from the test');
  expect(hit.length).toBe(1);
  expect(hit[0].level).toBe('error');
});
