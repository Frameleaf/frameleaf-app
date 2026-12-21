import {
  type AssetMediaResponseDto,
  deleteAssets,
  getAssetInfo,
  type LoginResponseDto,
  SharedLinkType,
  updateMyPreferences,
} from '@frameleaf/sdk';
import { expect, type Page } from '@playwright/test';
import { asBearerAuth, utils } from 'src/utils.js';
import { test } from 'src/web-test.js';

const viewerRoot = (page: Page) => page.locator('#frameleaf-asset-viewer');
const navbarActions = (page: Page) => page.getByTestId('asset-viewer-navbar-actions');

const waitForPreviewDecoded = async (page: Page) => {
  await viewerRoot(page).waitFor();
  const img = page.getByTestId('preview').filter({ visible: true });
  await expect
    .poll(() =>
      img.evaluate((node) => {
        const el = node as HTMLImageElement;
        return el.complete && el.naturalWidth > 0;
      }),
    )
    .toBe(true);
};

const assertNavbarButtonNames = async (page: Page, expectedNames: string[]) => {
  const row = navbarActions(page);
  await expect(row.getByRole('button', { name: expectedNames[0], exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(expectedNames.length);

  const rendered = await row.getByRole('button').all();
  expect(rendered).toHaveLength(expectedNames.length);
  for (const [idx, btn] of rendered.entries()) {
    await expect(btn).toHaveAccessibleName(expectedNames[idx]);
  }
};

test.describe('Viewer navbar and gestures', () => {
  let owner: LoginResponseDto;
  let currentAsset: AssetMediaResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
  });

  test.beforeEach(async ({ assetReady }) => {
    currentAsset = await utils.createAsset(owner.accessToken);
    await utils.waitForAssetReady(owner.accessToken, currentAsset.id, { signal: assetReady.signal });
  });

  test.describe('Metadata-hidden shared links', () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => {
        Reflect.deleteProperty(Navigator.prototype, 'share');
        Reflect.deleteProperty(Navigator.prototype, 'canShare');
      });
    });

    test('exposes Copy image, Slideshow and Full screen to anonymous visitors', async ({ page }) => {
      const share = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [currentAsset.id],
        showMetadata: false,
      });
      await page.goto(`/share/${share.key}/photos/${currentAsset.id}`);
      await waitForPreviewDecoded(page);
      await assertNavbarButtonNames(page, ['Copy image', 'Play slideshow', 'Enter full screen']);
    });

    test('exposes the same top bar when the link owner is signed in', async ({ context, page }) => {
      const share = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [currentAsset.id],
        showMetadata: false,
      });
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/share/${share.key}/photos/${currentAsset.id}`);
      await waitForPreviewDecoded(page);
      await assertNavbarButtonNames(page, ['Copy image', 'Play slideshow', 'Enter full screen']);
    });
  });

  test.describe('Direct manipulation gestures', () => {
    test('toggles viewer chrome visibility on center tap', async ({ context, page }) => {
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${currentAsset.id}`);

      const viewer = viewerRoot(page);
      await expect(viewer).toBeVisible();
      const stageRect = (await viewer.locator('[data-viewer-content]').boundingBox())!;
      const cx = stageRect.x + stageRect.width / 2;
      const cy = stageRect.y + stageRect.height / 2;

      await page.mouse.click(cx, cy);
      await expect(viewer).toHaveClass(/chrome-hidden/);
      await page.mouse.click(cx, cy);
      await expect(viewer).not.toHaveClass(/chrome-hidden/);
    });

    test('dismisses the viewer on a downward drag gesture', async ({ context, page }) => {
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${currentAsset.id}`);

      const viewer = viewerRoot(page);
      await expect(viewer).toBeVisible();
      const stageRect = (await viewer.locator('[data-viewer-content]').boundingBox())!;
      const dragX = stageRect.x + stageRect.width / 2;
      const dragY = stageRect.y + stageRect.height / 3;

      await page.mouse.move(dragX, dragY);
      await page.mouse.down();
      await page.mouse.move(dragX, dragY + 80, { steps: 4 });
      await page.mouse.move(dragX, dragY + 200, { steps: 4 });
      await page.mouse.up();

      await expect(viewer).toHaveCount(0);
      await expect(page).toHaveURL(/\/photos(\?.*)?$/);
    });
  });

  test('zooms in from the zoom pill and resets back to Fit', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(`/photos/${currentAsset.id}`);

    // Viewer rewrite: the pill shows bottom-right while the pointer is over the picture.
    await page.locator('[data-viewer-content]').hover();
    const pill = page.getByRole('group', { name: 'Zoom' });
    await expect(pill).toBeVisible();
    await pill.getByRole('button', { name: 'Zoom in' }).click();

    const pctButton = pill.getByRole('button', { name: /% of fit$/ });
    await expect(pctButton).toBeVisible();
    await pctButton.click();
    await expect(pill.getByRole('button', { name: 'Fit', exact: true })).toBeVisible();
  });

  test.describe('Viewer actions and conformance', () => {
    test('rates via number keys without placing a star icon in the top row', async ({ context, page }) => {
      await updateMyPreferences(
        { userPreferencesUpdateDto: { ratings: { enabled: true } } },
        { headers: asBearerAuth(owner.accessToken) },
      );
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${currentAsset.id}`);

      await expect(viewerRoot(page)).toHaveAttribute('data-asset-id', currentAsset.id);
      await expect(navbarActions(page)).toBeVisible();
      await expect(page.getByTestId('viewer-rating-button')).toHaveCount(0);

      await expect
        .poll(async () => {
          await page.keyboard.press('4');
          const detail = await getAssetInfo({ id: currentAsset.id }, { headers: asBearerAuth(owner.accessToken) });
          return detail.exifInfo?.rating;
        })
        .toBe(4);
    });

    test('presents Restore and Delete permanently when viewing a trashed item', async ({ context, page }) => {
      await deleteAssets(
        { assetBulkDeleteDto: { ids: [currentAsset.id] } },
        { headers: asBearerAuth(owner.accessToken) },
      );
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/user-settings?area=trash&section=contents&assetId=${currentAsset.id}`);

      const row = navbarActions(page);
      await expect(row.getByRole('button', { name: 'Delete permanently', exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Move to trash', exact: true })).toHaveCount(0);

      await row.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect
        .poll(async () => {
          const detail = await getAssetInfo({ id: currentAsset.id }, { headers: asBearerAuth(owner.accessToken) });
          return detail.isTrashed;
        })
        .toBe(false);
    });

    test('opens slideshow settings from the Viewer submenu under More actions', async ({ context, page }) => {
      await utils.createAsset(owner.accessToken);
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${currentAsset.id}`);

      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Viewer', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Slideshow settings' }).click();
      await expect(page.getByTestId('slideshow-settings')).toBeVisible();
    });

    test('advances away from an item trashed remotely during a paused slideshow', async ({ context, page }) => {
      const sibling = await utils.createAsset(owner.accessToken);
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${sibling.id}`);
      await viewerRoot(page).waitFor();

      const topBar = page.getByTestId('asset-viewer-navbar-actions');
      await topBar.getByRole('button', { name: 'Play slideshow' }).click();
      await topBar.getByRole('button', { name: 'Pause slideshow' }).click();
      const displayedId = (await viewerRoot(page).getAttribute('data-asset-id'))!;

      await deleteAssets({ assetBulkDeleteDto: { ids: [displayedId] } }, { headers: asBearerAuth(owner.accessToken) });
      await expect(viewerRoot(page)).not.toHaveAttribute('data-asset-id', displayedId);
    });
  });

  test.describe('Keyboard shortcuts', () => {
    test('favorites the open item when pressing F', async ({ context, page }) => {
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${currentAsset.id}`);
      await viewerRoot(page).waitFor();
      await page.keyboard.press('f');
      await expect(page.getByText('Added to favorites')).toBeVisible();
    });
  });
});
