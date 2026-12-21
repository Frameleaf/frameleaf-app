import {
  createUserAdmin,
  getMyUser,
  getUserAdmin,
  getUserPinCodeStateAdmin,
  login,
  unlockAuthSession,
  updateMyUser,
  updateUserAdmin,
} from '@frameleaf/sdk';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { asBearerAuth, utils } from 'src/utils.js';

const USERS_ROUTE = '/user-settings?area=users&section=accounts';
const userDetailRoute = (userId: string) => `${USERS_ROUTE}&user=${userId}`;
const roleButtons = (page: Page) => page.getByRole('group', { name: 'Role' });
const expandSecurityAdvanced = (page: Page) =>
  page.locator('.account-security').locator('summary', { hasText: 'Advanced' }).click();

const initAdminSession = async (context: BrowserContext) => {
  const owner = await utils.adminSetup();
  await utils.setAuthCookies(context, owner.accessToken);
  return owner;
};

const createPersonFromUi = async (page: Page, displayName: string, email: string) => {
  await page.getByRole('button', { name: 'Add a person', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill(displayName);
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByRole('button', { name: 'Add person', exact: true }).click();
  await expect(page.getByRole('heading', { name: `${displayName} is added` })).toBeVisible();
  const rawPassword = await page.locator('p.password code').innerText();
  return rawPassword.trim();
};

const setPinInDialog = async (page: Page, code: string) => {
  await page.getByRole('button', { name: 'Set PIN', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Set PIN' });
  await modal.getByLabel('New six-digit PIN', { exact: true }).fill(code);
  await modal.getByLabel('Confirm six-digit PIN', { exact: true }).fill(code);
  await modal.getByRole('button', { name: 'Set PIN', exact: true }).click();
  await expect(modal).toHaveCount(0);
};

const clearPinInDialog = async (page: Page) => {
  await page.getByRole('button', { name: 'Clear their PIN…', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Clear their PIN' });
  await modal.getByRole('button', { name: 'Clear their PIN', exact: true }).click();
  await expect(modal).toHaveCount(0);
};

const hasPinCode = async (adminToken: string, userId: string) => {
  const state = await getUserPinCodeStateAdmin({ id: userId }, { headers: asBearerAuth(adminToken) });
  return state.pinCode;
};

test.describe('User administration', () => {
  test.beforeAll(() => {
    utils.initSdk();
  });

  test.beforeEach(async () => {
    await utils.resetDatabase();
  });

  test('redirects /admin/users into Command Center Users accounts view', async ({ context, page }) => {
    await initAdminSession(context);
    await page.goto('/admin/users');
    await page.waitForURL('**/user-settings?area=users&section=accounts');

    await expect(page).toHaveTitle(/Settings/);
    await expect(page.locator('.kit-page-heading').getByText('Server', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Users', level: 1 })).toBeVisible();
    await expect(page.getByText('Everyone with an account, and how much space each has.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add a person', exact: true })).toBeVisible();
  });

  test('creates a member with a temporary password and lists them in Users', async ({ context, page }) => {
    await initAdminSession(context);
    await page.goto(USERS_ROUTE);

    const tempPassword = await createPersonFromUi(page, 'Frameleaf Member', 'user@example.com');
    expect(tempPassword.length).toBeGreaterThan(7);

    const auth = await login({
      loginCredentialDto: { email: 'user@example.com', password: tempPassword, capabilities: ['password_change'] },
    });
    expect(auth.shouldChangePassword).toBe(true);

    await page.getByRole('button', { name: 'Back to Users' }).click();
    await expect(page.getByText('user@example.com · Member', { exact: true })).toBeVisible();
  });

  test('promotes a member account to Administrator', async ({ context, page }) => {
    const owner = await initAdminSession(context);
    const member = await utils.userSetup(owner.accessToken, {
      name: 'Admin 2',
      email: 'admin2@example.com',
      password: 'password',
    });
    expect(member.isAdmin).toBe(false);

    await page.goto(userDetailRoute(member.userId));
    await expect(roleButtons(page).getByRole('button', { name: 'Member' })).toHaveAttribute('aria-pressed', 'true');
    await roleButtons(page).getByRole('button', { name: 'Administrator' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect
      .poll(async () => {
        const user = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
        return user.isAdmin;
      })
      .toBe(true);
  });

  test('demotes an administrator account back to Member', async ({ context, page }) => {
    const owner = await initAdminSession(context);
    const coAdmin = await utils.userSetup(owner.accessToken, {
      name: 'Admin 2',
      email: 'admin2@example.com',
      password: 'password',
      isAdmin: true,
    });
    expect(coAdmin.isAdmin).toBe(true);

    await page.goto(userDetailRoute(coAdmin.userId));
    await expect(roleButtons(page).getByRole('button', { name: 'Administrator' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await roleButtons(page).getByRole('button', { name: 'Member' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect
      .poll(async () => {
        const user = await getUserAdmin({ id: coAdmin.userId }, { headers: asBearerAuth(owner.accessToken) });
        return user.isAdmin;
      })
      .toBe(false);
  });

  test('pauses and resumes uploads for a single member', async ({ context, page }) => {
    const owner = await initAdminSession(context);
    const member = await utils.userSetup(owner.accessToken, {
      name: 'Paused Person',
      email: 'paused@example.com',
      password: 'password',
    });

    await page.goto(userDetailRoute(member.userId));
    const pauseSwitch = page.getByRole('switch', { name: 'Pause new uploads' });
    await pauseSwitch.click();
    await expect
      .poll(async () => {
        const user = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
        return user.uploadsPaused;
      })
      .toBe(true);
    await expect(utils.createAsset(member.accessToken)).rejects.toThrow('HTTP 403');

    await pauseSwitch.click();
    await expect
      .poll(async () => {
        const user = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
        return user.uploadsPaused;
      })
      .toBe(false);
    await expect(utils.createAsset(member.accessToken)).resolves.toHaveProperty('id');
  });

  test.describe('Account security and lifecycle controls', () => {
    test('provisions a user and configures an initial PIN that unlocks their session', async ({ context, page }) => {
      await initAdminSession(context);
      await page.goto(USERS_ROUTE);

      const tempPassword = await createPersonFromUi(page, 'PIN User', 'pin-user@example.com');
      await page.getByRole('button', { name: 'Open their page' }).click();
      await expect(page.getByRole('heading', { name: 'PIN User', level: 1 })).toBeVisible();

      await expandSecurityAdvanced(page);
      await setPinInDialog(page, '123456');
      await expect(page.getByText('PIN is set', { exact: true })).toBeVisible();

      const { accessToken } = await login({
        loginCredentialDto: {
          email: 'pin-user@example.com',
          password: tempPassword,
          capabilities: ['password_change'],
        },
      });
      await updateMyUser({ userUpdateMeDto: { password: 'a-new-password' } }, { headers: asBearerAuth(accessToken) });
      await unlockAuthSession({ sessionUnlockDto: { pinCode: '123456' } }, { headers: asBearerAuth(accessToken) });
    });

    test('updates decimal GB storage quota and disk storage label', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'Quota User',
        email: 'quota-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await page.getByLabel('Space for Quota User').selectOption('50');
      await page
        .getByRole('region', { name: 'What they’ve turned on' })
        .locator('summary', { hasText: 'Advanced' })
        .click();
      await page.getByLabel('Folder name on disk', { exact: true }).fill('quota-user');
      await page.getByRole('button', { name: 'Save', exact: true }).click();

      await expect
        .poll(async () => {
          const record = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
          return { quotaSizeInBytes: record.quotaSizeInBytes, storageLabel: record.storageLabel };
        })
        .toEqual({ quotaSizeInBytes: 50 * 1000 ** 3, storageLabel: 'quota-user' });
    });

    test('soft-deletes an account with email confirmation, locates it under Deleted, and restores it', async ({
      context,
      page,
    }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'Leaving User',
        email: 'leaving-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await page.getByRole('button', { name: 'Remove…', exact: true }).click();

      const removeModal = page.getByRole('dialog', { name: 'Remove this person' });
      await expect(
        removeModal.getByText(/Leaving User is signed out everywhere and can’t sign in again\./),
      ).toBeVisible();
      const confirmRemove = removeModal.getByRole('button', { name: 'Remove this person', exact: true });
      await expect(confirmRemove).toBeDisabled();
      await removeModal.getByLabel('Type the account email to confirm').fill('leaving-user@example.com');
      await confirmRemove.click();
      await expect(removeModal).toHaveCount(0);

      const readStatus = async () => {
        const record = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
        return { deleted: Boolean(record.deletedAt), status: record.status };
      };
      await expect.poll(readStatus).toEqual({ deleted: true, status: 'deleted' });

      await page.goto(USERS_ROUTE);
      const usersRegion = page.getByRole('region', { name: 'Users' });
      await expect(usersRegion.getByText('Deleted', { exact: true })).toBeVisible();
      await usersRegion.getByRole('button', { name: 'Open Leaving User', exact: true }).click();

      await page.getByRole('button', { name: 'Restore account', exact: true }).click();
      const restoreModal = page.getByRole('dialog', { name: 'Restore Leaving User' });
      await restoreModal.getByRole('button', { name: 'Restore account', exact: true }).click();
      await expect(restoreModal).toHaveCount(0);

      await expect.poll(readStatus).toEqual({ deleted: false, status: 'active' });
    });

    test('issues a one-time reset password that requires rotation at sign-in', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'Forgetful User',
        email: 'forgetful-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await page.getByRole('button', { name: 'Reset password', exact: true }).click();

      const resetModal = page.getByRole('dialog', { name: 'Reset password' });
      await resetModal.getByRole('button', { name: 'Generate temporary password' }).click();

      const tempField = resetModal.getByLabel('Temporary password', { exact: true });
      await expect(tempField).toBeVisible();
      const issuedPassword = ((await tempField.textContent()) ?? '').trim();
      expect(issuedPassword.length).toBeGreaterThan(0);

      await resetModal.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(resetModal).toHaveCount(0);

      const auth = await login({
        loginCredentialDto: {
          email: 'forgetful-user@example.com',
          password: issuedPassword,
          capabilities: ['password_change'],
        },
      });
      expect(auth.shouldChangePassword).toBe(true);
    });

    test('sets and clears an account PIN through the security drawer', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'PIN Reset User',
        email: 'pin-reset-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await expect(page.getByText('No PIN set', { exact: true })).toBeVisible();

      await expandSecurityAdvanced(page);
      await setPinInDialog(page, '246810');
      await expect(page.getByText('PIN is set', { exact: true })).toBeVisible();
      await expect.poll(() => hasPinCode(owner.accessToken, member.userId)).toBe(true);

      await clearPinInDialog(page);
      await expect(page.getByText('No PIN set', { exact: true })).toBeVisible();
      await expect.poll(() => hasPinCode(owner.accessToken, member.userId)).toBe(false);
    });

    test('clears a PIN provisioned via the admin API', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const seeded = await createUserAdmin(
        {
          userAdminCreateDto: {
            name: 'Created PIN User',
            email: 'created-pin-user@example.com',
            password: 'password',
            pinCode: '123456',
          },
        },
        { headers: asBearerAuth(owner.accessToken) },
      );

      await page.goto(userDetailRoute(seeded.id));
      await expect(page.getByText('PIN is set', { exact: true })).toBeVisible();
      await clearPinInDialog(page);
      await expect.poll(() => hasPinCode(owner.accessToken, seeded.id)).toBe(false);
    });

    test('preserves concurrent role promotions when saving unrelated profile changes', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'Stale User',
        email: 'stale-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await expect(roleButtons(page).getByRole('button', { name: 'Member' })).toHaveAttribute('aria-pressed', 'true');

      await updateUserAdmin(
        { id: member.userId, userAdminUpdateDto: { isAdmin: true } },
        { headers: asBearerAuth(owner.accessToken) },
      );

      await page.getByLabel('Name', { exact: true }).fill('Renamed User');
      await page.getByRole('button', { name: 'Save', exact: true }).click();

      await expect
        .poll(async () => {
          const record = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
          return { name: record.name, isAdmin: record.isAdmin };
        })
        .toEqual({ name: 'Renamed User', isAdmin: true });
    });

    test('revokes a member device session without affecting the administrator session', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'Device User',
        email: 'device-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await expandSecurityAdvanced(page);
      await page.locator('.account-security').getByRole('button', { name: 'Sign out', exact: true }).click();

      const modal = page.getByRole('dialog', { name: 'Sign out device' });
      await modal.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(modal).toHaveCount(0);
      await expect(page.getByText('No signed-in devices.', { exact: true })).toBeVisible();

      await expect(getMyUser({ headers: asBearerAuth(member.accessToken) })).rejects.toThrow();
      await getMyUser({ headers: asBearerAuth(owner.accessToken) });
    });

    test('permanently deletes an account immediately when recovery is skipped', async ({ context, page }) => {
      const owner = await initAdminSession(context);
      const member = await utils.userSetup(owner.accessToken, {
        name: 'Removed User',
        email: 'removed-user@example.com',
        password: 'password',
      });

      await page.goto(userDetailRoute(member.userId));
      await page.getByRole('button', { name: 'Remove…', exact: true }).click();

      const removeModal = page.getByRole('dialog', { name: 'Remove this person' });
      await removeModal.getByLabel('Skip recovery and permanently remove this account').check();
      await expect(
        removeModal.getByText(
          'The account, its original photos and videos, and its owned library entries will be removed. This cannot be undone.',
        ),
      ).toBeVisible();

      const confirmDelete = removeModal.getByRole('button', { name: 'Permanently delete', exact: true });
      await expect(confirmDelete).toBeDisabled();
      await removeModal.getByLabel('Type the account email to confirm').fill('removed-user@example.com');
      await confirmDelete.click();
      await expect(removeModal).toHaveCount(0);

      await expect
        .poll(async () => {
          try {
            const user = await getUserAdmin({ id: member.userId }, { headers: asBearerAuth(owner.accessToken) });
            return user.status;
          } catch {
            return 'gone';
          }
        })
        .toMatch(/^(removing|gone)$/);
      await expect(getMyUser({ headers: asBearerAuth(member.accessToken) })).rejects.toThrow();
    });
  });
});
