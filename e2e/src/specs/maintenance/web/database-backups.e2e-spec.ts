import type { LoginResponseDto } from '@frameleaf/sdk';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { utils } from 'src/utils.js';

const BACKUPS_SETTINGS_PATH = '/user-settings?area=maintenance&section=backups';
const MAINTENANCE_RETURN_GLOB = '/user-settings?area=maintenance**';
const MAINTENANCE_QUERY_GLOB = '/maintenance?**';

const clickRestoreAndConfirm = async (page: Page, expectedFilename?: string) => {
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Restore this backup?' });
  if (expectedFilename) {
    await expect(dialog).toContainText(expectedFilename);
  }
  const confirmBtn = dialog.getByRole('button', { name: 'Restore backup', exact: true });
  await expect(confirmBtn).toBeDisabled();
  await dialog.getByLabel('Type RESTORE to confirm').fill('RESTORE');
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();
};

const awaitFinishedAndReturn = async (
  page: Page,
  targetUrl: string,
  headingTimeoutMs: number,
  navTimeoutMs?: number,
) => {
  await expect(page.getByRole('heading', { name: 'Maintenance is finished', exact: true })).toBeVisible({
    timeout: headingTimeoutMs,
  });
  await page.getByRole('button', { name: 'Open Frameleaf', exact: true }).click();
  await page.waitForURL(targetUrl, navTimeoutMs ? { timeout: navTimeoutMs } : undefined);
};

const openBackupsSettings = async (context: BrowserContext, page: Page, token: string) => {
  await utils.setAuthCookies(context, token);
  await page.goto(BACKUPS_SETTINGS_PATH);
};

test.describe.configure({ mode: 'serial' });

test.describe('Database Backups UI', () => {
  let adminAccount: LoginResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
  });

  test.afterEach(async ({ context }) => {
    await utils.endMaintenance(context);
  });

  test('restores a backup from settings and returns to maintenance', async ({ context, page }) => {
    test.setTimeout(180_000);

    await utils.resetBackups(adminAccount.accessToken);
    const filename = await utils.createBackup(adminAccount.accessToken);
    await openBackupsSettings(context, page, adminAccount.accessToken);

    await clickRestoreAndConfirm(page, filename);
    await page.waitForURL(MAINTENANCE_QUERY_GLOB);
    await awaitFinishedAndReturn(page, MAINTENANCE_RETURN_GLOB, 120_000, 60_000);
  });

  // FL-81: maintenance cookie sustains progress tracking across disconnects and reloads
  test('recovers restore progress across an offline blip and reload', async ({ context, page }) => {
    test.setTimeout(150_000);

    await utils.resetBackups(adminAccount.accessToken);
    await utils.createBackup(adminAccount.accessToken);
    await openBackupsSettings(context, page, adminAccount.accessToken);

    await clickRestoreAndConfirm(page);
    await page.waitForURL(MAINTENANCE_QUERY_GLOB);
    expect(new URL(page.url()).searchParams.has('token')).toBe(false);

    await context.setOffline(true);
    await page.waitForTimeout(1_000);
    await context.setOffline(false);
    await page.reload();

    await awaitFinishedAndReturn(page, MAINTENANCE_RETURN_GLOB, 120_000, 60_000);
  });

  // FL-81: backups created by a newer server release keep Restore backup disabled
  test('blocks restoring a backup produced by a newer server release', async ({ context, page }) => {
    await utils.resetBackups(adminAccount.accessToken);
    const original = await utils.createBackup(adminAccount.accessToken);
    const futureName = original.replace(/-v.+-pg/, '-v999.0.0-pg');
    expect(futureName).not.toBe(original);
    await utils.move(`/data/backups/${original}`, `/data/backups/${futureName}`);

    await openBackupsSettings(context, page, adminAccount.accessToken);
    await page.getByRole('button', { name: 'Restore', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Restore this backup?' });
    await expect(dialog.getByRole('alert')).toContainText('This backup was made by a newer server (v999.0.0)');
    await dialog.getByLabel('Type RESTORE to confirm').fill('RESTORE');
    await expect(dialog.getByRole('button', { name: 'Restore backup', exact: true })).toBeDisabled();
  });

  test('displays error details on corrupted backup restore failure and exits cleanly', async ({ context, page }) => {
    test.setTimeout(180_000);

    await utils.resetBackups(adminAccount.accessToken);
    await utils.prepareTestBackup('corrupted', adminAccount.accessToken);
    await openBackupsSettings(context, page, adminAccount.accessToken);

    await clickRestoreAndConfirm(page);
    await page.waitForURL(MAINTENANCE_QUERY_GLOB);
    await expect(page.getByText('IM CORRUPTED')).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'End maintenance' }).click();
    await awaitFinishedAndReturn(page, MAINTENANCE_RETURN_GLOB, 90_000);
  });

  test('rolls back when restoring a backup that lacks an admin account', async ({ context, page }) => {
    test.setTimeout(210_000);

    await utils.resetBackups(adminAccount.accessToken);
    await utils.prepareTestBackup('empty', adminAccount.accessToken);
    await openBackupsSettings(context, page, adminAccount.accessToken);

    await clickRestoreAndConfirm(page);
    await page.waitForURL(MAINTENANCE_QUERY_GLOB);
    await expect(page.getByText('Server health check failed, no admin exists.')).toBeVisible({ timeout: 150_000 });
    await page.getByRole('button', { name: 'End maintenance' }).click();
    await awaitFinishedAndReturn(page, MAINTENANCE_RETURN_GLOB, 90_000);
  });

  test('restores a backup during fresh server onboarding', async ({ context, page }) => {
    test.setTimeout(180_000);

    await utils.resetBackups(adminAccount.accessToken);
    await utils.createBackup(adminAccount.accessToken);
    await utils.setAuthCookies(context, adminAccount.accessToken);
    await utils.resetDatabase();

    await page.goto('/');
    await page.getByRole('button', { name: 'Restore from a backup' }).click();

    try {
      await page.waitForURL('/maintenance**');
    } catch {
      await page.goto('/maintenance');
      await page.waitForURL('/maintenance**');
    }

    await page.getByRole('button', { name: 'Next' }).click();
    await clickRestoreAndConfirm(page);
    await page.waitForURL(MAINTENANCE_QUERY_GLOB);
    await awaitFinishedAndReturn(page, '/photos', 120_000, 60_000);
  });
});
