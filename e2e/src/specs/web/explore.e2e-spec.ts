import {
  AssetMediaResponseDto,
  AssetVisibility,
  getAssetInfo,
  getTimeBucket,
  getTimeBuckets,
  LoginResponseDto,
  updateAsset,
  updateAssets,
  updatePerson,
} from '@frameleaf/sdk';
import { expect, Locator, test } from '@playwright/test';
import { asBearerAuth, utils } from 'src/utils.js';

/**
 * T-12 (ExploreLibrary.jsx:60-274): Explore's cards carry counts taken in the same scope as the
 * search they open, "Things in your photos" lists the account's tags, and "Recent captures" names
 * each item and its capture day. Hidden people and archived items never appear.
 */
/** The offset of the element that scrolls the page: the layout's content area, not `main` or the window. */
const scrollOffset = (inside: Locator) =>
  inside.evaluate((element) => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const { overflowY } = getComputedStyle(node);
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
        return node.scrollTop;
      }
    }
    const root = element.ownerDocument.scrollingElement;
    return root ? root.scrollTop : 0;
  });

test.describe('Explore', () => {
  const uploadQueues = [
    'sidecar',
    'metadataExtraction',
    'storageTemplateMigration',
    'thumbnailGeneration',
    'faceDetection',
    'backgroundTask',
  ] as const;
  let admin: LoginResponseDto;
  let first: AssetMediaResponseDto;
  let second: AssetMediaResponseDto;
  let archived: AssetMediaResponseDto;

  test.beforeAll(async () => {
    // Three uploads and six ordered queue waits (each bounded at 60 s in CI) plus reset outgrow the 30 s hook default.
    const uploads = 3;
    test.setTimeout((uploads + uploadQueues.length) * 60_000 + 60_000);
    utils.initSdk();
    await utils.resetDatabase();
    admin = await utils.adminSetup();

    first = await utils.createAsset(admin.accessToken, {
      assetData: { filename: 'sunset.png' },
      fileCreatedAt: '2026-08-02T18:00:00.000Z',
    });
    second = await utils.createAsset(admin.accessToken, {
      assetData: { filename: 'harbour.png' },
      fileCreatedAt: '2026-08-01T09:00:00.000Z',
    });
    // Archived: tagged too, but outside the Timeline scope the search opens, so never counted.
    archived = await utils.createAsset(admin.accessToken, {
      assetData: { filename: 'archived.png' },
      fileCreatedAt: '2026-08-03T09:00:00.000Z',
    });
    // Archiving changes the publication source; let upload-derived work finish first.
    for (const queue of uploadQueues) {
      await utils.waitForQueueFinish(admin.accessToken, queue);
    }
    await utils.archiveAssets(admin.accessToken, [archived.id]);

    const [beach] = await utils.upsertTags(admin.accessToken, ['beach']);
    await utils.tagAssets(admin.accessToken, beach.id, [first.id, second.id, archived.id]);

    const jamie = await utils.createPerson(admin.accessToken, { name: 'Jamie' });
    await utils.createFace({ assetId: first.id, personGroupId: jamie.id });
    const hidden = await utils.createPerson(admin.accessToken, { name: 'Hidden Person' });
    await utils.createFace({ assetId: second.id, personGroupId: hidden.id });
    await updatePerson(
      { id: hidden.id, personUpdateDto: { isHidden: true } },
      { headers: asBearerAuth(admin.accessToken) },
    );
  });

  test('counts people and things, and opens the search each count came from', async ({ context, page }) => {
    await utils.setAuthCookies(context, admin.accessToken);
    await page.goto('/explore');

    const people = page.getByRole('region', { name: 'People' });
    await expect(people.getByRole('link', { name: /Jamie/ })).toContainText('1 item');
    await expect(people.getByText('Hidden Person')).toHaveCount(0);

    const things = page.getByRole('region', { name: 'Things in your photos' });
    const beach = things.getByRole('link', { name: /beach/ });
    await expect(beach).toContainText('2 items');

    await beach.click();
    await page.waitForURL(/\/search\?query=.*tagIds/);
    // B1: the archived tagged item is neither counted nor found, so the count is the result count
    await expect(page.locator('[data-asset-id]')).toHaveCount(2);
  });

  test('lists recent captures newest first with their name and capture day', async ({ context, page }) => {
    await utils.setAuthCookies(context, admin.accessToken);
    await page.goto('/explore');

    const recent = page.getByRole('region', { name: 'Recent captures' }).getByRole('button');
    await expect(recent.first()).toHaveAccessibleName('Open sunset.png');
    await expect(recent.first()).toContainText('2026-08-02');
    await expect(recent.nth(1)).toHaveAccessibleName('Open harbour.png');
  });

  test('Explore to a filtered result, the viewer and back keeps the place on the page (FL-50)', async ({
    context,
    page,
  }) => {
    await utils.setAuthCookies(context, admin.accessToken);
    await page.setViewportSize({ width: 1280, height: 640 });
    await page.goto('/explore');

    const things = page.getByRole('region', { name: 'Things in your photos' });
    const beach = things.getByRole('link', { name: /beach/ });
    // Waits for the entrance animation, then scrolls the link into view.
    await beach.scrollIntoViewIfNeeded();
    const scrolled = await scrollOffset(things);
    expect(scrolled).toBeGreaterThan(0);

    // FL-1380: a pointer click that retries re-scrolls the link (bottom-aligned first), so the page
    // would leave from somewhere other than the sampled offset. A dispatched click never scrolls.
    await beach.dispatchEvent('click');
    await page.waitForURL(/\/search\?query=.*tagIds/);
    await page.locator('[data-asset-id]').first().click();
    await expect(page.locator('#immich-asset-viewer')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('#immich-asset-viewer')).toHaveCount(0);
    await expect(page.locator('[data-asset-id]')).toHaveCount(2);

    await page.goBack();
    await page.waitForURL(/\/explore/);
    await expect(things).toBeVisible();
    // The route restores its snapshot in the next animation frame after it becomes visible.
    await expect.poll(() => scrollOffset(things)).toBe(scrolled);
  });

  test('counts Favorites as the Favorites page shows them: archived included, a stack once (FL-50)', async ({
    context,
    page,
  }) => {
    const [top, under] = await Promise.all(
      ['stack-top.png', 'stack-under.png'].map((filename) =>
        utils.createAsset(admin.accessToken, { assetData: { filename }, fileCreatedAt: '2026-07-01T09:00:00.000Z' }),
      ),
    );
    await utils.createStack(admin.accessToken, [top.id, under.id]);
    await updateAssets(
      { assetBulkUpdateDto: { ids: [second.id, archived.id, top.id, under.id], isFavorite: true } },
      { headers: asBearerAuth(admin.accessToken) },
    );

    // DIAGNOSTIC (FL-1948, temporary): what the Favorites query lists, and each fixture's state
    {
      const headers = asBearerAuth(admin.accessToken);
      const buckets = await getTimeBuckets({ isFavorite: true, withStacked: true }, { headers });
      const variants = await Promise.all(
        [
          {},
          { isFavorite: true },
          { withStacked: true },
          { isFavorite: true, withStacked: true, withSharedFavorites: false },
          { isFavorite: true, visibility: AssetVisibility.Timeline },
          { withStacked: true, visibility: AssetVisibility.Timeline },
        ].map(async (query) => ({
          query,
          buckets: await getTimeBuckets(query, { headers }).catch((error) => String(error)),
        })),
      );
      const july = await getTimeBucket({ timeBucket: '2026-07-01', withStacked: true }, { headers }).catch((error) =>
        String(error),
      );
      console.log('FL1948-DIAG2', JSON.stringify({ variants, july }));
      const listed = await Promise.all(
        buckets.map(({ timeBucket }) =>
          getTimeBucket({ timeBucket, isFavorite: true, withStacked: true }, { headers }),
        ),
      );
      const infos = await Promise.all(
        [second, archived, top, under].map(({ id }) => getAssetInfo({ id }, { headers })),
      );
      console.log(
        'FL1948-DIAG',
        JSON.stringify({
          buckets,
          listed: listed.map((b) => (b as unknown as { id: string[] }).id),
          fixtures: infos.map((a) => ({
            id: a.id,
            name: a.originalFileName,
            isFavorite: a.isFavorite,
            visibility: a.visibility,
            stack: a.stack,
            fileCreatedAt: a.fileCreatedAt,
            localDateTime: a.localDateTime,
            exif: !!a.exifInfo,
          })),
        }),
      );
    }

    await utils.setAuthCookies(context, admin.accessToken);
    await page.goto('/explore');
    const favorites = page.locator('a.el-shortcut', { hasText: 'Favorites' });
    await expect(favorites).toContainText('3 items');

    await favorites.click();
    await page.waitForURL(/\/favorites/);
    await expect(page.locator('[data-asset-id]')).toHaveCount(3);
  });

  test('Best Photos without quality scores says so instead of ranking by stars (FL-50)', async ({ context, page }) => {
    // FL-1827: photos are scored by a paced scan that never runs on a test server, so this library has no
    // scores. Give one item five stars, let its jobs finish, and clear any score all the same: a rated
    // library with nothing scored.
    // FL-1870: each queue may take its full wait on a busy runner, so the test's own limit covers them all.
    // FL-1886: the faces made in beforeAll ask for merge suggestions a minute later (FL-1790,
    // `MERGE_CANDIDATES_DELAY_MS`), on the background queue. Waiting only the usual minute for it raced that
    // delay, and lost it every time on a retry, which starts straight after beforeAll.
    const mergeSuggestionsDelay = 60_000;
    test.setTimeout(uploadQueues.length * 60_000 + mergeSuggestionsDelay + 60_000);
    await updateAsset({ id: first.id, updateAssetDto: { rating: 5 } }, { headers: asBearerAuth(admin.accessToken) });
    for (const queue of uploadQueues) {
      await utils.waitForQueueFinish(
        admin.accessToken,
        queue,
        queue === 'backgroundTask' ? mergeSuggestionsDelay + 60_000 : undefined,
      );
    }
    const client = await utils.connectDatabase();
    await client.query('DELETE FROM public.asset_best_photo_score');

    await utils.setAuthCookies(context, admin.accessToken);
    await page.goto('/best-photos');
    await expect(page.getByText('No best photos yet')).toBeVisible();
    await expect(page.locator('[data-asset-id]')).toHaveCount(0);
  });
});
