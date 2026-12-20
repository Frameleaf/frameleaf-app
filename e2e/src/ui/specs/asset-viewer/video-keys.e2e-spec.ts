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
    await page.locator('frameleaf-time-range').click();
    await expectMovedOn(page, video.id);
  });

  test('after the volume is changed', async ({ page }) => {
    const video = await openVideo(page);
    await page.locator('media-mute-button').click();
    await expectMovedOn(page, video.id);
  });

  test('after play and pause', async ({ page }) => {
    const video = await openVideo(page);
    await page.locator('media-play-button').click();
    await page.locator('media-play-button').click();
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
    await page.locator('media-settings-menu-button').click();
    await page.keyboard.press('Escape');
    await expectMovedOn(page, video.id);
  });
});
