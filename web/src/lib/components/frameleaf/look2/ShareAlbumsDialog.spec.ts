import { AlbumUserRole } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import ShareAlbumsDialog from './ShareAlbumsDialog.svelte';

vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { user: { id: 'me' }, params: {} } }));

describe('ShareAlbumsDialog (FL-2485)', () => {
  const lake = albumFactory.build({ id: 'lake', albumName: 'Lake' });
  const snow = albumFactory.build({ id: 'snow', albumName: 'Snow' });
  const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie' });

  beforeEach(() => {
    vi.clearAllMocks();
    addMessages('dev', en);
    sdkMock.searchUsers.mockResolvedValue([jamie]);
  });

  it('makes one space with the albums and the people, then offers the link', async () => {
    const made = albumFactory.build({ id: 'space' });
    sdkMock.createSharedSpace.mockResolvedValue(made);
    const onMade = vi.fn();
    render(ShareAlbumsDialog, { props: { albums: [lake, snow], left: 1, open: true, onMade } });

    expect(screen.getByText(/Albums left out: 1\./)).toBeInTheDocument();
    await fireEvent.click(await screen.findByRole('checkbox', { name: /Jamie/ }));
    await fireEvent.click(screen.getByRole('button', { name: en.share }));

    await waitFor(() => expect(onMade).toHaveBeenCalledWith(made, true));
    expect(sdkMock.createSharedSpace).toHaveBeenCalledTimes(1);
    expect(sdkMock.createSharedSpace).toHaveBeenCalledWith({
      sharedSpaceCreateDto: {
        albumName: 'Lake and Snow',
        albumIds: ['lake', 'snow'],
        albumUsers: [{ userId: 'jamie', role: AlbumUserRole.Viewer }],
      },
    });
  });

  it('asks for a link or somebody to invite before it shares', async () => {
    render(ShareAlbumsDialog, { props: { albums: [lake, snow], open: true, onMade: vi.fn() } });
    const share = screen.getByRole('button', { name: en.share });
    expect(share).toBeEnabled();
    await fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(`^${en.frameleaf_albums_create_link}`) }));
    expect(share).toBeDisabled();
  });

  it('stays open and makes no link when the server refuses', async () => {
    sdkMock.createSharedSpace.mockRejectedValue(new Error('no'));
    const onMade = vi.fn();
    render(ShareAlbumsDialog, { props: { albums: [lake, snow], open: true, onMade } });
    await fireEvent.click(screen.getByRole('button', { name: en.share }));
    await waitFor(() => expect(screen.getByRole('button', { name: en.share })).toBeEnabled());
    expect(onMade).not.toHaveBeenCalled();
  });
});
