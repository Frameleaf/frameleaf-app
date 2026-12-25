import { faker } from '@faker-js/faker';
import { AlbumKind, AlbumUserRole, type AlbumResponseDto, type SharedSpaceAlbumResponseDto } from '@frameleaf/sdk';
import { expect, test, type BrowserContext, type Route } from '@playwright/test';
import {
  createDefaultTimelineConfig,
  generateTimelineData,
  getAlbum,
  type Changes,
  type TimelineData,
} from 'src/ui/generators/timeline';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';
import { setupTimelineMockApiRoutes, TimelineTestContext } from 'src/ui/mock-network/timeline-network';

/** FL-2070 (owner-approved mock, 2026-12-12): whole albums in a shared space, added from the space or the album. */

const json = (body: unknown) => (route: Route) => route.fulfill({ json: body });
const noChanges = (): Changes => ({ albumAdditions: [], assetDeletions: [], assetArchivals: [], assetFavorites: [] });

test.describe('Whole albums in a shared space (FL-2070)', () => {
  const ownerId = faker.string.uuid();
  const testContext = new TimelineTestContext();
  let timeline: TimelineData;
  let space: AlbumResponseDto;
  let trip: AlbumResponseDto;
  let links: SharedSpaceAlbumResponseDto[];
  let sent: string[];

  const setup = async (context: BrowserContext, opened: () => AlbumResponseDto) => {
    testContext.adminId = ownerId;
    timeline = generateTimelineData({ ...createDefaultTimelineConfig(), ownerId });
    const changes = noChanges();
    const base = getAlbum(timeline, ownerId, timeline.album.id, changes)!;
    const friend = { ...base.albumUsers[0].user, id: faker.string.uuid(), name: 'Sam Lee', email: 'sam@example.com' };
    space = {
      ...base,
      albumName: 'Family',
      kind: AlbumKind.Space,
      albumUsers: [...base.albumUsers, { user: friend, role: AlbumUserRole.Viewer }],
    };
    trip = { ...base, albumName: 'Norway 2026', kind: AlbumKind.Album };
    const other = (albumName: string, parentId: string | null = null) => ({
      ...trip,
      id: faker.string.uuid(),
      albumName,
      parentId,
    });
    const summer = other('Summer house');
    const all = [space, summer, other('Boat days', summer.id), other('Grandad’s slides')];
    links = [];
    sent = [];

    await setupBaseMockApiRoutes(context, ownerId);
    await setupTimelineMockApiRoutes(context, timeline, changes, testContext);
    const album = opened();
    const listed =
      album.kind === AlbumKind.Space ? all : [{ ...space, id: faker.string.uuid() }, album, ...all.slice(1)];
    await context.route('**/api/albums', json(listed));
    await context.route(`**/api/albums/${album.id}*`, json(album));
    // a space's members are read from the space itself
    await context.route(`**/api/albums/${listed[0].id}*`, json(listed[0]));
    await context.route('**/api/albums/tree*', json({ albums: listed.slice(1), collections: [], spaces: [listed[0]] }));
    await context.route('**/api/albums/hierarchy*', json({ roots: [] }));
    // the slim list, which the Add albums and Shared spaces dialogs choose from
    const rail = listed.map((item) => ({ ...item, role: AlbumUserRole.Owner, isSmart: false, bookmarkCount: 0 }));
    await context.route('**/api/albums/rail*', json({ albums: rail }));
    await context.route('**/api/shared-spaces/*/**', (route) => route.fulfill({ json: {} }));
    await context.route('**/api/shared-spaces/*/members*', json({ members: [], invites: [] }));
    await context.route('**/api/shared-spaces/*/albums', (route) => route.fulfill({ json: { albums: links } }));
    await context.route('**/api/shared-spaces/*/albums/*', (route, request) => {
      const id = new URL(request.url()).pathname.split('/').at(-1)!;
      const added = listed.find((item) => item.id === id)!;
      links = links.filter((link) => link.id !== id);
      sent.push(`${request.method()} ${added.albumName} ${request.postData() ?? ''}`.trim());
      if (request.method() === 'DELETE') {
        return route.fulfill({ status: 204 });
      }
      links.push({
        id,
        albumName: added.albumName,
        icon: null,
        assetCount: added.assetCount,
        thumbnailAssetId: added.albumThumbnailAssetId,
        linkedAt: '2026-12-12T00:00:00.000Z',
        linkedBy: added.albumUsers[0].user,
        canUnlink: true,
        includeSubAlbums: request.postDataJSON().includeSubAlbums,
      });
      return route.fulfill({ json: { albums: links } });
    });
  };

  test('adds albums from the space, shows them above its photos, and takes one out', async ({ context, page }) => {
    await setup(context, () => space);
    await page.goto(`/albums/${space.id}`);

    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Albums…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add albums to Family' });
    await dialog.getByRole('checkbox', { name: /^Summer house/ }).check();
    await dialog.getByRole('checkbox', { name: /^Grandad/ }).check();
    await expect(dialog.getByRole('checkbox', { name: /^Include sub-albums/ })).toBeChecked();
    await dialog.getByRole('button', { name: 'Add 2 albums' }).click();

    await expect(page.getByTestId('space-album-card')).toHaveCount(2);
    expect(sent.toSorted((a, b) => a.localeCompare(b))).toEqual([
      'PUT Grandad’s slides {"includeSubAlbums":false}',
      'PUT Summer house {"includeSubAlbums":true}',
    ]);

    await page.getByRole('button', { name: 'Actions for Summer house' }).click();
    await page.getByRole('menuitem', { name: 'Remove from this space' }).click();
    await expect(page.getByTestId('space-album-card')).toHaveCount(1);
  });

  test('adds an album to a space from the album’s own menu', async ({ context, page }) => {
    await setup(context, () => trip);
    await page.goto(`/albums/${trip.id}`);

    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Add to a shared space…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add “Norway 2026” to a shared space' });
    await dialog.getByRole('checkbox', { name: /^Family/ }).check();
    await dialog.getByRole('button', { name: 'Add to space' }).click();

    await expect(dialog).toBeHidden();
    expect(sent).toEqual(['PUT Norway 2026 {"includeSubAlbums":false}']);
  });
});
