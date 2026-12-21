import type { AssetOcrResponseDto, AssetResponseDto } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { type TimelineAssetConfig, toAssetResponseDto } from 'src/ui/generators/timeline.js';
import {
  createMockStack,
  createMockStackAsset,
  type MockStack,
  setupBrokenAssetMockApiRoutes,
} from 'src/ui/mock-network/broken-asset-network';
import { createMockOcrData, setupOcrMockApiRoutes } from 'src/ui/mock-network/ocr-network.js';
import { assetViewerUtils } from '../timeline/utils';
import { setupAssetViewerFixture } from './utils';

const PRIMARY_BOXES = [
  { text: 'Hello World', x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.1, x3: 0.4, y3: 0.15, x4: 0.1, y4: 0.15 },
  { text: 'Frameleaf Photo', x1: 0.2, y1: 0.3, x2: 0.6, y2: 0.3, x3: 0.6, y3: 0.36, x4: 0.2, y4: 0.36 },
];

const SECONDARY_BOXES = [
  { text: 'Second Asset Text', x1: 0.15, y1: 0.2, x2: 0.55, y2: 0.2, x3: 0.55, y3: 0.26, x4: 0.15, y4: 0.26 },
];

const ocrToggle = (page: Page) => page.getByLabel('Text recognition');
const ocrOverlayBoxes = (page: Page) => page.locator('[data-viewer-content] [data-testid="ocr-box"]');

const openWithOcrOverlay = async (page: Page, asset: TimelineAssetConfig) => {
  await page.goto(`/photos/${asset.id}`);
  await assetViewerUtils.waitForViewerLoad(page, asset);
  const toggle = ocrToggle(page);
  await expect(toggle).toBeVisible();
  await toggle.click();
  return ocrOverlayBoxes(page);
};

const readPreviewTransform = (page: Page) =>
  page
    .locator('[data-viewer-content] img[data-testid="preview"]')
    .evaluate((el) => getComputedStyle(el.closest('[style*="transform"]') ?? el).transform);

test.describe.configure({ mode: 'parallel' });

test.describe('OCR overlay visibility', () => {
  const viewerFixture = setupAssetViewerFixture(920);

  test.beforeEach(async ({ context }) => {
    const primaryId = toAssetResponseDto(viewerFixture.primaryAsset).id;
    const ocrByAsset = new Map<string, AssetOcrResponseDto[]>([
      [primaryId, createMockOcrData(primaryId, PRIMARY_BOXES)],
    ]);
    await setupOcrMockApiRoutes(context, ocrByAsset);
  });

  test('renders detected text boxes when OCR is toggled on', async ({ page }) => {
    const boxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    await expect(boxes).toHaveCount(2);
    await expect(boxes.nth(0)).toContainText('Hello World');
    await expect(boxes.nth(1)).toContainText('Frameleaf Photo');
  });

  test('removes text boxes when OCR is toggled back off', async ({ page }) => {
    const boxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    await expect(boxes.first()).toBeVisible();

    await ocrToggle(page).click();
    await expect(boxes).toHaveCount(0);
  });
});

test.describe('OCR across stacked assets', () => {
  const viewerFixture = setupAssetViewerFixture(921);
  let stackData: MockStack;
  let firstDto: AssetResponseDto;
  let siblingDto: AssetResponseDto;

  test.beforeAll(() => {
    firstDto = toAssetResponseDto(viewerFixture.primaryAsset);
    siblingDto = createMockStackAsset(viewerFixture.adminUserId);
    siblingDto.originalFileName = 'second-ocr-asset.jpg';
    stackData = createMockStack(firstDto, [siblingDto], new Set());
  });

  test.beforeEach(async ({ context }) => {
    await setupBrokenAssetMockApiRoutes(context, stackData);
    const ocrByAsset = new Map<string, AssetOcrResponseDto[]>([
      [firstDto.id, createMockOcrData(firstDto.id, PRIMARY_BOXES)],
      [siblingDto.id, createMockOcrData(siblingDto.id, SECONDARY_BOXES)],
    ]);
    await setupOcrMockApiRoutes(context, ocrByAsset);
  });

  test('loads the matching OCR boxes after switching to a sibling in the stack', async ({ page }) => {
    const boxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    await expect(boxes).toHaveCount(2);
    await expect(boxes.nth(0)).toContainText('Hello World');

    const stackItems = page.locator('#stack-slideshow [data-asset]');
    await expect(stackItems).toHaveCount(2);
    await stackItems.nth(1).click();

    await expect(boxes).toHaveCount(0);
    await expect(ocrToggle(page)).toBeVisible();
    await ocrToggle(page).click();

    await expect(boxes).toHaveCount(1);
    await expect(boxes.first()).toContainText('Second Asset Text');
  });
});

test.describe('OCR overlay scaling', () => {
  const viewerFixture = setupAssetViewerFixture(922);

  test.beforeEach(async ({ context }) => {
    const primaryId = toAssetResponseDto(viewerFixture.primaryAsset).id;
    const ocrByAsset = new Map<string, AssetOcrResponseDto[]>([
      [primaryId, createMockOcrData(primaryId, PRIMARY_BOXES)],
    ]);
    await setupOcrMockApiRoutes(context, ocrByAsset);
  });

  test('grows OCR boxes proportionally on wheel zoom', async ({ page }) => {
    const ocrBoxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    const firstBox = ocrBoxes.first();
    await expect(firstBox).toBeVisible();

    const beforeRect = await firstBox.boundingBox();
    expect(beforeRect).not.toBeNull();

    const viewport = page.viewportSize()!;
    await page.mouse.move(viewport.width / 2, viewport.height / 2);
    await page.mouse.wheel(0, -3);

    await expect(async () => {
      const afterRect = await firstBox.boundingBox();
      expect(afterRect).not.toBeNull();
      expect(afterRect!.width).toBeGreaterThan(beforeRect!.width);
      expect(afterRect!.height).toBeGreaterThan(beforeRect!.height);
    }).toPass({ timeout: 2000 });
  });
});

test.describe('OCR pointer and touch interactions', () => {
  const viewerFixture = setupAssetViewerFixture(923);

  test.beforeEach(async ({ context }) => {
    const primaryId = toAssetResponseDto(viewerFixture.primaryAsset).id;
    const ocrByAsset = new Map<string, AssetOcrResponseDto[]>([
      [primaryId, createMockOcrData(primaryId, PRIMARY_BOXES)],
    ]);
    await setupOcrMockApiRoutes(context, ocrByAsset);
  });

  test('marks OCR text boxes as interactive overlays', async ({ page }) => {
    const ocrBoxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    const firstBox = ocrBoxes.first();
    await expect(firstBox).toBeVisible();
    await expect(firstBox).toHaveAttribute('data-overlay-interactive');
  });

  test('focuses an OCR text box when clicked', async ({ page }) => {
    const ocrBoxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    const firstBox = ocrBoxes.first();
    await expect(firstBox).toBeVisible();
    await firstBox.click();
    await expect(firstBox).toBeFocused();
  });

  test('suppresses image panning while dragging inside an OCR text box', async ({ page }) => {
    const ocrBoxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    const firstBox = ocrBoxes.first();
    await expect(firstBox).toBeVisible();

    const transformBefore = await readPreviewTransform(page);
    const rect = await firstBox.boundingBox();
    expect(rect).not.toBeNull();

    const startX = rect!.x + rect!.width / 2;
    const startY = rect!.y + rect!.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 50, startY + 30, { steps: 5 });
    await page.mouse.up();

    expect(await readPreviewTransform(page)).toBe(transformBefore);
  });

  test('ignores a split pinch gesture with one touch outside the zoom stage', async ({ page }) => {
    const ocrBoxes = await openWithOcrOverlay(page, viewerFixture.primaryAsset);
    const firstBox = ocrBoxes.first();
    await expect(firstBox).toBeVisible();

    const transformBefore = await readPreviewTransform(page);
    const stageRect = await page.locator('[data-viewer-content]').boundingBox();
    expect(stageRect).not.toBeNull();

    await page.evaluate(
      ({ midX, midY, topEdgeY }) => {
        const stage = document.querySelector('[data-viewer-content]');
        if (!stage) {
          return;
        }
        const makeTouch = (identifier: number, clientX: number, clientY: number) =>
          new Touch({ identifier, target: stage, clientX, clientY });

        const innerStart = makeTouch(0, midX, midY);
        const outerStart = makeTouch(1, midX, topEdgeY);
        const innerMove = makeTouch(0, midX, midY - 30);
        const outerMove = makeTouch(1, midX, topEdgeY + 30);

        stage.dispatchEvent(
          new TouchEvent('touchstart', {
            touches: [innerStart, outerStart],
            targetTouches: [innerStart],
            changedTouches: [innerStart, outerStart],
            bubbles: true,
            cancelable: true,
          }),
        );
        stage.dispatchEvent(
          new TouchEvent('touchmove', {
            touches: [innerMove, outerMove],
            targetTouches: [innerMove],
            changedTouches: [innerMove, outerMove],
            bubbles: true,
            cancelable: true,
          }),
        );
        stage.dispatchEvent(
          new TouchEvent('touchend', {
            touches: [],
            targetTouches: [],
            changedTouches: [innerStart, outerStart],
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      {
        midX: stageRect!.x + stageRect!.width / 2,
        midY: stageRect!.y + stageRect!.height / 2,
        topEdgeY: 10,
      },
    );

    expect(await readPreviewTransform(page)).toBe(transformBefore);
  });
});
