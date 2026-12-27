import { getIntegrityReportSummary, type LoginResponseDto, ManualJobName, QueueName } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { asBearerAuth, dockerExec, utils } from 'src/utils.js';

test.describe.configure({ mode: 'serial' });

const ROUTES = {
  checks: '/user-settings?area=care&section=integrity-checks',
  foundFiles: '/user-settings?area=care&section=found-files',
  untrackedReport: '/user-settings?area=maintenance&section=integrity&report=untracked_file',
} as const;

const findingRow = (page: Page, filePath: string) => page.getByRole('row').filter({ hasText: filePath });

const fileExistsInContainer = async (targetPath: string) => {
  const { exitCode } = await dockerExec([`test -e ${targetPath}`]).promise;
  return exitCode === 0;
};

test.describe('File integrity checks and reports', () => {
  let owner: LoginResponseDto;
  let uploadDir: string;

  const fetchUntrackedTotal = async () => {
    const counts = await getIntegrityReportSummary({ headers: asBearerAuth(owner.accessToken) });
    return counts.untracked_file;
  };

  const scanUntrackedFiles = async () => {
    await utils.createJob(owner.accessToken, { name: ManualJobName.IntegrityUntrackedFiles });
    await utils.waitForQueueFinish(owner.accessToken, QueueName.IntegrityCheck);
  };

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
    uploadDir = `/data/upload/${owner.userId}`;
    await utils.mkFolder(uploadDir);
  });

  test('counts a newly placed untracked file when Check now runs', async ({ context, page }) => {
    await scanUntrackedFiles();
    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(ROUTES.checks);

    const triggerBtn = page.getByRole('button', { name: 'Check for Files not in a library now' });
    const rowItem = page.getByRole('listitem').filter({ has: triggerBtn });
    const pill = rowItem.locator('.kit-pill');

    const readCount = async () => {
      const label = (await pill.textContent()) ?? '';
      return /\d/.test(label) ? Number(label.replaceAll(/\D/g, '')) : 0;
    };
    const countBefore = await readCount();

    await utils.putTextFile('untracked', `${uploadDir}/untracked1.png`);
    await triggerBtn.click();

    await expect.poll(readCount, { timeout: 20_000 }).toBe(countBefore + 1);
    await expect(triggerBtn).toBeEnabled();
  });

  test('renders Photos found on the drive with its four queues and automatic settings', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(ROUTES.foundFiles);

    await expect(page.getByRole('region', { name: 'Photos found on the drive' })).toBeVisible();
    const queueSwitcher = page.getByRole('group', { name: 'Show' });
    for (const pattern of [/^Needs you · /, /^Put back · /, /^Added · /, /^Spare copies · /]) {
      await expect(queueSwitcher.getByRole('button', { name: pattern })).toBeVisible();
    }
    await expect(page.getByRole('switch', { name: 'Put found photos back by themselves' })).toBeChecked();
    await expect(page.getByRole('switch', { name: 'Clear previews for photos that are gone' })).toBeChecked();
  });

  test('removes a single finding from both report and disk without touching siblings', async ({ context, page }) => {
    const keptPath = `${uploadDir}/untracked1.png`;
    const targetPath = `${uploadDir}/untracked2.png`;
    await utils.putTextFile('untracked', targetPath);
    await scanUntrackedFiles();
    const totalBefore = await fetchUntrackedTotal();

    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(ROUTES.untrackedReport);
    await expect(page.getByRole('heading', { level: 1, name: 'Files not in a library report' })).toBeVisible();
    await page.getByLabel('Filter findings by path').fill(`${uploadDir}/untracked`);
    await expect(findingRow(page, keptPath)).toBeVisible();

    await findingRow(page, targetPath).getByRole('button', { name: 'Delete file' }).click();
    const confirmModal = page.getByRole('dialog', { name: 'Delete this file from disk?' });
    await expect(confirmModal).toContainText('The file is deleted from disk.');
    await confirmModal.getByRole('button', { name: 'Delete file', exact: true }).click();

    await expect(findingRow(page, targetPath)).toHaveCount(0);
    await expect(findingRow(page, keptPath)).toBeVisible();
    await expect.poll(fetchUntrackedTotal).toBe(totalBefore - 1);
    expect(await fileExistsInContainer(targetPath)).toBe(false);
  });

  test('clears a stale finding when Recheck findings runs after manual disk deletion', async ({ context, page }) => {
    const gonePath = `${uploadDir}/untracked3.png`;
    const keptPath = `${uploadDir}/untracked1.png`;
    await utils.putTextFile('untracked', gonePath);
    await scanUntrackedFiles();

    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(ROUTES.untrackedReport);
    const filterInput = page.getByLabel('Filter findings by path');
    await filterInput.fill(gonePath);
    await expect(findingRow(page, gonePath)).toBeVisible();

    await utils.deleteFile(gonePath);
    await page.getByRole('button', { name: 'Recheck findings' }).click();

    await expect(page.getByText('No findings match this filter.')).toBeVisible({ timeout: 20_000 });
    await filterInput.fill(keptPath);
    await expect(findingRow(page, keptPath)).toBeVisible();
  });

  test('paginates reports exceeding 500 findings via Load More', async ({ context, page }) => {
    await dockerExec([`for i in $(seq 1 501); do echo untracked > ${uploadDir}/page$i.png; done`]).promise;
    await scanUntrackedFiles();
    expect(await fetchUntrackedTotal()).toBeGreaterThan(500);

    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(ROUTES.untrackedReport);

    const tableRows = page.locator('tbody tr');
    await expect(tableRows).toHaveCount(500);
    await expect(page.getByText('500 findings loaded · more available')).toBeVisible();

    await page.getByRole('button', { name: 'Load More' }).click();
    await expect.poll(() => tableRows.count()).toBeGreaterThan(500);
  });

  test('deletes only files Frameleaf made in one action, and keeps photos', async ({ context, page }) => {
    const previewPath = '/data/thumbs/11111111-2222-4333-8444-555555555555_preview.jpeg';
    await utils.putTextFile('untracked', previewPath);
    await scanUntrackedFiles();
    const totalBefore = await fetchUntrackedTotal();

    await utils.setAuthCookies(context, owner.accessToken);
    await page.goto(ROUTES.untrackedReport);
    await expect(page.locator('tbody tr').first()).toContainText('/data/');

    await page.getByRole('button', { name: 'Delete files from disk' }).click();
    const confirmModal = page.getByRole('dialog', {
      name: /Delete (every file in this list|\d+ files?) from disk\?/,
    });
    await expect(confirmModal).toContainText('Every file in this list is deleted from disk');
    await confirmModal.getByRole('button', { name: 'Delete files from disk' }).click();

    await expect.poll(fetchUntrackedTotal).toBe(totalBefore - 1);
    await utils.waitForQueueFinish(owner.accessToken, QueueName.IntegrityCheck);
    expect(await fileExistsInContainer(previewPath)).toBe(false);
    expect(await fileExistsInContainer(`${uploadDir}/page1.png`)).toBe(true);
  });
});
