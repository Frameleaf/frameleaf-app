import { faker } from '@faker-js/faker';
import { expect, type Page, test } from '@playwright/test';
import {
  type Changes,
  createDefaultTimelineConfig,
  generateTimelineData,
  type TimelineAssetConfig,
  type TimelineData,
  toAssetResponseDto,
} from 'src/ui/generators/timeline';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';
import { setupTimelineMockApiRoutes, TimelineTestContext } from 'src/ui/mock-network/timeline-network.js';
import { assetViewerUtils } from '../timeline/utils';

const searchViewerPath = (assetId: string) => {
  const encoded = encodeURIComponent(JSON.stringify({ originalFileName: 'test' }));
  return `/search/photos/${assetId}?query=${encoded}`;
};

const openSearchPhoto = async (page: Page, target: TimelineAssetConfig) => {
  await page.goto(searchViewerPath(target.id));
  await assetViewerUtils.waitForViewerLoad(page, target);
};

const trashOpenPhoto = (page: Page) => page.getByLabel('Move to trash', { exact: true }).click();

test.describe.configure({ mode: 'parallel' });

test.describe('Search gallery viewer', () => {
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

  test.beforeAll(() => {
    const swEnabled = process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS === '1';
    test.fail(!swEnabled, 'Missing PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1 environment variable');

    ownerId = faker.string.uuid();
    timelineCtx.adminId = ownerId;
    timelineData = generateTimelineData({ ...createDefaultTimelineConfig(), ownerId });
    catalog.splice(0, catalog.length, ...timelineData.buckets.values().toArray().flat());
  });

  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, ownerId);
    await setupTimelineMockApiRoutes(context, timelineData, mutations, timelineCtx);

    await context.route('**/api/search/metadata', async (route, request) => {
      if (request.method() !== 'POST') {
        return route.fallback();
      }
      const remaining = catalog
        .slice(0, 5)
        .filter((entry) => !mutations.assetDeletions.includes(entry.id))
        .map((entry) => toAssetResponseDto(entry));

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          albums: { total: 0, count: 0, items: [], facets: [] },
          assets: {
            total: remaining.length,
            count: remaining.length,
            items: remaining,
            facets: [],
            nextPage: null,
          },
        },
      });
    });
  });

  test.afterEach(() => {
    timelineCtx.slowBucket = false;
    mutations.albumAdditions = [];
    mutations.assetDeletions = [];
    mutations.assetArchivals = [];
    mutations.assetFavorites = [];
  });

  test.describe('Search result viewer (/search/photos/:id)', () => {
    test('trashing an item advances to the next search result', async ({ page }) => {
      await openSearchPhoto(page, catalog[0]);
      await trashOpenPhoto(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[1]);
    });

    test('trashing two consecutive items advances twice', async ({ page }) => {
      await openSearchPhoto(page, catalog[0]);
      await trashOpenPhoto(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[1]);
      await trashOpenPhoto(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[2]);
    });

    test('navigating back and forth before trashing still advances forward', async ({ page }) => {
      await openSearchPhoto(page, catalog[1]);
      await page.getByLabel('View previous asset').click();
      await assetViewerUtils.waitForViewerLoad(page, catalog[0]);
      await page.getByLabel('View next asset').click();
      await assetViewerUtils.waitForViewerLoad(page, catalog[1]);
      await trashOpenPhoto(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[2]);
    });

    test('trashing the final search result steps back to the preceding item', async ({ page }) => {
      await openSearchPhoto(page, catalog[4]);
      await expect(page.getByLabel('View next asset')).toHaveCount(0);
      await trashOpenPhoto(page);
      await assetViewerUtils.waitForViewerLoad(page, catalog[3]);
      await expect(page.getByLabel('View previous asset')).toBeVisible();
    });
  });
});
