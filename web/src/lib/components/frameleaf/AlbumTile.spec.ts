import { AlbumKind } from '@frameleaf/sdk';
import { render, screen } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import '$lib/__mocks__/sdk.mock';
import { albumFactory } from '@test-data/factories/album-factory';
import AlbumTile from './AlbumTile.svelte';

/** FL-326 (prototype AlbumCard.jsx): an album partner sharing copied into your library names where it came from. */
describe('AlbumTile', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  it("marks an album copied from a partner with the original owner's library", () => {
    const album = albumFactory.build({
      albumName: 'Hikes',
      albumThumbnailAssetId: null,
      origin: { rootOwnerId: 'jamie', rootOwnerName: 'Jamie' },
    });
    render(AlbumTile, { album, currentUserId: 'me' });

    const mark = screen.getByTestId('album-origin-mark');
    expect(mark.getAttribute('title')).toBe("From Jamie's library");
    expect(mark.getAttribute('aria-label')).toBe("From Jamie's library");
  });

  it('marks an album synced from a shared space with the space name', () => {
    const album = albumFactory.build({
      albumName: 'Summer 2026',
      albumThumbnailAssetId: null,
      origin: {
        rootOwnerId: 'jamie',
        rootOwnerName: 'Jamie',
        sharedSpaceId: 'space-1',
        sharedSpaceName: 'Family Space',
      },
    });
    render(AlbumTile, { album, currentUserId: 'me' });

    const mark = screen.getByTestId('album-origin-mark');
    expect(mark.getAttribute('title')).toBe('From Family Space');
    expect(mark.getAttribute('aria-label')).toBe('From Family Space');
  });

  it('shows its name and cover but no count while its numbers are being worked out (FL-1297)', () => {
    const album = albumFactory.build({
      albumName: 'Hikes',
      albumThumbnailAssetId: null,
      assetCount: 0,
      statsPending: true,
      startDate: undefined,
      endDate: undefined,
    });
    render(AlbumTile, { album, currentUserId: 'me' });

    expect(screen.getByRole('article', { name: 'Hikes' })).toBeInTheDocument();
    expect(screen.queryByText('Empty')).toBeNull();
    expect(screen.queryByText(/items?$/)).toBeNull();
  });

  it('shows the count once it has arrived, even when it is zero', () => {
    const album = albumFactory.build({ albumThumbnailAssetId: null, assetCount: 0, startDate: undefined });
    render(AlbumTile, { album, currentUserId: 'me' });
    expect(screen.getByText(/Empty/)).toBeInTheDocument();
  });

  it('counts the albums in a shared space and what they hold, not "Empty" (FL-2257)', () => {
    const space = albumFactory.build({
      albumName: 'QA walk space',
      kind: AlbumKind.Space,
      albumThumbnailAssetId: null,
      assetCount: 0,
      spaceAlbumCount: 1,
      spaceAlbumAssetCount: 4,
      startDate: undefined,
    });
    const { container } = render(AlbumTile, { album: space, currentUserId: 'me' });
    expect(screen.getByText('1 album · 4 items')).toBeInTheDocument();
    expect(screen.queryByText(/Empty/)).toBeNull();
    // FL-2301: the badge on the cover counts the same linked album as the caption, not "0 albums".
    expect(container.querySelector('.inside-badge')).toHaveTextContent('1 album');
  });

  it('shows no mark on your own albums', () => {
    const album = albumFactory.build({ albumThumbnailAssetId: null });
    render(AlbumTile, { album, currentUserId: 'me' });
    expect(screen.queryByTestId('album-origin-mark')).toBeNull();
  });

  it('marks the Recovered Media album and says so under its name (FL-416)', () => {
    const album = albumFactory.build({ albumName: 'Recovered Media', albumThumbnailAssetId: null, recovered: true });
    render(AlbumTile, { album, currentUserId: 'me' });

    const mark = screen.getByTestId('album-recovered-mark');
    expect(mark.getAttribute('aria-label')).toBe('Recovered from your imported library’s folders');
    expect(screen.getByText(/· Recovered$/)).toBeInTheDocument();
  });

  it('shows no recovered mark on other albums', () => {
    const album = albumFactory.build({ albumThumbnailAssetId: null });
    render(AlbumTile, { album, currentUserId: 'me' });
    expect(screen.queryByTestId('album-recovered-mark')).toBeNull();
  });
  it('labels an iCloud Shared Album as shared, and says when it no longer is (FL-1956)', () => {
    const { unmount } = render(AlbumTile, {
      album: albumFactory.build({ albumThumbnailAssetId: null, icloudSharedAlbum: 'made' }),
      currentUserId: 'me',
    });
    expect(screen.getByTestId('album-icloud-shared')).toHaveTextContent('Shared');
    expect(screen.getByTestId('album-icloud-shared')).toHaveTextContent('You made it');
    unmount();

    render(AlbumTile, {
      album: albumFactory.build({ albumThumbnailAssetId: null, icloudSharedAlbum: 'ended' }),
      currentUserId: 'me',
    });
    expect(screen.getByTestId('album-icloud-shared')).toHaveTextContent('No longer shared in iCloud');
    expect(screen.queryByText('Shared')).toBeNull();
  });

  it('marks an album made from a folder with a folder icon by its count, not a badge (FL-838, FL-1836)', () => {
    const album = albumFactory.build({
      albumThumbnailAssetId: null,
      folderAlbum: { libraryId: 'library-1', folderPath: '/mnt/photos/Banff' },
    });
    render(AlbumTile, { album, currentUserId: 'me' });

    const mark = screen.getByTestId('album-folder-mark');
    expect(mark).not.toHaveTextContent('Folder album');
    expect(mark.getAttribute('title')).toBe('Made from a folder in your library');
    expect(screen.getByLabelText('Made from a folder in your library')).toBeInTheDocument();
  });

  it('draws a collection as a stack that says how many albums it holds (FL-1836)', () => {
    const album = albumFactory.build({ albumThumbnailAssetId: null, assetCount: 412 });
    const { container } = render(AlbumTile, { album, currentUserId: 'me', inside: 3, href: '/albums?in=x' });

    expect(container.querySelector('.stack.stacked')).not.toBeNull();
    expect(container.querySelectorAll('.sheet')).toHaveLength(2);
    expect(container.querySelector('.inside-badge')).toHaveTextContent('3 albums');
    expect(screen.getByRole('article')).toHaveTextContent('3 albums · 412 items');
    expect(screen.getByRole('link', { name: /Open/ })).toHaveAttribute('href', '/albums?in=x');
  });

  it('says where a search result lives (FL-1836)', () => {
    const album = albumFactory.build({ albumThumbnailAssetId: null });
    render(AlbumTile, { album, currentUserId: 'me', where: 'Family' });
    expect(screen.getByText('in Family')).toBeInTheDocument();
  });
});
