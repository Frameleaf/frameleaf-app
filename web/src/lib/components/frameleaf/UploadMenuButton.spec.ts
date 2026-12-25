import { AlbumKind, AlbumUserRole, type AlbumResponseDto } from '@frameleaf/sdk';
import { getAlbumRail } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { railOf } from '@test-data/factories/album-factory';
import en from '../../../../../i18n/en.json';
import UploadMenuButton from './UploadMenuButton.svelte';

/**
 * UploadMenuButton (FL-45) is the top bar's Upload control, ported from the prototype's
 * `UploadButton`. It fetches real albums through the sidebar's list (`getAlbumRail`) — mocked here — and must
 * offer only true albums and shared spaces as a target, never a collection (a collection
 * groups albums; it is not itself a place photos go, see BulkAlbumDialog).
 */

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getAlbumRail: vi.fn(),
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'me' }, captureSession: () => () => true },
}));

type AlbumUsers = AlbumResponseDto['albumUsers'];
const as = (role: AlbumUserRole, id = 'me') => [{ user: { id }, role }] as unknown as AlbumUsers;

const album = (partial: Partial<AlbumResponseDto> & { id: string; albumName: string }): AlbumResponseDto =>
  ({
    albumThumbnailAssetId: null,
    albumUsers: as(AlbumUserRole.Owner),
    assetCount: 0,
    createdAt: '2026-09-22T00:00:00.000Z',
    description: '',
    hasSharedLink: false,
    icon: null,
    isActivityEnabled: true,
    kind: AlbumKind.Album,
    parentId: null,
    shared: false,
    sortOrder: null,
    updatedAt: '2026-09-22T00:00:00.000Z',
    ...partial,
  }) as AlbumResponseDto;

beforeEach(() => {
  vi.clearAllMocks();
  railSession.reset();
  addMessages('dev', en);
});

describe('UploadMenuButton', () => {
  it('offers Upload files and Upload folder', async () => {
    vi.mocked(getAlbumRail).mockResolvedValue(railOf([], 'me'));
    render(UploadMenuButton);

    await fireEvent.click(screen.getByRole('button', { name: en.upload }));

    expect(screen.getByRole('menuitem', { name: new RegExp(en.frameleaf_transfer_upload_files) })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: new RegExp(en.frameleaf_transfer_upload_folder) })).toBeInTheDocument();
  });

  it('reads the albums only when the menu opens', async () => {
    vi.mocked(getAlbumRail).mockResolvedValue(railOf([album({ id: 'solo', albumName: 'Solo album' })], 'me'));
    render(UploadMenuButton);
    expect(getAlbumRail).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: en.upload }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'Solo album' })).toBeInTheDocument());
    expect(getAlbumRail).toHaveBeenCalledTimes(1);
  });

  it('lists albums and shared spaces as upload targets, never a collection', async () => {
    vi.mocked(getAlbumRail).mockResolvedValue(
      railOf(
        [
          album({ id: 'trips', albumName: 'Trips', kind: AlbumKind.Collection }),
          album({ id: 'iceland', albumName: 'Iceland', parentId: 'trips' }),
          album({ id: 'solo', albumName: 'Solo album' }),
          album({
            id: 'family',
            albumName: 'Family space',
            kind: AlbumKind.Space,
            albumUsers: as(AlbumUserRole.Editor),
          }),
        ],
        'me',
      ),
    );

    render(UploadMenuButton);
    await fireEvent.click(screen.getByRole('button', { name: en.upload }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'Iceland' })).toBeInTheDocument());
    expect(screen.getByRole('option', { name: 'Solo album' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Family space' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Trips' })).toBeNull();
  });

  it('never offers an album the person may only view', async () => {
    vi.mocked(getAlbumRail).mockResolvedValue(
      railOf(
        [
          album({ id: 'mine', albumName: 'Mine' }),
          album({ id: 'viewer', albumName: 'Just looking', albumUsers: as(AlbumUserRole.Viewer) }),
        ],
        'me',
      ),
    );

    render(UploadMenuButton);
    await fireEvent.click(screen.getByRole('button', { name: en.upload }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'Mine' })).toBeInTheDocument());
    expect(screen.queryByRole('option', { name: 'Just looking' })).toBeNull();
  });
});
