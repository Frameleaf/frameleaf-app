import { faker } from '@faker-js/faker';
import type { AssetResponseDto } from '@frameleaf/sdk';
import { type BrowserContext, type Page, test } from '@playwright/test';
import * as timelineGen from 'src/ui/generators/timeline';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';
import { setupTimelineMockApiRoutes, TimelineTestContext } from 'src/ui/mock-network/timeline-network.js';
import { utils } from 'src/utils.js';

export type AssetViewerTestFixture = {
  adminUserId: string;
  timelineRestData: timelineGen.TimelineData;
  assets: timelineGen.TimelineAssetConfig[];
  testContext: TimelineTestContext;
  changes: timelineGen.Changes;
  primaryAsset: timelineGen.TimelineAssetConfig;
  primaryAssetDto: AssetResponseDto;
};

const blankMutations = (): timelineGen.Changes => ({
  albumAdditions: [],
  assetArchivals: [],
  assetDeletions: [],
  assetFavorites: [],
});

const toggleSection = (enabled: boolean, sidebarWeb = false) => ({ enabled, sidebarWeb });

const buildTagsEnabledPreferences = () => ({
  albums: { defaultAssetOrder: 'desc' as const },
  cast: { gCastEnabled: false },
  download: { archiveSize: 4 * 1024 ** 3, includeEmbeddedVideos: false },
  emailNotifications: { albumInvite: true, albumUpdate: true, enabled: true },
  folders: toggleSection(false),
  memories: { duration: 5, enabled: true },
  people: toggleSection(true),
  purchase: { hideBuyButtonUntil: '2100-02-12T00:00:00.000Z', showSupportBadge: true },
  ratings: { enabled: false },
  recentlyAdded: { sidebarWeb: false },
  sharedLinks: toggleSection(true),
  tags: toggleSection(true),
});

export function setupAssetViewerFixture(seed: number): AssetViewerTestFixture {
  const random = new timelineGen.SeededRandom(seed);
  const ctx = new TimelineTestContext();

  const state: AssetViewerTestFixture = {
    adminUserId: '',
    timelineRestData: undefined as unknown as timelineGen.TimelineData,
    assets: [],
    testContext: ctx,
    changes: blankMutations(),
    primaryAsset: undefined as unknown as timelineGen.TimelineAssetConfig,
    primaryAssetDto: undefined as unknown as AssetResponseDto,
  };

  test.beforeAll(() => {
    const swEventsEnabled = process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS === '1';
    test.fail(!swEventsEnabled, 'Missing PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1 environment variable');

    utils.initSdk();
    const ownerId = faker.string.uuid();
    state.adminUserId = ownerId;
    ctx.adminId = ownerId;

    const generated = timelineGen.generateTimelineData({ ...timelineGen.createDefaultTimelineConfig(), ownerId });
    state.timelineRestData = generated;
    state.assets.splice(0, state.assets.length, ...generated.buckets.values().toArray().flat());

    const imageAssets = state.assets.filter((item) => item.isImage);
    state.primaryAsset = timelineGen.selectRandom(imageAssets, random);
    state.primaryAssetDto = timelineGen.toAssetResponseDto(state.primaryAsset);
  });

  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, state.adminUserId);
    await setupTimelineMockApiRoutes(context, state.timelineRestData, state.changes, state.testContext);
  });

  test.afterEach(() => {
    state.testContext.slowBucket = false;
    Object.assign(state.changes, blankMutations());
  });

  return state;
}

export async function ensureDetailPanelVisible(page: Page) {
  await page.locator('#frameleaf-asset-viewer').waitFor();
  const detailPanel = page.locator('#detail-panel');
  if (!(await detailPanel.isVisible())) {
    await page.keyboard.press('i');
    await detailPanel.waitFor();
  }
}

export async function enableTagsPreference(context: BrowserContext) {
  await context.route('**/users/me/preferences', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', json: buildTagsEnabledPreferences() }),
  );
}
