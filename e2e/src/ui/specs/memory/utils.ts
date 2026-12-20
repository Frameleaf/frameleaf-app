import type { AssetResponseDto } from '@frameleaf/sdk';
import { expect, type Page } from '@playwright/test';

const MEMORY_PHOTO_PATH = /\/memories\/[^/]+\/photos\/([^/]+)/;

const parseAssetIdFromUrl = (rawUrl: string): string | null => {
  const parsed = new URL(rawUrl);
  const match = MEMORY_PHOTO_PATH.exec(parsed.pathname);
  return match ? match[1] : parsed.searchParams.get('assetId');
};

const memoryRoot = (page: Page) => page.locator('#memory-viewer');
const gallerySheet = (page: Page) => page.getByRole('region', { name: 'All items in this memory' });
const viewerRoot = (page: Page) => page.locator('#frameleaf-asset-viewer');
const prevAssetButton = (page: Page) => page.getByLabel('View previous asset');
const nextAssetButton = (page: Page) => page.getByLabel('View next asset');

const waitForMemoryStage = async (page: Page) => {
  const root = memoryRoot(page);
  await expect(root).toBeVisible();
  await expect(root.locator('img, video').filter({ visible: true }).first()).toBeVisible();
};

const openGalleryDrawer = async (page: Page) => {
  const sheet = gallerySheet(page);
  if (!(await sheet.isVisible())) {
    await page.getByRole('button', { name: 'Show all items' }).click();
  }
  await expect(sheet).toBeVisible();
};

const galleryItem = (page: Page, assetId: string) =>
  gallerySheet(page)
    .getByRole('button')
    .filter({ has: page.locator(`img[src*="/api/assets/${assetId}/"]`) });

export const memoryViewerUtils = {
  locator: memoryRoot,
  waitForMemoryLoad: waitForMemoryStage,
  openMemoryPageWithAsset: async (page: Page, memoryId: string, assetId: string) => {
    await page.goto(`/memories/${memoryId}?assetId=${assetId}`);
    await waitForMemoryStage(page);
  },
};

export const memoryGalleryUtils = {
  locator: gallerySheet,
  thumbnailWithAssetId: galleryItem,
  openGallery: openGalleryDrawer,
  clickThumbnail: async (page: Page, assetId: string) => {
    await openGalleryDrawer(page);
    await galleryItem(page, assetId).click();
    await expect(gallerySheet(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Open item', exact: true }).click();
  },
};

export const memoryAssetViewerUtils = {
  locator: viewerRoot,
  waitForViewerOpen: async (page: Page) => {
    await expect(viewerRoot(page)).toBeVisible();
  },
  waitForAssetLoad: async (page: Page, asset: AssetResponseDto) => {
    const root = viewerRoot(page);
    const previewFragment = `/api/assets/${asset.id}/thumbnail?size=preview`;
    const media = root
      .locator(`img[draggable="false"][src*="${previewFragment}"]`)
      .or(root.locator(`video[poster*="${previewFragment}"]`));
    await media.waitFor({ timeout: 10_000 });
  },
  nextButton: nextAssetButton,
  previousButton: prevAssetButton,
  expectNextButtonVisible: async (page: Page) => {
    await expect(nextAssetButton(page)).toBeVisible();
  },
  expectNextButtonNotVisible: async (page: Page) => {
    await expect(nextAssetButton(page)).toHaveCount(0);
  },
  expectPreviousButtonVisible: async (page: Page) => {
    await expect(prevAssetButton(page)).toBeVisible();
  },
  expectPreviousButtonNotVisible: async (page: Page) => {
    await expect(prevAssetButton(page)).toHaveCount(0);
  },
  clickNextButton: async (page: Page) => {
    await nextAssetButton(page).click();
  },
  clickPreviousButton: async (page: Page) => {
    await prevAssetButton(page).click();
  },
  closeViewer: async (page: Page) => {
    await page.keyboard.press('Escape');
    await expect(viewerRoot(page)).not.toBeVisible();
  },
  getCurrentAssetId: (page: Page): string | null => parseAssetIdFromUrl(page.url()),
  expectCurrentAssetId: async (page: Page, expectedAssetId: string) => {
    await expect.poll(() => parseAssetIdFromUrl(page.url())).toBe(expectedAssetId);
  },
};
