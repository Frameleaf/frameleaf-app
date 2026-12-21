import { expect, test, type Page } from '@playwright/test';
import { assetViewerUtils } from '../timeline/utils';
import { setupAssetViewerFixture } from './utils';

/**
 * FL-2218: Left and Right move between items after the video player has been touched. Chromium only:
 * WebKit cannot play the mocked video, so its error notice covers the player's controls there.
 */
const expectMovedOn = async (page: Page, fromId: string) => {
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#frameleaf-asset-viewer')).not.toHaveAttribute('data-asset-id', fromId);
};

test.describe('arrow keys after touching a video', () => {
  const fixture = setupAssetViewerFixture(2218);

  const openVideo = async (page: Page) => {
    // not the first or last item, so there is a neighbour on both sides
    const index = fixture.assets.findIndex((asset, i) => asset.isVideo && i > 0 && i < fixture.assets.length - 1);
    const video = fixture.assets[index];
    await page.goto(`/photos/${video.id}`);
    await assetViewerUtils.waitForViewerLoad(page, video);
    return video;
  };

  test('with nothing touched', async ({ page }) => {
    const video = await openVideo(page);
    await expectMovedOn(page, video.id);
  });

  test('after the scrub bar is pressed', async ({ page }) => {
    const video = await openVideo(page);
    await page.getByRole('slider', { name: 'Seek' }).click();
    await expectMovedOn(page, video.id);
  });

  test('after the volume is changed', async ({ page }) => {
    const video = await openVideo(page);
    await page.getByRole('button', { name: 'Mute' }).click();
    await expectMovedOn(page, video.id);
  });

  test('after play and pause', async ({ page }) => {
    const video = await openVideo(page);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await expectMovedOn(page, video.id);
  });

  test('after the picture is pressed', async ({ page }) => {
    const video = await openVideo(page);
    await page.locator('#frameleaf-asset-viewer video').click();
    await expectMovedOn(page, video.id);
  });

  test('after the video is zoomed', async ({ page }) => {
    const video = await openVideo(page);
    await page.keyboard.press('z');
    await expectMovedOn(page, video.id);
  });

  test('after the settings menu is opened and closed', async ({ page }) => {
    const video = await openVideo(page);
    await page.getByRole('button', { name: 'Playback settings' }).click();
    await expect(page.getByRole('group', { name: 'Playback settings' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Escape closed the menu, not the viewer
    await expect(page.getByRole('group', { name: 'Playback settings' })).toHaveCount(0);
    await expect(page.locator('#frameleaf-asset-viewer')).toHaveAttribute('data-asset-id', video.id);
    await expectMovedOn(page, video.id);
  });

  // FL-2243: nothing at the bottom of the viewer may sit over the player's controls.
  test('the controls are the top element where they are drawn', async ({ page }) => {
    await openVideo(page);
    for (const name of ['Play', 'Mute', 'Playback settings']) {
      const button = page.getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      const box = (await button.boundingBox())!;
      const onTop = await page.evaluate(
        ({ x, y, label }) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') === label,
        { x: box.x + box.width / 2, y: box.y + box.height / 2, label: name },
      );
      expect(onTop, name).toBe(true);
    }
  });
});
