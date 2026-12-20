import { faker } from '@faker-js/faker';
import { type AssetResponseDto, AssetTypeEnum, type MemoryResponseDto } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { generateMemoriesFromTimeline } from 'src/ui/generators/memory.js';
import {
  type Changes,
  createDefaultTimelineConfig,
  generateTimelineData,
  type TimelineAssetConfig,
  type TimelineData,
} from 'src/ui/generators/timeline';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';
import { type MemoryChanges, setupMemoryMockApiRoutes } from 'src/ui/mock-network/memory-network.js';
import { setupTimelineMockApiRoutes, TimelineTestContext } from 'src/ui/mock-network/timeline-network.js';
import { memoryAssetViewerUtils, memoryGalleryUtils, memoryViewerUtils } from './utils';

type MemoryPlan = { year: number; assetCount: number };

const buildMemorySuiteHarness = (specs: MemoryPlan[], seed: number) => {
  const ctx = new TimelineTestContext();
  const timelineChanges: Changes = {
    albumAdditions: [],
    assetDeletions: [],
    assetArchivals: [],
    assetFavorites: [],
  };
  const memChanges: MemoryChanges = {
    memoryDeletions: [],
    assetRemovals: new Map(),
  };

  const state: {
    ownerId: string;
    timeline: TimelineData;
    items: TimelineAssetConfig[];
    list: MemoryResponseDto[];
    changes: Changes;
    memoryChanges: MemoryChanges;
  } = {
    ownerId: '',
    timeline: undefined as unknown as TimelineData,
    items: [],
    list: [],
    changes: timelineChanges,
    memoryChanges: memChanges,
  };

  test.beforeAll(() => {
    state.ownerId = faker.string.uuid();
    ctx.adminId = state.ownerId;
    state.timeline = generateTimelineData({ ...createDefaultTimelineConfig(), ownerId: state.ownerId });
    state.items = state.timeline.buckets.values().toArray().flat();
    state.list = generateMemoriesFromTimeline(state.items, state.ownerId, specs, seed);
  });

  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, state.ownerId);
    await setupTimelineMockApiRoutes(context, state.timeline, timelineChanges, ctx);
    await setupMemoryMockApiRoutes(context, state.list, memChanges);
  });

  test.afterEach(() => {
    ctx.slowBucket = false;
    timelineChanges.albumAdditions = [];
    timelineChanges.assetDeletions = [];
    timelineChanges.assetArchivals = [];
    timelineChanges.assetFavorites = [];
    memChanges.memoryDeletions = [];
    memChanges.assetRemovals.clear();
    memChanges.hiddenMemories = [];
    memChanges.curations?.clear();
    memChanges.exports = [];
    memChanges.holdExports = false;
    memChanges.savedHighlights = [];
  });

  return state;
};

const openAssetFromMemoryGallery = async (page: Page, memory: MemoryResponseDto, asset: AssetResponseDto) => {
  await memoryViewerUtils.openMemoryPageWithAsset(page, memory.id, asset.id);
  await memoryGalleryUtils.clickThumbnail(page, asset.id);
  await memoryAssetViewerUtils.waitForViewerOpen(page);
  await memoryAssetViewerUtils.waitForAssetLoad(page, asset);
};

const pauseOnLastPhotoOfMemory = async (page: Page, list: MemoryResponseDto[]) => {
  const chosen = list.find((entry) => entry.assets.at(-1)!.type === AssetTypeEnum.Image)!;
  const tail = chosen.assets.at(-1)!;
  await memoryViewerUtils.openMemoryPageWithAsset(page, chosen.id, tail.id);

  const transport = memoryViewerUtils.locator(page).locator('.fmp-controls');
  await transport.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  return { memory: chosen, lastAsset: tail };
};

test.describe.configure({ mode: 'parallel' });

test.describe('Memory viewer flows', () => {
  const harness = buildMemorySuiteHarness(
    [
      { year: 2024, assetCount: 3 },
      { year: 2023, assetCount: 2 },
      { year: 2022, assetCount: 4 },
    ],
    42,
  );

  test.describe('Gallery-to-viewer navigation', () => {
    test('displays both directional arrows on an interior item', async ({ page }) => {
      const first = harness.list[0];
      await openAssetFromMemoryGallery(page, first, first.assets[1]);
      await memoryAssetViewerUtils.expectPreviousButtonVisible(page);
      await memoryAssetViewerUtils.expectNextButtonVisible(page);
    });

    test('displays both directional arrows on the last item when another memory follows', async ({ page }) => {
      const first = harness.list[0];
      await openAssetFromMemoryGallery(page, first, first.assets.at(-1)!);
      await memoryAssetViewerUtils.expectNextButtonVisible(page);
      await memoryAssetViewerUtils.expectPreviousButtonVisible(page);
    });

    test('displays both directional arrows on the first item of the final memory', async ({ page }) => {
      const last = harness.list.at(-1)!;
      await openAssetFromMemoryGallery(page, last, last.assets[0]);
      await memoryAssetViewerUtils.expectPreviousButtonVisible(page);
      await memoryAssetViewerUtils.expectNextButtonVisible(page);
    });

    test('steps across from the end of one memory into the start of the next', async ({ page }) => {
      const [first, second] = harness.list;
      await openAssetFromMemoryGallery(page, first, first.assets.at(-1)!);

      await memoryAssetViewerUtils.clickNextButton(page);
      await memoryAssetViewerUtils.waitForAssetLoad(page, second.assets[0]);
      await memoryAssetViewerUtils.expectCurrentAssetId(page, second.assets[0].id);
    });

    test('steps back from the start of a memory into the end of the previous one', async ({ page }) => {
      const [first, second] = harness.list;
      await openAssetFromMemoryGallery(page, second, second.assets[0]);

      await memoryAssetViewerUtils.clickPreviousButton(page);
      await memoryAssetViewerUtils.waitForAssetLoad(page, first.assets.at(-1)!);
    });

    test('hides previous arrow at the very first item of the first memory', async ({ page }) => {
      const first = harness.list[0];
      await openAssetFromMemoryGallery(page, first, first.assets[0]);
      await memoryAssetViewerUtils.expectPreviousButtonNotVisible(page);
      await memoryAssetViewerUtils.expectNextButtonVisible(page);
    });

    test('hides next arrow at the very last item of the last memory', async ({ page }) => {
      const last = harness.list.at(-1)!;
      await openAssetFromMemoryGallery(page, last, last.assets.at(-1)!);
      await memoryAssetViewerUtils.expectNextButtonNotVisible(page);
      await memoryAssetViewerUtils.expectPreviousButtonVisible(page);
    });
  });

  test.describe('Cross-memory keyboard navigation', () => {
    test('ArrowLeft crosses backward into the preceding memory', async ({ page }) => {
      const [first, second] = harness.list;
      await openAssetFromMemoryGallery(page, second, second.assets[0]);

      await memoryAssetViewerUtils.previousButton(page).press('ArrowLeft');
      await memoryAssetViewerUtils.waitForAssetLoad(page, first.assets.at(-1)!);
    });

    test('ArrowRight crosses forward into the following memory', async ({ page }) => {
      const [first, second] = harness.list;
      await openAssetFromMemoryGallery(page, first, first.assets.at(-1)!);

      await memoryAssetViewerUtils.nextButton(page).press('ArrowRight');
      await memoryAssetViewerUtils.waitForAssetLoad(page, second.assets[0]);
    });
  });

  test.describe('Memories playback engine', () => {
    test('presents the title card at item zero and advances into lower-third playback', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[0].id);

      const player = memoryViewerUtils.locator(page);
      const intro = player.locator('.fmp-title-card');
      await expect(intro).toBeVisible();
      await expect(intro.getByText('Memory', { exact: true })).toBeVisible();
      await expect(intro.getByText(`${first.assets.length} items`)).toBeVisible();
      await expect(intro.getByRole('button', { name: 'Play' })).toBeFocused();

      await intro.getByRole('button', { name: 'Play' }).click();
      await expect(intro).toHaveCount(0);
      await expect(player.locator('.fmp-lower-third')).toBeVisible();
    });

    test('ArrowLeft on the first item returns to the title card', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[0].id);

      const intro = memoryViewerUtils.locator(page).locator('.fmp-title-card');
      await intro.getByRole('button', { name: 'Play' }).click();
      await expect(intro).toHaveCount(0);

      await page.keyboard.press('ArrowLeft');
      await expect(intro).toBeVisible();
      await expect(intro.locator('img.fmp-title-bg')).toHaveCount(1);
    });

    test('shows the end card after the final item and steps back with ArrowLeft', async ({ page }) => {
      const { lastAsset } = await pauseOnLastPhotoOfMemory(page, harness.list);
      const player = memoryViewerUtils.locator(page);

      await page.keyboard.press('ArrowRight');
      const outro = player.locator('.fmp-end-card');
      await expect(outro).toBeVisible();
      await expect(outro.getByText('That was', { exact: true })).toBeVisible();
      await expect(outro.getByRole('button', { name: 'Play again' })).toBeFocused();
      await expect(outro.getByRole('button', { name: 'Back to memories' })).toBeVisible();
      await expect(outro.getByRole('button', { name: /^Next memory: / })).toBeVisible();
      await memoryAssetViewerUtils.expectCurrentAssetId(page, lastAsset.id);

      await page.keyboard.press('ArrowLeft');
      await expect(outro).toHaveCount(0);
      await memoryAssetViewerUtils.expectCurrentAssetId(page, lastAsset.id);
    });

    test('restarts from item zero when Play again is clicked on the end card', async ({ page }) => {
      const { memory } = await pauseOnLastPhotoOfMemory(page, harness.list);
      await page.keyboard.press('ArrowRight');
      await memoryViewerUtils
        .locator(page)
        .locator('.fmp-end-card')
        .getByRole('button', { name: 'Play again' })
        .click();

      await memoryAssetViewerUtils.expectCurrentAssetId(page, memory.assets[0].id);
    });

    test('skips the title card when deep-linked past the first item', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);
      await expect(memoryViewerUtils.locator(page).locator('.fmp-title-card')).toHaveCount(0);
    });
  });

  test.describe('Player shortcuts and controls', () => {
    test('labels progress segments and opens the item drawer with G', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);

      const bar = page.getByRole('group', { name: 'Memory progress' });
      await expect(bar.getByRole('link', { name: `Go to item 2 of ${first.assets.length}` })).toHaveAttribute(
        'aria-current',
        'true',
      );

      await page.keyboard.press('g');
      const drawer = page.getByRole('region', { name: 'All items in this memory' });
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: /^Item 1: / }).click();
      await expect(drawer).toHaveCount(0);
      await memoryAssetViewerUtils.expectCurrentAssetId(page, first.assets[0].id);
    });

    test('End jumps to the final item and Home returns to the title card', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);

      await page.keyboard.press('End');
      await memoryAssetViewerUtils.expectCurrentAssetId(page, first.assets.at(-1)!.id);

      await page.keyboard.press('Home');
      await expect(memoryViewerUtils.locator(page).locator('.fmp-title-card')).toBeVisible();
      await memoryAssetViewerUtils.expectCurrentAssetId(page, first.assets[0].id);
    });

    test('M toggles soundtrack mute state', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);

      await page.keyboard.press('m');
      await expect(page.getByRole('button', { name: 'Mute soundtrack' })).toHaveAttribute('aria-pressed', 'true');
    });

    test('Make a movie opens the dialog without navigating to Studio', async ({ page }) => {
      const first = harness.list[0];
      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);

      await page.getByRole('button', { name: 'Make a movie', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Make a movie' })).toBeVisible();
      await expect(page).not.toHaveURL(/\/studio/);
    });
  });

  test.describe('Memory curation persistence', () => {
    test('persists rename, reorder and favorite state across reload', async ({ page }) => {
      const target = harness.list[2];
      const [itemA, itemB] = target.assets;
      const escapedB = new RegExp(itemB.originalFileName.replaceAll('.', String.raw`\.`));

      await memoryViewerUtils.openMemoryPageWithAsset(page, target.id, itemB.id);
      await page.keyboard.press('g');

      const drawer = page.getByRole('region', { name: 'All items in this memory' });
      await drawer.getByRole('button', { name: 'Rename memory' }).click();
      await page.getByRole('textbox', { name: 'Title' }).fill('Lake weekend');
      await page.getByRole('button', { name: 'Save', exact: true }).click();

      await drawer.getByRole('button', { name: 'Reorder' }).click();
      await drawer.getByRole('button', { name: `Move ${itemA.originalFileName} later` }).click();
      await expect(drawer.getByRole('button', { name: /^Item 1: / })).toHaveAccessibleName(escapedB);
      await drawer.getByRole('button', { name: 'Favorite memory' }).click();

      await page.reload();
      await memoryViewerUtils.waitForMemoryLoad(page);
      await expect(memoryViewerUtils.locator(page).locator('.fmp-heading strong')).toHaveText('Lake weekend');

      await page.keyboard.press('g');
      const refreshed = page.getByRole('region', { name: 'All items in this memory' });
      await expect(refreshed.getByRole('button', { name: /^Item 1: / })).toHaveAccessibleName(escapedB);
      await expect(refreshed.getByRole('button', { name: 'Remove memory from favorites' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  test.describe('Private memory archive export', () => {
    test('runs, cancels, retries and downloads an archive only on demand', async ({ page }) => {
      const first = harness.list[0];
      harness.memoryChanges.holdExports = true;

      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);
      expect(harness.memoryChanges.exports ?? []).toHaveLength(0);

      await page.getByRole('button', { name: 'Export this memory' }).click();
      await expect(page.getByRole('status', { name: `Exporting 1 of ${first.assets.length}` })).toBeVisible();

      await page.getByRole('button', { name: 'Cancel export' }).click();
      await expect(page.getByRole('button', { name: 'Export this memory' })).toBeVisible();

      harness.memoryChanges.holdExports = false;
      await page.getByRole('button', { name: 'Export this memory' }).click();
      const [downloaded] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download export' }).click(),
      ]);

      expect(downloaded.suggestedFilename()).toBe('Memory.zip');
      expect(harness.memoryChanges.exports!.map((job) => job.status)).toEqual(['ready', 'cancelled']);
    });
  });

  test.describe('Highlight video rendering', () => {
    test('configures, cancels, retries, downloads and saves a highlight clip', async ({ page }) => {
      const first = harness.list[0];
      harness.memoryChanges.holdExports = true;

      await memoryViewerUtils.openMemoryPageWithAsset(page, first.id, first.assets[1].id);
      expect(harness.memoryChanges.exports ?? []).toHaveLength(0);

      await page.getByRole('button', { name: 'Highlight video', exact: true }).click();
      const sheet = page.getByTestId('memory-highlight-dialog');
      await expect(sheet.getByLabel('Length')).toHaveValue('60');
      await expect(sheet.getByLabel('Resolution')).toHaveValue('2160p');

      await sheet.getByLabel('Length').selectOption('30');
      await sheet.getByLabel('Resolution').selectOption('1080p');
      await sheet.getByLabel('Sound').selectOption('silent');
      await sheet.getByRole('button', { name: 'Render' }).click();

      await expect(page.getByRole('status', { name: 'Rendering highlight video, 30%' })).toBeVisible();
      expect(harness.memoryChanges.exports![0]).toMatchObject({
        format: 'highlight',
        highlight: { lengthSeconds: 30, resolution: '1080p', audio: 'silent', destination: 'local' },
      });

      await page.getByRole('button', { name: 'Stop the highlight video' }).click();
      await page.getByRole('button', { name: 'Try the highlight video again' }).click();
      await expect(sheet.getByLabel('Length')).toHaveValue('30');

      harness.memoryChanges.holdExports = false;
      await sheet.getByRole('button', { name: 'Render' }).click();

      const [downloaded] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download highlight video' }).click(),
      ]);
      expect(downloaded.suggestedFilename()).toBe('Memory.mp4');
      expect(harness.memoryChanges.savedHighlights ?? []).toHaveLength(0);

      await page.getByRole('button', { name: 'Save highlight video to library' }).click();
      await expect(page.getByRole('link', { name: 'Open the highlight video in your library' })).toBeVisible();
      expect(harness.memoryChanges.savedHighlights).toHaveLength(1);
      expect(harness.memoryChanges.exports!.map((job) => job.status)).toEqual(['ready', 'cancelled']);
    });
  });

  test.describe('Memories index visibility', () => {
    test('hides a memory and restores it from the Hidden memories drawer', async ({ page }) => {
      await page.goto('/memories');
      await page
        .getByRole('button', { name: /^More actions for / })
        .first()
        .click();
      await page.getByRole('menuitem', { name: 'Hide memory' }).click();

      const hiddenSection = page.getByRole('region', { name: 'Hidden memories' });
      await expect(hiddenSection).toBeVisible();
      await hiddenSection.getByRole('button', { name: /^Show 1/ }).click();
      await hiddenSection.getByRole('button', { name: 'Restore' }).click();
      await expect(hiddenSection).toHaveCount(0);
    });
  });
});

test.describe('Single-item memory boundary navigation', () => {
  const harness = buildMemorySuiteHarness(
    [
      { year: 2024, assetCount: 2 },
      { year: 2023, assetCount: 1 },
      { year: 2022, assetCount: 2 },
    ],
    123,
  );

  test('shows both previous and next buttons when surrounded by neighboring memories', async ({ page }) => {
    const solo = harness.list[1];
    await openAssetFromMemoryGallery(page, solo, solo.assets[0]);
    await memoryAssetViewerUtils.expectPreviousButtonVisible(page);
    await memoryAssetViewerUtils.expectNextButtonVisible(page);
  });
});
