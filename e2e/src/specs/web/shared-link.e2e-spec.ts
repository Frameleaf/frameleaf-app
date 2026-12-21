import {
  type AlbumResponseDto,
  type AssetMediaResponseDto,
  createAlbum,
  type LoginResponseDto,
  removeSharedLink,
  type SharedLinkResponseDto,
  SharedLinkType,
  updateSharedLink,
} from '@frameleaf/sdk';
import { expect, type Page } from '@playwright/test';
import { createUserDto } from 'src/fixtures.js';
import { makeRandomImage } from 'src/generators.js';
import { asBearerAuth, utils } from 'src/utils.js';
import { test, withAssetReadySetup } from 'src/web-test.js';

const ALLOWED_UNSCOPED_PATHS = [
  /^\/api\/server\//,
  /^\/api\/users\/me(\/preferences)?$/,
  /^\/api\/auth\/status$/,
  /^\/api\/socket\.io\//,
];

const createRevocableShare = async (token: string, albumId: string) => {
  const share = await utils.createSharedLink(token, {
    type: SharedLinkType.Album,
    albumId,
    allowUpload: true,
  });
  return {
    share,
    revoke: () => removeSharedLink({ id: share.id }, { headers: asBearerAuth(token) }),
  };
};

const trackUnscopedApiCalls = (page: Page) => {
  const leaked: string[] = [];
  page.on('request', (req) => {
    const parsed = new URL(req.url());
    const isScoped = parsed.searchParams.has('key') || parsed.searchParams.has('slug');
    if (
      parsed.pathname.startsWith('/api/') &&
      !isScoped &&
      ALLOWED_UNSCOPED_PATHS.every((pattern) => !pattern.test(parsed.pathname))
    ) {
      leaked.push(`${req.method()} ${parsed.pathname}`);
    }
  });
  return leaked;
};

const submitSharePassword = async (page: Page, secret = 'test-password') => {
  await page.getByPlaceholder('Password').fill(secret);
  await page.getByRole('button', { name: 'Continue' }).click();
};

const confirmFormatDownload = (page: Page) =>
  page.getByRole('dialog', { name: 'Download' }).getByRole('button', { name: 'Download', exact: true }).click();

const waitForAlbumShareReady = async (page: Page, key: string, assetId?: string) => {
  await page.goto(`/share/${key}`);
  await page.getByRole('heading', { name: 'Test Album' }).waitFor();
  if (assetId) {
    await page.locator(`[data-asset-id="${assetId}"] img`).waitFor();
  }
};

test.describe('Public shared links', () => {
  let owner: LoginResponseDto;
  let primaryPhoto: AssetMediaResponseDto;
  let secondaryPhoto: AssetMediaResponseDto;
  let sharedAlbum: AlbumResponseDto;
  let openAlbumShare: SharedLinkResponseDto;
  let passwordAlbumShare: SharedLinkResponseDto;
  let individualShare: SharedLinkResponseDto;
  let uploadOnlyShare: SharedLinkResponseDto;

  test.beforeAll(
    withAssetReadySetup(async (signal) => {
      utils.initSdk();
      await utils.resetDatabase(undefined, signal);
      owner = await utils.adminSetup();

      primaryPhoto = await utils.createAsset(owner.accessToken, undefined, { signal });
      secondaryPhoto = await utils.createAsset(owner.accessToken, undefined, { signal });
      await utils.waitForAssetReady(owner.accessToken, primaryPhoto.id, { signal });
      await utils.waitForAssetReady(owner.accessToken, secondaryPhoto.id, { signal });

      sharedAlbum = await createAlbum(
        { createAlbumDto: { albumName: 'Test Album', assetIds: [primaryPhoto.id] } },
        { headers: asBearerAuth(owner.accessToken) },
      );

      openAlbumShare = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Album,
        albumId: sharedAlbum.id,
      });
      passwordAlbumShare = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Album,
        albumId: sharedAlbum.id,
        password: 'test-password',
      });
      individualShare = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [primaryPhoto.id, secondaryPhoto.id],
      });
      uploadOnlyShare = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Album,
        albumId: sharedAlbum.id,
        allowDownload: false,
        allowUpload: true,
      });
    }),
  );

  test('downloads selected assets through the inline public archive strip', async ({ page }) => {
    await waitForAlbumShareReady(page, openAlbumShare.key);

    const tile = page.locator(`[data-asset-id="${primaryPhoto.id}"]`);
    await tile.hover();
    await tile.getByRole('checkbox').click();

    await page.getByRole('button', { name: 'Download selected (1)' }).click();
    await confirmFormatDownload(page);

    await expect(page.getByRole('region', { name: 'Downloads' })).toHaveCount(0);
    const archiveBanner = page.getByRole('status').filter({ hasText: 'Archive ready' });
    await expect(archiveBanner).toContainText(/Archive ready · 1 file/);
    await Promise.all([
      page.waitForEvent('download'),
      archiveBanner.getByRole('button', { name: 'Save archive' }).click(),
    ]);
    await expect(archiveBanner).toHaveCount(0);
  });

  test('scrolls the public share header away without a sticky private toolbar', async ({ page }) => {
    await waitForAlbumShareReady(page, openAlbumShare.key);
    await expect(page.getByTestId('frameleaf-library')).not.toHaveClass(/has-sticky-toolbar/);
    await expect(page.locator('.fl-timeline-top')).toHaveCSS('position', 'absolute');
  });

  test('downloads the full shared album as a zip archive', async ({ page }) => {
    await waitForAlbumShareReady(page, openAlbumShare.key);
    await page.getByRole('button', { name: 'Download all' }).click();
    await confirmFormatDownload(page);

    const saveBtn = page.getByRole('button', { name: 'Save archive' });
    await expect(saveBtn).toBeVisible();
    const [file] = await Promise.all([page.waitForEvent('download'), saveBtn.click()]);
    expect(file.suggestedFilename()).toMatch(/\.zip$/);
  });

  test('toggles item selection with plain clicks while in Select mode', async ({ page }) => {
    await waitForAlbumShareReady(page, openAlbumShare.key);
    await expect(page.getByText('1 item', { exact: false }).first()).toBeVisible();

    await page.getByRole('button', { name: 'Select', exact: true }).click();
    const bar = page.getByRole('toolbar', { name: 'Selection' });
    await expect(bar).toContainText('0 of 1 selected');
    await expect(page.getByRole('button', { name: 'Download selected (0)' })).toBeDisabled();

    await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).click();
    await expect(bar).toContainText('1 of 1 selected');
    await expect(page.getByRole('button', { name: 'Download selected (1)' })).toBeEnabled();
    await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);

    await page.getByRole('button', { name: 'Done' }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Download all' })).toBeVisible();
  });

  test('opens the public viewer when clicking a tile outside Select mode', async ({ page }) => {
    await waitForAlbumShareReady(page, openAlbumShare.key);
    await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).click();

    await expect(page.locator('#frameleaf-asset-viewer')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/share/${openAlbumShare.key}/photos/${primaryPhoto.id}`);
  });

  test('renders only the actions permitted by the share link flags', async ({ page }) => {
    await waitForAlbumShareReady(page, uploadOnlyShare.key);
    await expect(page.getByRole('button', { name: 'Add photos' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Download/ })).toHaveCount(0);

    await waitForAlbumShareReady(page, openAlbumShare.key);
    await expect(page.getByRole('button', { name: 'Download all' })).toBeVisible();
  });

  test('displays album description and newly uploaded visitor photos with zero failed HTTP calls', async ({ page }) => {
    const guestAlbum = await createAlbum(
      {
        createAlbumDto: {
          albumName: 'Visitor uploads',
          assetIds: [primaryPhoto.id],
          description: 'The album’s own words',
        },
      },
      { headers: asBearerAuth(owner.accessToken) },
    );
    const guestShare = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Album,
      albumId: guestAlbum.id,
      allowUpload: true,
      description: 'Please add your photos',
    });

    const httpErrors: string[] = [];
    page.on('response', (res) => {
      if (res.status() >= 400) {
        httpErrors.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
      }
    });

    await page.goto(`/share/${guestShare.key}`);
    await page.getByRole('heading', { name: 'Visitor uploads' }).waitFor();
    await expect(page.getByText('Please add your photos')).toBeVisible();
    await expect(page.getByText('The album’s own words')).toBeVisible();
    await expect(page.locator('[data-asset-id]')).toHaveCount(1);

    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Add photos' }).click(),
    ]);
    await chooser.setFiles({ name: 'visitor.png', mimeType: 'image/png', buffer: makeRandomImage(32, 32) });

    await expect(page.getByText('1 item added to this share.')).toBeVisible();
    await expect(page.locator('[data-asset-id]')).toHaveCount(2);
    await expect(page.getByText('2 items', { exact: false }).first()).toBeVisible();
    await expect
      .poll(
        () =>
          page
            .locator('[data-asset-id] img')
            .evaluateAll((imgs) => imgs.filter((img) => (img as HTMLImageElement).naturalWidth > 3).length),
        { timeout: 30_000 },
      )
      .toBe(2);
    expect(httpErrors).toEqual([]);
  });

  test('enables slideshow playback even when downloads are turned off', async ({ page }) => {
    const viewOnly = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Individual,
      assetIds: [primaryPhoto.id, secondaryPhoto.id],
      allowDownload: false,
    });
    await page.goto(`/share/${viewOnly.key}`);
    await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).click();
    await expect(page.locator('#frameleaf-asset-viewer')).toBeVisible();

    await expect(page.getByRole('button', { name: /^Download/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Play slideshow' }).first()).toBeEnabled();
  });

  test('unlocks a password-protected share with the correct password', async ({ page }) => {
    await page.goto(`/share/${passwordAlbumShare.key}`);
    await submitSharePassword(page);
    await page.getByRole('heading', { name: 'Test Album' }).waitFor();
  });

  test('displays an inline alert on an incorrect share password', async ({ page }) => {
    await page.goto(`/share/${passwordAlbumShare.key}`);
    const field = page.getByPlaceholder('Password');
    await submitSharePassword(page, 'wrong-password');

    await expect(page.getByRole('alert')).toHaveText(
      'That password does not match. Check with the person who shared the link.',
    );
    await expect(field).toHaveAttribute('aria-invalid', 'true');
  });

  test('shows the Show password toggle once a password is entered', async ({ page }) => {
    await page.goto(`/share/${passwordAlbumShare.key}`);
    await page.getByPlaceholder('Password').fill('test-password');
    await page.getByRole('button', { name: 'Show password' }).waitFor();
  });

  test('reveals entered password text when Show password is clicked', async ({ page }) => {
    await page.goto(`/share/${passwordAlbumShare.key}`);
    const field = page.getByPlaceholder('Password');
    await field.fill('test-password');
    await page.getByRole('button', { name: 'Show password' }).click();
    await expect(field).toHaveAttribute('type', 'text');
  });

  test('switches the toggle label to Hide password after revealing', async ({ page }) => {
    await page.goto(`/share/${passwordAlbumShare.key}`);
    await page.getByPlaceholder('Password').fill('test-password');
    await page.getByRole('button', { name: 'Show password' }).click();
    await page.getByRole('button', { name: 'Hide password' }).waitFor();
  });

  test('masks the password input again when Hide password is clicked', async ({ page }) => {
    await page.goto(`/share/${passwordAlbumShare.key}`);
    const field = page.getByPlaceholder('Password');
    await field.fill('test-password');
    await page.getByRole('button', { name: 'Show password' }).click();
    await page.getByRole('button', { name: 'Hide password' }).click();
    await expect(field).toHaveAttribute('type', 'password');
  });

  test('shows an anonymous expiration notice without disclosing the owner name', async ({ page }) => {
    const expired = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Album,
      albumId: sharedAlbum.id,
    });
    const db = await utils.connectDatabase();
    await db.query(`UPDATE shared_link SET "expiresAt" = now() - interval '1 day' WHERE id = $1`, [expired.id]);

    await page.goto(`/share/${expired.key}`);
    await page.getByRole('heading', { name: 'This link has expired' }).waitFor();
    await expect(
      page.getByText('Ask the person who shared it for a new link if you still need these photos.'),
    ).toBeVisible();
    await expect(page.getByText('Immich Admin')).toHaveCount(0);
  });

  test.describe('Live revocation while open', () => {
    test('shows unavailable state when opening an item after revocation', async ({ page }) => {
      const { share, revoke } = await createRevocableShare(owner.accessToken, sharedAlbum.id);
      await waitForAlbumShareReady(page, share.key, primaryPhoto.id);

      await revoke();
      await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).click();

      await page.getByRole('heading', { name: 'This link is not available' }).waitFor();
      await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);
    });

    test('shows unavailable state instead of an error banner when downloading after revocation', async ({ page }) => {
      const { share, revoke } = await createRevocableShare(owner.accessToken, sharedAlbum.id);
      await waitForAlbumShareReady(page, share.key, primaryPhoto.id);

      await revoke();
      await page.getByRole('button', { name: 'Download all' }).click();
      await confirmFormatDownload(page);

      await page.getByRole('heading', { name: 'This link is not available' }).waitFor();
      await expect(page.getByText('(Frameleaf Server Error)')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Test Album' })).toHaveCount(0);
    });

    test('shows unavailable state when uploading after revocation', async ({ page }) => {
      const { share, revoke } = await createRevocableShare(owner.accessToken, sharedAlbum.id);
      await waitForAlbumShareReady(page, share.key, primaryPhoto.id);

      await revoke();
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByRole('button', { name: 'Add photos' }).click(),
      ]);
      await chooser.setFiles({ name: 'late.png', mimeType: 'image/png', buffer: makeRandomImage() });

      await page.getByRole('heading', { name: 'This link is not available' }).waitFor();
      await expect(page.getByRole('heading', { name: 'Test Album' })).toHaveCount(0);
    });

    test('halts an active slideshow with the unavailable state after revocation', async ({ page }) => {
      const share = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [primaryPhoto.id, secondaryPhoto.id],
      });
      await page.goto(`/share/${share.key}/photos/${primaryPhoto.id}`);
      await expect(page.locator('#frameleaf-asset-viewer')).toBeVisible();
      await page.getByRole('button', { name: 'Play slideshow' }).first().click();

      await removeSharedLink({ id: share.id }, { headers: asBearerAuth(owner.accessToken) });

      await expect(page.getByRole('heading', { name: 'This link is not available' })).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);
    });
  });

  test.describe('Signed-in non-owner isolation', () => {
    const guestProfile = createUserDto.create('fl56-visitor');
    const privateAlbumTitle = 'Visitor private album';
    let guestAuth: LoginResponseDto;

    test.beforeAll(async () => {
      guestAuth = await utils.userSetup(owner.accessToken, guestProfile);
      const guestPhoto = await utils.createAsset(guestAuth.accessToken);
      await utils.createAlbum(guestAuth.accessToken, { albumName: privateAlbumTitle, assetIds: [guestPhoto.id] });
    });

    const permissionMatrix = [
      { allowDownload: false, allowUpload: false, showMetadata: false },
      { allowDownload: false, allowUpload: true, showMetadata: false },
      { allowDownload: true, allowUpload: false, showMetadata: true },
      { allowDownload: true, allowUpload: true, showMetadata: true },
    ] as const;

    for (const flags of permissionMatrix) {
      const label = Object.entries(flags)
        .map(([key, enabled]) => `${key} ${enabled ? 'on' : 'off'}`)
        .join(', ');

      test(`enforces public frame and link-scoped requests (${label})`, async ({ context, page }) => {
        const share = await utils.createSharedLink(owner.accessToken, {
          type: SharedLinkType.Album,
          albumId: sharedAlbum.id,
          ...flags,
        });
        await utils.setAuthCookies(context, guestAuth.accessToken);
        const leakedRequests = trackUnscopedApiCalls(page);

        await waitForAlbumShareReady(page, share.key, primaryPhoto.id);

        await expect(page.getByRole('link', { name: 'Go to Frameleaf' })).toBeVisible();
        await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Collapse navigation' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: /^Account menu for/ })).toHaveCount(0);
        await expect(page.getByText(privateAlbumTitle)).toHaveCount(0);
        await expect(page.getByText(guestProfile.name)).toHaveCount(0);

        await expect(page.getByRole('button', { name: 'Download all' })).toHaveCount(flags.allowDownload ? 1 : 0);
        await expect(page.getByRole('button', { name: 'Add photos' })).toHaveCount(flags.allowUpload ? 1 : 0);

        await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).click();
        await expect(page.locator('#frameleaf-asset-viewer')).toBeVisible();
        await expect(page.getByRole('button', { name: /^Information/ })).toHaveCount(flags.showMetadata ? 1 : 0);
        for (const ownerOnly of ['Share', 'Favorite', 'Delete', 'Edit']) {
          await expect(page.getByRole('button', { name: ownerOnly, exact: true })).toHaveCount(0);
        }

        expect(leakedRequests).toEqual([]);
      });
    }

    test('leaves no shared IDs in local library state after returning to Frameleaf', async ({ context, page }) => {
      await utils.setAuthCookies(context, guestAuth.accessToken);
      await waitForAlbumShareReady(page, openAlbumShare.key);

      await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).click();
      await expect(page.locator('#frameleaf-asset-viewer')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);

      await page.getByRole('link', { name: 'Go to Frameleaf' }).click();
      await page.waitForURL('/photos');
      await expect(page.locator(`[data-asset-id="${primaryPhoto.id}"]`)).toHaveCount(0);

      const persistedLibraryState = await page.evaluate(() =>
        Object.keys(localStorage)
          .filter((k) => k.startsWith('frameleaf:library:'))
          .map((k) => localStorage.getItem(k))
          .join('\n'),
      );
      expect(persistedLibraryState).not.toContain(sharedAlbum.id);
      expect(persistedLibraryState).not.toContain(primaryPhoto.id);
    });
  });

  test.describe('Password gate URL containment', () => {
    let unsharedPhoto: AssetMediaResponseDto;
    let guardedSlugShare: SharedLinkResponseDto;

    test.beforeAll(async () => {
      unsharedPhoto = await utils.createAsset(owner.accessToken);
      guardedSlugShare = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Album,
        albumId: sharedAlbum.id,
        password: 'test-password',
        slug: 'fl56-guarded',
      });
    });

    const gateVariants = [
      ['/share/{key}', () => `/share/${passwordAlbumShare.key}`],
      ['/s/{slug}', () => `/s/${guardedSlugShare.slug}`],
    ] as const;

    for (const [routeKind, getPrefix] of gateVariants) {
      test(`${routeKind}: strips foreign redirect query parameters on unlock`, async ({ page }) => {
        const prefix = getPrefix();
        await page.goto(`${prefix}?continue=%2Fadmin%2Fusers&redirect=%2Fphotos&returnTo=%2F%2Fexample.com`);
        await submitSharePassword(page);

        await page.waitForURL((url) => url.pathname === prefix && !url.search);
        await page.getByRole('heading', { name: 'Test Album' }).waitFor();
        expect(new URL(page.url()).pathname).toBe(prefix);
        await expect(page.getByRole('link', { name: 'Go to Frameleaf' })).toBeVisible();
      });

      test(`${routeKind}: blocks access to an unshared asset ID under the share path`, async ({ page }) => {
        const prefix = getPrefix();
        await page.goto(`${prefix}/photos/${unsharedPhoto.id}`);

        const pwdInput = page.getByPlaceholder('Password');
        await pwdInput
          .or(page.getByRole('heading', { name: 'This link is not available' }))
          .first()
          .waitFor();
        if (await pwdInput.isVisible()) {
          await submitSharePassword(page);
        }

        await expect(page.locator('#frameleaf-asset-viewer')).toHaveCount(0);
        await expect(page.locator(`[data-asset-id="${unsharedPhoto.id}"]`)).toHaveCount(0);
        expect(new URL(page.url()).pathname.startsWith(prefix)).toBe(true);
      });

      test(`${routeKind}: rejects encoded parent-directory traversal`, async ({ page }) => {
        await page.goto(`${getPrefix()}%2F..%2F..%2Fadmin`);
        await expect(page.getByRole('heading', { name: 'This link is not available' })).toBeVisible();
        expect(new URL(page.url()).pathname.startsWith('/admin')).toBe(false);
      });
    }
  });

  test('renders unavailable notice for an unknown share key', async ({ page }) => {
    await page.goto('/share/invalid');
    await page.getByRole('heading', { name: 'This link is not available' }).waitFor();
    await expect(page.getByText('It may have been removed, or the address is incomplete.')).toBeVisible();
  });

  test('retains owner session when navigating from a public share back to the timeline', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await waitForAlbumShareReady(page, openAlbumShare.key);

    await page.getByRole('link', { name: 'Go to Frameleaf' }).click();
    await page.waitForURL('/photos');
    await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).waitFor();
  });

  test('allows the owner to prune an item from an individual share via selection bar', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(`/share/${individualShare.key}`);
    await page.locator(`[data-asset-id="${primaryPhoto.id}"]`).waitFor();
    await expect(page.locator('[data-asset-id]')).toHaveCount(2);

    const firstTile = page.locator(`[data-asset-id="${primaryPhoto.id}"]`);
    await firstTile.hover();
    await firstTile.getByRole('checkbox').click();

    await page.getByRole('region', { name: 'Selected items' }).getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Remove from shared link' }).click();

    await expect(page.locator(`[data-asset-id="${primaryPhoto.id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-asset-id="${secondaryPhoto.id}"]`)).toHaveCount(1);
  });

  test('redirects legacy shared-link edit route into the list edit modal', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(`/shared-links/${openAlbumShare.id}/edit`);
    await page.waitForURL(/\/shared-links(?:\?|$)/);
    await expect(page.getByRole('dialog', { name: 'Edit shared link' })).toBeVisible();
    expect(new URL(page.url()).searchParams.has('edit')).toBe(false);
  });

  test('reflects updated owner permissions on the visitor’s next reload', async ({ page }) => {
    const mutableShare = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Album,
      albumId: sharedAlbum.id,
      allowDownload: true,
      allowUpload: false,
    });
    await waitForAlbumShareReady(page, mutableShare.key);
    await expect(page.getByRole('button', { name: 'Download all' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add photos' })).toHaveCount(0);

    await updateSharedLink(
      { id: mutableShare.id, sharedLinkEditDto: { allowDownload: false, allowUpload: true } },
      { headers: asBearerAuth(owner.accessToken) },
    );
    await page.reload();
    await page.getByRole('heading', { name: 'Test Album' }).waitFor();
    await expect(page.getByRole('button', { name: /^Download/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add photos' })).toBeVisible();
  });

  test('supports keyboard tabs, detail badges, and confirmation delete on /shared-links', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    const inThreeDays = new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString();
    await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Album,
      albumId: sharedAlbum.id,
      description: 'Badge check',
      password: 'secret',
      allowDownload: true,
      allowUpload: true,
      showMetadata: true,
      expiresAt: inThreeDays,
    });

    await page.goto('/shared-links');
    await expect(
      page.getByText('Anyone with a link can view what you shared, even without an account.', { exact: false }),
    ).toBeVisible();

    const tabStrip = page.getByRole('tablist', { name: 'Link types' });
    await tabStrip.getByRole('tab', { name: /^All/ }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabStrip.getByRole('tab', { name: /^Albums/ })).toHaveAttribute('aria-selected', 'true');
    await expect(tabStrip.getByRole('tab', { name: /^Albums/ })).toBeFocused();
    await page.keyboard.press('End');
    await expect(tabStrip.getByRole('tab', { name: /^Individual shares/ })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(tabStrip.getByRole('tab', { name: /^All/ })).toHaveAttribute('aria-selected', 'true');
    await expect(tabStrip.getByRole('tab', { selected: false }).first()).toHaveAttribute('tabindex', '-1');

    const card = page.getByRole('listitem').filter({ hasText: 'Badge check' });
    const badgeList = card.getByRole('list', { name: 'Link details' });
    for (const text of ['Password', 'Downloads', 'Uploads', 'Photo details', 'Expires in 3 days']) {
      await expect(badgeList.getByText(text)).toBeVisible();
    }
    await expect(card.getByText('secret')).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Open public page for Test Album' })).toBeVisible();

    await card.getByRole('button', { name: 'Delete', exact: true }).click();
    const deleteModal = page.getByRole('dialog', { name: 'Delete shared link' });
    await expect(deleteModal).toContainText(
      'Anyone using the link for Test Album loses access immediately. Your photos and the album itself are not affected.',
    );
    await deleteModal.getByRole('button', { name: 'Delete link' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: 'Badge check' })).toHaveCount(0);
  });
});
