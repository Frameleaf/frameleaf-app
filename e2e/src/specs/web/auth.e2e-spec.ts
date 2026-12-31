import { createUserAdmin, getMyUser, login, type LoginResponseDto, logout, setUserOnboarding } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { createUserDto } from 'src/fixtures.js';
import { asBearerAuth, utils } from 'src/utils.js';

const submitSignIn = async (page: Page, identifier: string, secret: string) => {
  await page.getByLabel('Email or username', { exact: true }).fill(identifier);
  await page.getByLabel('Password', { exact: true }).fill(secret);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
};

const fillPasswordChange = async (page: Page, nextPassword: string) => {
  await page.getByLabel('New password', { exact: true }).fill(nextPassword);
  await page.getByLabel('Confirm new password', { exact: true }).fill(nextPassword);
  await page.getByRole('button', { name: 'Save and sign in again' }).click();
};

test.describe('First-run setup and account registration', () => {
  test.beforeAll(() => {
    utils.initSdk();
  });

  test.beforeEach(async () => {
    await utils.resetDatabase();
  });

  test('completes first-run administrator setup end to end', async ({ page }) => {
    await page.goto('/');

    await expect(page).toHaveURL('/auth/register');
    await expect(page).toHaveTitle(/Set up Frameleaf/);
    await expect(page.locator('section.frs-root')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: 'Restore from a backup' })).toBeVisible();
    await page.getByRole('button', { name: 'Continue setup' }).click();

    await expect(page.getByRole('heading', { name: 'Create your admin account' })).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill('Frameleaf Admin');
    await page.getByLabel('Email', { exact: true }).fill('admin@frameleaf.app');
    await page.getByLabel('Password', { exact: true }).fill('Frameleaf-Admin-2026');
    await page.getByLabel('Confirm password', { exact: true }).fill('Frameleaf-Admin-2026');
    await page.getByRole('radio', { name: /Not now/ }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByRole('heading', { name: 'Add a Frameleaf account' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip for now' }).click();

    await expect(page.getByRole('heading', { name: 'Your household' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip for now' }).click();

    await expect(page.getByRole('heading', { name: 'Where your library lives' })).toBeVisible();
    await expect(page.getByText(/^Writable, .* free$/)).toBeVisible();

    // FL-2378: Frameleaf Desktop comes before Processing; going on without one is a second, explicit choice.
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Add your computer before the first scan' })).toBeVisible();
    await expect(page.getByText('Waiting for Frameleaf Desktop to sign in…')).toBeVisible();
    await page.getByRole('button', { name: 'Continue without Desktop' }).click();
    await expect(page.getByRole('radio', { name: /Hold the scan until Desktop signs in/ })).toBeChecked();

    const wizardSteps = ['Processing', 'Protection', 'Privacy', 'Bring everything together', "You're ready"];
    for (const heading of wizardSteps) {
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    }

    await page.getByRole('button', { name: 'Open Frameleaf' }).click();
    await expect(page).toHaveURL(/\/photos(\?|$)/);
  });

  test('provisions a member, enforces password rotation, and completes member onboarding', async ({
    context,
    page,
  }) => {
    const owner = await utils.adminSetup();
    await utils.setAuthCookies(context, owner.accessToken);

    await page.goto('/admin/user-management');
    await page.waitForURL('**/user-settings?area=users&section=accounts');
    await expect(page.getByRole('heading', { name: 'Users', level: 1 })).toBeVisible();

    await page.getByRole('button', { name: 'Add a person', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('Frameleaf Member');
    await page.getByLabel('Email', { exact: true }).fill('user@example.com');
    await page.getByRole('button', { name: 'Add person', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Frameleaf Member is added' })).toBeVisible();

    const rawPassword = await page.locator('p.password code').innerText();
    const tempPassword = rawPassword.trim();
    expect(tempPassword.length).toBeGreaterThan(7);

    await context.clearCookies();

    await page.goto('/auth/login?autoLaunch=0');
    await submitSignIn(page, 'user@example.com', tempPassword);

    await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    await page.goto('/photos');
    await expect(page).toHaveURL('/auth/change-password?continue=%2Fphotos');
    await fillPasswordChange(page, 'new-password');

    await expect(page).toHaveURL('/auth/login?autoLaunch=0');
    await submitSignIn(page, 'user@example.com', 'new-password');

    await expect(page).toHaveURL('/auth/onboarding');
    await expect(page.getByRole('heading', { name: 'Set up your account', level: 1 })).toBeVisible();
    await expect(
      page.getByText(
        'Your administrator has not linked this server to Frameleaf yet. You can keep signing in at home as usual.',
      ),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page).toHaveURL(/\/photos/);
  });
});

test.describe('Authentication session lifecycle', () => {
  let owner: LoginResponseDto;

  const provisionAccount = async (tag: string, opts: { shouldChangePassword?: boolean; onboarded?: boolean } = {}) => {
    const { shouldChangePassword = false, onboarded = true } = opts;
    const creds = createUserDto.create(tag);
    const { id } = await createUserAdmin(
      { userAdminCreateDto: { ...creds, shouldChangePassword } },
      { headers: asBearerAuth(owner.accessToken) },
    );
    await utils.useClassicLook(owner.accessToken, id);
    if (onboarded) {
      const auth = await login({ loginCredentialDto: { email: creds.email, password: creds.password } });
      await setUserOnboarding({ onboardingDto: { isOnboarded: true } }, { headers: asBearerAuth(auth.accessToken) });
      await logout({ headers: asBearerAuth(auth.accessToken) });
    }
    return creds;
  };

  test.beforeAll(() => {
    utils.initSdk();
  });

  test.beforeEach(async () => {
    await utils.resetDatabase();
    owner = await utils.adminSetup();
  });

  test('supports full keyboard-only sign-in via Tab order and Enter', async ({ page }) => {
    const account = await provisionAccount('keyboard');
    await page.goto('/auth/login?autoLaunch=0');

    const emailField = page.getByLabel('Email or username', { exact: true });
    const passwordField = page.getByLabel('Password', { exact: true });
    await expect(emailField).toBeVisible();

    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });

    for (let step = 0; step < 20; step++) {
      await page.keyboard.press('Tab');
      if (await emailField.evaluate((el) => el === document.activeElement)) {
        break;
      }
    }

    await expect(emailField).toBeFocused();
    await page.keyboard.type(account.email);
    await page.keyboard.press('Tab');
    await expect(passwordField).toBeFocused();
    await page.keyboard.type(account.password);
    await page.keyboard.press('Enter');

    await expect(page).toHaveURL(/\/photos(\?|$)/);
  });

  test('reports invalid credentials inline and succeeds on subsequent retry', async ({ page }) => {
    const account = await provisionAccount('retry');
    await page.goto('/auth/login?autoLaunch=0');
    await submitSignIn(page, account.email, 'not-the-password');

    const emailField = page.getByLabel('Email or username', { exact: true });
    const passwordField = page.getByLabel('Password', { exact: true });
    await expect(page.getByRole('alert')).toHaveText('Incorrect email or password');
    await expect(emailField).toHaveAttribute('aria-invalid', 'true');
    await expect(passwordField).toHaveAttribute('aria-invalid', 'true');
    await expect(passwordField).toHaveValue('');
    await expect(page).toHaveURL(/\/auth\/login/);

    await passwordField.fill(account.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(/\/photos(\?|$)/);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('rejects cross-origin continue targets and lands on the local library', async ({ page }) => {
    const account = await provisionAccount('continue');
    await page.goto(`/auth/login?autoLaunch=0&continue=${encodeURIComponent('https://evil.example/')}`);
    const localOrigin = new URL(page.url()).origin;
    await submitSignIn(page, account.email, account.password);

    await expect(page).toHaveURL(/\/photos(\?|$)/);
    const landed = new URL(page.url());
    expect(landed.origin).toBe(localOrigin);
    expect(landed.hostname).not.toBe('evil.example');
  });

  test('redirects to sign-in after the active session is revoked server-side', async ({ context, page }) => {
    const account = await provisionAccount('expired');
    const auth = await login({ loginCredentialDto: { email: account.email, password: account.password } });
    await utils.setAuthCookies(context, auth.accessToken);
    await page.goto('/photos');
    await expect(page).toHaveURL(/\/photos(\?|$)/);

    await logout({ headers: asBearerAuth(auth.accessToken) });
    await expect(getMyUser({ headers: asBearerAuth(auth.accessToken) })).rejects.toMatchObject({ status: 401 });

    const secondTab = await context.newPage();
    await secondTab.goto('/photos');
    await expect(secondTab).toHaveURL(/\/auth\/login/);
    await expect(secondTab.getByLabel('Email or username', { exact: true })).toBeVisible();
  });

  test('gates access behind mandatory password change before onboarding', async ({ page }) => {
    const account = await provisionAccount('forced', { shouldChangePassword: true, onboarded: false });
    await page.goto('/auth/login?autoLaunch=0');
    await submitSignIn(page, account.email, account.password);

    await expect(page).toHaveURL('/auth/change-password');
    await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    await expect(page.getByLabel('Account', { exact: true })).toHaveValue(account.email);
    await expect(page.getByRole('button', { name: 'Save and sign in again' })).toBeDisabled();

    await fillPasswordChange(page, 'a-new-password');
    await expect(page).toHaveURL(/\/auth\/login/);

    await submitSignIn(page, account.email, 'a-new-password');
    await expect(page).toHaveURL('/auth/onboarding');

    const rotated = await login({ loginCredentialDto: { email: account.email, password: 'a-new-password' } });
    expect(rotated.shouldChangePassword).toBe(false);
  });

  test('guides an existing-library admin through setup with heading focus and Alt+ArrowLeft backstep', async ({
    context,
    page,
  }) => {
    await utils.resetDatabase();
    owner = await utils.adminSetup({ onboarding: false });
    await provisionAccount('existing-library');
    await utils.setAuthCookies(context, owner.accessToken);

    await page.goto('/photos');
    await expect(page).toHaveURL('/auth/onboarding');
    await expect(page.getByText('Welcome to Frameleaf. Your library is safe.')).toBeVisible();
    await page.getByRole('button', { name: 'Continue setup' }).click();

    const stepTitle = (text: string) => page.getByRole('heading', { name: text, level: 1 });
    await expect(stepTitle('Your account')).toBeFocused();
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(stepTitle('Library check')).toBeFocused();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(stepTitle('Your account')).toBeFocused();
  });

  test('wipes Frameleaf browser storage entries on sign out', async ({ context, page }) => {
    const account = await provisionAccount('logout');
    const auth = await login({ loginCredentialDto: { email: account.email, password: account.password } });
    await utils.setAuthCookies(context, auth.accessToken);

    await page.goto('/photos');
    await expect(page).toHaveURL(/\/photos(\?|$)/);

    await page.evaluate(() => {
      localStorage.setItem('frameleaf:job-manager-history:v1', '[]');
      sessionStorage.setItem('frameleaf:test-private', '1');
    });

    await page.getByRole('button', { name: `Account menu for ${account.name}` }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/auth\/login/);

    const storageAfter = await page.evaluate(() => ({
      local: localStorage.getItem('frameleaf:job-manager-history:v1'),
      session: sessionStorage.getItem('frameleaf:test-private'),
    }));
    expect(storageAfter).toEqual({ local: null, session: null });
  });
});
