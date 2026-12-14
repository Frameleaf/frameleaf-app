import { LoginResponseDto, createUserAdmin, getMyUser, login, logout, setUserOnboarding } from '@frameleaf/sdk';
import { expect, test, type Page } from '@playwright/test';
import { createUserDto } from 'src/fixtures.js';
import { asBearerAuth, utils } from 'src/utils.js';

test.describe('Registration', () => {
  test.beforeAll(() => {
    utils.initSdk();
  });

  test.beforeEach(async () => {
    await utils.resetDatabase();
  });

  test('admin registration', async ({ page }) => {
    // FL-708: a server nobody has set up opens setup's one welcome straight away
    await page.goto('/');

    // FL-176: a new server's first-run setup on the always-dark stage
    await expect(page).toHaveURL('/auth/register');
    await expect(page).toHaveTitle(/Set up Frameleaf/);
    await expect(page.locator('section.frs-root')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: 'Restore from a backup' })).toBeVisible();
    await page.getByRole('button', { name: 'Continue setup' }).click();

    // FL-708: the administrator is always a local account, created first
    await expect(page.getByRole('heading', { name: 'Create your admin account' })).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill('Frameleaf Admin');
    await page.getByLabel('Email', { exact: true }).fill('admin@immich.app');
    await page.getByLabel('Password', { exact: true }).fill('Frameleaf-Admin-2026');
    await page.getByLabel('Confirm password', { exact: true }).fill('Frameleaf-Admin-2026');
    await page.getByRole('button', { name: 'Continue' }).click();

    // then an optional Frameleaf account, which can be skipped
    await expect(page.getByRole('heading', { name: 'Add a Frameleaf account' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip for now' }).click();

    // The admin now exists and is signed in; every later step has a recommended choice.
    await expect(page.getByRole('heading', { name: 'Where your library lives' })).toBeVisible();
    await expect(page.getByText(/^Writable, .* free$/)).toBeVisible();
    for (const title of ['Processing', 'Protection', 'Privacy', 'Bring everything together', "You're ready"]) {
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Open Frameleaf' }).click();

    // success
    await expect(page).toHaveURL(/\/photos(\?|$)/);
  });

  test('user registration', async ({ context, page }) => {
    const admin = await utils.adminSetup();
    await utils.setAuthCookies(context, admin.accessToken);

    // create user
    // FL-71: the old address opens the Command Center's Users manager.
    await page.goto('/admin/user-management');
    await page.waitForURL('**/user-settings?area=users&section=accounts');
    await expect(page.getByRole('heading', { name: 'Users', level: 1 })).toBeVisible();
    // FL-516: Add a person is a page; Frameleaf makes up a temporary password and shows it once.
    await page.getByRole('button', { name: 'Add a person', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('Immich User');
    await page.getByLabel('Email', { exact: true }).fill('user@example.com');
    await page.getByRole('button', { name: 'Add person', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Immich User is added' })).toBeVisible();
    const shown = await page.locator('p.password code').innerText();
    const password = shown.trim();
    expect(password.length).toBeGreaterThan(7);

    // logout
    await context.clearCookies();

    // login
    await page.goto('/auth/login?autoLaunch=0');
    await page.getByLabel('Email or username', { exact: true }).fill('user@example.com');
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    // change password (FL-80 prototype screen)
    await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    // FL-2100: no other page opens until the new password is chosen
    await page.goto('/photos');
    await expect(page).toHaveURL('/auth/change-password?continue=%2Fphotos');
    await expect(page).toHaveURL('/auth/change-password');
    await page.getByLabel('New password', { exact: true }).fill('new-password');
    await page.getByLabel('Confirm new password', { exact: true }).fill('new-password');
    await page.getByRole('button', { name: 'Save and sign in again' }).click();

    // login with new password
    await expect(page).toHaveURL('/auth/login?autoLaunch=0');
    await page.getByLabel('Email or username', { exact: true }).fill('user@example.com');
    await page.getByLabel('Password', { exact: true }).fill('new-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    // FL-176: other accounts get the one-time "Set up your account" page, never setup
    await expect(page).toHaveURL('/auth/onboarding');
    await expect(page.getByRole('heading', { name: 'Set up your account', level: 1 })).toBeVisible();
    // FL-1870: this server is not linked to Frameleaf Cloud, so the page says so instead of offering to link.
    await expect(
      page.getByText(
        'Your administrator has not linked this server to Frameleaf yet. You can keep signing in at home as usual.',
      ),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    // success
    await expect(page).toHaveURL(/\/photos/);
  });
});

const signIn = async (page: Page, email: string, password: string) => {
  await page.getByLabel('Email or username', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
};

// FL-80: the sign-in lifecycle around the Frameleaf auth screens (web/src/routes/auth/**).
test.describe('Sign-in lifecycle', () => {
  let admin: LoginResponseDto;

  const createUser = async (key: string, { shouldChangePassword = false, onboarded = true } = {}) => {
    const dto = createUserDto.create(key);
    await createUserAdmin(
      { userAdminCreateDto: { ...dto, shouldChangePassword } },
      { headers: asBearerAuth(admin.accessToken) },
    );
    if (onboarded) {
      const session = await login({ loginCredentialDto: { email: dto.email, password: dto.password } });
      await setUserOnboarding({ onboardingDto: { isOnboarded: true } }, { headers: asBearerAuth(session.accessToken) });
      await logout({ headers: asBearerAuth(session.accessToken) });
    }
    return dto;
  };

  test.beforeAll(() => {
    utils.initSdk();
  });

  test.beforeEach(async () => {
    await utils.resetDatabase();
    admin = await utils.adminSetup();
  });

  test('signs in with the keyboard only', async ({ page }) => {
    // FL-80: keyboard-only sign-in — Tab reaches Email, Tab moves to Password, Enter submits.
    const user = await createUser('keyboard');
    await page.goto('/auth/login?autoLaunch=0');
    const email = page.getByLabel('Email or username', { exact: true });
    const password = page.getByLabel('Password', { exact: true });
    await expect(email).toBeVisible();

    // Start from the top of the document so the test proves Tab order, not the autofocus.
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        active.blur();
      }
    });
    for (let presses = 0; presses < 20; presses++) {
      await page.keyboard.press('Tab');
      if (await email.evaluate((element) => element === document.activeElement)) {
        break;
      }
    }
    await expect(email).toBeFocused();
    await page.keyboard.type(user.email);
    await page.keyboard.press('Tab');
    await expect(password).toBeFocused();
    await page.keyboard.type(user.password);
    await page.keyboard.press('Enter');

    await expect(page).toHaveURL(/\/photos(\?|$)/);
  });

  test('shows the error for a wrong password and signs in on retry', async ({ page }) => {
    // FL-80: a failed sign-in announces the server's message, marks the fields invalid and clears the
    // password; retrying with the right password continues to the library.
    const user = await createUser('retry');
    await page.goto('/auth/login?autoLaunch=0');
    await signIn(page, user.email, 'not-the-password');

    await expect(page.getByRole('alert')).toHaveText('Incorrect email or password');
    await expect(page.getByLabel('Email or username', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
    await expect(page).toHaveURL(/\/auth\/login/);

    await page.getByLabel('Password', { exact: true }).fill(user.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(/\/photos(\?|$)/);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('ignores a continuation to another origin', async ({ page }) => {
    // FL-80: `continue` only ever returns to this server; a foreign address falls back to the library.
    const user = await createUser('continue');
    await page.goto('/auth/login?autoLaunch=0&continue=' + encodeURIComponent('https://evil.example/'));
    const origin = new URL(page.url()).origin;
    await signIn(page, user.email, user.password);

    await expect(page).toHaveURL(/\/photos(\?|$)/);
    expect(new URL(page.url()).origin).toBe(origin);
    expect(new URL(page.url()).hostname).not.toBe('evil.example');
  });

  test('returns to sign-in when the session has been revoked', async ({ context, page }) => {
    // FL-80: an expired or revoked session sends the next navigation back to sign-in.
    const user = await createUser('expired');
    const session = await login({ loginCredentialDto: { email: user.email, password: user.password } });
    await utils.setAuthCookies(context, session.accessToken);
    await page.goto('/photos');
    await expect(page).toHaveURL(/\/photos(\?|$)/);

    await logout({ headers: asBearerAuth(session.accessToken) });
    await expect(getMyUser({ headers: asBearerAuth(session.accessToken) })).rejects.toMatchObject({ status: 401 });

    // The open tab may already be leaving on its own (the server closes a revoked session's socket),
    // which would abort a navigation started in it; the next navigation is made in a new tab.
    const next = await context.newPage();
    await next.goto('/photos');
    await expect(next).toHaveURL(/\/auth\/login/);
    await expect(next.getByLabel('Email or username', { exact: true })).toBeVisible();
  });

  test('forces a password change before continuing', async ({ page }) => {
    // FL-80: an account created with "change password on next sign-in" lands on the change-password
    // screen; saving the new password signs out, and the new password then signs in.
    const user = await createUser('forced', { shouldChangePassword: true, onboarded: false });
    await page.goto('/auth/login?autoLaunch=0');
    await signIn(page, user.email, user.password);

    await expect(page).toHaveURL('/auth/change-password');
    await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    await expect(page.getByLabel('Account', { exact: true })).toHaveValue(user.email);
    await expect(page.getByRole('button', { name: 'Save and sign in again' })).toBeDisabled();
    await page.getByLabel('New password', { exact: true }).fill('a-new-password');
    await page.getByLabel('Confirm new password', { exact: true }).fill('a-new-password');
    await page.getByRole('button', { name: 'Save and sign in again' }).click();

    await expect(page).toHaveURL(/\/auth\/login/);
    await signIn(page, user.email, 'a-new-password');
    // Not onboarded yet, so the account continues into onboarding rather than the password screen.
    await expect(page).toHaveURL('/auth/onboarding');

    const session = await login({ loginCredentialDto: { email: user.email, password: 'a-new-password' } });
    expect(session.shouldChangePassword).toBe(false);
  });

  test('sends an existing library admin through setup once, moving focus to each step', async ({ context, page }) => {
    // FL-176: an administrator whose server hasn't finished Frameleaf setup is sent to it from any
    // page; each step's heading takes focus, and Alt+ArrowLeft goes back. A second account makes
    // this an existing library: one account with nothing uploaded reads as a new server.
    await utils.resetDatabase();
    admin = await utils.adminSetup({ onboarding: false });
    await createUser('existing-library');
    await utils.setAuthCookies(context, admin.accessToken);
    await page.goto('/photos');
    await expect(page).toHaveURL('/auth/onboarding');
    await expect(page.getByText('Welcome to Frameleaf. Your library is safe.')).toBeVisible();
    await page.getByRole('button', { name: 'Continue setup' }).click();

    const heading = (name: string) => page.getByRole('heading', { name, level: 1 });
    await expect(heading('Your account')).toBeFocused();
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(heading('Library check')).toBeFocused();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(heading('Your account')).toBeFocused();
  });

  test('clears private browser state on sign out', async ({ context, page }) => {
    // FL-80: signing out through the account menu removes the account's Frameleaf browser state.
    const user = await createUser('logout');
    const session = await login({ loginCredentialDto: { email: user.email, password: user.password } });
    await utils.setAuthCookies(context, session.accessToken);
    await page.goto('/photos');
    await expect(page).toHaveURL(/\/photos(\?|$)/);

    await page.evaluate(() => {
      localStorage.setItem('frameleaf:job-manager-history:v1', '[]');
      sessionStorage.setItem('frameleaf:test-private', '1');
    });

    await page.getByRole('button', { name: `Account menu for ${user.name}` }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/auth\/login/);

    const remaining = await page.evaluate(() => ({
      local: localStorage.getItem('frameleaf:job-manager-history:v1'),
      session: sessionStorage.getItem('frameleaf:test-private'),
    }));
    expect(remaining).toEqual({ local: null, session: null });
  });
});
