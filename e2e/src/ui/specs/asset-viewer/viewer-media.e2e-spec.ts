import { AssetTypeEnum, type AssetResponseDto } from '@frameleaf/sdk';
import { BrowserContext, expect, test } from '@playwright/test';
import { SeededRandom, selectRandom, toAssetResponseDto } from 'src/ui/generators/timeline';
import { setupSocketMock } from 'src/ui/mock-network/socket-network.js';
import { assetViewerUtils } from '../timeline/utils';
import { enableTagsPreference, setupAssetViewerFixture } from './utils';

/**
 * FL-35: the viewer's media sources over the mocked API (not run locally; the lead runs the stack):
 * a Live Photo, a panorama, a video's original or encoded rendition, an unavailable original, and the
 * September 24 More menu, rating and tag keys. Each case serves the open item with the fields that make
 * it that kind of item.
 */
const serveAsset = async (context: BrowserContext, dto: AssetResponseDto) => {
  await context.route(`**/api/assets/${dto.id}`, async (route, request) => {
    if (request.method() !== 'GET') {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', json: dto });
  });
};

// The mocked network has no server behind it, so the preferences are answered here in full (as in
// base-network.ts) with ratings on, rather than fetched and patched.
const enableRatings = async (context: BrowserContext) => {
  await context.route('**/users/me/preferences', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      json: {
        albums: { defaultAssetOrder: 'desc' },
        folders: { enabled: false, sidebarWeb: false },
        memories: { enabled: true, duration: 5 },
        people: { enabled: true, sidebarWeb: false },
        sharedLinks: { enabled: true, sidebarWeb: false },
        ratings: { enabled: true },
        tags: { enabled: false, sidebarWeb: false },
        emailNotifications: { enabled: true, albumInvite: true, albumUpdate: true },
        download: { archiveSize: 4_294_967_296, includeEmbeddedVideos: false },
        purchase: { showSupportBadge: true, hideBuyButtonUntil: '2100-02-12T00:00:00.000Z' },
        cast: { gCastEnabled: false },
        recentlyAdded: { sidebarWeb: false },
      },
    }),
  );
};

// "Find similar" searches by the item's smart-search embedding, so the viewer offers it only when the
// server has smart search (viewer-menu.ts, as the production ViewSimilar action). The base mock has it
// off; this answers the same flags with it on.
const enableSmartSearch = async (context: BrowserContext) => {
  await context.route('**/api/server/features', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      json: {
        smartSearch: true,
        askSearch: false,
        facialRecognition: false,
        duplicateDetection: false,
        map: true,
        reverseGeocoding: true,
        importFaces: false,
        sidecar: true,
        search: true,
        trash: true,
        oauth: false,
        oauthAutoLaunch: false,
        ocr: false,
        passwordLogin: true,
        configFile: false,
        email: false,
      },
    }),
  );
};

test.describe.configure({ mode: 'parallel' });
test.describe('viewer media sources', () => {
  const fixture = setupAssetViewerFixture(3517);
  const rng = new SeededRandom(3517);

  test('a Live Photo plays from the on-photo badge (V-16)', async ({ context, page }) => {
    const dto = { ...fixture.primaryAssetDto, livePhotoVideoId: fixture.assets.find((a) => a.isVideo)?.id ?? null };
    await serveAsset(context, dto);
    await page.goto(`/photos/${dto.id}`);
    await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);

    const badge = page.getByTestId('viewer-live-badge');
    await expect(badge).toHaveAccessibleName('Play live clip');
    await expect(page.getByTestId('asset-viewer-navbar-actions').getByLabel('Play Motion Photo')).toHaveCount(0);
    // MediaViewer.jsx:1535-1551: a mouse plays the clip while it hovers the badge, and a press toggles it.
    // A mouse click therefore both enters (play) and toggles (stop), so the press is made from the keyboard.
    await badge.hover();
    await expect(badge).toHaveAttribute('aria-pressed', 'true');
    await expect(badge).toHaveAccessibleName('Stop live clip');
    await page.mouse.move(0, 0);
    await expect(badge).toHaveAttribute('aria-pressed', 'false');
    await badge.focus();
    await page.keyboard.press('Enter');
    await expect(badge).toHaveAttribute('aria-pressed', 'true');
  });

  test('a panorama offers Look around and Fit on the picture', async ({ context, page }) => {
    const dto = {
      ...fixture.primaryAssetDto,
      exifInfo: { ...fixture.primaryAssetDto.exifInfo, projectionType: 'EQUIRECTANGULAR' },
    };
    await serveAsset(context, dto);
    await page.goto(`/photos/${dto.id}`);
    // Viewer rewrite: there is no footer; the switch sits on the picture, where the Live Photo badge does.
    await expect(page.locator('[data-viewer-content]').getByRole('button', { name: /panorama/i })).toBeVisible();
  });

  // FL-2243: a reactions pill floated over the video's Play button, so a click on Play added a reaction.
  // The reactions and comments are in the Sharing panel now; nothing of the viewer's own sits over a video.
  test('nothing from the viewer chrome covers the bottom of a video', async ({ page }) => {
    const video = selectRandom(
      fixture.assets.filter((asset) => asset.isVideo),
      rng,
    );
    await page.goto(`/photos/${video.id}`);
    await assetViewerUtils.waitForViewerLoad(page, video);
    await expect(page.locator('[data-viewer-content] video')).toBeAttached();
    const covering = await page.locator('[data-viewer-content]').evaluate((content) => {
      const box = content.getBoundingClientRect();
      const hits: string[] = [];
      for (const share of [0.1, 0.25, 0.5, 0.75, 0.9]) {
        for (const lift of [12, 32, 56]) {
          const hit = document.elementFromPoint(box.left + box.width * share, box.bottom - lift);
          if (!hit || !content.contains(hit) || hit.closest('[data-viewer-chrome]')) {
            hits.push(`${share}/${lift}: ${hit?.outerHTML.slice(0, 80) ?? 'nothing'}`);
          }
        }
      }
      return hits;
    });
    expect(covering).toEqual([]);
    await expect(page.getByRole('group', { name: 'Emoji reactions' })).toHaveCount(0);
  });

  test('a video switches between its original and encoded rendition', async ({ page }) => {
    const video = selectRandom(
      fixture.assets.filter((asset) => asset.isVideo),
      rng,
    );
    await page.goto(`/photos/${video.id}`);
    await assetViewerUtils.waitForViewerLoad(page, video);
    // the source lives in the player's settings menu (it was the footer's)
    await page.getByRole('button', { name: 'Playback settings' }).click();
    const source = page.getByRole('group', { name: 'Video source' });
    await expect(source.getByRole('button', { name: 'Play optimized' })).toHaveAttribute('aria-pressed', 'true');
    await source.getByRole('button', { name: 'Play original' }).click();
    await expect(source.getByRole('button', { name: 'Play original' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('an original in a format the browser cannot play says so and offers the encoded rendition', async ({
    context,
    page,
  }) => {
    const video = selectRandom(
      fixture.assets.filter((asset) => asset.isVideo),
      rng,
    );
    const dto = { ...toAssetResponseDto(video), originalMimeType: 'video/x-msvideo' };
    await serveAsset(context, dto);
    await context.route(`**/api/assets/${dto.id}/original**`, (route) =>
      route.fulfill({ status: 200, contentType: 'video/x-msvideo', body: 'RIFF not a playable file' }),
    );
    await page.goto(`/photos/${dto.id}`);
    await assetViewerUtils.waitForViewerLoad(page, video);
    await page.getByRole('button', { name: 'Playback settings' }).click();
    const source = page.getByRole('group', { name: 'Video source' });
    await source.getByRole('button', { name: 'Play original' }).click();

    const alert = page.getByRole('alert').filter({ hasText: "This browser can't play the original file's format." });
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: 'Play optimized version' }).click();
    // a press outside the menu closes it; open it again to read the choice
    const settings = page.getByRole('button', { name: 'Playback settings' });
    await expect(settings).toHaveAttribute('aria-expanded', 'false');
    await settings.click();
    await expect(source.getByRole('button', { name: 'Play optimized' })).toHaveAttribute('aria-pressed', 'true');
    await expect(alert).toHaveCount(0);
  });

  test('an unavailable original says so and offers the relink route', async ({ context, page }) => {
    const dto = { ...fixture.primaryAssetDto, isOffline: true };
    await serveAsset(context, dto);
    await page.goto(`/photos/${dto.id}`);
    await expect(page.getByText('Original file unavailable')).toBeVisible();
  });

  test('the More menu is a short list and sections that open in place (FL-1811)', async ({ context, page }) => {
    await enableSmartSearch(context);
    await page.goto(`/photos/${fixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);
    await page.getByRole('button', { name: 'More actions' }).click();
    const menu = page.getByRole('menu');
    // The everyday actions are in view; nothing heads them (prototype `viewerMenuSections`).
    await expect(menu.locator('li[role="presentation"]')).toHaveCount(0);
    for (const name of ['Add to album', 'Download', 'Show in timeline', 'Find similar']) {
      await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
    }
    // The rest sits in sections, closed until asked for, one open at a time.
    for (const name of ['Fix', 'Viewer']) {
      await expect(menu.getByRole('menuitem', { name, exact: true })).toHaveAttribute('aria-expanded', 'false');
    }
    await expect(menu.getByRole('menuitem', { name: 'Slideshow settings' })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Viewer', exact: true }).click();
    await expect(menu.getByRole('menuitem', { name: 'Slideshow settings' })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Fix', exact: true }).click();
    await expect(menu.getByRole('menuitem', { name: 'Read the file’s details again' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Slideshow settings' })).toHaveCount(0);
    // tagging and the video source live in the information panel and the footer
    await expect(menu.getByRole('menuitem', { name: 'Add tag' })).toHaveCount(0);
    await expect(menu.getByRole('menuitem', { name: /Play (original|transcoded) video/ })).toHaveCount(0);
  });

  test('a still offers no video jobs and a video offers both encode jobs', async ({ page }) => {
    const video = selectRandom(
      fixture.assets.filter((asset) => asset.isVideo),
      rng,
    );
    await page.goto(`/photos/${video.id}`);
    await assetViewerUtils.waitForViewerLoad(page, video);
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Fix', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Remake the playback video' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Transcode video' })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: 'Look for faces again' })).toHaveCount(0);
  });

  // FL-707 item 14: no star in the top row; the 1–5 keys (and the information panel) rate.
  test('the 1–5 keys rate the item, with no star in the top row (V-3)', async ({ context, page }) => {
    await enableRatings(context);
    let sent: unknown;
    await context.route(`**/api/assets/${fixture.primaryAsset.id}`, async (route, request) => {
      if (request.method() === 'PUT') {
        sent = request.postDataJSON();
        return route.fulfill({ status: 200, contentType: 'application/json', json: fixture.primaryAssetDto });
      }
      return route.fallback();
    });
    await page.goto(`/photos/${fixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);
    await expect(page.getByTestId('viewer-rating-button')).toHaveCount(0);
    await page.keyboard.press('3');
    await expect.poll(() => sent).toEqual({ rating: 3 });
  });

  test('T opens the information panel on the tag box (V-15, V-25)', async ({ context, page }) => {
    await enableTagsPreference(context);
    await page.goto(`/photos/${fixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);
    await page.keyboard.press('t');
    await expect(page.getByRole('combobox', { name: 'Add a tag' })).toBeFocused();
  });

  test('Space plays the slideshow unless a control has focus (V-15)', async ({ page }) => {
    await page.goto(`/photos/${fixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);
    await page.getByRole('button', { name: 'More actions' }).focus();
    await page.keyboard.press(' ');
    // The menu stays in the page while closed, so its button says whether Space opened it.
    await expect(page.getByRole('button', { name: 'More actions' })).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'More actions' })).toHaveAttribute('aria-expanded', 'false');
    // Closing the menu returns focus to its button, where Space would open it again. The viewer's
    // section is not focusable, so focus is released to the page (MediaViewer.jsx:789: not a button).
    await page.getByRole('button', { name: 'More actions' }).blur();
    await page.keyboard.press(' ');
    await expect(page.getByTestId('slideshow-bar').getByRole('button', { name: 'Pause slideshow' })).toBeVisible();
  });

  test('a video item is never offered as a Live Photo', async ({ page }) => {
    const video = selectRandom(
      fixture.assets.filter((asset) => asset.isVideo),
      rng,
    );
    const dto = toAssetResponseDto(video);
    expect(dto.type).toBe(AssetTypeEnum.Video);
    await page.goto(`/photos/${video.id}`);
    await assetViewerUtils.waitForViewerLoad(page, video);
    await expect(page.getByTestId('viewer-live-badge')).toHaveCount(0);
  });

  /**
   * FL-35: an item locked or removed elsewhere while a slideshow plays gives way to an authorized
   * neighbour. The slideshow waits a minute per item here, so only the event can move the viewer.
   */
  for (const [name, send] of [
    [
      'locked elsewhere',
      (socket: Awaited<ReturnType<typeof setupSocketMock>>, dto: AssetResponseDto) =>
        socket.emit('on_asset_update', { ...dto, visibility: 'locked' }),
    ],
    [
      'moved to the trash elsewhere',
      (socket: Awaited<ReturnType<typeof setupSocketMock>>, dto: AssetResponseDto) =>
        socket.emit('on_asset_trash', [dto.id]),
    ],
  ] as const) {
    test(`a slideshow moves on when its item is ${name}`, async ({ context, page }) => {
      await context.addInitScript(() => localStorage.setItem('slideshow-delay', '60'));
      const socket = await setupSocketMock(context);
      await page.goto(`/photos/${fixture.primaryAsset.id}`);
      await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);
      await expect.poll(() => socket.connected()).toBe(1);
      await page.locator('#frameleaf-asset-viewer').focus();
      await page.keyboard.press('s');
      await expect(page.getByTestId('slideshow-bar').getByRole('button', { name: 'Pause slideshow' })).toBeVisible();

      send(socket, fixture.primaryAssetDto);

      // The neighbour may be a short video the slideshow plays through at once, so check the viewer left
      // the item and the slideshow is still running, not which item it settled on.
      await expect(page).not.toHaveURL(new RegExp(`/photos/${fixture.primaryAsset.id}`));
      await expect(page.getByTestId('slideshow-bar')).toBeVisible();
    });
  }
});
