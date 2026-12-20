import {
  type AssetMediaResponseDto,
  getAssetInfo,
  type LoginResponseDto,
  SharedLinkType,
  updateMyPreferences,
} from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Socket } from 'socket.io-client';
import { asBearerAuth, testAssetDir, utils } from 'src/utils.js';

const infoButton = (page: Page) => page.getByRole('button', { name: 'Information', exact: true });
const infoPanel = (page: Page) => page.locator('#detail-panel');

const openViewerInfo = async (page: Page, path: string) => {
  await page.goto(path);
  await page.locator('#frameleaf-asset-viewer').waitFor();
  await infoButton(page).click();
};

const failFirstLockRequest = async (page: Page) => {
  let count = 0;
  await page.route('**/api/auth/session/lock', async (route) => {
    count++;
    if (count === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"offline"}' });
      return;
    }
    await route.continue();
  });
  return () => count;
};

test.describe('Asset viewer information panel', () => {
  let owner: LoginResponseDto;
  let primaryPhoto: AssetMediaResponseDto;
  let socket: Socket;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
    primaryPhoto = await utils.createAsset(owner.accessToken);
    socket = await utils.connectWebsocket(owner.accessToken);
  });

  test.afterAll(() => {
    utils.disconnectWebsocket(socket);
  });

  test('toggles open and closed with I on shared links that expose metadata', async ({ page }) => {
    const share = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Individual,
      assetIds: [primaryPhoto.id],
    });
    await page.goto(`/share/${share.key}/photos/${primaryPhoto.id}`);
    await page.locator('#frameleaf-asset-viewer').waitFor();

    await expect(infoButton(page)).toBeVisible();
    await page.keyboard.press('i');
    await expect(infoPanel(page)).toBeVisible();
    await page.keyboard.press('i');
    await expect(infoPanel(page)).toHaveCount(0);
  });

  test('renders as a 340px floating card on desktop and a bottom sheet on phones', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/photos/${primaryPhoto.id}`);
    await page.locator('#frameleaf-asset-viewer').waitFor();
    await page.keyboard.press('i');

    const panel = infoPanel(page);
    await expect(panel).toBeVisible();
    const measuredWidth = async () => {
      const box = await panel.boundingBox();
      return Math.round(box?.width ?? 0);
    };

    await expect.poll(measuredWidth).toBe(340);
    const desktopRect = (await panel.boundingBox())!;
    expect(desktopRect.x + desktopRect.width).toBeLessThan(1280);
    expect(desktopRect.y).toBeGreaterThan(60);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(measuredWidth).toBe(390);
    await expect
      .poll(async () => {
        const mobileRect = await panel.boundingBox();
        return mobileRect ? Math.round(mobileRect.y + mobileRect.height) : 0;
      })
      .toBe(844);
  });

  test('stays unavailable on shared links with hidden metadata', async ({ page }) => {
    const share = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Individual,
      assetIds: [primaryPhoto.id],
      showMetadata: false,
    });
    await page.goto(`/share/${share.key}/photos/${primaryPhoto.id}`);
    await page.locator('#frameleaf-asset-viewer').waitFor();

    await expect(infoButton(page)).toHaveCount(0);
    await page.keyboard.press('i');
    await expect(infoPanel(page)).toHaveCount(0);
    await page.keyboard.press('i');
    await expect(infoPanel(page)).toHaveCount(0);
  });

  test('allows the owner to edit the description while viewing a shared link', async ({ context, page }) => {
    const share = await utils.createSharedLink(owner.accessToken, {
      type: SharedLinkType.Individual,
      assetIds: [primaryPhoto.id],
    });
    await utils.setAuthCookies(context, owner.accessToken);
    await openViewerInfo(page, `/share/${share.key}/photos/${primaryPhoto.id}`);

    const descriptionInput = page.getByRole('textbox', { name: 'Description', exact: true });
    await expect(descriptionInput).toBeVisible();
    await expect(descriptionInput).not.toBeDisabled();
  });

  test('persists description edits across panel close and reopen', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await openViewerInfo(page, `/photos/${primaryPhoto.id}`);

    const descriptionInput = page.getByRole('textbox', { name: 'Description', exact: true });
    await descriptionInput.fill('new description');
    await expect(descriptionInput).toHaveValue('new description');

    await infoButton(page).click();
    await expect(descriptionInput).not.toBeVisible();
    await infoButton(page).click();
    await expect(descriptionInput).toBeVisible();

    await utils.waitForWebsocketEvent({ event: 'assetUpdate', id: primaryPhoto.id });
    await expect(descriptionInput).toHaveValue('new description');
  });

  test.describe('File details disclosure', () => {
    test('exposes filename and collapsed path/checksum details to the owner', async ({ context, page }) => {
      await utils.setAuthCookies(context, owner.accessToken);
      await openViewerInfo(page, `/photos/${primaryPhoto.id}`);

      await page.locator('details[data-fold="details"] > summary').click();
      const detailsCard = page.getByTestId('frameleaf-info-details');
      const fileFold = page.getByTestId('frameleaf-info-file-details');

      await expect(detailsCard.getByText('Filename', { exact: true })).toBeVisible();
      await expect(fileFold.getByText('Filename', { exact: true })).toHaveCount(0);
      await expect(fileFold.getByText('Path', { exact: true })).toBeHidden();
      await expect(fileFold.getByText('Checksum', { exact: true })).toBeHidden();

      await fileFold.getByText('File details', { exact: true }).click();
      await expect(fileFold.getByText('Path', { exact: true })).toBeVisible();
      await expect(fileFold.getByText('Checksum', { exact: true })).toBeVisible();
    });

    test('hides storage path and checksum for shared-link visitors', async ({ page }) => {
      const share = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [primaryPhoto.id],
      });
      await openViewerInfo(page, `/share/${share.key}/photos/${primaryPhoto.id}`);

      await page.locator('details[data-fold="details"] > summary').click();
      const detailsCard = page.getByTestId('frameleaf-info-details');
      await expect(detailsCard.getByText('Filename', { exact: true })).toBeVisible();
      await expect(detailsCard.getByText('Path', { exact: true })).toHaveCount(0);
      await expect(detailsCard.getByText('Checksum', { exact: true })).toHaveCount(0);
    });
  });

  test.describe('Inline metadata editors', () => {
    test('updates city, country, and coordinates through the Edit location dialog', async ({ context, page }) => {
      const item = await utils.createAsset(owner.accessToken);
      await utils.setAuthCookies(context, owner.accessToken);
      await openViewerInfo(page, `/photos/${item.id}`);

      await page.getByTestId('frameleaf-info-location').getByRole('button').first().click();
      const locationModal = page.getByRole('dialog', { name: 'Edit location' });
      await locationModal.getByLabel('City', { exact: true }).fill('Banff');
      await locationModal.getByLabel('Country', { exact: true }).fill('Canada');
      await locationModal.getByLabel('Latitude', { exact: true }).fill('51.1784');
      await locationModal.getByLabel('Longitude', { exact: true }).fill('-115.5708');
      await locationModal.getByRole('button', { name: 'Save' }).click();
      await expect(locationModal).toHaveCount(0);

      await expect
        .poll(async () => {
          const info = await getAssetInfo({ id: item.id }, { headers: asBearerAuth(owner.accessToken) });
          return info.exifInfo;
        })
        .toMatchObject({ city: 'Banff', country: 'Canada', latitude: 51.1784, longitude: -115.5708 });
      await expect(page.getByTestId('frameleaf-info-location')).toContainText('Banff');
    });

    test('creates and removes tags inline after opening the tag input with T', async ({ context, page }) => {
      const item = await utils.createAsset(owner.accessToken);
      await updateMyPreferences(
        { userPreferencesUpdateDto: { tags: { enabled: true } } },
        { headers: asBearerAuth(owner.accessToken) },
      );
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto(`/photos/${item.id}`);
      await page.locator('#frameleaf-asset-viewer').waitFor();

      await page.keyboard.press('t');
      const tagBox = page.getByRole('combobox', { name: 'Add a tag' });
      await expect(tagBox).toBeFocused();

      const tagArea = page.getByTestId('detail-panel-tags');
      await expect(tagArea.getByText('No tags yet.')).toBeVisible();

      await tagBox.fill('Trips');
      await page.getByRole('option', { name: 'Create “Trips”' }).click();
      await expect(tagArea.getByRole('link', { name: 'Trips' })).toBeVisible();

      await tagArea.getByRole('button', { name: 'Remove tag Trips' }).click();
      await expect(tagArea.getByText('No tags yet.')).toBeVisible();
    });

    test('displays source library provenance on a partner copy', async ({ context, page }) => {
      test.setTimeout(90_000);
      const partner = await utils.userSetup(owner.accessToken, {
        email: 'owner-line@example.com',
        name: 'Avery Partner',
        password: 'password',
      });
      const partnerItem = await utils.createAsset(partner.accessToken);
      await utils.createPartner(partner.accessToken, owner.userId);
      const localCopyId = await utils.waitForPartnerCopy(owner.userId, partnerItem.id);

      await utils.setAuthCookies(context, owner.accessToken);
      await openViewerInfo(page, `/photos/${localCopyId}`);
      await expect(page.getByTestId('detail-panel-origin')).toHaveText("From Avery Partner's library");
      await expect(page.getByTestId('detail-panel-owner')).toHaveCount(0);
    });
  });

  test.describe('Capture date editor and session lock recovery', () => {
    test('populates GPS-inferred timezone and exact date fields', async ({ context, page }) => {
      const relativeFixture = 'metadata/dates/datetimeoriginal-gps.jpg';
      const gpsPhoto = await utils.createAsset(owner.accessToken, {
        assetData: {
          bytes: await readFile(join(testAssetDir, relativeFixture)),
          filename: basename(relativeFixture),
        },
      });
      await utils.waitForWebsocketEvent({ event: 'assetUpload', id: gpsPhoto.id });

      await utils.setAuthCookies(context, owner.accessToken);
      await openViewerInfo(page, `/photos/${gpsPhoto.id}`);
      await page.getByTestId('detail-panel-edit-date-button').click();

      const dateModal = page.getByRole('dialog', { name: 'Edit date and time' });
      await expect(dateModal).toBeVisible();
      await expect(dateModal.getByRole('combobox', { name: 'How sure are you?' })).toHaveValue('day');
      await expect(dateModal.getByRole('spinbutton', { name: 'Day' })).toHaveValue('1');
      await expect(dateModal.getByRole('combobox', { name: 'Month' })).toHaveValue('12');
      await expect(dateModal.getByRole('spinbutton', { name: 'Year' })).toHaveValue('2025');
      await expect(dateModal.getByLabel('Time', { exact: true })).toHaveValue('11:30');

      const tzSelect = dateModal.getByRole('combobox', { name: 'Time zone' });
      await expect(tzSelect).toHaveValue('');
      await expect(tzSelect.locator('option').first()).toHaveText('Keep the current time zone');
      await expect(tzSelect.locator('option[value="America/Denver"]')).toHaveCount(1);
      await expect(dateModal.getByText(/^Capture time becomes /)).toBeVisible();
    });

    test('persists edited date, time, and UTC zone', async ({ context, page }) => {
      const item = await utils.createAsset(owner.accessToken);
      await utils.setAuthCookies(context, owner.accessToken);
      await openViewerInfo(page, `/photos/${item.id}`);
      await page.getByTestId('detail-panel-edit-date-button').click();

      const dateModal = page.getByRole('dialog', { name: 'Edit date and time' });
      await dateModal.getByRole('spinbutton', { name: 'Day' }).fill('5');
      await dateModal.getByRole('combobox', { name: 'Month' }).selectOption('March');
      await dateModal.getByRole('spinbutton', { name: 'Year' }).fill('2024');
      await dateModal.getByLabel('Time', { exact: true }).fill('09:15');
      await dateModal.getByRole('combobox', { name: 'Time zone' }).selectOption('UTC');
      await dateModal.getByRole('button', { name: 'Save' }).click();
      await expect(dateModal).toHaveCount(0);

      await expect
        .poll(async () => {
          const info = await getAssetInfo({ id: item.id }, { headers: asBearerAuth(owner.accessToken) });
          return info.exifInfo?.dateTimeOriginal;
        })
        .toMatch(/^2024-03-05T09:15:00/);
    });

    test('keeps shield above native modals on lock failure and clears private editors on retry', async ({
      context,
      page,
    }) => {
      await utils.setAuthCookies(context, owner.accessToken);
      const pinBody = { pinCode: '123456' };
      const pinRes = await page.request.post('/api/auth/pin-code', { data: pinBody });
      if (!pinRes.ok()) {
        expect(pinRes.status()).toBe(400);
        expect(await pinRes.text()).toContain('User already has a PIN code');
      }
      const unlockRes = await page.request.post('/api/auth/session/unlock', { data: pinBody });
      expect(unlockRes.ok()).toBe(true);

      await openViewerInfo(page, `/photos/${primaryPhoto.id}`);
      await page.getByTestId('detail-panel-edit-date-button').click();

      const timeField = page.locator('#fl-viewer-date-form input[type="time"]');
      await expect(timeField).toBeVisible();

      const lockBtn = page.getByRole('button', { name: 'Hide Locked content', includeHidden: true }).first();
      await expect(lockBtn).toBeAttached();

      await page.evaluate(() => {
        const modal = document.createElement('dialog');
        modal.id = 'native-dialog-during-lock';
        modal.textContent = 'Private dialog draft';
        document.body.append(modal);
        modal.showModal();
      });
      const injectedDialog = page.locator('#native-dialog-during-lock');
      await expect(injectedDialog).toHaveJSProperty('open', true);

      const recordedStatuses: number[] = [];
      page.on('response', (res) => {
        if (res.url().endsWith('/api/auth/session/lock')) {
          recordedStatuses.push(res.status());
        }
      });
      const lockAttempts = await failFirstLockRequest(page);

      await lockBtn.evaluate((btn: HTMLButtonElement) => btn.click());
      const lockShield = page.locator('dialog.session-lock-shield[open]');
      await expect(lockShield).toHaveCount(1);
      await expect.poll(lockAttempts).toBe(1);
      await expect(timeField).toBeHidden();
      await expect
        .poll(() => page.evaluate(() => sessionStorage.getItem('frameleaf:session-lock-pending')))
        .toBe('true');

      await page.getByRole('button', { name: 'Retry', exact: true }).click({ timeout: 3000 });
      await expect.poll(lockAttempts).toBe(2);
      await expect.poll(() => recordedStatuses).toContain(204);
      await expect(page).toHaveURL(/\/photos(?:\?|$)/);
      await expect(lockShield).toHaveCount(0);
      await expect(timeField).toHaveCount(0);
      await expect(injectedDialog).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('frameleaf:session-lock-pending'))).toBeNull();
    });

    test('renders lock retry shield on the PIN prompt page without a top navbar', async ({ context, page }) => {
      await utils.setAuthCookies(context, owner.accessToken);
      await page.goto('/auth/pin-prompt');
      await page.evaluate(() => sessionStorage.setItem('frameleaf:session-lock-pending', 'true'));
      const lockAttempts = await failFirstLockRequest(page);

      await page.reload();
      await expect.poll(lockAttempts).toBe(1);
      await expect(page.locator('#dashboard-navbar')).toHaveCount(0);
      await expect(page.locator('dialog.session-lock-shield[open]')).toHaveCount(1);

      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect.poll(lockAttempts).toBe(2);
      await expect(page.locator('dialog.session-lock-shield[open]')).toHaveCount(0);
      await expect(page).toHaveURL(/\/auth\/pin-prompt/);
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('frameleaf:session-lock-pending'))).toBeNull();
    });
  });
});
