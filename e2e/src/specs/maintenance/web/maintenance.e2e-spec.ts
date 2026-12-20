import type { LoginResponseDto } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { utils } from 'src/utils.js';

const MAINTENANCE_HEADING = 'Frameleaf is being looked after';

const parseMaintenanceToken = (setCookies: string[] | undefined) =>
  setCookies
    ?.map((entry) => entry.split(';', 1)[0].split('='))
    ?.find(([name]) => name === 'frameleaf_maintenance_token')?.[1];

const pollUntilPageReady = (check: () => Promise<void>) => expect(check).toPass({ timeout: 10_000 });

const endMaintenanceAndOpen = async (page: Page, expectedDestination: string, destinationTimeoutMs?: number) => {
  await Promise.all([
    page.waitForResponse(
      async (response) => {
        if (!response.url().endsWith('/api/admin/maintenance/status') || response.status() !== 200) {
          return false;
        }
        const payload = await response.json();
        return payload.active === false && payload.action === 'end';
      },
      { timeout: 60_000 },
    ),
    page.getByRole('button', { name: 'End maintenance' }).click(),
  ]);

  await expect(page.getByRole('heading', { name: 'Maintenance is finished', exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await page.getByRole('button', { name: 'Open Frameleaf', exact: true }).click();
  await page.waitForURL(expectedDestination, destinationTimeoutMs ? { timeout: destinationTimeoutMs } : undefined);
};

test.describe.configure({ mode: 'serial' });

test.describe('Maintenance Mode UI', () => {
  let adminAccount: LoginResponseDto;
  let apiMaintenanceToken: string | undefined;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
  });

  test.afterEach(async ({ context }) => {
    await utils.endMaintenance(context, apiMaintenanceToken);
  });

  test('starts maintenance mode with a custom reason and exits back to settings', async ({ context, page }) => {
    test.setTimeout(180_000);
    await utils.setAuthCookies(context, adminAccount.accessToken);

    // FL-71 / FL-80 / FL-81: confirm maintenance mode with an optional public reason
    await page.goto('/user-settings?area=maintenance&section=mode');
    await page.getByRole('button', { name: 'Start maintenance' }).click();

    const confirmDialog = page.getByRole('dialog', { name: 'Start maintenance mode' });
    await confirmDialog
      .getByLabel('Reason shown on the maintenance page (optional)')
      .fill('Replacing the library disk');
    await confirmDialog.getByRole('button', { name: 'Start maintenance' }).click();

    // FL-1870: workers can take more than 10 s to restart on busy CI runners
    await expect(page.getByRole('heading', { name: MAINTENANCE_HEADING })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Replacing the library disk')).toBeVisible();

    await endMaintenanceAndOpen(page, '**/user-settings?area=maintenance*', 10_000);
  });

  test('hides maintenance controls until authenticated via sign-in token', async ({ page }) => {
    test.setTimeout(90_000);
    const token = parseMaintenanceToken(await utils.enterMaintenance(adminAccount.accessToken));
    expect(token).toBeTruthy();
    apiMaintenanceToken = token;

    await pollUntilPageReady(async () => {
      await page.goto('/');
      await page.waitForURL('**/maintenance?**', { timeout: 1_000 });
    });

    await expect(page.getByRole('heading', { name: MAINTENANCE_HEADING })).toBeVisible();
    await expect(page.getByText(/Checking again in \d+ s/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'End maintenance' })).toHaveCount(0);

    await page.goto(`/maintenance?${new URLSearchParams({ token: token! })}`);
    await expect(page.getByRole('heading', { name: MAINTENANCE_HEADING })).toBeVisible();
    await expect(page.getByRole('button', { name: 'End maintenance' })).toBeVisible();

    await endMaintenanceAndOpen(page, '**/auth/login');
  });

  // FL-81: rejected sign-in links show an alert and strip the token parameter from the URL
  test('reports an invalid sign-in link and removes the token from the URL', async ({ page }) => {
    apiMaintenanceToken = parseMaintenanceToken(await utils.enterMaintenance(adminAccount.accessToken));

    await pollUntilPageReady(async () => {
      await page.goto(`/maintenance?${new URLSearchParams({ token: 'expired.sign-in.link' })}`);
      await expect(page.getByRole('heading', { name: MAINTENANCE_HEADING })).toBeVisible({ timeout: 1_000 });
    });

    await expect(page.getByRole('alert')).toContainText('This maintenance sign-in link is no longer valid.');
    await expect(page.getByRole('button', { name: 'End maintenance' })).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has('token')).toBe(false);
  });
});
