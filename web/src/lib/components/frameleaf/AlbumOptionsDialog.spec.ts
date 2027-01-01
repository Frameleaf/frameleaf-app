import { AlbumKind, AlbumUserRole } from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { ensureLockedPin } from '$lib/frameleaf/locked-access';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumOptionsDialog from './AlbumOptionsDialog.svelte';

vi.mock('$lib/frameleaf/locked-access', () => ({
  ensureLockedPin: vi.fn().mockResolvedValue(true),
  prepareAlbumLock: vi.fn(),
  undoAlbumLocks: vi.fn(),
}));

describe('AlbumOptionsDialog lock switch', () => {
  const me = userAdminFactory.build();
  const albumWith = (role: AlbumUserRole, overrides: { kind?: AlbumKind; isLocked?: boolean } = {}) =>
    albumFactory.build({
      kind: AlbumKind.Album,
      isLocked: false,
      albumUsers: [{ user: me, role }],
      ...overrides,
    });

  beforeEach(() => authManager.setUser(me));
  afterEach(() => {
    cleanup();
    authManager.reset();
  });

  it('lets the owner lock the album', async () => {
    const album = albumWith(AlbumUserRole.Owner);
    sdkMock.updateAlbumInfo.mockResolvedValue({ ...album, isLocked: true });
    render(AlbumOptionsDialog, { album, open: true, onUpdated: vi.fn() });

    await fireEvent.click(screen.getByRole('switch', { name: /frameleaf_album_options_locked/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: album.id,
        updateAlbumDto: expect.objectContaining({ isLocked: true }),
      }),
    );
  });

  it('does not lock the album when the person will not set a PIN (FL-2107)', async () => {
    vi.mocked(ensureLockedPin).mockResolvedValueOnce(false);
    sdkMock.updateAlbumInfo.mockClear();
    const onUpdated = vi.fn();
    render(AlbumOptionsDialog, { album: albumWith(AlbumUserRole.Owner), open: true, onUpdated });

    await fireEvent.click(screen.getByRole('switch', { name: /frameleaf_album_options_locked/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'save' })).toBeEnabled());
    expect(sdkMock.updateAlbumInfo).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it('hides the switch from editors and never sends it', async () => {
    const album = albumWith(AlbumUserRole.Editor);
    sdkMock.updateAlbumInfo.mockResolvedValue(album);
    render(AlbumOptionsDialog, { album, open: true, onUpdated: vi.fn() });

    expect(screen.queryByRole('switch', { name: /frameleaf_album_options_locked/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(sdkMock.updateAlbumInfo).toHaveBeenCalled());
    expect(sdkMock.updateAlbumInfo.mock.calls[0][0].updateAlbumDto).not.toHaveProperty('isLocked');
  });

  it('hides the lock switch on shared spaces and collections unless already locked', () => {
    render(AlbumOptionsDialog, {
      album: albumWith(AlbumUserRole.Owner, { kind: AlbumKind.Space }),
      open: true,
      onUpdated: vi.fn(),
    });
    expect(screen.queryByRole('switch', { name: /frameleaf_album_options_locked/ })).toBeNull();
    cleanup();

    render(AlbumOptionsDialog, {
      album: albumWith(AlbumUserRole.Owner, { kind: AlbumKind.Collection }),
      open: true,
      onUpdated: vi.fn(),
    });
    expect(screen.queryByRole('switch', { name: /frameleaf_album_options_locked/ })).toBeNull();
    cleanup();

    render(AlbumOptionsDialog, {
      album: albumWith(AlbumUserRole.Owner, { kind: AlbumKind.Space, isLocked: true }),
      open: true,
      onUpdated: vi.fn(),
    });
    expect(screen.getByRole('switch', { name: /frameleaf_album_options_locked/ })).toBeChecked();
  });
});
