import {
  createUserAdmin,
  getMyPreferences,
  login,
  type LoginResponseDto,
  LookDesign,
  setUserOnboarding,
} from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { createUserDto } from 'src/fixtures.js';
import { asBearerAuth, utils } from 'src/utils.js';

/** FL-2499: what everybody gets since Frameleaf 2.0 is the default. The other browser tests ask for the classic look. */
test.use({ storageState: { cookies: [], origins: [] } });

const signIn = async (page: Page, { email, password }: { email: string; password: string }) => {
  await page.goto('/auth/login?autoLaunch=0');
  await page.getByLabel('Email or username', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
};

const note = (page: Page) => page.getByRole('dialog', { name: 'Frameleaf has a new look' });
const expectEveryday = async (page: Page) => {
  await expect(page.locator('html')).toHaveAttribute('data-look', '2');
  await expect(page.locator('html')).toHaveAttribute('data-view', 'everyday');
};
const expectClassic = (page: Page) => expect(page.locator('html')).not.toHaveAttribute('data-look');
const accountMenu = (page: Page) => page.getByRole('button', { name: /^Account menu for/ });
const storedPreferences = (accessToken: string) => getMyPreferences({ headers: asBearerAuth(accessToken) });
const storedDesign = async (accessToken: string) => {
  const { look } = await storedPreferences(accessToken);
  return look?.design;
};

test.describe('Frameleaf 2.0 for everyone', () => {
  let admin: LoginResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    admin = await utils.adminSetup();
  });

  const createAccount = async (tag: string) => {
    const creds = createUserDto.create(tag);
    const { id } = await createUserAdmin(
      { userAdminCreateDto: { ...creds, shouldChangePassword: false } },
      { headers: asBearerAuth(admin.accessToken) },
    );
    return { ...creds, id };
  };

  /** An account as it was before the update: set up long ago, with no preference stored. */
  const createOldAccount = async (tag: string) => {
    const account = await createAccount(tag);
    const { accessToken } = await login({ loginCredentialDto: account });
    await setUserOnboarding({ onboardingDto: { isOnboarded: true } }, { headers: asBearerAuth(accessToken) });
    const db = await utils.connectDatabase();
    await db.query(`DELETE FROM user_metadata WHERE "userId" = $1 AND key = 'preferences'`, [account.id]);
    return { ...account, accessToken };
  };

  test('an account from before the update is told once, and its choice stays', async ({ page }) => {
    const account = await createOldAccount('before-update');
    await signIn(page, account);
    await expect(page).toHaveURL(/\/photos/);
    await expectEveryday(page);
    await expect(note(page)).toBeVisible();

    await note(page).getByRole('button', { name: 'Use the Classic Look' }).click();
    await expect(note(page)).toBeHidden();
    await expectClassic(page);
    await expect.poll(() => storedDesign(account.accessToken)).toBe(LookDesign.Classic);

    await utils.updateMyPreferences(account.accessToken, { memories: { enabled: false } });
    await page.reload();
    await expect(accountMenu(page)).toBeVisible();
    await expectClassic(page);
    await expect(note(page)).toBeHidden();

    await accountMenu(page).click();
    await page.getByText('Try Frameleaf 2.0', { exact: true }).click();
    await expectEveryday(page);
    await expect.poll(() => storedDesign(account.accessToken)).toBe(LookDesign.V2);
    const { memories } = await storedPreferences(account.accessToken);
    expect(memories.enabled).toBe(false);
    await page.reload();
    await expect(accountMenu(page)).toBeVisible();
    await expectEveryday(page);
    await expect(note(page)).toBeHidden();
  });

  test('closing the note in a second tab does not undo the classic look chosen in the first', async ({
    context,
    page,
  }) => {
    const account = await createOldAccount('two-tabs');
    await signIn(page, account);
    await expect(note(page)).toBeVisible();
    const other = await context.newPage();
    await other.goto('/photos');
    await expect(note(other)).toBeVisible();

    await note(page).getByRole('button', { name: 'Use the Classic Look' }).click();
    await expect.poll(() => storedDesign(account.accessToken)).toBe(LookDesign.Classic);

    await other.keyboard.press('Escape');
    await expect(note(other)).toBeHidden();
    await expectClassic(other);
    expect(await storedDesign(account.accessToken)).toBe(LookDesign.Classic);
  });

  test('a new account sets itself up first and never sees the note', async ({ page }) => {
    await signIn(page, await createAccount('brand-new'));
    await expect(page).toHaveURL('/auth/onboarding');
    await expect(page.getByRole('heading', { name: 'Set up your account', level: 1 })).toBeVisible();
    await expectEveryday(page);
    await expect(note(page)).toBeHidden();

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page).toHaveURL(/\/photos/);
    await expect(accountMenu(page)).toBeVisible();
    await expectEveryday(page);
    // the note comes with its own download, so its absence only counts once the page has settled
    await page.waitForLoadState('networkidle');
    await expect(note(page)).toBeHidden();
  });

  test('a client’s invoice page never shows the note, also to someone it is still due for', async ({ page }) => {
    await signIn(page, await createOldAccount('invoice'));
    await expect(note(page)).toBeVisible();

    const token = 'b'.repeat(64);
    await page.route(`**/api/photography/invoices/view/${token}`, (route) =>
      route.fulfill({
        json: {
          studio: { name: 'Cedar & Light', email: 'studio@example.test', color: '#577059' },
          label: 'CL-0042',
          clientName: 'Morgan Ellis',
          lines: [{ description: 'Portrait session', quantity: 1, unitPrice: 27_500 }],
          taxBasisPoints: 0,
          currency: 'CAD',
          subtotal: 27_500,
          tax: 0,
          total: 27_500,
          schedule: [{ dueOn: '2027-05-22', amount: 27_500 }],
          paid: 0,
          status: 'sent',
          next: { amount: 27_500, dueOn: '2027-05-22' },
          payOnline: true,
        },
      }),
    );
    await page.goto(`/photography/invoice/${token}`);
    await expect(page.getByRole('heading', { name: 'Invoice CL-0042' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expect(note(page)).toBeHidden();

    // still due: the invoice page only left it out
    await page.goto('/photos');
    await expect(note(page)).toBeVisible();
  });
});
