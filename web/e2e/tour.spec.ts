import { expect, test } from '@playwright/test';

// The other suite starts with the tour dismissed (playwright.config.ts).
test.use({ storageState: { cookies: [], origins: [] } });

test("the tour greets those who dismissed v1's, switches the view, and stays away once told to", async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('pamm-tour-dismissed', '1'));
  await page.reload();
  const tour = page.getByRole('dialog', { name: 'A new look, in two views' });
  await expect(tour).toBeVisible();
  await tour.getByRole('button', { name: 'Pro', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-view', 'pro');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Switch to Standard view' })).toBeVisible();

  await page.reload();
  const dialog = page.getByRole('dialog');
  for (const title of ['A new look, in two views', 'Execution', 'Volume', 'Markouts', 'Leaderboard']) {
    await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect.poll(() => dialog.locator('img:visible').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    if (title !== 'Leaderboard') await dialog.getByRole('button', { name: 'Next' }).click();
  }
  await dialog.getByLabel('Don’t show this again').check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Switch to Standard view' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
});
