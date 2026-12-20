import { faker } from '@faker-js/faker';
import { expect, type Page, test } from '@playwright/test';
import {
  type Changes,
  createDefaultTimelineConfig,
  generateTimelineData,
  SeededRandom,
  selectRandom,
  type TimelineAssetConfig,
  type TimelineData,
} from 'src/ui/generators/timeline';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';
import { setupTimelineMockApiRoutes, TimelineTestContext } from 'src/ui/mock-network/timeline-network.js';
import { setupTrashMockApiRoutes } from 'src/ui/mock-network/trash-network.js';
import { utils } from 'src/utils.js';
import { assetViewerUtils } from '../timeline/utils';

const trashViewerUrl = (assetId: string) => `/user-settings?area=trash&section=contents&assetId=${assetId}`;

const pathnameOf = (page: Page) => new URL(page.url()).pathname;

const openPhotoViewer = async (page: Page, target: TimelineAssetConfig) => {
  await page.goto(`/photos/${target.id}`);
  await assetViewerUtils.waitForViewerLoad(page, target);
};

const moveCurrentToTrash = (page: Page) => page.getByLabel('Move to trash', { exact: true }).click();

const confirmPermanentDelete = async (page: Page) => {
  await page
    .getByTestId('asset-viewer-navbar-actions')
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete permanently' }).click();
};

const resetChanges = (target: Changes) => {
  target.albumAdditions = [];
  target.assetDeletions = [];
  target.assetArchivals = [];
  target.assetFavorites = [];
};

test.describe.configure({ mode: 'parallel' });

test.describe('Asset viewer navigation and deletion', () => {
  const random = new SeededRandom(529);
  const timelineCtx = new TimelineTestContext();
  const mutations: Changes = {
    albumAdditions: [],
    assetDeletions: [],
    assetArchivals: [],
    assetFavorites: [],
  };

  let ownerId: string;
  let timelineData: TimelineData;
  const catalog: TimelineAssetConfig[] = [];
  const purgedIds = new Set<string>();

  const activeTrashList = () =>
    catalog.filter((item) => mutations.assetDeletions.includes(item.id) && !purgedIds.has(item.id));

  test.beforeAll(async () => {
    utils.initSdk();
    ownerId = faker.string.uuid();
    timelineCtx.adminId = ownerId;
    timelineData = generateTimelineData({ ...createDefaultTimelineConfig(), ownerId });
    catalog.splice(0, catalog.length, ...[...timelineData.buckets.values()].flat());
  });

  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, ownerId);
    await setupTimelineMockApiRoutes(context, timelineData, mutations, timelineCtx);
  });

  test.afterEach(() => {
    timelineCtx.slowBucket = false;
    resetChanges(mutations);
  });

  test.describe('Library viewer (/photos/:id)', () => {
    const pickIndexed = () => {
      const item = selectRandom(catalog, random);
      return { item, pos: catalog.indexOf(item) };
    };

    test('steps forward with the next button', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${item.id}`);

      await page.getByLabel('View next asset').click();
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 1]);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${catalog[pos + 1].id}`);
    });

    test('steps backward with the previous button', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${item.id}`);

      await page.getByLabel('View previous asset').click();
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos - 1]);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${catalog[pos - 1].id}`);
    });

    test('steps forward with ArrowRight', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${item.id}`);

      await page.keyboard.press('ArrowRight');
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 1]);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${catalog[pos + 1].id}`);
    });

    test('steps backward with ArrowLeft', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${item.id}`);

      await page.keyboard.press('ArrowLeft');
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos - 1]);
      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${catalog[pos - 1].id}`);
    });

    test('advances five items forward via next button', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);

      for (let step = 1; step <= 5; step++) {
        await page.getByLabel('View next asset').click();
        await assetViewerUtils.waitForViewerLoad(page, catalog[pos + step]);
        await expect.poll(() => pathnameOf(page)).toBe(`/photos/${catalog[pos + step].id}`);
      }
    });

    test('retreats five items backward via previous button', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);

      for (let step = 1; step <= 5; step++) {
        await page.getByLabel('View previous asset').click();
        await assetViewerUtils.waitForViewerLoad(page, catalog[pos - step]);
        await expect.poll(() => pathnameOf(page)).toBe(`/photos/${catalog[pos - step].id}`);
      }
    });

    test('steps forward and back via keyboard to return to the start', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);

      for (const offset of [1, 2, 3]) {
        await page.keyboard.press('ArrowRight');
        await assetViewerUtils.waitForViewerLoad(page, catalog[pos + offset]);
      }

      for (const offset of [2, 1, 0]) {
        await page.keyboard.press('ArrowLeft');
        await assetViewerUtils.waitForViewerLoad(page, catalog[pos + offset]);
      }

      await expect.poll(() => pathnameOf(page)).toBe(`/photos/${item.id}`);
    });

    test('omits the next button on the final item', async ({ page }) => {
      const finalItem = catalog.at(-1)!;
      await openPhotoViewer(page, finalItem);
      await expect(page.getByLabel('View next asset')).toHaveCount(0);
    });

    test('omits the previous button on the first item', async ({ page }) => {
      const firstItem = catalog[0];
      await openPhotoViewer(page, firstItem);
      await expect(page.getByLabel('View previous asset')).toHaveCount(0);
    });

    test('trashing a photo moves to the following item', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);
      await moveCurrentToTrash(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 1]);
    });

    test('trashing two photos sequentially moves forward twice', async ({ page }) => {
      const { item, pos } = pickIndexed();
      await openPhotoViewer(page, item);
      await moveCurrentToTrash(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 1]);
      await moveCurrentToTrash(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 2]);
    });

    test('trashing the last photo steps to the preceding item', async ({ page }) => {
      const pos = catalog.length - 1;
      await openPhotoViewer(page, catalog[pos]);
      await moveCurrentToTrash(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos - 1]);
    });

    test('trashing the last two photos steps backward twice', async ({ page }) => {
      const pos = catalog.length - 1;
      await openPhotoViewer(page, catalog[pos]);
      await moveCurrentToTrash(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos - 1]);
      await moveCurrentToTrash(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos - 2]);
    });
  });

  test.describe('Command Center trash viewer', () => {
    const seedTrashSlice = () => {
      const anchor = selectRandom(catalog, random);
      const pos = catalog.indexOf(anchor);
      const sliceIds = catalog.slice(pos - 10, pos + 10).map((entry) => entry.id);
      mutations.assetDeletions.push(...sliceIds);
      return { anchor, pos };
    };

    test.beforeEach(async ({ context }) => {
      await setupTrashMockApiRoutes(context, activeTrashList, (restoredIds) => {
        mutations.assetDeletions = mutations.assetDeletions.filter((id) => !restoredIds.includes(id));
      });

      purgedIds.clear();
      await context.route('**/api/assets', async (route, request) => {
        if (request.method() !== 'DELETE') {
          return route.fallback();
        }
        const payload = request.postDataJSON() as { ids?: string[]; force?: boolean };
        if (payload.force && payload.ids) {
          for (const id of payload.ids) {
            purgedIds.add(id);
          }
        }
        return route.fulfill({ status: 204 });
      });
    });

    test('permanently deleting a trashed photo advances to the next item', async ({ page }) => {
      const { anchor, pos } = seedTrashSlice();
      await page.goto(trashViewerUrl(anchor.id));
      await assetViewerUtils.waitForViewerLoad(page, anchor);
      await confirmPermanentDelete(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 1]);
    });

    test('permanently deleting two trashed photos advances twice', async ({ page }) => {
      const { anchor, pos } = seedTrashSlice();
      await page.goto(trashViewerUrl(anchor.id));
      await assetViewerUtils.waitForViewerLoad(page, anchor);
      await confirmPermanentDelete(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 1]);
      await confirmPermanentDelete(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 2]);
    });

    test('permanently deleting the last trashed photo steps backward', async ({ page }) => {
      const { pos } = seedTrashSlice();
      const tail = catalog[pos + 9];
      await page.goto(trashViewerUrl(tail.id));
      await assetViewerUtils.waitForViewerLoad(page, tail);
      await confirmPermanentDelete(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 8]);
    });

    test('permanently deleting the last two trashed photos steps backward twice', async ({ page }) => {
      const { pos } = seedTrashSlice();
      const tail = catalog[pos + 9];
      await page.goto(trashViewerUrl(tail.id));
      await assetViewerUtils.waitForViewerLoad(page, tail);
      await confirmPermanentDelete(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 8]);
      await confirmPermanentDelete(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[pos + 7]);
    });
  });
});
