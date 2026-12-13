import { faker } from '@faker-js/faker';
import { expect, test, type Page } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/** FL-2021: the code fits a phone, on the page that shows it and on the one that asks for it. */
test.use({ viewport: { width: 390, height: 844 } });

const isInside = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((letters) => {
    const container = letters[0].closest('[role="dialog"], dialog, .fr-frame')!.getBoundingClientRect();
    return letters.every((letter) => {
      const { left, right } = letter.getBoundingClientRect();
      return left >= container.left && right <= container.right;
    });
  });

test('the code Settings shows and the pickers fit a phone', async ({ page }) => {
  const context = page.context();
  await setupBaseMockApiRoutes(context, faker.string.uuid());
  await context.route('**/api/frames/devices', (route) => route.fulfill({ json: [] }));
  await context.route('**/api/frames/settings', (route) =>
    route.fulfill({
      json: {
        sources: { highlights: true, memories: true, albumIds: [], personIds: [] },
        skips: { videos: true, blurryAndNearCopies: true, archived: true, sharedWithYou: false, unnamedPeople: false },
        look: {
          intervalSeconds: 60,
          clock: 'time',
          captions: true,
          twoUp: true,
          depthMotion: true,
          night: { enabled: true, from: '23:00', until: '07:00', mode: 'off' },
        },
      },
    }),
  );
  await context.route('**/api/frames/pair/offer', (route) =>
    route.fulfill({
      status: 201,
      json: {
        offerId: faker.string.uuid(),
        code: 'K7M2QP',
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    }),
  );
  await context.route('**/api/frames/pair/offer/*', (route) =>
    route.fulfill({ json: { status: 'pending', device: null } }),
  );

  await page.goto('/user-settings?area=sharing&section=frames');
  for (const [button, search] of [
    ['Add an album', 'Search albums'],
    ['Add a person', 'Search people'],
  ]) {
    await page.getByRole('button', { name: button }).click();
    const box = await page.getByRole('searchbox', { name: search }).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await page.keyboard.press('Escape');
  }

  await page.getByRole('button', { name: 'Add a frame' }).first().click();
  await expect(page.locator('output.code span')).toHaveCount(6);
  expect(await isInside(page, 'output.code span')).toBe(true);
  // nothing in the dialog is wider than it
  expect(await page.locator('[data-add-state]').evaluate((add) => add.scrollWidth <= add.clientWidth)).toBe(true);
});

test('the boxes for a code fit a phone', async ({ page }) => {
  const context = page.context();
  await setupBaseMockApiRoutes(context, faker.string.uuid());
  await context.clearCookies();
  await context.route('**/api/users/me', (route) => route.fulfill({ status: 401, json: {} }));

  await page.goto('/frame');
  await expect(page.locator('.boxes span')).toHaveCount(6);
  expect(await isInside(page, '.boxes span')).toBe(true);
});
