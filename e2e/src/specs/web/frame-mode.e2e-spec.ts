import { LoginResponseDto, createFramePairOffer, getFrameDevices, revokeFrameDevice } from '@frameleaf/sdk';
import { expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { asBearerAuth, testAssetDir, utils } from 'src/utils.js';
import { test, withAssetReadySetup } from 'src/web-test.js';

/** FL-848: frame mode, full screen and outside the app's bars. */
test.describe('Frame mode', () => {
  let admin: LoginResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    admin = await utils.adminSetup();
  });

  test.beforeEach(async ({ context, page }) => {
    await utils.setAuthCookies(context, admin.accessToken);
    // Night hours are judged by the device clock; midday keeps the frame awake.
    await page.clock.setFixedTime(new Date('2026-12-10T12:00:00'));
  });

  test('says when there is nothing to show', async ({ page }) => {
    await page.goto('/frame');
    await expect(page.getByRole('heading', { name: 'No photos to show yet' })).toBeVisible();
  });

  test.describe('with a photo', () => {
    test.beforeAll(
      withAssetReadySetup(async (signal) => {
        const asset = await utils.createAsset(admin.accessToken, {
          assetData: {
            filename: 'el_torcal_rocks.jpeg',
            bytes: await readFile(join(testAssetDir, 'formats/jpeg/el_torcal_rocks.jpeg')),
          },
        });
        await utils.waitForAssetReady(admin.accessToken, asset.id, { signal });
      }),
    );

    test('pairs a browser nobody signed in to with the code from Settings, until it is removed', async ({
      browser,
    }) => {
      const headers = asBearerAuth(admin.accessToken);
      const { code } = await createFramePairOffer({ headers });
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.clock.setFixedTime(new Date('2026-12-10T12:00:00'));
        await page.goto('/frame');
        await expect(page.getByRole('heading', { name: 'Pair this frame' })).toBeVisible();

        await page.goto(`/frame?code=${code}`);
        await expect(page.locator('[data-frame-state="playing"] img')).toHaveAttribute('src', /^blob:/);
        await expect(page).toHaveURL(/\/frame$/);

        const [device] = await getFrameDevices({ headers });
        await revokeFrameDevice({ id: device.id }, { headers });
        await page.reload();
        await expect(page.getByRole('heading', { name: 'This frame was removed' })).toBeVisible();
      } finally {
        await context.close();
      }
    });

    test('starts from the account menu, shows the photo and its controls, and Esc leaves', async ({ page }) => {
      await page.goto('/photos');
      await page.getByRole('button', { name: /^Account menu for/ }).click();
      await page.getByRole('menuitem', { name: /Start frame mode/ }).click();
      await expect(page).toHaveURL(/\/frame$/);

      const frame = page.locator('[data-frame-state="playing"]');
      await expect(frame.locator('img')).toHaveAttribute('src', /^blob:/);

      // Moves made while the screen is still going fullscreen can be lost, so keep moving until it wakes.
      let x = 200;
      await expect(async () => {
        x += 20;
        await page.mouse.move(x, 200);
        await expect(page.getByRole('toolbar', { name: 'Frame controls' })).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 10_000 });
      await expect(page.getByRole('toolbar', { name: 'Frame controls' })).toBeHidden({ timeout: 8000 });

      await page.keyboard.press('Escape');
      await expect(page).toHaveURL(/\/photos/);
    });
  });
});
