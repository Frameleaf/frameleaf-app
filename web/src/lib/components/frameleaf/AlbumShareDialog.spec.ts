import { AlbumKind, AlbumUserRole } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumShareDialog from './AlbumShareDialog.svelte';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'me', isAdmin: false, name: 'Me', email: 'me@example.com' }, params: {} },
}));

// Fixed emails: a generated one can contain another member's name and match the wrong row.
const me = userAdminFactory.build({ id: 'me', name: 'Me', email: 'me@example.com' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie', email: 'jamie@example.com' });

describe('AlbumShareDialog', () => {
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
    sdkMock.searchUsers.mockResolvedValue([]);
  });

  it('asks before removing a member, as the space Members panel does, then removes them', async () => {
    sdkMock.removeUserFromAlbum.mockResolvedValue(undefined as never);
    const onChanged = vi.fn();
    const space = albumFactory.build({
      id: 'space-1',
      albumName: 'Family Space',
      kind: AlbumKind.Space,
      albumUsers: [
        { user: me, role: AlbumUserRole.Owner },
        { user: jamie, role: AlbumUserRole.Editor },
      ],
    });
    render(AlbumShareDialog, { album: space, open: true, onChanged, onLeave: vi.fn() });

    await fireEvent.click(screen.getByRole('button', { name: 'Remove Jamie' }));
    expect(sdkMock.removeUserFromAlbum).not.toHaveBeenCalled();

    const confirm = within(await screen.findByRole('dialog', { name: 'Remove Jamie?' }));
    await fireEvent.click(confirm.getByRole('button', { name: 'Remove member' }));

    await waitFor(() => expect(sdkMock.removeUserFromAlbum).toHaveBeenCalledWith({ id: 'space-1', userId: 'jamie' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('lists a shared space’s unanswered invitations, never offers them again, and withdraws one at once', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    sdkMock.getSharedSpaceMembers.mockResolvedValue({
      members: [
        { user: me, role: AlbumUserRole.Owner, pending: false },
        { user: jamie, role: AlbumUserRole.Editor, pending: true },
      ],
    } as never);
    sdkMock.removeSharedSpaceInvitation.mockResolvedValue(undefined as never);
    const onChanged = vi.fn();
    const space = albumFactory.build({
      id: 'space-1',
      albumName: 'Family Space',
      kind: AlbumKind.Space,
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    render(AlbumShareDialog, { album: space, open: true, onChanged, onLeave: vi.fn() });

    const access = within(screen.getByRole('region', { name: 'Who has access' }));
    expect(await access.findByText('Invitation sent')).toBeInTheDocument();
    expect(access.getByText('Jamie')).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Jamie/ })).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'Withdraw the invitation to Jamie' }));
    await waitFor(() =>
      expect(sdkMock.removeSharedSpaceInvitation).toHaveBeenCalledWith({ id: 'space-1', userId: 'jamie' }),
    );
    await waitFor(() => expect(access.queryByText('Invitation sent')).toBeNull());
    expect(onChanged).toHaveBeenCalled();
  });

  it('keeps the people ticked and reads nothing again when the album is re-read', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    sdkMock.getAllSharedLinks.mockResolvedValue([]);
    const album = albumFactory.build({ id: 'album-1', albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
    const { rerender } = render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    await fireEvent.click(await screen.findByRole('option', { name: /Jamie/ }));
    await rerender({ album: { ...album } });

    expect(screen.getByRole('option', { name: /Jamie/ })).toHaveAttribute('aria-selected', 'true');
    expect(sdkMock.searchUsers).toHaveBeenCalledTimes(1);
  });

  it('tags the members the server says are supporters (supporter option b)', () => {
    const album = albumFactory.build({
      id: 'album-1',
      albumUsers: [
        { user: me, role: AlbumUserRole.Owner, supporter: false },
        { user: jamie, role: AlbumUserRole.Editor, supporter: true },
      ],
    });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    const rows = within(screen.getByRole('region', { name: 'Who has access' })).getAllByRole('listitem');
    expect(within(rows.find((row) => row.textContent?.includes('Jamie'))!).getByText('Supporter')).toBeInTheDocument();
    expect(within(rows.find((row) => row.textContent?.includes('You'))!).queryByText('Supporter')).toBeNull();
  });

  it('invites several people at once with one role', async () => {
    const sam = userAdminFactory.build({ id: 'sam', name: 'Sam', email: 'sam@example.com' });
    sdkMock.searchUsers.mockResolvedValue([jamie, sam]);
    sdkMock.addUsersToAlbum.mockResolvedValue(undefined as never);
    const album = albumFactory.build({ id: 'album-1', albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    const people = within(await screen.findByRole('listbox', { name: 'People to invite' }));
    expect(screen.getByRole('button', { name: 'Invite' })).toBeDisabled();
    await fireEvent.click(people.getByRole('option', { name: /^Jamie\b/ }));
    await fireEvent.click(people.getByRole('option', { name: /^Sam\b/ }));
    expect(people.getByRole('option', { name: /^Jamie\b/ })).toHaveAttribute('aria-selected', 'true');

    await fireEvent.click(screen.getByRole('button', { name: 'Invite 2 people' }));
    await waitFor(() =>
      expect(sdkMock.addUsersToAlbum).toHaveBeenCalledWith({
        id: 'album-1',
        addUsersDto: {
          albumUsers: [
            { userId: 'jamie', role: AlbumUserRole.Editor },
            { userId: 'sam', role: AlbumUserRole.Editor },
          ],
        },
      }),
    );
  });

  it('never shows an address in the invite list, and finds one only when it is typed in full (FL-1870)', async () => {
    const sam = userAdminFactory.build({ id: 'sam', name: 'Sam', email: 'sam@example.com' });
    sdkMock.searchUsers.mockResolvedValue([jamie, sam]);
    const album = albumFactory.build({ id: 'album-1', albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    const list = await screen.findByRole('listbox', { name: 'People to invite' });
    expect(list.textContent).not.toContain('@example.com');
    const search = screen.getByPlaceholderText('Search by name or email');

    // Part of an address narrows nothing down: it matches no one.
    await fireEvent.input(search, { target: { value: '@example' } });
    expect(within(list).queryAllByRole('option')).toHaveLength(0);
    await fireEvent.input(search, { target: { value: 'sam@example.com' } });
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    expect(within(list).getByRole('option', { name: /^Sam\b/ })).toBeInTheDocument();
    expect(list.textContent).not.toContain('@example.com');
  });

  it("lists this album's public links with copy, edit and delete, and still offers another", async () => {
    const album = albumFactory.build({
      id: 'album-1',
      albumName: 'Summer',
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    sdkMock.getAllSharedLinks.mockResolvedValue([
      { id: 'link-1', key: 'abc', slug: 'summer', album, assets: [], createdAt: new Date().toISOString() } as never,
    ]);
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    // FL-1812: the links are the Link tab, which carries their number
    const tab = await screen.findByRole('tab', { name: 'Link (1)' });
    expect(screen.getByRole('tab', { name: 'People' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('list', { name: 'Public links' })).toBeNull();
    await fireEvent.click(tab);
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: 'Who has access' })).toBeNull();

    const links = within(await screen.findByRole('list', { name: 'Public links' }));
    expect(sdkMock.getAllSharedLinks).toHaveBeenCalledWith({ albumId: 'album-1' });
    expect(links.getByText('/s/summer')).toBeInTheDocument();
    expect(links.getByRole('button', { name: 'Copy link /s/summer' })).toBeInTheDocument();
    expect(links.getByRole('button', { name: 'Edit link /s/summer' })).toBeInTheDocument();
    expect(links.getByRole('button', { name: 'Delete link /s/summer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create another link' })).toBeInTheDocument();
  });

  it('opens on People with the cursor in the invite field, and the arrow keys change tab', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    sdkMock.getAllSharedLinks.mockResolvedValue([]);
    const album = albumFactory.build({ id: 'album-1', albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Invite someone' })).toHaveFocus());
    // no links yet: the tab has no number
    const link = screen.getByRole('tab', { name: 'Link' });
    const people = screen.getByRole('tab', { name: 'People' });
    people.focus();
    await fireEvent.keyDown(people, { key: 'ArrowRight' });
    expect(link).toHaveAttribute('aria-selected', 'true');
    expect(link).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Create link' })).toBeInTheDocument();
    await fireEvent.keyDown(link, { key: 'ArrowLeft' });
    expect(people).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('searchbox', { name: 'Invite someone' })).toBeInTheDocument();
  });

  it('shows someone who is not the owner the members only, without tabs', () => {
    const album = albumFactory.build({
      id: 'album-1',
      albumUsers: [
        { user: jamie, role: AlbumUserRole.Owner },
        { user: me, role: AlbumUserRole.Viewer },
      ],
    });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('region', { name: 'Who has access' })).toBeInTheDocument();
  });

  it('offers an Include sub-albums toggle (default off) when the album has sub-albums and sends it on invite', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    sdkMock.getAlbumDescendantCount.mockResolvedValue({ count: 3 });
    sdkMock.addUsersToAlbum.mockResolvedValue({} as never);
    const album = albumFactory.build({
      id: 'collection-1',
      kind: AlbumKind.Collection,
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    const toggle = await screen.findByRole('switch', { name: /Include sub-albums/ });
    expect(toggle).not.toBeChecked();

    await fireEvent.click(toggle);
    expect(toggle).toBeChecked();

    await fireEvent.click(screen.getByRole('option', { name: /Jamie/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Invite' }));

    await waitFor(() =>
      expect(sdkMock.addUsersToAlbum).toHaveBeenCalledWith({
        id: 'collection-1',
        addUsersDto: {
          albumUsers: [{ userId: 'jamie', role: AlbumUserRole.Editor }],
          includeSubAlbums: true,
        },
      }),
    );
  });

  it('hides the Include sub-albums toggle when the album has no sub-albums', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    sdkMock.getAlbumDescendantCount.mockResolvedValue({ count: 0 });
    const album = albumFactory.build({
      id: 'album-leaf',
      kind: AlbumKind.Album,
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    await screen.findByRole('option', { name: /Jamie/ });
    expect(screen.queryByRole('switch', { name: /Include sub-albums/ })).toBeNull();
  });
});
