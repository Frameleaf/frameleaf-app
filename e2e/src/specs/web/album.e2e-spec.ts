import {
  AlbumKind,
  AlbumUserRole,
  AssetOrder,
  getAlbumInfo,
  getAlbumTree,
  getAllAlbums,
  getAssetDevelop,
  getFaces,
  getFaceSource,
  login,
  type LoginResponseDto,
  moveAlbumToCollection,
  setUserOnboarding,
  updateAlbumInfo,
} from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { asBearerAuth, testAssetDir, utils } from 'src/utils.js';

const fixtureFileBytes = (relativeUrl: string) => readFileSync(new URL(relativeUrl, import.meta.url));
const assetTile = (page: Page, id: string) => page.locator(`[data-asset-id="${id}"]`);
const viewerEl = (page: Page) => page.locator('#frameleaf-asset-viewer');

const createOnboardedUser = async (adminToken: string, name: string, email: string) => {
  const user = await utils.userSetup(adminToken, { name, email, password: 'password' });
  await setUserOnboarding({ onboardingDto: { isOnboarded: true } }, { headers: asBearerAuth(user.accessToken) });
  return user;
};

const openAlbumCardMenu = async (page: Page, albumTitle: string) => {
  await page
    .getByRole('button', { name: `Actions for ${albumTitle}` })
    .first()
    .click();
  return page.getByRole('menu', { name: `Actions for ${albumTitle}` });
};

test.describe('Albums and collections', () => {
  let owner: LoginResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
  });

  test('creates an album from the empty state and adds a photo picked in Library', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto('/albums');

    await expect(page.getByRole('heading', { name: 'No albums yet' })).toBeVisible();
    await expect(page.getByRole('searchbox', { name: 'Search albums' })).toHaveCount(0);
    await page.getByRole('button', { name: 'New album', exact: true }).click();

    const createModal = page.getByRole('dialog');
    await createModal.getByLabel('Name').fill('Weekend trip');
    await createModal.getByRole('button', { name: 'Create', exact: true }).click();
    await page.waitForURL(/\/albums\/[\da-f-]{36}/);

    await page.getByRole('button', { name: 'Add photos' }).click();
    await expect(page.getByRole('menuitem', { name: 'Upload from computer' })).toBeVisible();
    const createdAlbumUrl = page.url();
    const uploaded = await utils.createAsset(owner.accessToken);
    await page.getByRole('menuitem', { name: 'Select from library' }).click();

    await page.waitForURL(/\/photos/);
    await expect(page.getByText('Adding to Weekend trip')).toBeVisible();

    const tile = assetTile(page, uploaded.id);
    await tile.hover();
    await tile.getByRole('checkbox').click();

    const [putRes] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().includes('/api/albums/')),
      page.getByRole('region', { name: 'Selected items' }).getByRole('button', { name: 'Add to Weekend trip' }).click(),
    ]);
    expect(putRes.ok()).toBe(true);

    await page.goto(createdAlbumUrl);
    await expect(page.getByRole('button', { name: 'Add photos' })).toBeVisible();
    await expect(tile).toBeVisible();
  });

  test('preserves shared photo and video album state across viewer navigation, sort changes, and reloads', async ({
    browser,
    context,
    page,
  }) => {
    const collaborator = await createOnboardedUser(owner.accessToken, 'Album Member', 'fl40-album-member@example.com');
    const photo = await utils.createAsset(owner.accessToken);
    const clip = await utils.createAsset(owner.accessToken, {
      assetData: {
        bytes: fixtureFileBytes('../../fixtures/frameleaf-media/kayak-demo.mp4'),
        filename: 'kayak-demo.mp4',
      },
    });
    const sharedAlbum = await utils.createAlbum(owner.accessToken, {
      albumName: 'Photo and video trip',
      assetIds: [photo.id, clip.id],
      albumUsers: [{ userId: collaborator.userId, role: AlbumUserRole.Viewer }],
    });

    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(`/albums/${sharedAlbum.id}`);

    const photoTile = assetTile(page, photo.id);
    const clipTile = assetTile(page, clip.id);
    await expect(photoTile).toBeVisible();
    await expect(clipTile).toBeVisible();

    await photoTile.hover();
    await photoTile.getByRole('checkbox').click();
    await expect(page.getByRole('region', { name: 'Selected items' })).toContainText('1 selected');

    await updateAlbumInfo(
      { id: sharedAlbum.id, updateAlbumDto: { order: AssetOrder.Asc } },
      { headers: asBearerAuth(owner.accessToken) },
    );
    await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveValue('captured-asc');
    await expect(photoTile.getByRole('checkbox')).toBeChecked();
    await expect(page.getByRole('region', { name: 'Selected items' })).toContainText('1 selected');

    await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Work' }).click();
    await expect(page.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'work');
    await expect(photoTile.getByRole('checkbox')).toBeChecked();
    await photoTile.getByRole('checkbox').click();

    await clipTile.locator('button').first().click();
    await expect(page.getByTestId('frameleaf-work-inspector')).toContainText('kayak-demo.mp4');
    await expect(viewerEl(page)).toHaveCount(0);

    await clipTile.locator('button').first().click();
    await expect(viewerEl(page)).toHaveAttribute('data-asset-id', clip.id);
    await page.goBack();
    await expect(viewerEl(page)).toHaveCount(0);
    await page.reload();
    await expect(photoTile).toBeVisible();
    await expect(clipTile).toBeVisible();

    await page.getByRole('combobox', { name: 'Sort by' }).selectOption('filename');
    await utils.setAuthCookies(context, collaborator.accessToken);
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveValue('captured-asc');

    await utils.setAuthCookies(context, owner.accessToken);
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveValue('filename');

    const guestContext = await browser.newContext();
    try {
      await utils.setAuthCookies(guestContext, collaborator.accessToken);
      const guestPage = await guestContext.newPage();
      await guestPage.goto(`/albums/${sharedAlbum.id}`);
      await expect(assetTile(guestPage, photo.id)).toBeVisible();
      await expect(assetTile(guestPage, clip.id)).toBeVisible();

      await guestPage.reload();
      await expect(assetTile(guestPage, photo.id)).toBeVisible();
      await expect(assetTile(guestPage, clip.id)).toBeVisible();

      await assetTile(guestPage, photo.id).locator('button').first().click();
      await expect(viewerEl(guestPage)).toHaveAttribute('data-asset-id', photo.id);
      await guestPage.goBack();
      await expect(viewerEl(guestPage)).toHaveCount(0);
      await expect(assetTile(guestPage, clip.id)).toBeVisible();
    } finally {
      await guestContext.close();
    }

    const persisted = await getAlbumInfo({ id: sharedAlbum.id }, { headers: asBearerAuth(owner.accessToken) });
    expect(persisted.assetCount).toBe(2);
    expect(persisted.albumUsers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: AlbumUserRole.Viewer,
          user: expect.objectContaining({ id: collaborator.userId }),
        }),
      ]),
    );
  });

  test('maintains album journey continuity across filters, layouts, face tagging, offline quick-edit, and sign-out', async ({
    browser,
    context,
    page,
    request,
  }) => {
    test.slow();
    const author = await createOnboardedUser(
      owner.accessToken,
      'Album Journey Owner',
      'fl40-album-journey@example.com',
    );
    const viewerUser = await createOnboardedUser(
      owner.accessToken,
      'Journey Viewer',
      'fl40-journey-viewer@example.com',
    );
    const viewerOwnedPerson = await utils.createPerson(viewerUser.accessToken, { name: 'Viewer-owned person' });

    await utils.setAuthCookies(context, author.accessToken);
    const alphaPhoto = await utils.createAsset(author.accessToken, {
      assetData: {
        bytes: fixtureFileBytes('../../fixtures/frameleaf-media/hiking.png'),
        filename: 'alpha.png',
      },
    });
    const zuluPhoto = await utils.createAsset(author.accessToken, { assetData: { filename: 'zulu.png' } });
    const journeyClip = await utils.createAsset(author.accessToken, {
      assetData: {
        bytes: fixtureFileBytes('../../fixtures/frameleaf-media/kayak-demo.mp4'),
        filename: 'journey.mp4',
      },
    });
    const journeyAlbum = await utils.createAlbum(author.accessToken, {
      albumName: 'Album continuity',
      assetIds: [alphaPhoto.id, zuluPhoto.id, journeyClip.id],
      albumUsers: [{ userId: viewerUser.userId, role: AlbumUserRole.Viewer }],
    });

    await utils.waitForQueueFinish(owner.accessToken, 'metadataExtraction');
    await utils.waitForQueueFinish(owner.accessToken, 'thumbnailGeneration');

    const albumBefore = await getAlbumInfo({ id: journeyAlbum.id }, { headers: asBearerAuth(author.accessToken) });
    const readMemberships = () =>
      Promise.all(
        [alphaPhoto, zuluPhoto, journeyClip].map(async ({ id }) => {
          const list = await getAllAlbums({ assetId: id }, { headers: asBearerAuth(author.accessToken) });
          return list.map((entry) => entry.id).toSorted((a, b) => a.localeCompare(b));
        }),
      );
    const membershipsBefore = await readMemberships();

    await page.goto(`/albums/${journeyAlbum.id}`);
    const alphaTile = assetTile(page, alphaPhoto.id);
    const allTiles = page.getByTestId('frameleaf-library').locator('[data-asset-id]');
    await expect(assetTile(page, journeyClip.id)).toBeVisible();

    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const filterDrawer = page.getByRole('complementary', { name: 'Library filters' });
    await filterDrawer
      .getByRole('group', { name: 'Media type' })
      .getByRole('button', { name: /^Photos/ })
      .click();
    await expect(assetTile(page, journeyClip.id)).toHaveCount(0);
    await filterDrawer.getByRole('button', { name: 'Close filters' }).click();
    await expect(filterDrawer).toBeHidden();
    await expect(page).toHaveURL(new RegExp(String.raw`/albums/${journeyAlbum.id}(?:\?|$)`));

    await page.getByRole('combobox', { name: 'Sort by' }).selectOption('filename');
    await expect(allTiles).toHaveCount(2);
    await expect(allTiles.first()).toHaveAttribute('data-asset-id', alphaPhoto.id);
    await expect(allTiles.last()).toHaveAttribute('data-asset-id', zuluPhoto.id);

    await alphaTile.hover();
    await alphaTile.getByRole('checkbox').click();
    const selectionBar = page.getByRole('region', { name: 'Selected items' });

    for (const layout of ['Timeline', 'Browse', 'Work']) {
      await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: layout, exact: true }).click();
      await expect(page.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', layout.toLowerCase());
      await expect(alphaTile.getByRole('checkbox')).toBeChecked();
      await expect(selectionBar).toContainText('1 selected');
    }

    await page.reload();
    await expect(page.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'work');
    await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveValue('filename');
    await expect(alphaTile.getByRole('checkbox')).toBeChecked();
    await expect(allTiles).toHaveCount(2);

    const inspector = page.getByTestId('frameleaf-work-inspector');
    await expect(inspector.getByRole('heading', { name: 'alpha.png', exact: true })).toBeVisible();
    await inspector.getByRole('button', { name: 'Open in the viewer', exact: true }).click();
    await expect(viewerEl(page)).toHaveAttribute('data-asset-id', alphaPhoto.id);

    await page.keyboard.press('i');
    const detailPanel = page.locator('#detail-panel');
    await expect(detailPanel).toBeVisible();
    await detailPanel.getByRole('button', { name: 'Add person' }).click();

    const tagDialog = page.getByRole('dialog', { name: 'Tag people' });
    await expect(tagDialog.getByRole('button', { name: 'Add face' })).toBeEnabled();
    await expect(tagDialog.getByRole('button', { name: 'Draw face', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await tagDialog.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((anim) => anim.finished));
    });

    const stageBounds = await tagDialog.locator('.ft-stage img').evaluate((img: HTMLImageElement) => {
      const rect = img.getBoundingClientRect();
      const ratio = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
      const renderedW = img.naturalWidth * ratio;
      const renderedH = img.naturalHeight * ratio;
      return {
        x: rect.x + (rect.width - renderedW) / 2,
        y: rect.y + (rect.height - renderedH) / 2,
        width: renderedW,
        height: renderedH,
      };
    });
    expect(stageBounds.width).toBeGreaterThan(0);
    expect(stageBounds.height).toBeGreaterThan(0);

    await page.mouse.move(stageBounds.x + stageBounds.width * 0.25, stageBounds.y + stageBounds.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(stageBounds.x + stageBounds.width * 0.45, stageBounds.y + stageBounds.height * 0.45, {
      steps: 5,
    });
    await page.mouse.up();

    await expect(tagDialog.getByRole('group', { name: 'Faces in this image' }).getByRole('button')).toHaveCount(1);
    await tagDialog.getByRole('button', { name: 'Create person' }).click();
    await tagDialog.getByRole('textbox', { name: "New person's name" }).fill('Journey face');
    await tagDialog.getByRole('button', { name: 'Create and assign' }).click();
    await tagDialog.getByRole('button', { name: 'Save face tags' }).click();
    await expect(tagDialog).toBeHidden();

    await expect
      .poll(async () => {
        const faces = await getFaces({ id: alphaPhoto.id }, { headers: asBearerAuth(author.accessToken) });
        return faces[0]?.person?.name;
      })
      .toBe('Journey face');
    await expect(detailPanel).toContainText('Journey face');

    await page.goBack();
    await expect(viewerEl(page)).toHaveCount(0);
    await expect(alphaTile.getByRole('checkbox')).toBeChecked();
    await expect(selectionBar).toContainText('1 selected');

    const [developRes] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith(`/api/assets/${alphaPhoto.id}/develop`) && res.ok()),
      selectionBar.getByRole('button', { name: 'Quick edit', exact: true }).click(),
    ]);
    await developRes.finished();
    const developBody = await developRes.json();
    expect(developBody.revisions).toEqual([]);

    const editorModal = page.getByRole('dialog', { name: /Edit/ });
    const exposureSlider = editorModal.getByRole('slider', { name: 'Exposure' });
    await editorModal.getByRole('button', { name: 'Versions', exact: true }).click();
    await expect(
      editorModal.getByText('No saved versions yet. Save version keeps this edit as a new one.'),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(exposureSlider).toHaveValue('0');

    const draftStorageKey = `frameleaf.editor.continuity.${alphaPhoto.id}`;
    await context.setOffline(true);
    try {
      await exposureSlider.fill('0.5');
      await expect(exposureSlider).toHaveValue('0.5');
      await expect
        .poll(() => page.evaluate((k) => sessionStorage.getItem(k), draftStorageKey))
        .toContain('"exposure":0.5');
    } finally {
      await context.setOffline(false);
    }

    await page.reload();
    await expect(exposureSlider).toHaveValue('0.5');
    await editorModal.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(exposureSlider).toHaveValue('0');
    await editorModal.getByRole('button', { name: 'Redo', exact: true }).click();
    await expect(exposureSlider).toHaveValue('0.5');

    const developState = await getAssetDevelop({ id: alphaPhoto.id }, { headers: asBearerAuth(author.accessToken) });
    expect(developState.revisions).toHaveLength(0);

    await editorModal.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editorModal).toHaveCount(0);
    await expect(viewerEl(page)).toHaveAttribute('data-asset-id', alphaPhoto.id);

    await page.goBack();
    await expect(viewerEl(page)).toHaveCount(0);
    await expect(alphaTile.getByRole('checkbox')).toBeChecked();
    await expect(page.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'work');
    await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveValue('filename');
    await expect(allTiles).toHaveCount(2);
    await expect(allTiles.first()).toHaveAttribute('data-asset-id', alphaPhoto.id);
    await expect.poll(() => page.evaluate((k) => sessionStorage.getItem(k), draftStorageKey)).toBeNull();

    const savedFaces = await getFaces({ id: alphaPhoto.id }, { headers: asBearerAuth(author.accessToken) });
    expect(savedFaces).toHaveLength(1);
    const [drawnFace] = savedFaces;
    expect((drawnFace.boundingBoxX2 - drawnFace.boundingBoxX1) / drawnFace.imageWidth).toBeCloseTo(0.2, 2);
    expect((drawnFace.boundingBoxY2 - drawnFace.boundingBoxY1) / drawnFace.imageHeight).toBeCloseTo(0.2, 2);
    expect(drawnFace.boundingBoxX1 / drawnFace.imageWidth).toBeCloseTo(0.25, 2);
    expect(drawnFace.boundingBoxY1 / drawnFace.imageHeight).toBeCloseTo(0.25, 2);

    const faceSource = await getFaceSource({ id: alphaPhoto.id }, { headers: asBearerAuth(author.accessToken) });
    const unauthorizedFacePayload = {
      assetId: alphaPhoto.id,
      personId: viewerOwnedPerson.id,
      expectedSourceRevision: faceSource.revision,
      imageWidth: drawnFace.imageWidth,
      imageHeight: drawnFace.imageHeight,
      x: 10,
      y: 10,
      width: 30,
      height: 30,
    };

    const viewerContext = await browser.newContext();
    try {
      await utils.setAuthCookies(viewerContext, viewerUser.accessToken);
      const viewerPage = await viewerContext.newPage();
      await viewerPage.goto(`/albums/${journeyAlbum.id}/photos/${alphaPhoto.id}`);
      await expect(viewerEl(viewerPage)).toHaveAttribute('data-asset-id', alphaPhoto.id);
      await viewerPage.keyboard.press('i');
      await expect(viewerPage.locator('#detail-panel')).toBeVisible();
      await expect(viewerPage.getByRole('button', { name: 'Add person' })).toHaveCount(0);

      const viewerPost = await viewerPage.request.post('/api/faces', {
        headers: asBearerAuth(viewerUser.accessToken),
        data: unauthorizedFacePayload,
      });
      expect(viewerPost.status()).toBe(400);
    } finally {
      await viewerContext.close();
    }

    const unauthFacePost = await request.post('/api/faces', { data: unauthorizedFacePayload });
    expect(unauthFacePost.status()).toBe(401);
    expect(await getFaces({ id: alphaPhoto.id }, { headers: asBearerAuth(author.accessToken) })).toEqual(savedFaces);

    const albumAfter = await getAlbumInfo({ id: journeyAlbum.id }, { headers: asBearerAuth(author.accessToken) });
    expect(await readMemberships()).toEqual(membershipsBefore);
    expect(albumAfter.albumUsers).toEqual(albumBefore.albumUsers);
    expect(albumAfter.assetCount).toBe(3);

    const currentAlbumUrl = page.url();
    await selectionBar.getByRole('button', { name: 'Quick edit', exact: true }).click();
    await expect(exposureSlider).toHaveValue('0');
    await exposureSlider.fill('0.7');
    await expect
      .poll(() => page.evaluate((k) => sessionStorage.getItem(k), draftStorageKey))
      .toContain('"exposure":0.7');

    await page.goto(currentAlbumUrl);
    await page.getByRole('button', { name: `Account menu for ${author.name}` }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/auth\/login/);
    await expect.poll(() => page.evaluate((k) => sessionStorage.getItem(k), draftStorageKey)).toBeNull();
    await expect
      .poll(() => page.evaluate((uid) => sessionStorage.getItem(`frameleaf:library:tab:v1:${uid}`), author.userId))
      .toBeNull();

    const freshLogin = await login({ loginCredentialDto: { email: author.userEmail, password: 'password' } });
    await utils.setAuthCookies(context, freshLogin.accessToken);
    await page.goto(`/albums/${journeyAlbum.id}`);
    await expect(alphaTile).toBeVisible();
    await expect(alphaTile.getByRole('checkbox')).not.toBeChecked();
    await expect(page.getByRole('dialog', { name: /Edit/ })).toHaveCount(0);
  });

  test('opens a child album item from a collection view and returns cleanly on back', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    const photo = await utils.createAsset(owner.accessToken);
    const collection = await utils.createAlbum(owner.accessToken, {
      albumName: 'Trip collection',
      kind: AlbumKind.Collection,
    });
    await utils.createAlbum(owner.accessToken, {
      albumName: 'Trip album',
      parentId: collection.id,
      assetIds: [photo.id],
    });

    await page.goto(`/albums/${collection.id}`);
    const tile = assetTile(page, photo.id);
    await expect(tile).toBeVisible();
    await tile.locator('button').first().click();
    await expect(viewerEl(page)).toHaveAttribute('data-asset-id', photo.id);

    await page.goBack();
    await expect(viewerEl(page)).toHaveCount(0);
    await expect(tile).toBeVisible();
  });

  test('launches album-scoped Map view with filters, viewer round-trip, and area search', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await utils.mockMapStyle(context);

    const geotagged = await utils.createAsset(owner.accessToken, {
      assetData: {
        bytes: readFileSync(`${testAssetDir}/metadata/gps-position/thompson-springs.jpg`),
        filename: 'thompson-springs.jpg',
      },
    });
    await utils.waitForQueueFinish(owner.accessToken, 'metadataExtraction');

    const mapAlbum = await utils.createAlbum(owner.accessToken, {
      albumName: 'Map Test Album',
      assetIds: [geotagged.id],
    });

    await page.goto(`/albums/${mapAlbum.id}`);
    const overflowBtn = page.getByRole('button', { name: 'More actions', exact: true });
    await expect(overflowBtn).toBeVisible();

    const directMapBtn = page.getByRole('button', { name: 'Map', exact: true });
    if ((await directMapBtn.count()) > 0) {
      await expect(directMapBtn).toBeEnabled();
      await directMapBtn.click();
    } else {
      await overflowBtn.click();
      const mapItem = page
        .getByRole('menu', { name: 'More actions' })
        .getByRole('menuitem', { name: 'Map', exact: true });
      await expect(mapItem).toBeEnabled();
      await mapItem.click();
    }
    await page.waitForURL(`/map?albumId=${mapAlbum.id}`);

    const marker = page.getByRole('button', { name: /^Open thompson-springs\.jpg/ }).first();
    await expect(marker).toBeVisible();

    const mapToolbar = page.getByRole('toolbar', { name: 'Map tools' });
    await mapToolbar.getByRole('button', { name: 'Map settings' }).click();
    const settingsSheet = page.getByRole('dialog', { name: 'Map settings' });
    await expect(settingsSheet.getByRole('switch', { name: 'Partner items' })).toHaveAttribute('aria-checked', 'true');

    const favoritesToggle = settingsSheet.getByRole('switch', { name: 'Only favorites' });
    await favoritesToggle.click();
    await expect(page.getByRole('heading', { name: 'No photos match on the map' })).toBeVisible();
    await favoritesToggle.click();
    await expect(marker).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settingsSheet).toHaveCount(0);

    await mapToolbar.getByRole('button', { name: 'Zoom out' }).click();
    await expect(page.getByRole('button', { name: 'Search this area' })).toBeVisible();
    await mapToolbar.getByRole('button', { name: 'Show all items' }).click();

    await marker.click();
    await expect(viewerEl(page)).toHaveAttribute('data-asset-id', geotagged.id);
    await page.keyboard.press('Escape');

    await expect(viewerEl(page)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(String.raw`/map\?albumId=${mapAlbum.id}`));
    await expect(marker).toBeVisible();
  });

  test('offers the album menus when every album arrived before the page opened', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await utils.createAlbum(owner.accessToken, { albumName: 'Early album' });

    // the page's loader waits for the invitations, so the full directory is always there first
    const directory = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/albums/tree');
    await page.route('**/api/shared-spaces/invitations', async (route) => {
      const directoryResponse = await directory;
      await directoryResponse.finished();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
    });
    await page.goto('/albums');

    await expect(await openAlbumCardMenu(page, 'Early album')).toBeVisible();
  });

  test('renames, shares via Link tab, and deletes an album using Frameleaf dialogs', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await utils.createAlbum(owner.accessToken, { albumName: 'Dialogs album' });

    await page.goto('/albums');
    await page.getByRole('searchbox', { name: 'Search albums' }).fill('Dialogs album');

    let cardMenu = await openAlbumCardMenu(page, 'Dialogs album');
    await cardMenu.getByRole('menuitem', { name: 'Edit details…' }).click();
    const editModal = page.getByRole('dialog', { name: 'Edit album' });
    await expect(editModal.getByLabel('Name')).toHaveValue('Dialogs album');
    await editModal.getByLabel('Name').fill('Dialogs album, renamed');
    await editModal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved “Dialogs album, renamed”')).toBeVisible();

    cardMenu = await openAlbumCardMenu(page, 'Dialogs album, renamed');
    await expect(cardMenu.getByRole('menuitem', { name: 'Create link' })).toHaveCount(0);
    await cardMenu.getByRole('menuitem', { name: 'Share…' }).click();
    const shareModal = page.getByRole('dialog', { name: 'Share album' });
    await shareModal.getByRole('tab', { name: /^Link/ }).click();
    await expect(shareModal.getByRole('button', { name: 'Create link', exact: true })).toBeVisible();
    await shareModal.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(shareModal).toHaveCount(0);

    cardMenu = await openAlbumCardMenu(page, 'Dialogs album, renamed');
    await cardMenu.getByRole('menuitem', { name: 'Delete' }).click();
    const deleteModal = page.getByRole('dialog', { name: 'Delete “Dialogs album, renamed”?' });
    await expect(deleteModal).toContainText('It has no items, so nothing else changes.');
    await deleteModal.getByRole('button', { name: 'Delete album' }).click();
    await expect(page.getByRole('article', { name: 'Dialogs album, renamed' })).toHaveCount(0);
  });

  test('reorders albums in a collection via keyboard custom order and persists across reload', async ({
    context,
    page,
  }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    const shelfCollection = await utils.createAlbum(owner.accessToken, {
      albumName: 'Order shelf',
      kind: AlbumKind.Collection,
    });
    const { id: photoId } = await utils.createAsset(owner.accessToken);
    for (const title of ['Order first', 'Order second']) {
      await utils.createAlbum(owner.accessToken, {
        albumName: title,
        parentId: shelfCollection.id,
        assetIds: [photoId],
      });
    }

    await page.goto('/albums');
    await page.getByRole('link', { name: 'Open Order shelf', exact: true }).focus();
    await page.keyboard.press('Enter');

    const shelfRegion = page.getByRole('region', { name: 'Order shelf', exact: true });
    await expect(shelfRegion.getByRole('article')).toHaveCount(2);

    await page.getByRole('button', { name: 'Sort albums' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitemcheckbox', { name: 'Custom order' }).focus();
    await page.keyboard.press('Enter');

    const readOrder = () =>
      shelfRegion.getByRole('article').evaluateAll((cards) => cards.map((card) => card.getAttribute('aria-label')));
    const [firstTitle, secondTitle] = await readOrder();
    expect([firstTitle, secondTitle]).toEqual(expect.arrayContaining(['Order first', 'Order second']));

    await shelfRegion.getByRole('button', { name: `Actions for ${secondTitle}` }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Move earlier' }).focus();
    await page.keyboard.press('Enter');

    const liveText = `“${secondTitle}” is now 1 of 2`;
    await expect(page.getByRole('status').filter({ hasText: liveText })).toContainText(liveText);
    await expect.poll(readOrder).toEqual([secondTitle, firstTitle]);

    await page.reload();
    await expect.poll(readOrder).toEqual([secondTitle, firstTitle]);
  });

  test('moves an album into a collection using only the keyboard', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await utils.createAlbum(owner.accessToken, { albumName: 'Keyboard target', kind: AlbumKind.Collection });
    const { id: photoId } = await utils.createAsset(owner.accessToken);
    await utils.createAlbum(owner.accessToken, { albumName: 'Keyboard mover', assetIds: [photoId] });

    await page.goto('/albums');
    const searchInput = page.getByRole('searchbox', { name: 'Search albums' });
    await searchInput.fill('Keyboard');

    await page.getByRole('button', { name: 'Actions for Keyboard mover' }).first().focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Move to…' }).focus();
    await page.keyboard.press('Enter');

    const moveModal = page.getByRole('dialog', { name: 'Move “Keyboard mover”' });
    await moveModal.getByRole('radio', { name: /Keyboard target/ }).focus();
    await page.keyboard.press('Space');
    await moveModal.getByRole('button', { name: 'Move here', exact: true }).focus();
    await page.keyboard.press('Enter');

    await expect(page.getByText('Moved “Keyboard mover” into “Keyboard target”')).toBeVisible();
    await expect(page.getByRole('article', { name: 'Keyboard mover' })).toContainText('in Keyboard target');

    await searchInput.fill('');
    await expect(page.getByRole('article', { name: 'Keyboard mover' })).toHaveCount(0);
    const targetCard = page.getByRole('article', { name: 'Keyboard target' });
    await expect(targetCard).toContainText('1 album');

    await targetCard.getByRole('link', { name: 'Open Keyboard target', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(
      page
        .getByRole('region', { name: 'Keyboard target', exact: true })
        .getByRole('article', { name: 'Keyboard mover' }),
    ).toBeVisible();
  });

  test('rejects a stale collection move and refreshes to reflect the server state', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    const familyCollection = await utils.createAlbum(owner.accessToken, {
      albumName: 'Stale family',
      kind: AlbumKind.Collection,
    });
    await utils.createAlbum(owner.accessToken, { albumName: 'Stale trips', kind: AlbumKind.Collection });
    const movingAlbum = await utils.createAlbum(owner.accessToken, { albumName: 'Stale mover' });

    await page.goto('/albums');
    await expect(page.getByRole('article', { name: 'Stale mover' })).toBeVisible();

    await moveAlbumToCollection(
      { id: movingAlbum.id, moveAlbumDto: { collectionId: familyCollection.id } },
      { headers: asBearerAuth(owner.accessToken) },
    );

    await page.getByRole('button', { name: 'Actions for Stale mover' }).first().click();
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    const moveModal = page.getByRole('dialog', { name: 'Move “Stale mover”' });
    await moveModal.getByRole('radio', { name: /Stale trips/ }).check();
    await moveModal.getByRole('button', { name: 'Move here', exact: true }).click();

    await expect(page.getByRole('status')).toContainText('Your albums changed since this page loaded');
    const tree = await getAlbumTree({}, { headers: asBearerAuth(owner.accessToken) });
    const familyNode = tree.collections.find(({ collection }) => collection.id === familyCollection.id);
    expect(familyNode?.albums.map((entry) => entry.id)).toContain(movingAlbum.id);
  });

  test('renders album header breadcrumb and Comments button inside the Frameleaf shell', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    const album = await utils.createAlbum(owner.accessToken, { albumName: 'Shell album' });

    await page.goto(`/albums/${album.id}`);
    const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(breadcrumb.getByRole('link', { name: 'Albums' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Comments', exact: true })).toBeVisible();
    await breadcrumb.getByRole('link', { name: 'Albums' }).click();
    await page.waitForURL(/\/albums(?:\?|$)/);
  });

  test('folds secondary album actions into More actions on phone viewports', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.setViewportSize({ width: 390, height: 844 });
    const photo = await utils.createAsset(owner.accessToken);
    const phoneAlbum = await utils.createAlbum(owner.accessToken, { albumName: 'Phone album', assetIds: [photo.id] });

    await page.goto(`/albums/${phoneAlbum.id}`);
    const actionBar = page.getByRole('toolbar', { name: /actions/ });
    await expect(actionBar.getByRole('button', { name: 'Add photos' })).toBeVisible();
    await expect(actionBar.getByRole('button', { name: 'Share' })).toBeVisible();
    await expect(actionBar.getByRole('button', { name: 'Slideshow' })).toHaveCount(0);
    await expect(actionBar.getByRole('button', { name: 'Download' })).toHaveCount(0);

    await actionBar.getByRole('button', { name: 'More actions' }).click();
    const overflowMenu = page.getByRole('menu', { name: 'More actions' });
    for (const label of ['Slideshow', 'Download']) {
      await expect(overflowMenu.getByRole('menuitem', { name: label, exact: true })).toBeVisible();
    }
    await expect(overflowMenu.getByRole('menuitem', { name: 'Links', exact: true })).toHaveCount(0);
    await expect(overflowMenu.getByRole('menuitemcheckbox', { name: 'Comments' })).toBeVisible();
  });
});
