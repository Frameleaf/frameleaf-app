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
const account = vi.hoisted(() => ({ child: false }));
vi.mock('$lib/frameleaf/child-account', () => ({ isChildAccount: () => account.child }));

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

  it('offers a child account people, never public links (FL-2513)', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    const album = albumFactory.build({ albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
    const show = () => render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });
    const { unmount } = show();
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    unmount();

    account.child = true;
    try {
      show();
      expect(screen.queryByRole('tab')).not.toBeInTheDocument();
      expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
      expect(await screen.findByRole('option', { name: /Jamie/ })).toBeInTheDocument();
    } finally {
      account.child = false;
    }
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
    const search = screen.getByPlaceholderText('Search people and groups');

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

  it('shows whose share covers the sub-albums and turns it off, keeping the role (FL-2068)', async () => {
    sdkMock.getAlbumDescendantCount.mockResolvedValue({ count: 1 });
    sdkMock.updateAlbumUser.mockResolvedValue(undefined as never);
    const album = albumFactory.build({
      id: 'trip',
      kind: AlbumKind.Album,
      albumUsers: [
        { user: me, role: AlbumUserRole.Owner },
        { user: jamie, role: AlbumUserRole.Viewer, includeSubAlbums: true },
      ],
    });
    render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    const box = await screen.findByRole('checkbox', { name: 'Include sub-albums' });
    expect(box).toBeChecked();
    await fireEvent.click(box);

    await waitFor(() =>
      expect(sdkMock.updateAlbumUser).toHaveBeenCalledWith({
        id: 'trip',
        userId: 'jamie',
        updateAlbumUserDto: { role: AlbumUserRole.Viewer, includeSubAlbums: false },
      }),
    );
  });

  describe('household groups (FL-805)', () => {
    const sam = userAdminFactory.build({ id: 'sam', name: 'Sam', email: 'sam@example.com' });
    const familyId = '6f3b1a52-4b9d-4c1e-8a7f-2d5e9c0b1a11';
    const grandparentsId = '7a4c2b63-5cae-4d2f-9b80-3e6fad1c2b22';
    const myGroups = [
      {
        id: familyId,
        name: 'Family',
        color: 'green',
        createdAt: '',
        updatedAt: '',
        members: [
          { id: 'me', name: 'Me' },
          { id: 'jamie', name: 'Jamie' },
          { id: 'sam', name: 'Sam' },
        ],
      },
      {
        id: grandparentsId,
        name: 'Grandparents',
        color: 'orange',
        createdAt: '',
        updatedAt: '',
        members: [{ id: 'me', name: 'Me' }],
      },
    ];

    it('offers only my groups not yet sharing the album, each with its own role, and shares with the group', async () => {
      sdkMock.getMyUserGroups.mockResolvedValue(myGroups);
      sdkMock.shareAlbumWithUserGroup.mockResolvedValue(undefined as never);
      sdkMock.getAllSharedLinks.mockResolvedValue([]);
      const onChanged = vi.fn();
      const album = albumFactory.build({
        id: 'album-1',
        albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
        groups: [
          {
            id: grandparentsId,
            name: 'Grandparents',
            color: 'orange',
            role: AlbumUserRole.Viewer,
            userIds: [],
            memberUserIds: [],
          },
        ],
      });
      render(AlbumShareDialog, { album, open: true, onChanged, onLeave: vi.fn() });

      expect(await screen.findByText('Only groups you belong to appear here.')).toBeInTheDocument();
      // Grandparents already has the album, so only Family is offered
      expect(screen.queryByRole('button', { name: /^Grandparents/ })).toBeNull();
      await fireEvent.click(screen.getByRole('button', { name: /^Family/ }));

      const role = screen.getByRole('combobox', { name: 'Role for Family' });
      expect(role).toHaveValue(AlbumUserRole.Viewer);
      await fireEvent.change(role, { target: { value: AlbumUserRole.Editor } });
      expect(screen.getByText('Can also add photos, comment and react.')).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Share with Family' }));

      await waitFor(() =>
        expect(sdkMock.shareAlbumWithUserGroup).toHaveBeenCalledWith({
          id: familyId,
          albumId: 'album-1',
          userGroupAlbumDto: { role: AlbumUserRole.Editor },
        }),
      );
      expect(await screen.findByText('Family can now see this album. 2 people were added.')).toBeInTheDocument();
      expect(onChanged).toHaveBeenCalled();
    });

    it('adds nobody when everyone in the group already had the album, and says so (FL-2315)', async () => {
      sdkMock.getMyUserGroups.mockResolvedValue(myGroups);
      sdkMock.shareAlbumWithUserGroup.mockResolvedValue(undefined as never);
      sdkMock.getAllSharedLinks.mockResolvedValue([]);
      const album = albumFactory.build({
        id: 'album-1',
        albumUsers: [
          { user: me, role: AlbumUserRole.Owner },
          { user: jamie, role: AlbumUserRole.Editor },
          { user: sam, role: AlbumUserRole.Viewer },
        ],
      });
      render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

      await fireEvent.click(await screen.findByRole('button', { name: /^Family/ }));
      await fireEvent.click(screen.getByRole('button', { name: 'Share with Family' }));

      expect(
        await screen.findByText('Family can now see this album. Everyone in it already had access.'),
      ).toBeInTheDocument();
    });

    it('narrows the groups with the search, and says when I am in none', async () => {
      sdkMock.getMyUserGroups.mockResolvedValue(myGroups);
      sdkMock.getAllSharedLinks.mockResolvedValue([]);
      const album = albumFactory.build({ id: 'album-1', albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
      const { unmount } = render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

      await screen.findByRole('button', { name: /^Family/ });
      await fireEvent.input(screen.getByPlaceholderText('Search people and groups'), { target: { value: 'grand' } });
      expect(screen.queryByRole('button', { name: /^Family/ })).toBeNull();
      expect(screen.getByRole('button', { name: /^Grandparents/ })).toBeInTheDocument();
      unmount();

      sdkMock.getMyUserGroups.mockResolvedValue([]);
      render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });
      expect(
        await screen.findByText('You aren’t in any groups. An administrator can add you to one in Settings, Users.'),
      ).toBeInTheDocument();
    });

    it('offers an administrator every group, one they are not in too, as the server allows (FL-2253)', async () => {
      const { authManager } = await import('$lib/managers/auth-manager.svelte');
      authManager.user.isAdmin = true;
      try {
        const qaWalk = { ...myGroups[0], id: grandparentsId, name: 'QA walk', members: [jamie, sam] };
        sdkMock.getAllUserGroupsAdmin.mockResolvedValue([qaWalk]);
        sdkMock.shareAlbumWithUserGroup.mockResolvedValue(undefined as never);
        sdkMock.getAllSharedLinks.mockResolvedValue([]);
        const album = albumFactory.build({ id: 'album-1', albumUsers: [{ user: me, role: AlbumUserRole.Owner }] });
        const { unmount } = render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

        expect(
          await screen.findByText('As an administrator, you can share with any group, even one you aren’t in.'),
        ).toBeInTheDocument();
        expect(sdkMock.getMyUserGroups).not.toHaveBeenCalled();
        await fireEvent.input(screen.getByPlaceholderText('Search people and groups'), { target: { value: 'QA' } });
        await fireEvent.click(screen.getByRole('button', { name: /^QA walk/ }));
        await fireEvent.click(screen.getByRole('button', { name: 'Share with QA walk' }));
        await waitFor(() =>
          expect(sdkMock.shareAlbumWithUserGroup).toHaveBeenCalledWith({
            id: grandparentsId,
            albumId: 'album-1',
            userGroupAlbumDto: { role: AlbumUserRole.Viewer },
          }),
        );
        expect(await screen.findByText('QA walk can now see this album. 2 people were added.')).toBeInTheDocument();
        unmount();

        sdkMock.getAllUserGroupsAdmin.mockResolvedValue([]);
        render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });
        expect(
          await screen.findByText('There are no groups yet. You can make one in Settings, Users.'),
        ).toBeInTheDocument();
      } finally {
        authManager.user.isAdmin = false;
      }
    });

    it('lists a group under Who has access with the people who came through it “via Family”', async () => {
      sdkMock.getMyUserGroups.mockResolvedValue(myGroups);
      sdkMock.unshareAlbumWithUserGroup.mockResolvedValue(undefined as never);
      sdkMock.getAllSharedLinks.mockResolvedValue([]);
      const onChanged = vi.fn();
      const album = albumFactory.build({
        id: 'album-1',
        albumUsers: [
          { user: me, role: AlbumUserRole.Owner },
          { user: jamie, role: AlbumUserRole.Editor },
          { user: sam, role: AlbumUserRole.Viewer },
        ],
        groups: [
          {
            id: familyId,
            name: 'Family',
            color: 'green',
            role: AlbumUserRole.Editor,
            userIds: ['jamie'],
            memberUserIds: ['jamie', 'sam'],
          },
        ],
      });
      render(AlbumShareDialog, { album, open: true, onChanged, onLeave: vi.fn() });

      const access = within(await screen.findByRole('region', { name: 'Who has access' }));
      // FL-2315: Sam is in Family too, though shared with directly before
      expect(access.getByText('2 people · Jamie and Sam')).toBeInTheDocument();
      expect(access.getByText('via Family')).toHaveAttribute(
        'title',
        'Has access because they’re in Family. Remove them from the group, or remove the group, to take it away.',
      );
      // Jamie is changed only through the group; Sam was shared with directly and keeps their own row
      expect(access.queryByRole('button', { name: 'Remove Jamie' })).toBeNull();
      expect(access.getByRole('button', { name: 'Remove Sam' })).toBeInTheDocument();
      expect(access.getByRole('combobox', { name: 'Role for Family' })).toHaveValue(AlbumUserRole.Editor);

      await fireEvent.click(access.getByRole('button', { name: 'Remove Family' }));
      await waitFor(() =>
        expect(sdkMock.unshareAlbumWithUserGroup).toHaveBeenCalledWith({ id: familyId, albumId: 'album-1' }),
      );
      await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('shows a member who is not the owner the groups and “via” tags, without any controls', async () => {
      const album = albumFactory.build({
        id: 'album-1',
        albumUsers: [
          { user: jamie, role: AlbumUserRole.Owner },
          { user: me, role: AlbumUserRole.Viewer },
        ],
        groups: [
          {
            id: familyId,
            name: 'Family',
            color: 'green',
            role: AlbumUserRole.Viewer,
            userIds: ['me'],
            memberUserIds: ['me'],
          },
        ],
      });
      render(AlbumShareDialog, { album, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

      const access = within(await screen.findByRole('region', { name: 'Who has access' }));
      expect(access.getByText('via Family')).toBeInTheDocument();
      expect(access.queryByRole('button', { name: 'Remove Family' })).toBeNull();
      expect(screen.queryByText('Your groups')).toBeNull();
      expect(sdkMock.getMyUserGroups).not.toHaveBeenCalled();
    });
  });

  it('lets a shared space contributor allow their Locked items directly from the share dialog', async () => {
    sdkMock.searchUsers.mockResolvedValue([jamie]);
    sdkMock.getSharedSpaceMembers.mockResolvedValue({
      members: [{ user: me, role: AlbumUserRole.Owner, pending: false }],
    } as never);
    sdkMock.getSharedSpaceSync.mockResolvedValue({
      enabled: false,
      syncAlbums: true,
      shareLockedItems: false,
      lockedItemsShared: false,
      backfill: null,
      copies: { assetCount: 0, albumCount: 0, lockedCount: 0, editedCount: 0, cleanup: null },
    } as never);
    sdkMock.updateSharedSpaceSync.mockResolvedValue({
      enabled: false,
      syncAlbums: true,
      shareLockedItems: true,
      lockedItemsShared: false,
      backfill: null,
      copies: { assetCount: 0, albumCount: 0, lockedCount: 0, editedCount: 0, cleanup: null },
    } as never);

    const space = albumFactory.build({
      id: 'space-1',
      albumName: 'Family Space',
      kind: AlbumKind.Space,
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    render(AlbumShareDialog, { album: space, open: true, onChanged: vi.fn(), onLeave: vi.fn() });

    const toggle = await screen.findByRole('switch', { name: 'Allow my Locked items in this space' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await fireEvent.click(toggle);
    await waitFor(() =>
      expect(sdkMock.updateSharedSpaceSync).toHaveBeenCalledWith({
        id: 'space-1',
        sharedSpaceSyncUpdateDto: { shareLockedItems: true },
      }),
    );
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });
});
