import { AlbumKind, AlbumUserRole } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumTransferDialog from './AlbumTransferDialog.svelte';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'me', isAdmin: false, name: 'Me', email: 'me@example.com' }, params: {} },
}));

const me = userAdminFactory.build({ id: 'me', name: 'Me', email: 'me@example.com' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie', email: 'jamie@example.com' });
const emma = userAdminFactory.build({ id: 'emma', name: 'Emma', email: 'emma@example.com' });

describe('AlbumTransferDialog (FL-846)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getPartners.mockResolvedValue([]);
    sdkMock.transferAlbum.mockResolvedValue(undefined as never);
  });

  it('offers the members and partners by name only, and hands the album to the one chosen', async () => {
    sdkMock.getPartners.mockImplementation((({ direction }: { direction: string }) =>
      Promise.resolve(direction === 'shared-by' ? [emma] : [])) as never);
    const onTransferred = vi.fn();
    const album = albumFactory.build({
      id: 'album-1',
      albumName: 'Summer',
      kind: AlbumKind.Album,
      albumUsers: [
        { user: me, role: AlbumUserRole.Owner },
        { user: jamie, role: AlbumUserRole.Viewer },
      ],
    });
    render(AlbumTransferDialog, { album, open: true, onTransferred });

    const action = screen.getByRole('button', { name: 'Transfer ownership' });
    expect(action).toBeDisabled();
    expect(screen.getByRole('radio', { name: /Jamie/ })).toBeInTheDocument();
    expect(await screen.findByRole('radio', { name: /Emma/ })).toBeInTheDocument();
    // Members never see each other's addresses (FL-1743).
    expect(document.body.textContent).not.toContain('@example.com');
    expect(document.body.getHTML()).not.toContain('jamie@example.com');

    await fireEvent.click(screen.getByRole('radio', { name: /Emma/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Make Emma the owner' }));

    await waitFor(() =>
      expect(sdkMock.transferAlbum).toHaveBeenCalledWith({ id: 'album-1', albumTransferDto: { userId: 'emma' } }),
    );
    await waitFor(() => expect(onTransferred).toHaveBeenCalledWith('Emma'));
  });

  it('only offers a shared space to its own members, without reading partners', async () => {
    const space = albumFactory.build({
      id: 'space-1',
      albumName: 'Family',
      kind: AlbumKind.Space,
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    render(AlbumTransferDialog, { album: space, open: true });

    expect(
      await screen.findByText('Invite someone to this space first. A space can only go to one of its members.'),
    ).toBeInTheDocument();
    expect(sdkMock.getPartners).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Transfer ownership' })).toBeDisabled();
  });
});
