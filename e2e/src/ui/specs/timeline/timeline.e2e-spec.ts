import { faker } from '@faker-js/faker';
import { expect, type Page, test } from '@playwright/test';
import { DateTime } from 'luxon';
import {
  type Changes,
  createDefaultTimelineConfig,
  generateTimelineData,
  getAsset,
  SeededRandom,
  selectRandom,
  selectRandomMultiple,
  type TimelineAssetConfig,
  type TimelineData,
} from 'src/ui/generators/timeline';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';
import { setupSocketMock } from 'src/ui/mock-network/socket-network.js';
import {
  pageRoutePromise,
  setupTimelineMockApiRoutes,
  setupTrashMockApiRoutes,
  TimelineTestContext,
} from 'src/ui/mock-network/timeline-network';
import { utils } from 'src/utils.js';
import { startTimelineProfile } from './failure-profile';
import {
  assetViewerUtils,
  flowUtils,
  groupingUtils,
  padYearMonth,
  pageUtils,
  poll,
  scrubberUtils,
  selectionBarUtils,
  thumbnailUtils,
  timelineUtils,
} from './utils';

const railDestination = (page: Page, label: string) =>
  page.getByTestId('sidebar-parent').getByRole('link', { name: label, exact: true });

const measureTileRect = async (page: Page, assetId: string) => {
  const rect = await thumbnailUtils.withAssetId(page, assetId).boundingBox();
  return rect!;
};

const measureTileWidth = async (page: Page, assetId: string) => {
  const rect = await measureTileRect(page, assetId);
  return rect.width;
};

const verticalCenter = (rect: { y: number; height: number } | null) => rect!.y + rect!.height / 2;

const waitTwoFrames = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );

const openTimelineDays = async (page: Page) => {
  await pageUtils.openPhotosPage(page);
  await timelineUtils.setLayout(page, 'Timeline');
  await groupingUtils.expectMode(page, 'Days');
  await expect(groupingUtils.dayHeadings(page).first()).toBeVisible();
};

const capturedUtc = (catalog: TimelineAssetConfig[], assetId: string) => {
  const match = catalog.find((entry) => entry.id === assetId)!;
  return DateTime.fromISO(match.fileCreatedAt!, { zone: 'utc' });
};

const yearMonthKey = (catalog: TimelineAssetConfig[], assetId: string) => {
  const dt = capturedUtc(catalog, assetId);
  return `${dt.year}-${dt.month}`;
};

const restoreTrashedTile = async (page: Page, assetId: string) => {
  const card = page.locator('article', { has: page.locator(`img[src*="${assetId}"]`) });
  await expect(card).toBeVisible();
  const applyPromise = pageRoutePromise(page, '**/api/trash/apply', async (route) => {
    await route.fallback();
  });
  await card.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(applyPromise).resolves.toEqual({
    action: 'restore',
    ids: [assetId],
    token: expect.stringMatching(/^timeline-review-\d+$/),
  });
  await expect(card).toHaveCount(0);
};

test.describe.configure({ mode: 'parallel' });

test.describe('Library timeline', () => {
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
  const monthKeys: string[] = [];

  test.beforeAll(() => {
    const swEnabled = process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS === '1';
    test.fail(!swEnabled, 'Missing PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1 environment variable');

    utils.initSdk();
    ownerId = faker.string.uuid();
    timelineCtx.adminId = ownerId;
    timelineData = generateTimelineData({ ...createDefaultTimelineConfig(), ownerId });

    catalog.splice(0, catalog.length, ...timelineData.buckets.values().toArray().flat());
    monthKeys.splice(
      0,
      monthKeys.length,
      ...timelineData.buckets.keys().map((bucketKey) => {
        const [yr, mo] = bucketKey.split('-', 2);
        return `${yr}-${Number(mo)}`;
      }),
    );
  });

  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, ownerId);
    const { purge } = await setupTimelineMockApiRoutes(context, timelineData, mutations, timelineCtx);
    await setupTrashMockApiRoutes(context, timelineData, mutations, purge);
  });

  test.afterEach(() => {
    timelineCtx.slowBucket = false;
    mutations.albumAdditions = [];
    mutations.assetDeletions = [];
    mutations.assetArchivals = [];
    mutations.assetFavorites = [];
  });

  let stopProfiler: (() => Promise<void>) | undefined;
  test.beforeEach(async ({ page, browserName }, testInfo) => {
    stopProfiler = await startTimelineProfile(page, testInfo, browserName);
  });
  test.afterEach(async () => {
    await stopProfiler?.();
    stopProfiler = undefined;
  });

  const itemsForMonth = (ym: string) => catalog.filter((entry) => yearMonthKey(catalog, entry.id) === ym);
  const formatMonthLabel = (id: string) =>
    capturedUtc(catalog, id).setLocale('en').toLocaleString({ month: 'long', year: 'numeric' });
  const formatYearLabel = (id: string) => String(capturedUtc(catalog, id).year);
  const topYear = () => capturedUtc(catalog, catalog[0].id).year;
  const countInYear = (yr: number) => catalog.filter((entry) => capturedUtc(catalog, entry.id).year === yr).length;
  const scrolledCatalog = () => catalog.slice(100);

  const assertContinuousRowsAcrossMonths = async (page: Page, scrollStepPx = 50) => {
    const finalAssetId = catalog.at(-1)!.id;
    let boundaryCrossings = 0;
    let verifiedRows = 0;

    for (let tick = 0; tick < 240 && (boundaryCrossings === 0 || tick < 16); tick++) {
      await expect.poll(() => flowUtils.skeletonsNear(page, 480)).toBe(0);
      const visibleRows = await flowUtils.rowsOnScreen(page);
      const maxRightEdge = Math.max(...visibleRows.map((row) => row.at(-1)!.right));

      for (const row of visibleRows) {
        if (row.some(({ id }) => id === finalAssetId)) {
          continue;
        }
        expect(row.at(-1)!.right).toBeGreaterThan(maxRightEdge - 2);
        verifiedRows++;
        if (new Set(row.map(({ id }) => yearMonthKey(catalog, id))).size > 1) {
          boundaryCrossings++;
        }
      }

      await timelineUtils.locator(page).evaluate((el, dy) => el.scrollBy(0, dy), scrollStepPx);
    }

    expect(verifiedRows).toBeGreaterThan(0);
    expect(boundaryCrossings).toBeGreaterThan(0);
  };

  const assertViewportStableWhenMonthAboveLoads = async (
    page: Page,
    openView: () => Promise<void>,
    jumpToMonth: (ym: string) => Promise<void> = (ym) => scrubberUtils.clickMonth(page, ym),
  ) => {
    const chosenIdx = monthKeys.findIndex(
      (ym, idx) =>
        idx >= 2 && catalog.indexOf(itemsForMonth(monthKeys[idx - 1])[0]) >= 150 && itemsForMonth(ym).length >= 10,
    );
    expect(chosenIdx).toBeGreaterThan(0);

    const targetMonth = monthKeys[chosenIdx];
    const priorMonth = monthKeys[chosenIdx - 1];
    const gatedBucket = padYearMonth(priorMonth);

    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let bucketRequested = false;

    await page.route('**/api/timeline/bucket?*', async (route, request) => {
      if (new URL(request.url()).searchParams.get('timeBucket')?.startsWith(gatedBucket)) {
        bucketRequested = true;
        await gate;
      }
      await route.fallback();
    });

    await page.clock.install();
    await openView();
    await jumpToMonth(targetMonth);
    await expect
      .poll(() => thumbnailUtils.someInViewport(page, (id) => yearMonthKey(catalog, id) === targetMonth))
      .toBe(true);

    for (let step = 0; step < 60 && !bucketRequested; step++) {
      await timelineUtils.locator(page).evaluate((el) => el.scrollBy(0, -200));
      await page.waitForTimeout(100);
    }
    expect(bucketRequested).toBe(true);
    await expect
      .poll(() => thumbnailUtils.someInViewport(page, (id) => yearMonthKey(catalog, id) === targetMonth))
      .toBe(true);

    await page.clock.fastForward(1000);
    const snapshotBefore = await flowUtils.placesOnScreen(page);
    expect(Object.keys(snapshotBefore).length).toBeGreaterThan(0);

    unblock();
    const trailingAbove = itemsForMonth(priorMonth).at(-1)!;
    await expect(thumbnailUtils.withAssetId(page, trailingAbove.id)).toHaveCount(1);
    await waitTwoFrames(page);

    const snapshotAfter = await flowUtils.placesOnScreen(page);
    for (const [id, box] of Object.entries(snapshotBefore)) {
      expect(snapshotAfter[id], id).toBeDefined();
      expect(Math.abs(snapshotAfter[id].top - box.top), id).toBeLessThanOrEqual(1);
      expect(Math.abs(snapshotAfter[id].left - box.left), id).toBeLessThanOrEqual(1);
      expect(Math.abs(snapshotAfter[id].width - box.width), id).toBeLessThanOrEqual(1);
    }

    const trailingTarget = itemsForMonth(targetMonth).at(-1)!;
    const isTargetScrolledPast = () =>
      timelineUtils.locator(page).evaluate((el, id) => {
        const node = el.querySelector(`[data-asset-id="${CSS.escape(id)}"]`);
        return Boolean(node && node.getBoundingClientRect().bottom < el.getBoundingClientRect().top);
      }, trailingTarget.id);

    for (let step = 0; step < 60 && !(await isTargetScrolledPast()); step++) {
      await timelineUtils.locator(page).evaluate((el) => el.scrollBy(0, 300));
      await page.waitForTimeout(100);
    }
    expect(await isTargetScrolledPast()).toBe(true);
    await waitTwoFrames(page);

    for (let step = 0; step < 60 && (await thumbnailUtils.withAssetId(page, trailingAbove.id).count()) === 0; step++) {
      await timelineUtils.locator(page).evaluate((el) => el.scrollBy(0, -200));
      await page.waitForTimeout(100);
    }
    await thumbnailUtils.withAssetId(page, trailingAbove.id).scrollIntoViewIfNeeded();
    await expect.poll(() => flowUtils.skeletonsNear(page)).toBe(0);

    const rows = await flowUtils.rowsOnScreen(page);
    const maxRight = Math.max(...rows.map((row) => row.at(-1)!.right));
    const seamRow = rows.find((row) => row.some(({ id }) => id === trailingAbove.id));
    expect(seamRow).toBeDefined();
    expect(seamRow!.at(-1)!.right).toBeGreaterThan(maxRight - 2);
  };

  const trashSelectedAsset = async (page: Page, assetId: string) => {
    await thumbnailUtils.ensureSelected(page, assetId);
    const pendingDelete = pageRoutePromise(page, '**/api/assets', async (route, request) => {
      const body = request.postDataJSON();
      mutations.assetDeletions.push(...body.ids);
      await route.fulfill({ status: 204 });
    });
    await selectionBarUtils.action(page, 'Delete').click();
    await expect(pendingDelete).resolves.toEqual({ force: false, ids: [assetId], libraryScope: 'personal' });
  };

  const interceptVisibilityUpdate = (page: Page, visibility: 'archive' | 'timeline') =>
    pageRoutePromise(page, '**/api/assets', async (route, request) => {
      const body = request.postDataJSON();
      if (body.visibility !== visibility) {
        return route.fallback();
      }
      if (visibility === 'archive') {
        mutations.assetArchivals.push(...body.ids);
      } else {
        mutations.assetArchivals = mutations.assetArchivals.filter((id) => !body.ids.includes(id));
      }
      await route.fulfill({ status: 204 });
    });

  const interceptFavoriteUpdate = (page: Page) =>
    pageRoutePromise(page, '**/api/assets', async (route, request) => {
      const body = request.postDataJSON();
      if (body.isFavorite === undefined) {
        return route.fallback();
      }
      if (body.isFavorite) {
        mutations.assetFavorites.push(...body.ids);
      } else {
        mutations.assetFavorites = mutations.assetFavorites.filter((id) => !body.ids.includes(id));
      }
      await route.fulfill({ status: 204 });
    });

  test.describe('Photos route (/photos)', () => {
    test('writes initial view query only after router initialization', async ({ page }) => {
      const routerErrors: string[] = [];
      page.on('pageerror', (err) => {
        if (err.message.includes('before router is initialized')) {
          routerErrors.push(err.message);
        }
      });

      await page.goto('/photos');
      await expect(page.getByRole('button', { name: 'Browse', exact: true })).toBeVisible();
      await expect.poll(() => new URL(page.url()).searchParams.has('fl')).toBe(true);
      await expect(page.getByTestId('frameleaf-show-more')).toHaveCount(0);
      expect(routerErrors).toEqual([]);
    });

    test('opens /photos in Browse layout with visible assets', async ({ page }) => {
      await page.goto('/photos');
      await timelineUtils.waitForTimelineLoad(page);
      await expect(timelineUtils.layoutButton(page, 'Browse')).toHaveAttribute('aria-pressed', 'true');
      await thumbnailUtils.expectTimelineHasOnScreenAssets(page);
    });

    test('deep links directly to the final photo with keyboard focus', async ({ page }) => {
      const finalItem = catalog.at(-1)!;
      await pageUtils.deepLinkPhotosPage(page, finalItem.id);
      await thumbnailUtils.expectTimelineHasOnScreenAssets(page);
      await thumbnailUtils.expectInViewport(page, finalItem.id);
      await assetViewerUtils.expectActiveAssetToBe(page, finalItem.id);
    });

    const deepLinkRng = new SeededRandom(529);
    for (let sample = 0; sample < 10; sample++) {
      test(`deep links to sampled asset #${sample}`, async ({ page }) => {
        const picked = selectRandom(catalog, deepLinkRng);
        await pageUtils.deepLinkPhotosPage(page, picked.id);
        await thumbnailUtils.expectTimelineHasOnScreenAssets(page);
        await thumbnailUtils.expectInViewport(page, picked.id);
      });
    }

    test('restores scroll position after opening the viewer and navigating back', async ({ page }) => {
      const target = selectRandom(scrolledCatalog(), new SeededRandom(22));
      await pageUtils.deepLinkPhotosPage(page, target.id);
      const initialScroll = await timelineUtils.getScrollTop(page);

      await thumbnailUtils.clickAssetId(page, target.id);
      await assetViewerUtils.waitForViewerLoad(page, target);
      await page.goBack();
      await timelineUtils.waitForTimelineLoad(page);
      await expect.poll(() => timelineUtils.getScrollTop(page)).toBe(initialScroll);
    });

    test('restores scroll after stepping forward in viewer and pressing Back twice', async ({ page }) => {
      const target = selectRandom(scrolledCatalog(), new SeededRandom(49));
      const following = catalog[catalog.indexOf(target) + 1];
      await pageUtils.deepLinkPhotosPage(page, target.id);
      const initialScroll = await timelineUtils.getScrollTop(page);

      await thumbnailUtils.clickAssetId(page, target.id);
      await assetViewerUtils.waitForViewerLoad(page, target);
      await expect.poll(() => new URL(page.url()).pathname).toBe(`/photos/${target.id}`);

      await page.getByLabel('View next asset').click();
      await assetViewerUtils.waitForViewerLoad(page, following);
      await expect.poll(() => new URL(page.url()).pathname).toBe(`/photos/${following.id}`);

      await page.goBack();
      await assetViewerUtils.waitForViewerLoad(page, target);
      await page.goBack();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/photos');
      await timelineUtils.waitForTimelineLoad(page);
      await expect.poll(async () => Math.abs((await timelineUtils.getScrollTop(page)) - initialScroll)).toBeLessThan(5);
    });

    test('scrolls timeline bottom to the active item after advancing 15+ steps in viewer', async ({ page }) => {
      await pageUtils.deepLinkPhotosPage(page, catalog[0].id);
      const visibleAtStart = new Set(await thumbnailUtils.idsInViewport(page));

      await thumbnailUtils.clickAssetId(page, catalog[0].id);
      await assetViewerUtils.waitForViewerLoad(page, catalog[0]);

      let pos = 0;
      while (pos < 15 || visibleAtStart.has(catalog[pos].id)) {
        pos++;
        await page.getByLabel('View next asset').click();
        await assetViewerUtils.waitForViewerLoad(page, catalog[pos]);
      }

      await page.getByRole('button', { name: /^(Go back|Close viewer)$/ }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/photos');
      await thumbnailUtils.expectInViewport(page, catalog[pos].id);
      await thumbnailUtils.expectBottomIsTimelineBottom(page, catalog[pos].id);
    });

    test('scrolls timeline top to the active item after stepping back 15+ items from the end', async ({ page }) => {
      const tail = catalog.at(-1)!;
      await pageUtils.deepLinkPhotosPage(page, tail.id);
      const visibleAtStart = new Set(await thumbnailUtils.idsInViewport(page));

      await thumbnailUtils.clickAssetId(page, tail.id);
      await assetViewerUtils.waitForViewerLoad(page, tail);

      let offset = 0;
      while (offset < 15 || visibleAtStart.has(catalog.at(-1 - offset)!.id)) {
        offset++;
        await page.getByLabel('View previous asset').click();
        await assetViewerUtils.waitForViewerLoad(page, catalog.at(-1 - offset)!);
      }

      await page.getByRole('button', { name: /^(Go back|Close viewer)$/ }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/photos');
      const landed = catalog.at(-1 - offset)!;
      await thumbnailUtils.expectInViewport(page, landed.id);
      await thumbnailUtils.expectTopIsTimelineTop(page, landed.id);
    });

    test('preserves anchored tile across layout switches and restores chosen layout on reload', async ({ page }) => {
      const target = selectRandom(scrolledCatalog(), new SeededRandom(311));
      await pageUtils.deepLinkPhotosPage(page, target.id);
      await thumbnailUtils.expectInViewport(page, target.id);

      for (const layout of ['Timeline', 'Work', 'Browse'] as const) {
        await timelineUtils.setLayout(page, layout);
        await thumbnailUtils.expectInViewport(page, target.id);
      }

      await timelineUtils.setLayout(page, 'Timeline');
      await page.reload();
      await timelineUtils.waitForTimelineLoad(page);
      await expect(timelineUtils.layoutButton(page, 'Timeline')).toHaveAttribute('aria-pressed', 'true');
    });
  });

  test.describe('Library session continuity', () => {
    test('retains selected items across layout switches', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.ensureSelected(page, catalog[0].id);
      await thumbnailUtils.ensureSelected(page, catalog[1].id);
      await expect(selectionBarUtils.locator(page)).toContainText('2 selected');

      for (const layout of ['Timeline', 'Work', 'Browse'] as const) {
        await timelineUtils.setLayout(page, layout);
        await expect(selectionBarUtils.locator(page)).toContainText('2 selected');
      }
    });

    test('restores library keyboard shortcuts after leaving the viewer', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const first = catalog[0];
      await thumbnailUtils.clickAssetId(page, first.id);
      await assetViewerUtils.waitForViewerLoad(page, first);
      await page.goBack();
      await timelineUtils.waitForTimelineLoad(page);
      await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);

      const widthBefore = await measureTileWidth(page, first.id);
      await timelineUtils.locator(page).hover();
      for (let i = 0; i < 3; i++) {
        await page.keyboard.press('+');
      }
      await expect.poll(() => measureTileWidth(page, first.id)).toBeGreaterThan(widthBefore);
    });

    test('falls back cleanly to the library when a deep-linked asset returns 404', async ({ page }) => {
      const missing = catalog[3];
      await page.route(`**/api/assets/${missing.id}`, (route) =>
        route.fulfill({ status: 404, json: { message: 'Not found', statusCode: 404 } }),
      );
      await page.goto(`/photos/${missing.id}`);
      await expect(page).toHaveURL(/\/photos(?:\?|$)/);
      await timelineUtils.waitForTimelineLoad(page);
      await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);
    });

    test('keeps the portable query fields untouched when switching layouts', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await expect.poll(() => new URL(page.url()).searchParams.get('fl')).not.toBeNull();

      const extractPortable = () => {
        const parsed = JSON.parse(new URL(page.url()).searchParams.get('fl')!) as Record<string, unknown>;
        return { scope: parsed.scope, query: parsed.query, sort: parsed.sort };
      };

      const baseline = extractPortable();
      for (const layout of ['Timeline', 'Work', 'Browse', 'Timeline'] as const) {
        await timelineUtils.setLayout(page, layout);
        expect(extractPortable()).toEqual(baseline);
      }
    });

    test('prunes items from selection when trashed or deleted over WebSocket', async ({ context, page }) => {
      const socket = await setupSocketMock(context);
      await pageUtils.openPhotosPage(page);
      await expect.poll(() => socket.connected()).toBe(1);

      for (const idx of [0, 1, 2]) {
        await thumbnailUtils.ensureSelected(page, catalog[idx].id);
      }
      await expect(selectionBarUtils.locator(page)).toContainText('3 selected');

      mutations.assetDeletions.push(catalog[1].id);
      socket.emit('on_asset_trash', [catalog[1].id]);
      await expect(thumbnailUtils.withAssetId(page, catalog[1].id)).toHaveCount(0);
      await expect(selectionBarUtils.locator(page)).toContainText('2 selected');

      mutations.assetDeletions.push(catalog[2].id);
      socket.emit('on_asset_delete', catalog[2].id);
      await expect(thumbnailUtils.withAssetId(page, catalog[2].id)).toHaveCount(0);
      await expect(selectionBarUtils.locator(page)).toContainText('1 selected');
      await expect(thumbnailUtils.selectButton(page, catalog[0].id)).toBeChecked();
    });

    test('shows empty filter state and restores library when cleared', async ({ page }) => {
      const emptyTagId = faker.string.uuid();
      await page.route('**/api/timeline/buckets?*', (route, request) =>
        new URL(request.url()).searchParams.get('tagId') === emptyTagId
          ? route.fulfill({ json: [] })
          : route.fallback(),
      );

      await pageUtils.openPhotosPage(page);
      await expect.poll(() => new URL(page.url()).searchParams.get('fl')).not.toBeNull();

      const rawState = JSON.parse(new URL(page.url()).searchParams.get('fl')!);
      rawState.query = { ...rawState.query, filter: { tagIds: { any: [emptyTagId] } } };
      const nextUrl = new URL(page.url());
      nextUrl.searchParams.set('fl', JSON.stringify(rawState));

      await page.goto(nextUrl.pathname + nextUrl.search);
      await expect(page.getByText('No matching photos or videos')).toBeVisible();
      await expect(thumbnailUtils.locator(page)).toHaveCount(0);

      await page.getByRole('button', { name: 'Clear search and filters' }).click();
      await timelineUtils.waitForTimelineLoad(page);
      await expect.poll(() => JSON.parse(new URL(page.url()).searchParams.get('fl')!).query?.filter ?? {}).toEqual({});
    });

    test('renders empty Favorites state without library toolbar or upload actions', async ({ page }) => {
      await page.route('**/api/timeline/buckets?*', (route, request) =>
        new URL(request.url()).searchParams.get('isFavorite') === 'true'
          ? route.fulfill({ json: [] })
          : route.fallback(),
      );
      await page.goto('/favorites');

      await expect(page.getByRole('heading', { name: 'No favorites yet' })).toBeVisible();
      await expect(page.getByText('Heart a photo or video to keep it here.', { exact: false })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add photos' })).toHaveCount(0);
      await expect(page.getByTestId('frameleaf-results-toolbar')).toHaveCount(0);
      await expect(page.getByTestId('library-status-bar')).toHaveCount(0);
    });
  });

  test.describe('Responsive chrome and sticky layout', () => {
    for (const layout of ['Timeline', 'Browse', 'Work'] as const) {
      test(`${layout}: aligns initial rows directly beneath header content`, async ({ page }) => {
        await pageUtils.openPhotosPage(page);
        await timelineUtils.setLayout(page, layout);

        const headerEnd = page.locator('.fl-timeline-top-end');
        const firstMonth = page.locator('.fl-month').first();
        await expect(firstMonth).toBeVisible();

        await expect
          .poll(async () => {
            const [endRect, monthRect] = await Promise.all([headerEnd.boundingBox(), firstMonth.boundingBox()]);
            return Math.abs(Math.round((monthRect?.y ?? Infinity) - (endRect?.y ?? 0)));
          })
          .toBeLessThanOrEqual(24);
      });
    }

    test('keeps the frosted results toolbar pinned during scroll', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const scroller = page.locator('.fl-timeline-scroll');
      const toolbar = page.getByTestId('frameleaf-results-toolbar');
      const rectBefore = await toolbar.boundingBox();

      await scroller.evaluate((el) => el.scrollBy(0, 3000));
      await expect(toolbar).toBeInViewport();
      const [rectAfter, scrollerRect] = await Promise.all([toolbar.boundingBox(), scroller.boundingBox()]);
      expect(rectAfter!.y).toBeLessThanOrEqual(rectBefore!.y);
      expect(Math.abs(rectAfter!.y - scrollerRect!.y)).toBeLessThanOrEqual(1);

      const stickyOffset = await page
        .getByTestId('frameleaf-library')
        .evaluate((el) => Number(getComputedStyle(el).getPropertyValue('--fl-sticky-offset').replace('px', '')));
      expect(stickyOffset).toBeGreaterThan(0);
    });

    test('shows onboarding upload actions and hides photo chrome for an empty library', async ({ page }) => {
      await page.route('**/api/timeline/buckets?*', (route) => route.fulfill({ json: [] }));
      await page.goto('/photos');

      await expect(page.getByRole('heading', { name: 'Your library starts here' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add photos' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add a folder' })).toBeVisible();
      await expect(page.getByTestId('frameleaf-results-toolbar')).toHaveCount(0);
      await expect(page.getByRole('group', { name: 'Layout' })).toHaveCount(0);
      await expect(page.getByTestId('library-status-bar')).toHaveCount(0);
    });

    test('renders single-line toolbar and overflow actions on mobile viewport', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await pageUtils.openPhotosPage(page);

      const toolbar = page.getByTestId('frameleaf-results-toolbar');
      const countLabel = toolbar.getByTestId('frameleaf-result-count');
      const sortPicker = toolbar.getByRole('combobox', { name: 'Sort by' });
      const overflowBtn = toolbar.getByRole('button', { name: 'More library actions' });

      await expect(countLabel).toBeVisible();
      await expect(page.getByRole('group', { name: 'Layout' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'View options' })).toHaveCount(0);
      await expect(sortPicker).toBeVisible();
      await expect(overflowBtn).toBeVisible();
      await expect(toolbar.getByRole('button', { name: 'List view' })).toBeHidden();

      const [countRect, overflowRect, sortRect] = await Promise.all([
        countLabel.boundingBox(),
        overflowBtn.boundingBox(),
        sortPicker.boundingBox(),
      ]);
      expect(Math.abs(verticalCenter(countRect) - verticalCenter(overflowRect))).toBeLessThanOrEqual(12);
      expect(Math.abs(verticalCenter(countRect) - verticalCenter(sortRect))).toBeLessThanOrEqual(12);

      await overflowBtn.click();
      const menu = page.getByRole('menu', { name: 'More library actions' });
      await expect(menu.getByRole('menuitem', { name: 'Slideshow' })).toBeVisible();
      await menu.getByRole('menuitem', { name: 'List view' }).click();
      await expect(page).toHaveURL(/%22view%22%3A%22list%22/);

      await timelineUtils.setLayout(page, 'Timeline');
      await expect(page.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'timeline');
    });

    test('stops the mobile navigation drawer above the bottom tab bar', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await pageUtils.openPhotosPage(page);

      const bottomTabs = page.getByRole('navigation', { name: 'Sections' });
      await expect(bottomTabs).toBeVisible();
      await page.getByRole('button', { name: 'Main menu' }).click();
      await expect(bottomTabs).toBeVisible();

      const [drawerRect, tabsRect] = await Promise.all([
        page.getByTestId('sidebar-parent').boundingBox(),
        bottomTabs.boundingBox(),
      ]);
      expect(drawerRect!.y + drawerRect!.height).toBeLessThanOrEqual(tabsRect!.y);

      const settingsLink = railDestination(page, 'Settings');
      await settingsLink.scrollIntoViewIfNeeded();
      await settingsLink.click();
      await expect(page).toHaveURL(/settings/);
    });

    test('scrolls the Timeline grouping bar out of view while keeping the results toolbar sticky', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Timeline');
      const groupingBar = page.getByRole('group', { name: 'Timeline grouping' });
      await expect(groupingBar).toBeVisible();

      await page.locator('.fl-timeline-scroll').evaluate((el) => el.scrollBy(0, 2000));
      await expect(page.getByTestId('frameleaf-results-toolbar')).toBeInViewport();

      const [scrollerRect, groupingRect] = await Promise.all([
        page.locator('.fl-timeline-scroll').boundingBox(),
        groupingBar.boundingBox(),
      ]);
      expect(groupingRect!.y + groupingRect!.height).toBeLessThanOrEqual(scrollerRect!.y);
    });
  });

  test.describe('Library toolbar and quick actions', () => {
    test('exposes filter menu, View inspector switch, and overflow menu actions', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const toolbar = page.getByTestId('frameleaf-results-toolbar');

      await expect(toolbar.getByTestId('frameleaf-result-count')).toHaveText(/items$/);
      await expect(toolbar.getByRole('button', { name: 'Filter', exact: true })).toBeVisible();
      await toolbar.getByRole('button', { name: 'Choose a filter' }).click();
      await expect(page.getByRole('menu', { name: 'Choose a filter' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu', { name: 'Choose a filter' })).toBeHidden();
      await expect(toolbar.getByRole('button', { name: 'Slideshow' })).toBeEnabled();
      await expect(toolbar.getByRole('combobox', { name: 'Sort by' })).toHaveValue('captured-desc');

      await toolbar.getByRole('button', { name: 'View', exact: true }).click();
      await toolbar.getByRole('switch', { name: 'Show information panel' }).click();
      await expect(page.getByTestId('frameleaf-work-inspector')).toBeVisible();

      await toolbar.getByRole('button', { name: 'More library actions' }).click();
      const overflow = page.getByRole('menu', { name: 'More library actions' });
      await expect(overflow).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'View actions' })).toHaveCount(0);
      await expect(overflow.getByRole('menuitem', { name: 'Compare selected items' })).toHaveCount(0);
    });

    test('renders 36px toolbar buttons with an expanded 44px pointer hit target', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);

      const toolbar = page.getByTestId('frameleaf-results-toolbar');
      const viewBtn = toolbar.getByRole('button', { name: 'View', exact: true });
      await expect(viewBtn).toBeVisible();

      const geometry = await viewBtn.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const midX = rect.left + rect.width / 2;
        const hitsButton = (y: number) => {
          const hit = document.elementFromPoint(midX, y);
          return hit === el || el.contains(hit);
        };
        return {
          height: Math.round(rect.height),
          inside: hitsButton(rect.top + rect.height / 2),
          above: hitsButton(rect.top - 3.5),
          below: hitsButton(rect.bottom + 3.5),
          beyondAbove: hitsButton(rect.top - 5),
          beyondBelow: hitsButton(rect.bottom + 5),
        };
      });
      expect(geometry).toEqual({
        height: 36,
        inside: true,
        above: true,
        below: true,
        beyondAbove: false,
        beyondBelow: false,
      });

      const rect = (await viewBtn.boundingBox())!;
      await page.mouse.click(rect.x + rect.width / 2, rect.y - 3);
      await expect(toolbar.getByRole('switch', { name: 'Show information panel' })).toBeVisible();
    });

    test('supports filename sorting and List view in Browse while restricting Timeline sort options', async ({
      page,
    }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Browse');
      const toolbar = page.getByTestId('frameleaf-results-toolbar');

      const orderedReq = page.waitForRequest((req) => req.url().includes('/api/timeline/ordered'));
      await toolbar.getByRole('combobox', { name: 'Sort by' }).selectOption('filename');
      await orderedReq;

      const smallestId = catalog.map((item) => item.id).toSorted((a, b) => a.localeCompare(b))[0];
      await expect(page.locator('[data-testid="frameleaf-asset-tile"]').first()).toHaveAttribute(
        'data-asset-id',
        smallestId,
      );

      await toolbar.getByRole('button', { name: 'List view' }).click();
      await expect(page.locator('[data-testid="frameleaf-asset-tile"]').first()).toHaveAttribute('data-layout', 'list');
      await toolbar.getByRole('button', { name: 'Grid view' }).click();
      await toolbar.getByRole('combobox', { name: 'Sort by' }).selectOption('captured-desc');

      await timelineUtils.setLayout(page, 'Timeline');
      await expect(toolbar.getByRole('option', { name: 'Filename' })).toHaveJSProperty('disabled', true);
      await expect(toolbar.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');

      await toolbar.getByRole('button', { name: 'List view' }).click();
      await expect(page.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'browse');
      await expect(page.locator('[data-testid="frameleaf-asset-tile"]').first()).toHaveAttribute('data-layout', 'list');
    });

    test('opens the keyboard shortcuts sheet with ? and closes via Done', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.locator(page).hover();
      await page.keyboard.press('Shift+?');

      const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
      await expect(sheet).toBeVisible();
      await expect(sheet.getByText('Move focus left or right')).toBeVisible();
      await expect(sheet.getByText(/Shortcuts pause while you type in a field/)).toBeVisible();
      await sheet.getByRole('button', { name: 'Done' }).click();
      await expect(sheet).toBeHidden();
    });

    test('reveals hover actions on a tile and toggles favorite with F', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const target = catalog.slice(0, 10).find((entry) => !entry.isFavorite) ?? catalog[0];
      const tile = thumbnailUtils.withAssetId(page, target.id);

      await tile.hover();
      const quickBar = tile.getByRole('group', { name: /^Actions for / });
      await expect(quickBar).toBeVisible();
      await expect(quickBar.getByRole('button')).toHaveCount(4);

      const favCall = interceptFavoriteUpdate(page);
      await thumbnailUtils.openButton(page, target.id).focus();
      await page.keyboard.press('f');
      await expect(favCall).resolves.toEqual({ isFavorite: !target.isFavorite, ids: [target.id] });
    });
  });

  test.describe('Keyboard navigation', () => {
    test('moves tile focus left and right with ArrowRight and ArrowLeft', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.openButton(page, catalog[0].id).focus();

      const readScroll = () => timelineUtils.locator(page).evaluate((el) => el.scrollTop);
      const startScroll = await readScroll();
      let threshold = 0;

      while ((await readScroll()) === startScroll) {
        threshold++;
        await page.keyboard.press('ArrowRight');
        await assetViewerUtils.expectActiveAssetToBe(page, catalog[threshold].id);
        expect(threshold).toBeLessThan(60);
      }

      for (let idx = threshold; idx <= threshold + 5; idx++) {
        if (idx > threshold) {
          await page.keyboard.press('ArrowRight');
          await assetViewerUtils.expectActiveAssetToBe(page, catalog[idx].id);
        }
        await thumbnailUtils.expectBottomIsTimelineBottom(page, catalog[idx].id);
      }

      for (let idx = threshold + 4; idx > 0; idx--) {
        await page.keyboard.press('ArrowLeft');
        await assetViewerUtils.expectActiveAssetToBe(page, catalog[idx].id);
      }
      await thumbnailUtils.expectTopIsTimelineTop(page, catalog[1].id);
    });

    test('moves tile focus across rows with ArrowDown and ArrowUp', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.openButton(page, catalog[0].id).focus();

      const focusedPos = async () => {
        const id = await thumbnailUtils.activeAssetId(page);
        return catalog.findIndex((entry) => entry.id === id);
      };

      let pos = await focusedPos();
      for (let step = 0; step < 6; step++) {
        await page.keyboard.press('ArrowDown');
        const prev = pos;
        await expect.poll(focusedPos).toBeGreaterThan(prev);
        pos = await focusedPos();
        await thumbnailUtils.expectInViewport(page, catalog[pos].id);
      }

      for (let step = 0; step < 6; step++) {
        await page.keyboard.press('ArrowUp');
        const prev = pos;
        await expect.poll(focusedPos).toBeLessThan(prev);
        pos = await focusedPos();
        await thumbnailUtils.expectInViewport(page, catalog[pos].id);
      }
      expect(pos).toBe(0);
    });

    test('traverses tiles sequentially with Tab and Shift+Tab', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.openButton(page, catalog[0].id).focus();

      const collectDistinctIds = async (shortcut: string, targetCount: number) => {
        const visited: string[] = [];
        let previous = await thumbnailUtils.activeAssetId(page);
        while (visited.length < targetCount) {
          await page.keyboard.press(shortcut);
          const current = await thumbnailUtils.activeAssetId(page);
          if (current && current !== previous) {
            visited.push(current);
          }
          previous = current;
        }
        return visited;
      };

      expect(await collectDistinctIds('Tab', 20)).toEqual(catalog.slice(1, 21).map((entry) => entry.id));
      expect(await collectDistinctIds('Shift+Tab', 20)).toEqual(
        catalog
          .slice(0, 20)
          .map((entry) => entry.id)
          .toReversed(),
      );
    });

    for (const [shortcut, unit] of [
      ['d', 'days'],
      ['m', 'months'],
      ['y', 'years'],
    ] as const) {
      test(`switches grouping to ${unit} via ${shortcut.toUpperCase()}`, async ({ page }) => {
        await pageUtils.openPhotosPage(page);
        await expect(timelineUtils.layoutButton(page, 'Browse')).toHaveAttribute('aria-pressed', 'true');
        await timelineUtils.locator(page).hover();
        await page.keyboard.press(shortcut);

        await expect(timelineUtils.layoutButton(page, 'Timeline')).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(() => timelineUtils.grouping(page)).toBe(unit);
        if (unit === 'days') {
          await thumbnailUtils.expectTimelineHasOnScreenAssets(page);
        } else {
          await expect(groupingUtils.cards(page).first()).toBeVisible();
        }
      });
    }

    test('focuses the month scrubber with G and navigates dates via keyboard', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.locator(page).hover();
      await page.keyboard.press('g');

      await expect(timelineUtils.layoutButton(page, 'Timeline')).toHaveAttribute('aria-pressed', 'true');
      const slider = scrubberUtils.slider(page);
      await expect(slider).toBeFocused();

      await page.keyboard.press('End');
      await expect
        .poll(() => thumbnailUtils.someInViewport(page, (id) => yearMonthKey(catalog, id) === monthKeys.at(-1)))
        .toBe(true);

      await page.keyboard.press('Home');
      await thumbnailUtils.expectInViewport(page, catalog[0].id);

      const sampledIndices = selectRandomMultiple(
        Array.from({ length: 20 }, (_, i) => i),
        4,
        new SeededRandom(4782),
      ).toSorted((a, b) => a - b);

      for (const targetIdx of sampledIndices) {
        await page.keyboard.press('Home');
        await expect(slider).toHaveAttribute('aria-valuenow', '0');
        for (let step = 1; step <= targetIdx; step++) {
          await page.keyboard.press('ArrowDown');
          await expect(slider).toHaveAttribute('aria-valuenow', String(step));
        }
        await thumbnailUtils.expectInViewport(page, itemsForMonth(monthKeys[targetIdx])[0].id);
      }
    });
  });

  test.describe('Timeline grouping modes', () => {
    const ALL_HEADING = 'All photos and videos';

    test('cycles Months, Years and Days through the grouping control', async ({ page }) => {
      await openTimelineDays(page);
      const initialDayLabels = await groupingUtils.dayHeadings(page).allTextContents();

      await groupingUtils.choose(page, 'Months');
      await expect.poll(() => timelineUtils.grouping(page)).toBe('months');
      await expect(page.getByRole('status').filter({ hasText: 'Grouped by months' })).toHaveCount(1);
      await expect(groupingUtils.dayHeadings(page)).toHaveCount(0);

      const firstMonthCard = groupingUtils.cards(page).first();
      await expect(firstMonthCard.locator('.fl-tl-card-title')).toHaveText(formatMonthLabel(catalog[0].id));
      await expect(firstMonthCard).toContainText(new RegExp(String.raw`\b${itemsForMonth(monthKeys[0]).length} items`));
      await expect(firstMonthCard.locator('.fl-tl-card-strip img').first()).toBeVisible();

      await groupingUtils.choose(page, 'Years');
      await expect.poll(() => timelineUtils.grouping(page)).toBe('years');
      await expect(groupingUtils.dayHeadings(page)).toHaveCount(0);

      const firstYearCard = groupingUtils.cards(page).first();
      await expect(firstYearCard.locator('.fl-tl-card-title')).toHaveText(formatYearLabel(catalog[0].id));
      await expect(firstYearCard).toContainText(new RegExp(String.raw`\b${countInYear(topYear())} items`));
      await expect(firstYearCard.locator('.fl-tl-card-strip')).toHaveCount(0);

      await groupingUtils.choose(page, 'Days');
      await expect.poll(() => timelineUtils.grouping(page)).toBe('days');
      await expect(groupingUtils.cards(page)).toHaveCount(0);
      await expect(groupingUtils.dayHeadings(page).first()).toBeVisible();
      expect(await groupingUtils.dayHeadings(page).allTextContents()).toEqual(initialDayLabels);
    });

    test('drills down from a year card to its months and from a month card to its days', async ({ page }) => {
      await openTimelineDays(page);
      await groupingUtils.choose(page, 'Years');

      const olderYr = Number(monthKeys.find((ym) => !ym.startsWith(`${topYear()}-`))!.split('-', 1)[0]);
      await groupingUtils
        .cards(page)
        .filter({ hasText: String(olderYr) })
        .getByRole('button')
        .click();
      await groupingUtils.expectMode(page, 'Months');

      const firstOlderMonth = monthKeys.find((ym) => ym.startsWith(`${olderYr}-`))!;
      const monthCard = page.locator(`[data-group-id="${padYearMonth(firstOlderMonth)}"]`);
      await expect(monthCard).toBeInViewport();
      await monthCard.getByRole('button').click();
      await groupingUtils.expectMode(page, 'Days');
      await expect
        .poll(() => thumbnailUtils.someInViewport(page, (id) => yearMonthKey(catalog, id) === firstOlderMonth))
        .toBe(true);
    });

    test('uses the scrubber to jump directly to a month card', async ({ page }) => {
      await openTimelineDays(page);
      await groupingUtils.choose(page, 'Months');
      await expect(scrubberUtils.slider(page)).toBeVisible();

      const olderMonth = monthKeys.find((ym) => !ym.startsWith(`${topYear()}-`))!;
      await scrubberUtils.clickMonth(page, olderMonth);
      await expect(page.locator(`[data-group-id="${padYearMonth(olderMonth)}"]`)).toBeInViewport();
    });

    test('returns to the prior scroll position after switching Days -> Years -> Days', async ({ page }) => {
      await openTimelineDays(page);
      const anchor = scrolledCatalog()[0];
      await scrubberUtils.clickMonth(page, yearMonthKey(catalog, anchor.id));
      await expect.poll(() => thumbnailUtils.idsInViewport(page)).not.toEqual([]);
      const visibleBefore = await thumbnailUtils.idsInViewport(page);

      await timelineUtils.locator(page).hover();
      await page.keyboard.press('y');
      await groupingUtils.expectMode(page, 'Years');
      await expect(groupingUtils.cards(page).first()).toBeVisible();

      await page.keyboard.press('d');
      await groupingUtils.expectMode(page, 'Days');
      await expect.poll(() => thumbnailUtils.idsInViewport(page)).toContain(visibleBefore[0]);
    });

    test('orders the All heading ahead of its tiles in DOM and Tab order', async ({ page }) => {
      await openTimelineDays(page);
      await groupingUtils.choose(page, 'All');

      const heading = groupingUtils.groupHeadings(page).filter({ hasText: ALL_HEADING });
      const firstTile = thumbnailUtils.withAssetId(page, catalog[0].id);
      await expect(
        page.getByRole('region', { name: ALL_HEADING, exact: true }).locator(`[data-asset-id="${catalog[0].id}"]`),
      ).toHaveCount(1);

      const isBeforeTile = await heading.evaluate((el, id) => {
        const node = document.querySelector(`[data-testid="frameleaf-asset-tile"][data-asset-id="${CSS.escape(id)}"]`)!;
        return Boolean(el.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
      }, catalog[0].id);
      expect(isBeforeTile).toBe(true);

      await page.getByRole('checkbox', { name: `Select all in ${ALL_HEADING}` }).focus();
      await page.keyboard.press('Tab');
      await assetViewerUtils.expectActiveAssetToBe(page, catalog[0].id);
      await expect(firstTile).toBeVisible();
    });

    test('maintains focus on the All select checkbox while scrolling through virtualized buckets', async ({ page }) => {
      await openTimelineDays(page);
      await groupingUtils.choose(page, 'All');

      const selectAll = page.getByRole('checkbox', { name: `Select all in ${ALL_HEADING}` });
      await selectAll.focus();
      await expect(selectAll).toBeFocused();

      const initialHeader = await page.getByTestId('frameleaf-group').first().elementHandle();
      await expect
        .poll(
          async () => {
            await timelineUtils.locator(page).evaluate((el) => el.scrollBy(0, 1000));
            return initialHeader!.evaluate((el) => el.isConnected);
          },
          { intervals: [100], timeout: 15_000 },
        )
        .toBe(false);

      const visibleIds = await thumbnailUtils.idsInViewport(page);
      expect(visibleIds.length).toBeGreaterThan(0);
      await expect(selectAll).toBeFocused();
    });

    test('selects and clears the entire library via the All header checkbox', async ({ page }) => {
      await openTimelineDays(page);
      await groupingUtils.choose(page, 'All');

      const groupHeader = page.getByTestId('frameleaf-group').first();
      await groupHeader.getByRole('heading').hover();
      const selectAll = groupHeader.getByRole('checkbox', { name: `Select all in ${ALL_HEADING}` });
      await selectAll.click();

      await expect(selectionBarUtils.locator(page)).toContainText(`${catalog.length.toLocaleString('en')} selected`, {
        timeout: 30_000,
      });
      await expect(selectAll).toBeChecked();

      await selectAll.click();
      await expect(selectAll).not.toBeChecked();
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(0);
    });

    test('flows All rows continuously across month boundaries', async ({ page }) => {
      await openTimelineDays(page);
      await groupingUtils.choose(page, 'All');
      await assertContinuousRowsAcrossMonths(page, 200);
    });

    test('keeps All viewport anchored when an earlier month finishes loading above', async ({ page }) => {
      await assertViewportStableWhenMonthAboveLoads(page, async () => {
        await openTimelineDays(page);
        await groupingUtils.choose(page, 'All');
      });
    });

    test('steps grouping coarser and finer with Ctrl+wheel without scrolling', async ({ page }) => {
      await page.clock.install();
      await openTimelineDays(page);
      await timelineUtils.locator(page).hover();
      const scrollBefore = await timelineUtils.locator(page).evaluate((el) => el.scrollTop);

      const wheelStep = async (deltaY: number, expectedMode: 'Years' | 'Months' | 'Days') => {
        await page.keyboard.down('Control');
        await page.mouse.wheel(0, deltaY);
        await page.keyboard.up('Control');
        await groupingUtils.expectMode(page, expectedMode);
        await page.clock.fastForward(300);
      };

      await wheelStep(120, 'Months');
      await expect(groupingUtils.cards(page).first().locator('.fl-tl-card-title')).toHaveText(
        formatMonthLabel(catalog[0].id),
      );
      await wheelStep(120, 'Years');
      await expect(groupingUtils.cards(page).first().locator('.fl-tl-card-title')).toHaveText(
        formatYearLabel(catalog[0].id),
      );
      await wheelStep(-120, 'Months');
      await wheelStep(-120, 'Days');
      await expect(groupingUtils.cards(page)).toHaveCount(0);
      await expect(groupingUtils.dayHeadings(page).first()).toBeVisible();
      expect(await timelineUtils.locator(page).evaluate((el) => el.scrollTop)).toBe(scrollBefore);
    });

    test('toggles Months, Years and Days with M, Y and D keys', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.locator(page).hover();

      await page.keyboard.press('m');
      await groupingUtils.expectMode(page, 'Months');
      await expect(groupingUtils.cards(page).first().locator('.fl-tl-card-title')).toHaveText(
        formatMonthLabel(catalog[0].id),
      );

      await page.keyboard.press('y');
      await groupingUtils.expectMode(page, 'Years');
      await expect(groupingUtils.cards(page).first().locator('.fl-tl-card-title')).toHaveText(
        formatYearLabel(catalog[0].id),
      );

      await page.keyboard.press('d');
      await groupingUtils.expectMode(page, 'Days');
      await expect(groupingUtils.cards(page)).toHaveCount(0);
      await expect(groupingUtils.dayHeadings(page).first()).toBeVisible();
    });
  });

  test.describe('Browse and Work grid layouts', () => {
    test('resizes Browse square tiles with + and - while ignoring Ctrl+Minus', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await expect(timelineUtils.layoutButton(page, 'Browse')).toHaveAttribute('aria-pressed', 'true');

      const initialRect = await measureTileRect(page, catalog[0].id);
      expect(Math.abs(initialRect.width - initialRect.height)).toBeLessThanOrEqual(1);

      await timelineUtils.locator(page).hover();
      for (let i = 0; i < 3; i++) {
        await page.keyboard.press('+');
      }
      await expect.poll(() => measureTileWidth(page, catalog[0].id)).toBeGreaterThan(initialRect.width);

      for (let i = 0; i < 5; i++) {
        await page.keyboard.press('-');
      }
      await expect.poll(() => measureTileWidth(page, catalog[0].id)).toBeLessThan(initialRect.width);

      const waitGridIdle = () =>
        page.waitForFunction(() =>
          [...document.querySelectorAll('[data-asset-id]')].every((node) => node.getAnimations().length === 0),
        );

      await waitGridIdle();
      const widthAfterReflow = await measureTileWidth(page, catalog[0].id);
      await page.keyboard.press('Control+Minus');
      await waitTwoFrames(page);
      await waitGridIdle();
      expect(await measureTileWidth(page, catalog[0].id)).toBe(widthAfterReflow);
    });

    test('flows Browse grid rows across month boundaries', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await expect(timelineUtils.layoutButton(page, 'Browse')).toHaveAttribute('aria-pressed', 'true');
      await assertContinuousRowsAcrossMonths(page);
    });

    test('flows Work grid rows across month boundaries', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Work');
      await assertContinuousRowsAcrossMonths(page, 200);
    });

    test('keeps Browse viewport anchored when an earlier month finishes loading above', async ({ page }) => {
      await assertViewportStableWhenMonthAboveLoads(
        page,
        async () => {
          await pageUtils.openPhotosPage(page);
          await expect(timelineUtils.layoutButton(page, 'Browse')).toHaveAttribute('aria-pressed', 'true');
        },
        async (ym) => {
          await pageUtils.deepLinkPhotosPage(page, itemsForMonth(ym)[0].id);
          await expect(timelineUtils.layoutButton(page, 'Browse')).toHaveAttribute('aria-pressed', 'true');
        },
      );
    });

    test('persists per-layout View menu switches and supports sub-menu grouping', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Work');
      await expect(page.getByRole('button', { name: /file names/ })).toHaveCount(0);

      const toolbar = page.getByTestId('frameleaf-results-toolbar');
      await toolbar.getByRole('button', { name: 'View', exact: true }).click();
      const viewMenu = page.getByTestId('frameleaf-view-menu');
      await expect(viewMenu.getByRole('switch', { name: 'Time taken' })).toBeChecked();

      const prefReq = page.waitForRequest(
        (req) => req.method() === 'PUT' && req.url().includes('/users/me/preferences'),
      );
      await viewMenu.getByRole('switch', { name: 'File name' }).check();
      const resolvedPrefReq = await prefReq;
      expect(resolvedPrefReq.postDataJSON()).toEqual({ libraryView: { workNames: true } });

      await expect(viewMenu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(viewMenu).toBeHidden();

      await timelineUtils.setLayout(page, 'Browse');
      await toolbar.getByRole('button', { name: 'View', exact: true }).click();
      await expect(viewMenu.getByRole('switch', { name: 'File name' })).not.toBeChecked();
      await expect(viewMenu.getByRole('switch', { name: 'Time taken' })).not.toBeChecked();

      await viewMenu.getByRole('button', { name: /^Group by/ }).click();
      await viewMenu.getByRole('menuitemradio', { name: 'Month' }).click();
      await expect(page.getByTestId('frameleaf-group').first()).toBeVisible();
      await viewMenu.getByRole('button', { name: /Group by$/ }).click();
      await expect(viewMenu.getByRole('button', { name: /^Group by/ })).toContainText('Month');
    });
  });

  test.describe('Selection interactions', () => {
    test('toggles an entire day via its header checkbox', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Timeline');
      await pageUtils.selectDay(page, 'Wednesday, December 11, 2024');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(4);
      await pageUtils.selectDay(page, 'Wednesday, December 11, 2024');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(0);
    });

    test('adds another tile by plain click while selection mode is active', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.selectAssetId(page, catalog[1].id);
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(1);
      await thumbnailUtils.clickAssetId(page, catalog[2].id);
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(2);
    });

    test('deselects the only selected tile on plain click', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.selectAssetId(page, catalog[1].id);
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(1);
      await thumbnailUtils.clickAssetId(page, catalog[1].id);
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(0);
    });

    test('selects a contiguous range with Shift+click', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.selectAssetId(page, catalog[0].id);
      await page.keyboard.down('Shift');
      await thumbnailUtils.selectButton(page, catalog[2].id).click();
      await page.keyboard.up('Shift');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(3);
    });

    test('combines individual click and Shift+click range selection', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.selectAssetId(page, catalog[0].id);
      await thumbnailUtils.clickAssetId(page, catalog[2].id);
      await page.keyboard.down('Shift');
      await thumbnailUtils.clickAssetId(page, catalog[4].id);
      await page.keyboard.up('Shift');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(4);
    });

    test('anchors consecutive Shift+clicks to the original starting tile', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.selectAssetId(page, catalog[2].id);
      await page.keyboard.down('Shift');
      await thumbnailUtils.selectButton(page, catalog[4].id).click();
      await page.keyboard.up('Shift');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(3);

      await thumbnailUtils.clickAssetId(page, catalog[3].id);
      await expect(thumbnailUtils.selectButton(page, catalog[3].id)).not.toBeChecked();

      await page.keyboard.down('Shift');
      await thumbnailUtils.selectButton(page, catalog[5].id).click();
      await page.keyboard.up('Shift');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(4);
      for (const entry of catalog.slice(2, 6)) {
        await expect(thumbnailUtils.selectButton(page, entry.id)).toBeChecked();
      }
    });

    test('toggles selection on the focused tile with X', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await thumbnailUtils.openButton(page, catalog[0].id).focus();
      await page.keyboard.press('ArrowRight');
      await assetViewerUtils.expectActiveAssetToBe(page, catalog[1].id);

      await page.keyboard.press('x');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(1);
      await expect(thumbnailUtils.selectButton(page, catalog[1].id)).toBeChecked();

      await page.keyboard.press('x');
      await expect(thumbnailUtils.selectedAsset(page)).toHaveCount(0);
    });
  });

  test.describe('Scrolling and scrubber', () => {
    test('loads the target month across 20 random scrubber jumps', async ({ page }) => {
      test.slow();
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Timeline');

      const targets = selectRandomMultiple(monthKeys, 20, new SeededRandom(6637));
      for (const ym of targets) {
        await scrubberUtils.clickMonth(page, ym);
        await expect
          .poll(() => thumbnailUtils.someInViewport(page, (id) => yearMonthKey(catalog, id) === ym))
          .toBe(true);
      }
    });

    test('loads earlier months when wheel-scrolling upward from the last photo', async ({ page }) => {
      const tail = catalog.at(-1)!;
      const tailMonth = monthKeys.at(-1)!;
      await pageUtils.deepLinkPhotosPage(page, tail.id);
      await timelineUtils.locator(page).hover();

      for (let i = 0; i < 100; i++) {
        await page.mouse.wheel(0, -100);
        await page.waitForTimeout(25);
      }

      await expect
        .poll(async () => {
          const visible = await thumbnailUtils.idsInViewport(page);
          return visible.length > 0 && visible.every((id) => yearMonthKey(catalog, id) !== tailMonth);
        })
        .toBe(true);
    });

    test('loads older months when wheel-scrolling downward from the first bucket', async ({ page }) => {
      await pageUtils.deepLinkPhotosPage(page, catalog[0].id);
      await timelineUtils.locator(page).hover();

      for (let i = 0; i < 100; i++) {
        await page.mouse.wheel(0, 100);
        await page.waitForTimeout(25);
      }

      await expect
        .poll(async () => {
          const visible = await thumbnailUtils.idsInViewport(page);
          return visible.length > 0 && visible.every((id) => yearMonthKey(catalog, id) !== monthKeys[0]);
        })
        .toBe(true);
    });

    test('clamps upward scrubber drag to the newest asset', async ({ page }) => {
      await pageUtils.deepLinkPhotosPage(page, catalog.at(-1)!.id);
      await timelineUtils.setLayout(page, 'Timeline');

      const track = (await scrubberUtils.slider(page).boundingBox())!;
      const centerX = track.x + track.width / 2;
      await page.mouse.move(centerX, track.y + track.height - 1);
      await page.mouse.down();
      await page.mouse.move(centerX, track.y - 20, { steps: 100 });
      await page.mouse.up();
      await thumbnailUtils.expectInViewport(page, catalog[0].id);
    });

    test('clamps downward scrubber drag to the oldest asset', async ({ page }) => {
      await pageUtils.deepLinkPhotosPage(page, catalog[0].id);
      await timelineUtils.setLayout(page, 'Timeline');

      const track = (await scrubberUtils.slider(page).boundingBox())!;
      const centerX = track.x + track.width / 2;
      await page.mouse.move(centerX, track.y + 1);
      await page.mouse.down();
      await page.mouse.move(centerX, track.y + track.height + 20, { steps: 100 });
      await page.mouse.up();
      await thumbnailUtils.expectInViewport(page, catalog.at(-1)!.id);
    });

    test('aborts in-flight bucket requests when scrubbing past them', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      await timelineUtils.setLayout(page, 'Timeline');
      timelineCtx.slowBucket = true;

      const abortedUrls: string[] = [];
      page.on('requestfailed', (req) => {
        abortedUrls.push(req.url());
      });

      await scrubberUtils.clickMonth(page, monthKeys[12]);
      await scrubberUtils.clickMonth(page, monthKeys.at(-1)!);
      const captured = await poll(page, async () => (abortedUrls.length > 0 ? abortedUrls : null));
      expect(captured).toEqual(expect.arrayContaining([expect.stringContaining(padYearMonth(monthKeys[12]))]));
    });
  });

  test.describe('Album timeline (/albums)', () => {
    test('renders an album timeline starting at its first asset', async ({ page }) => {
      const { album } = timelineData;
      await pageUtils.openAlbumPage(page, album.id);
      await thumbnailUtils.expectInViewport(page, album.assetIds[0]);
    });

    test('deep links to the last asset in an album and aligns its bottom edge', async ({ page }) => {
      const { album } = timelineData;
      const tailId = album.assetIds.at(-1)!;
      await pageUtils.deepLinkAlbumPage(page, album.id, tailId);
      await thumbnailUtils.expectInViewport(page, tailId);
      await thumbnailUtils.expectBottomIsTimelineBottom(page, tailId);
    });
  });

  test.describe('Trash round-trips (/trash)', () => {
    test('trashes a photo from /photos, restores from Trash, and sees it back in Library', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const target = catalog[0];
      await trashSelectedAsset(page, target.id);
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await railDestination(page, 'Trash').click();
      await restoreTrashedTile(page, target.id);
      await railDestination(page, 'Library').click();
      await thumbnailUtils.expectInViewport(page, target.id);
    });

    test('trashes an album photo, restores from /trash, and returns to the album', async ({ page }) => {
      const { album } = timelineData;
      await pageUtils.openAlbumPage(page, album.id);
      const target = getAsset(timelineData, album.assetIds[0])!;

      await trashSelectedAsset(page, target.id);
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await page.goto('/trash');
      await restoreTrashedTile(page, target.id);
      await pageUtils.openAlbumPage(page, album.id);
      await thumbnailUtils.expectInViewport(page, target.id);
    });
  });

  test.describe('Archive workflows (/archive)', () => {
    test('archives a photo from /photos and unarchives it back from Archive', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const target = catalog[0];
      await thumbnailUtils.ensureSelected(page, target.id);

      const archiveReq = interceptVisibilityUpdate(page, 'archive');
      await selectionBarUtils.menuAction(page, 'Archive');
      await expect(archiveReq).resolves.toEqual({ visibility: 'archive', ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await railDestination(page, 'Archive').click();
      await timelineUtils.waitForTimelineLoad(page);
      await thumbnailUtils.expectInViewport(page, target.id);

      await thumbnailUtils.ensureSelected(page, target.id);
      const unarchiveReq = interceptVisibilityUpdate(page, 'timeline');
      await selectionBarUtils.menuAction(page, 'Unarchive');
      await expect(unarchiveReq).resolves.toEqual({ visibility: 'timeline', ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await railDestination(page, 'Library').click();
      await thumbnailUtils.expectInViewport(page, target.id);
    });

    test('favorites and unfavorites an archived photo in place', async ({ page }) => {
      const target = catalog[0];
      mutations.assetArchivals.push(target.id);
      await pageUtils.openArchivePage(page);

      const favReq = interceptFavoriteUpdate(page);
      await thumbnailUtils.ensureSelected(page, target.id);
      await selectionBarUtils.action(page, 'Favorite').click();
      await expect(favReq).resolves.toEqual({ isFavorite: true, ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(1);
      await thumbnailUtils.expectThumbnailIsFavorite(page, target.id);

      const unfavReq = interceptFavoriteUpdate(page);
      await selectionBarUtils.action(page, 'Remove from favorites').click();
      await expect(unfavReq).resolves.toEqual({ isFavorite: false, ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(1);
      await thumbnailUtils.expectThumbnailIsNotFavorite(page, target.id);
    });

    test('archives an album photo without removing it from the album, then unarchives it', async ({ page }) => {
      const { album } = timelineData;
      await pageUtils.openAlbumPage(page, album.id);
      const target = getAsset(timelineData, album.assetIds[0])!;

      await thumbnailUtils.ensureSelected(page, target.id);
      const archiveReq = interceptVisibilityUpdate(page, 'archive');
      await selectionBarUtils.menuAction(page, 'Archive');
      await expect(archiveReq).resolves.toEqual({ visibility: 'archive', ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(1);

      await page.goto('/archive');
      await timelineUtils.waitForTimelineLoad(page);
      await thumbnailUtils.expectInViewport(page, target.id);

      await thumbnailUtils.ensureSelected(page, target.id);
      const unarchiveReq = interceptVisibilityUpdate(page, 'timeline');
      await selectionBarUtils.menuAction(page, 'Unarchive');
      await expect(unarchiveReq).resolves.toEqual({ visibility: 'timeline', ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await pageUtils.openAlbumPage(page, album.id);
      await thumbnailUtils.expectInViewport(page, target.id);
    });
  });

  test.describe('Favorites workflows (/favorites)', () => {
    test('favorites a photo from /photos and removes it inside Favorites', async ({ page }) => {
      await pageUtils.openPhotosPage(page);
      const target = catalog[0];
      await thumbnailUtils.ensureSelected(page, target.id);

      const favReq = interceptFavoriteUpdate(page);
      await selectionBarUtils.action(page, 'Favorite').click();
      await expect(favReq).resolves.toEqual({ isFavorite: true, ids: [target.id] });
      await thumbnailUtils.expectThumbnailIsFavorite(page, target.id);

      await railDestination(page, 'Favorites').click();
      await timelineUtils.waitForTimelineLoad(page);
      await thumbnailUtils.expectInViewport(page, target.id);

      await thumbnailUtils.ensureSelected(page, target.id);
      const unfavReq = interceptFavoriteUpdate(page);
      await selectionBarUtils.action(page, 'Remove from favorites').click();
      await expect(unfavReq).resolves.toEqual({ isFavorite: false, ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await railDestination(page, 'Library').click();
      await thumbnailUtils.expectInViewport(page, target.id);
    });

    test('archives a favorited photo and returns it to Favorites after unarchiving', async ({ page }) => {
      const target = catalog[0];
      mutations.assetFavorites.push(target.id);
      await pageUtils.openFavorites(page);

      await thumbnailUtils.ensureSelected(page, target.id);
      const archiveReq = interceptVisibilityUpdate(page, 'archive');
      await selectionBarUtils.menuAction(page, 'Archive');
      await expect(archiveReq).resolves.toEqual({ visibility: 'archive', ids: [target.id] });

      await railDestination(page, 'Archive').click();
      await timelineUtils.waitForTimelineLoad(page);
      await thumbnailUtils.expectInViewport(page, target.id);
      await thumbnailUtils.expectThumbnailIsFavorite(page, target.id);

      await thumbnailUtils.ensureSelected(page, target.id);
      const unarchiveReq = interceptVisibilityUpdate(page, 'timeline');
      await selectionBarUtils.menuAction(page, 'Unarchive');
      await expect(unarchiveReq).resolves.toEqual({ visibility: 'timeline', ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await railDestination(page, 'Favorites').click();
      await thumbnailUtils.expectInViewport(page, target.id);
    });

    test('favorites an album photo, removes favorite via /favorites, and verifies album state', async ({ page }) => {
      const { album } = timelineData;
      await pageUtils.openAlbumPage(page, album.id);
      const target = getAsset(timelineData, album.assetIds[0])!;

      await thumbnailUtils.ensureSelected(page, target.id);
      const favReq = interceptFavoriteUpdate(page);
      await selectionBarUtils.action(page, 'Favorite').click();
      await expect(favReq).resolves.toEqual({ isFavorite: true, ids: [target.id] });
      await thumbnailUtils.expectThumbnailIsFavorite(page, target.id);

      await page.goto(`/favorites?at=${target.id}`);
      await timelineUtils.waitForTimelineLoad(page);
      await thumbnailUtils.expectInViewport(page, target.id);

      await thumbnailUtils.ensureSelected(page, target.id);
      const unfavReq = interceptFavoriteUpdate(page);
      await selectionBarUtils.action(page, 'Remove from favorites').click();
      await expect(unfavReq).resolves.toEqual({ isFavorite: false, ids: [target.id] });
      await expect(thumbnailUtils.withAssetId(page, target.id)).toHaveCount(0);

      await pageUtils.openAlbumPage(page, album.id);
      await thumbnailUtils.expectInViewport(page, target.id);
      await thumbnailUtils.expectThumbnailIsNotFavorite(page, target.id);
    });
  });
});
