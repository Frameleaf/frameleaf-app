import { AlbumKind, getAlbumInfo, getAlbumRail, HttpError } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { albumFactory } from '@test-data/factories/album-factory';
import { load } from './+page';

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getAlbumInfo: vi.fn(),
  getAlbumRail: vi.fn(),
  getSharedSpaceMembers: vi.fn(),
}));
vi.mock('@frameleaf/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/ui')>()),
  toastManager: { primary: vi.fn() },
}));
vi.mock('@sveltejs/kit', () => ({
  redirect: vi.fn((status: number, location: string) => {
    throw { status, location };
  }),
}));
vi.mock('$lib/utils/auth', () => ({ authenticate: vi.fn() }));
vi.mock('$lib/utils/i18n', async (original) => ({
  ...(await original<typeof import('$lib/utils/i18n')>()),
  getFormatter: () => Promise.resolve((key: string) => key),
}));

const loadPage = () =>
  load({
    depends: vi.fn(),
    params: { albumId: 'album-1' },
    url: new URL('http://localhost/albums/album-1'),
  } as unknown as Parameters<typeof load>[0]);

const refusal = (status: number) =>
  new HttpError(status, '', new Headers(), { message: 'Not found or no album.read access', statusCode: status });

describe('album page load', () => {
  beforeEach(() => {
    vi.mocked(toastManager.primary).mockClear();
  });

  it.each([400, 403, 404])(
    'goes back to Albums with a note when the album is gone or no longer shared (%s, FL-2252)',
    async (status) => {
      vi.mocked(getAlbumInfo).mockRejectedValue(refusal(status));

      await expect(loadPage()).rejects.toEqual({ status: 307, location: '/albums' });
      expect(toastManager.primary).toHaveBeenCalledWith('frameleaf_album_unavailable');
    },
  );

  it('still reports any other failure', async () => {
    vi.mocked(getAlbumInfo).mockRejectedValue(refusal(500));

    await expect(loadPage()).rejects.toBeInstanceOf(HttpError);
    expect(toastManager.primary).not.toHaveBeenCalled();
  });

  it('loads an album that is there', async () => {
    const album = albumFactory.build({ id: 'album-1', kind: AlbumKind.Album });
    vi.mocked(getAlbumInfo).mockResolvedValue(album);

    await expect(loadPage()).resolves.toEqual(expect.objectContaining({ album }));
    // it opens without waiting for the other albums, however many there are
    expect(getAlbumRail).not.toHaveBeenCalled();
  });

  it('waits for the album list on a collection, whose page is what is inside it', async () => {
    vi.mocked(getAlbumRail).mockResolvedValue({ albums: [] });
    vi.mocked(getAlbumInfo).mockResolvedValue(albumFactory.build({ id: 'album-1', kind: AlbumKind.Collection }));

    await loadPage();
    expect(getAlbumRail).toHaveBeenCalledOnce();
  });
});
