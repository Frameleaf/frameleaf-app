import { faker } from '@faker-js/faker';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/**
 * FL-1806 (approved 2026-11-26): the rail has no Tools section; Explore shows People & pets and
 * Places & map. Settings is grouped You, Library, Server, and Trash opens beside the library rail.
 * Clients is always in the top bar.
 *
 * FL-2069 (approved 2026-12-12): everything shared is one section of the rail, and Library care and
 * Automations are in Settings' list instead of the footer, which reads Trash, Settings, Support.
 *
 * FL-1886 (owner, 2026-12-01): Import is seldom used, so it is in Settings again and off the rail,
 * and an account can take any entry but Library and Settings out of its own sidebar.
 */

const json = (body: unknown) => (route: Route) => route.fulfill({ json: body });

const setupShellRoutes = async (context: BrowserContext) => {
  await context.route('**/api/albums/hierarchy*', json({ roots: [] }));
  await context.route('**/api/partners*', json([]));
  await context.route('**/api/media-operations*', json({ items: [], total: 0 }));
  await context.route('**/api/admin/cloud/backup', json({ activeRun: null, activeRestore: null }));
};

const rail = (page: Page) => page.getByRole('navigation', { name: 'Library navigation' });
/** The rail's own link, current or not; a page may link the same place too. */
const railLink = (page: Page, name: string) =>
  page.getByTestId('sidebar-parent').getByRole('link', { name, exact: true });

test.describe('Navigation and Settings regroup (FL-1806)', () => {
  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, faker.string.uuid());
    await setupShellRoutes(context);
  });

  test('the rail has no Tools section and the footer lists the places', async ({ page }) => {
    await page.goto('/user-settings?area=trash&section=contents');
    const nav = rail(page);

    // The mocked account has People turned off, so People & pets opens Pets.
    await expect(nav.getByRole('link', { name: 'People & pets' })).toHaveAttribute('href', '/pets');
    await expect(nav.getByRole('link', { name: 'Places & map' })).toHaveAttribute('href', '/places');
    await expect(nav.getByRole('link', { name: 'All shared' })).toHaveAttribute('href', '/sharing');
    await expect(nav.getByRole('button', { name: 'Tools' })).toHaveCount(0);
    for (const name of ['Pets', 'Map', 'Workflows', 'RAW support', 'Clients']) {
      await expect(nav.getByRole('link', { name, exact: true })).toHaveCount(0);
    }
    for (const name of ['Trash', 'Settings']) {
      await expect(railLink(page, name)).toBeVisible();
    }
    for (const name of ['Import', 'Library care', 'Automations']) {
      await expect(railLink(page, name)).toHaveCount(0);
    }
    await expect(railLink(page, 'Trash')).toHaveAttribute('aria-current', 'page');
  });

  test('Trash opens beside the rail, without the Settings list', async ({ page }) => {
    await page.goto('/user-settings?area=trash&section=contents');
    await expect(rail(page)).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Settings navigation' })).toHaveCount(0);
  });

  test('Library care opens in Settings, with Automations under it (FL-2069)', async ({ page }) => {
    await page.goto('/user-settings?area=care');
    const settings = page.getByRole('navigation', { name: 'Settings navigation' });
    await expect(settings.getByRole('button', { name: 'Library care', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(rail(page)).toHaveCount(0);
    await settings.getByRole('link', { name: 'Automations', exact: true }).click();
    await expect(page).toHaveURL(/\/automations$/);
  });

  test('Settings is grouped You, Library, Server', async ({ page }) => {
    await page.goto('/user-settings?area=preferences');
    const settings = page.getByRole('navigation', { name: 'Settings navigation' });

    await expect(settings).toBeVisible();
    await expect(settings.locator('.cc-nav-group > p')).toHaveText(['Settings', 'You', 'Library', 'Server']);
    for (const name of ['Tools', 'Trash']) {
      await expect(settings.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await expect(rail(page)).toHaveCount(0);
  });

  test('Import opens inside Settings, under Library (FL-1886)', async ({ page }) => {
    await page.goto('/user-settings?area=backup');
    const settings = page.getByRole('navigation', { name: 'Settings navigation' });

    await expect(settings.getByRole('button', { name: 'Import', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(rail(page)).toHaveCount(0);
  });

  test('old addresses still land in the right place', async ({ page }) => {
    await page.goto('/trash');
    await expect(page).toHaveURL(/area=trash/);
    await expect(railLink(page, 'Trash')).toHaveAttribute('aria-current', 'page');

    await page.goto('/takeout');
    await expect(page).toHaveURL(/area=backup&section=takeout/);
    await expect(
      page
        .getByRole('navigation', { name: 'Settings navigation' })
        .getByRole('button', { name: 'Import', exact: true }),
    ).toHaveAttribute('aria-current', 'page');

    // FL-1969: Workflows became Automations, a page of its own.
    await page.goto('/workflows');
    await expect(page).toHaveURL(/\/automations$/);
    await expect(rail(page)).toBeVisible();
  });

  test('Clients is hidden from the top bar by default and can be shown via topNav preferences', async ({
    context,
    page,
  }) => {
    await page.goto('/user-settings?area=preferences');
    const topNav = page.getByRole('navigation', { name: 'Primary' });
    await expect(topNav.getByRole('link', { name: 'Boards', exact: true })).toBeVisible();
    await expect(topNav.getByRole('link', { name: 'Studio', exact: true })).toBeVisible();
    await expect(topNav.getByRole('link', { name: 'Clients', exact: true })).toHaveCount(0);

    await context.route(
      '**/users/me/preferences',
      json({
        topNav: { boards: false, clients: true, studio: false },
      }),
    );
    await page.reload();
    await expect(topNav.getByRole('link', { name: 'Clients', exact: true })).toHaveAttribute('href', '/photography');
    await expect(topNav.getByRole('link', { name: 'Boards', exact: true })).toHaveCount(0);
    await expect(topNav.getByRole('link', { name: 'Studio', exact: true })).toHaveCount(0);
  });
});

/** FL-1807 (approved 2026-11-26): one Library care page, Fix, Tidy, Check, Automate; no Tools directory. */
test.describe('One Library care page (FL-1807)', () => {
  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, faker.string.uuid());
    await setupShellRoutes(context);
  });

  test('groups the tools under Fix, Tidy, Check and Automate', async ({ page }) => {
    await page.goto('/user-settings?area=care');
    for (const group of ['Fix', 'Tidy', 'Check', 'Automate']) {
      await expect(page.getByRole('region', { name: group })).toBeVisible();
    }
    await expect(page.getByRole('region', { name: 'Tools' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Automate' }).getByText('Automations')).toBeVisible();
  });

  test('the old Tools directory opens Library care', async ({ page }) => {
    await page.goto('/utilities');
    await expect(page).toHaveURL(/area=care/);
    await expect(page.getByRole('heading', { level: 1, name: 'Library care' })).toBeVisible();
  });
});

/** FL-1808 (approved 2026-11-26): one Import page listing every source, your phone first. */
test.describe('One Import page (FL-1808)', () => {
  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, faker.string.uuid());
    await setupShellRoutes(context);
  });

  test('lists every way in, your phone first, and a copy out at the bottom', async ({ page }) => {
    await page.goto('/user-settings?area=backup');
    const ways = page.getByRole('region', { name: 'Bring photos in from…' });
    await expect(ways.locator('li strong')).toHaveText([
      'Your phone',
      'Google Photos',
      'iCloud Photos',
      'A folder on this server',
      'Eagle library',
    ]);
    await expect(page.getByRole('region', { name: 'Take a copy out' })).toBeVisible();

    await ways.getByRole('link', { name: /iCloud Photos/ }).click();
    await expect(page).toHaveURL(/area=utilities&section=icloud/);
    await expect(
      page
        .getByRole('navigation', { name: 'Settings navigation' })
        .getByRole('button', { name: 'Import', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
  });
});
