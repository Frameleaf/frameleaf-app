import { expect, type Page, test } from '@playwright/test';
import { toAssetResponseDto } from 'src/ui/generators/timeline.js';
import {
  createMockStack,
  createMockStackAsset,
  type MockStack,
  setupBrokenAssetMockApiRoutes,
} from 'src/ui/mock-network/broken-asset-network';
import { assetViewerUtils } from '../timeline/utils';
import { setupAssetViewerFixture } from './utils';

test.describe.configure({ mode: 'parallel' });

test.describe('Broken asset placeholder layout', () => {
  const viewerFixture = setupAssetViewerFixture(889);
  let stackData: MockStack;

  const openStackStrip = async (page: Page) => {
    await page.goto(`/photos/${viewerFixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, viewerFixture.primaryAsset);
    const strip = page.locator('#stack-slideshow');
    await expect(strip).toBeVisible();
    const placeholders = strip.locator('[data-broken-asset]');
    await expect(placeholders.first()).toBeVisible();
    return placeholders;
  };

  test.beforeAll(() => {
    const primaryDto = toAssetResponseDto(viewerFixture.primaryAsset);
    const siblings = Array.from({ length: 3 }, () => createMockStackAsset(viewerFixture.adminUserId));
    stackData = createMockStack(primaryDto, siblings);
  });

  test.beforeEach(async ({ context }) => {
    await setupBrokenAssetMockApiRoutes(context, stackData);
  });

  test('hides the broken-asset icon in compact stack strip thumbnails', async ({ page }) => {
    const placeholders = await openStackStrip(page);
    await expect(placeholders).toHaveCount(stackData.brokenAssetIds.size);

    for (const tile of await placeholders.all()) {
      await expect(tile.locator('svg')).not.toBeVisible();
    }
  });

  test('hides the status message in compact stack strip thumbnails', async ({ page }) => {
    const placeholders = await openStackStrip(page);

    for (const tile of await placeholders.all()) {
      await expect(tile.locator('span')).toBeHidden();
    }
  });

  test('renders both icon and message in the full-size viewer canvas', async ({ context, page }) => {
    const primaryId = viewerFixture.primaryAsset.id;
    await context.route(
      (url) =>
        url.pathname.includes(`/api/assets/${primaryId}/thumbnail`) ||
        url.pathname.includes(`/api/assets/${primaryId}/original`),
      (route) => route.fulfill({ status: 404 }),
    );

    await page.goto(`/photos/${primaryId}`);
    await page.locator('#frameleaf-asset-viewer').waitFor();

    const mainPlaceholder = page.locator('[data-viewer-content] [data-broken-asset]').first();
    await expect(mainPlaceholder).toBeVisible();
    await expect(mainPlaceholder.locator('svg')).toBeVisible();
    await expect(mainPlaceholder.locator('span')).toBeVisible();
  });
});
