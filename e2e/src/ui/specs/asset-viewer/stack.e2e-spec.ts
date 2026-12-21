import { faker } from '@faker-js/faker';
import type { AssetResponseDto, TagResponseDto } from '@frameleaf/sdk';
import { expect, test } from '@playwright/test';
import { toAssetResponseDto } from 'src/ui/generators/timeline.js';
import {
  createMockStack,
  createMockStackAsset,
  type MockStack,
  setupBrokenAssetMockApiRoutes,
} from 'src/ui/mock-network/broken-asset-network';
import { assetViewerUtils } from '../timeline/utils';
import { enableTagsPreference, ensureDetailPanelVisible, setupAssetViewerFixture } from './utils';

const buildTag = (name: string, value: string): TagResponseDto => {
  const now = new Date().toISOString();
  return { id: faker.string.uuid(), name, value, createdAt: now, updatedAt: now };
};

test.describe.configure({ mode: 'parallel' });

test.describe('Stacked assets in the viewer', () => {
  const viewerFixture = setupAssetViewerFixture(888);
  let stackData: MockStack;
  let primaryDto: AssetResponseDto;
  let siblingDto: AssetResponseDto;

  test.beforeAll(() => {
    primaryDto = toAssetResponseDto(viewerFixture.primaryAsset);
    primaryDto.tags = [buildTag('1', 'test/1')];

    siblingDto = createMockStackAsset(viewerFixture.adminUserId);
    siblingDto.tags = [buildTag('2', 'test/2')];

    stackData = createMockStack(primaryDto, [siblingDto], new Set());
  });

  test.beforeEach(async ({ context }) => {
    await setupBrokenAssetMockApiRoutes(context, stackData);
  });

  test('renders the stack strip with every member', async ({ page }) => {
    await page.goto(`/photos/${viewerFixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, viewerFixture.primaryAsset);

    const strip = page.locator('#stack-slideshow');
    await expect(strip).toBeVisible();
    await expect(strip.locator('[data-asset]')).toHaveCount(stackData.assets.length);
  });

  test('shows tags belonging to the primary stacked asset', async ({ context, page }) => {
    await enableTagsPreference(context);
    await page.goto(`/photos/${viewerFixture.primaryAsset.id}`);
    await ensureDetailPanelVisible(page);

    const tagLinks = page.getByTestId('detail-panel-tags').getByRole('link');
    await expect(tagLinks.first()).toHaveText('test/1');
  });

  test('updates visible tags when selecting the second asset in the stack', async ({ context, page }) => {
    await enableTagsPreference(context);
    await page.goto(`/photos/${viewerFixture.primaryAsset.id}`);
    await ensureDetailPanelVisible(page);

    await page.locator('#stack-slideshow [data-asset]').nth(1).click();
    const tagLinks = page.getByTestId('detail-panel-tags').getByRole('link');
    await expect(tagLinks.first()).toHaveText('test/2');
  });
});
