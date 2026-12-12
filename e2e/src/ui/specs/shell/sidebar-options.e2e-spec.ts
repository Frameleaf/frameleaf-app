import { faker } from '@faker-js/faker';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/**
 * FL-1886 (owner-approved mock, 2026-12-01): an account can take any entry but Library and Settings out of its
 * own sidebar, choose how many recent albums it lists, and turn Best Photos off. The usual sidebar is unchanged.
 */

const json = (body: unknown) => (route: Route) => route.fulfill({ json: body });

const preferences = (overrides: Record<string, unknown> = {}) => ({
  albums: { defaultAssetOrder: 'desc' },
  folders: { enabled: true, sidebarWeb: true },
  memories: { enabled: true, sidebarWeb: true, duration: 5 },
  people: { enabled: true, sidebarWeb: true, suggestInSpaces: false },
  sharedLinks: { enabled: true, sidebarWeb: true },
  ratings: { enabled: false },
  tags: { enabled: true, sidebarWeb: true },
  emailNotifications: { enabled: true, albumInvite: true, albumUpdate: true },
  download: { archiveSize: 4_294_967_296, includeEmbeddedVideos: false, includeSidecar: true },
  search: { includeArchived: false, classic: false },
  purchase: { showSupportBadge: true, hideBuyButtonUntil: '2100-02-12T00:00:00.000Z' },
  trash: { reuploadUntil: '' },
  cast: { gCastEnabled: false },
  recentlyAdded: { sidebarWeb: true },
  ...overrides,
});

const setup = async (context: BrowserContext, overrides: Record<string, unknown> = {}) => {
  await setupBaseMockApiRoutes(context, faker.string.uuid());
  await context.route('**/api/albums/hierarchy*', json({ roots: [] }));
  await context.route('**/api/partners*', json([]));
  await context.route('**/api/media-operations*', json({ items: [], total: 0 }));
  // Registered after the base routes, so this answer wins.
  await context.route('**/users/me/preferences', json(preferences(overrides)));
};

const railLink = (page: Page, name: string) =>
  page.getByTestId('sidebar-parent').getByRole('link', { name, exact: true });

test.describe('Sidebar options (FL-1886)', () => {
  test('the usual sidebar shows every entry', async ({ context, page }) => {
    await setup(context);
    await page.goto('/user-settings?area=trash&section=contents');

    for (const name of ['Library', 'Favorites', 'Best Photos', 'Archive', 'All albums', 'All shared', 'Settings']) {
      await expect(railLink(page, name)).toBeVisible();
    }
  });

  test('the entries an account turned off leave its sidebar; Library and Settings stay', async ({ context, page }) => {
    await setup(context, {
      bestPhotos: { enabled: false, sidebarWeb: true },
      sidebar: {
        favorites: false,
        archive: false,
        locked: true,
        explore: true,
        places: true,
        documents: false,
        libraryCare: true,
        trash: true,
        support: false,
        allAlbums: false,
        allShared: false,
        sharedSpaces: false,
        recentAlbums: false,
        recentAlbumsCount: 3,
        tidy: true,
        create: true,
        automations: false,
        feed: true,
        albumsCount: 0,
        spacesCount: 5,
        sectionOrder: ['shared', 'explore', 'albums'],
      },
    });
    await page.goto('/user-settings?area=trash&section=contents');

    for (const name of ['Library', 'Locked', 'Places & map', 'Library care', 'Trash', 'Settings']) {
      await expect(railLink(page, name)).toBeVisible();
    }
    for (const name of ['Favorites', 'Best Photos', 'Archive', 'Documents', 'All albums', 'All shared']) {
      await expect(railLink(page, name)).toHaveCount(0);
    }
    await expect(page.getByTestId('sidebar-parent').getByRole('link', { name: 'Support Frameleaf' })).toHaveCount(0);
    // A page taken out of the sidebar still opens by its address.
    await page.goto('/favorites');
    await expect(page).toHaveURL(/\/favorites/);
  });

  test('Tools & sidebar has a switch for each place and says the sidebar back as they change', async ({
    context,
    page,
  }) => {
    await setup(context);
    await page.goto('/user-settings?area=preferences&section=feature');

    const places = page.getByRole('region', { name: 'Other places in your sidebar' });
    const preview = page.getByRole('complementary', { name: 'Your sidebar' });
    await expect(places.getByRole('switch')).toHaveCount(12);
    await expect(preview.getByText('Favorites', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back to the usual sidebar' })).toHaveCount(0);

    await places.getByRole('switch', { name: 'Show Favorites in sidebar' }).click();
    await expect(preview.getByText('Favorites', { exact: true })).toHaveCount(0);

    // Best Photos off holds its sidebar switch and takes it out of the preview.
    await page.getByRole('switch', { name: 'Use Best Photos' }).click();
    await expect(page.getByRole('switch', { name: 'Show Best Photos in sidebar' })).toBeDisabled();
    await expect(preview.getByText('Best Photos', { exact: true })).toHaveCount(0);

    // Recent albums: None takes them out (FL-2069).
    const recent = page.getByRole('group', { name: 'How many recent albums' });
    await recent.getByRole('button', { name: 'None' }).click();
    await expect(preview.getByText('Recent albums', { exact: true })).toHaveCount(0);

    // The sections move with their arrows.
    await page.getByRole('button', { name: 'Move Albums up' }).click();
    await expect(preview.getByRole('heading', { level: 3 })).toHaveText(['Shared', 'Albums', 'Explore']);

    await page.getByRole('button', { name: 'Back to the usual sidebar' }).click();
    await expect(preview.getByText('Favorites', { exact: true })).toBeVisible();
    await expect(preview.getByText('Recent albums', { exact: true })).toBeVisible();
    await expect(preview.getByRole('heading', { level: 3 })).toHaveText(['Shared', 'Explore', 'Albums']);
  });
});
