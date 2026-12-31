import {
  addUsersToAlbum,
  getMyUserGroups,
  getRecipientGroups,
  getSharedSpaceSync,
  removeSharedSpaceSyncedCopies,
  shareAlbumWithUserGroup,
  removeSharedSpaceInvitation,
  removeUserFromAlbum,
  searchUsers,
  updateAlbumUser,
  updateSharedSpaceSettings,
  updateSharedSpaceSync,
  AlbumKind,
  AlbumUserRole,
  type SharedSpaceMemberResponseDto,
  type UserResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import { albumFactory } from '@test-data/factories/album-factory';
import en from '../../../../../i18n/en.json';
import SharedSpaceMembers from './SharedSpaceMembers.svelte';

vi.mock('$lib/utils');
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  addUsersToAlbum: vi.fn(),
  getRecipientGroups: vi.fn(),
  createRecipientGroup: vi.fn(),
  updateRecipientGroup: vi.fn(),
  deleteRecipientGroup: vi.fn(),
  removeSharedSpaceInvitation: vi.fn(),
  removeUserFromAlbum: vi.fn(),
  searchUsers: vi.fn(),
  updateAlbumUser: vi.fn(),
  updateSharedSpaceSettings: vi.fn(),
  getMyUserGroups: vi.fn(),
  getSharedSpaceSync: vi.fn(),
  updateSharedSpaceSync: vi.fn(),
  removeSharedSpaceSyncedCopies: vi.fn(),
  shareAlbumWithUserGroup: vi.fn(),
  unshareAlbumWithUserGroup: vi.fn(),
}));

const pin = vi.hoisted(() => ({ entered: true }));
vi.mock('$lib/frameleaf/locked-access', async (original) => ({
  ...(await original<object>()),
  withPinIfAsked: async (work: () => Promise<unknown>) => pin.entered && (await work(), true),
}));
let signedInId = 'ada';
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    get user() {
      return { id: signedInId, name: 'Signed in', email: 'signed-in@example.com', isAdmin: false };
    },
    params: {},
  },
}));

const user = (id: string, name: string): UserResponseDto =>
  ({
    id,
    name,
    email: `${id}@example.com`,
    profileImagePath: '',
    avatarColor: 'primary',
    profileChangedAt: '',
  }) as unknown as UserResponseDto;

const ada = user('ada', 'Ada');
const bo = user('bo', 'Bo');
const cy = user('cy', 'Cy');

const space = albumFactory.build({
  id: 'space-1',
  albumName: 'Family Space',
  kind: AlbumKind.Space,
  albumUsers: [
    { user: ada, role: AlbumUserRole.Owner },
    { user: bo, role: AlbumUserRole.Editor },
  ],
});

const members: SharedSpaceMemberResponseDto[] = [
  { user: ada, role: AlbumUserRole.Owner, pending: false },
  { user: bo, role: AlbumUserRole.Editor, pending: false },
  { user: cy, role: AlbumUserRole.Viewer, pending: true, invitedAt: '2026-09-20T00:00:00.000Z' },
];

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  signedInId = 'ada';
  pin.entered = true;
  addMessages('dev', en);
  vi.mocked(searchUsers).mockResolvedValue([]);
  vi.mocked(getRecipientGroups).mockResolvedValue([]);
  vi.mocked(getMyUserGroups).mockResolvedValue([]);
  vi.mocked(removeSharedSpaceInvitation).mockResolvedValue(undefined as never);
  vi.mocked(removeUserFromAlbum).mockResolvedValue(undefined as never);
  vi.mocked(getSharedSpaceSync).mockResolvedValue({
    enabled: false,
    syncAlbums: true,
    shareLockedItems: false,
    lockedItemsShared: false,
    backfill: null,
    copies: { assetCount: 0, albumCount: 0, lockedCount: 0, editedCount: 0, cleanup: null },
  });
});

describe('SharedSpaceMembers', () => {
  it('lists members and marks the invitation nobody has answered', () => {
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('Bo')).toBeInTheDocument();
    expect(screen.getByText('Cy')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_spaces_member_pending)).toBeInTheDocument();
  });

  it('tags the members the server says are supporters, pending invitees included (supporter option b)', () => {
    render(SharedSpaceMembers, {
      space,
      members: members.map((member) => ({ ...member, supporter: member.user.id !== ada.id })),
      onChanged: vi.fn(),
    });

    const row = (name: string) => screen.getByText(name).closest('li')!;
    expect(row('Ada')).not.toHaveTextContent('Supporter');
    expect(row('Bo')).toHaveTextContent('Supporter');
    expect(row('Cy')).toHaveTextContent('Supporter');
  });

  it('gives the owner the invite control and a role menu for everyone but themselves', () => {
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    expect(screen.getByRole('button', { name: en.frameleaf_spaces_invite })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Role for Bo' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Role for Ada' })).toBeNull();
  });

  it('offers an editor neither the invite control nor a role menu, only their own leave', () => {
    signedInId = 'bo';
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    expect(screen.queryByRole('button', { name: en.frameleaf_spaces_invite })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('button', { name: en.frameleaf_spaces_leave })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Cy from this shared space' })).toBeNull();
  });

  it('changes a role through the album endpoint', async () => {
    vi.mocked(updateAlbumUser).mockResolvedValue(undefined as never);
    const onChanged = vi.fn();
    render(SharedSpaceMembers, { space, members, onChanged });

    await fireEvent.change(screen.getByRole('combobox', { name: 'Role for Bo' }), {
      target: { value: AlbumUserRole.Viewer },
    });

    await waitFor(() =>
      expect(updateAlbumUser).toHaveBeenCalledWith({
        id: 'space-1',
        userId: 'bo',
        updateAlbumUserDto: { role: AlbumUserRole.Viewer },
      }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('shows the role the member still has when a role change is refused', async () => {
    vi.mocked(updateAlbumUser).mockRejectedValue(new Error('403'));
    const onChanged = vi.fn();
    render(SharedSpaceMembers, { space, members, onChanged });
    const select = screen.getByRole('combobox', { name: 'Role for Bo' });

    await fireEvent.change(select, { target: { value: AlbumUserRole.Viewer } });

    await waitFor(() => expect(updateAlbumUser).toHaveBeenCalled());
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(select).toHaveValue(AlbumUserRole.Editor);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('withdraws an invitation through its own endpoint, never the remove-member one', async () => {
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    await fireEvent.click(screen.getByRole('button', { name: 'Withdraw the invitation to Cy' }));

    await waitFor(() => expect(removeSharedSpaceInvitation).toHaveBeenCalledWith({ id: 'space-1', userId: 'cy' }));
    expect(removeUserFromAlbum).not.toHaveBeenCalled();
  });

  it('asks in the Frameleaf dialog before removing a member, then removes through the album endpoint', async () => {
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    await fireEvent.click(screen.getByRole('button', { name: 'Remove Bo from this shared space' }));
    expect(removeUserFromAlbum).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Remove Bo?' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_album_remove_member_confirm }));

    await waitFor(() => expect(removeUserFromAlbum).toHaveBeenCalledWith({ id: 'space-1', userId: 'bo' }));
    expect(removeSharedSpaceInvitation).not.toHaveBeenCalled();
  });

  it('asks with the leave copy before an editor leaves', async () => {
    signedInId = 'bo';
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_leave }));
    expect(removeUserFromAlbum).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Leave “Family Space”?' })).toBeInTheDocument();

    // The roster's own Leave and the dialog's confirm share the design's label; the confirm is the last.
    await fireEvent.click(screen.getAllByRole('button', { name: 'Leave shared space' }).at(-1)!);
    // Leaving is the shared leave action (the server's own "remove myself"), and it alone navigates.
    await waitFor(() => expect(removeUserFromAlbum).toHaveBeenCalledWith({ id: 'space-1', userId: 'me' }));
    await waitFor(() => expect(goto).toHaveBeenCalledTimes(1));
    expect(goto).toHaveBeenCalledWith('/sharing');
  });

  it('never offers the owner role, and names roles as the design does', async () => {
    render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

    const options = [...screen.getByRole('combobox', { name: 'Role for Bo' }).querySelectorAll('option')].map(
      (option) => option.textContent,
    );
    expect(options).toEqual(['Editor', 'Viewer']);
  });

  it('invites one person from the prototype’s searchable list with the chosen role', async () => {
    const dee = user('dee', 'Dee');
    vi.mocked(searchUsers).mockResolvedValue([ada, bo, cy, dee]);
    vi.mocked(addUsersToAlbum).mockResolvedValue(space);
    const onChanged = vi.fn();
    render(SharedSpaceMembers, { space, members, onChanged });

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_invite }));
    const people = await screen.findByRole('listbox', { name: 'People to invite' });
    // Everyone already in the space or invited is not offered again.
    expect(
      within(people)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual([expect.stringContaining('Dee')]);
    const invite = screen.getByRole('button', { name: /^Invite$/ });
    expect(invite).toBeDisabled();

    await fireEvent.click(within(people).getByRole('option', { name: /Dee/ }));
    await fireEvent.change(screen.getAllByRole('combobox', { name: 'Role' })[0], {
      target: { value: AlbumUserRole.Viewer },
    });
    await fireEvent.click(invite);

    await waitFor(() =>
      expect(addUsersToAlbum).toHaveBeenCalledWith({
        id: 'space-1',
        addUsersDto: { albumUsers: [{ userId: 'dee', role: AlbumUserRole.Viewer }] },
      }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  describe('named recipient shortcuts (FL-55)', () => {
    const dee = user('dee', 'Dee');
    const eve = user('eve', 'Eve');
    const family = {
      id: 'group-1',
      name: 'Family',
      users: [bo, cy, dee, eve],
      createdAt: '2026-09-20T00:00:00.000Z',
      updatedAt: '2026-09-20T00:00:00.000Z',
    };

    it('reviews a group before inviting, leaving out anyone already involved, and shares no group name', async () => {
      vi.mocked(searchUsers).mockResolvedValue([ada, bo, cy, dee, eve]);
      vi.mocked(getRecipientGroups).mockResolvedValue([family]);
      vi.mocked(addUsersToAlbum).mockResolvedValue(space);
      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_invite }));
      await fireEvent.click(await screen.findByRole('button', { name: 'Invite Family, 4 people' }));

      // Nothing is sent by applying the group: a review sheet lists who it would invite.
      expect(addUsersToAlbum).not.toHaveBeenCalled();
      const sheet = within(await screen.findByRole('dialog', { name: 'Invite “Family”' }));
      expect(sheet.getByRole('checkbox', { name: /Bo/ })).toBeDisabled();
      expect(sheet.getByRole('checkbox', { name: /Cy/ })).toBeDisabled();
      expect(sheet.getByRole('checkbox', { name: /Dee/ })).toBeChecked();
      expect(sheet.getByRole('checkbox', { name: /Eve/ })).toBeChecked();

      await fireEvent.click(sheet.getByRole('checkbox', { name: /Eve/ }));
      await fireEvent.click(sheet.getByRole('button', { name: 'Send 1 invitation' }));

      await waitFor(() =>
        expect(addUsersToAlbum).toHaveBeenCalledWith({
          id: 'space-1',
          addUsersDto: { albumUsers: [{ userId: 'dee', role: AlbumUserRole.Editor }] },
        }),
      );
      // The invitation is the ordinary one: no group or group name travels with it.
      expect(JSON.stringify(vi.mocked(addUsersToAlbum).mock.calls)).not.toContain('Family');
    });

    it('keeps the review sheet open with the same people picked when sending fails', async () => {
      vi.mocked(searchUsers).mockResolvedValue([ada, bo, cy, dee, eve]);
      vi.mocked(getRecipientGroups).mockResolvedValue([family]);
      vi.mocked(addUsersToAlbum).mockRejectedValue(new Error('offline'));
      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_invite }));
      await fireEvent.click(await screen.findByRole('button', { name: 'Invite Family, 4 people' }));
      const sheet = within(await screen.findByRole('dialog', { name: 'Invite “Family”' }));
      await fireEvent.click(sheet.getByRole('checkbox', { name: /Eve/ }));
      await fireEvent.click(sheet.getByRole('button', { name: 'Send 1 invitation' }));

      await waitFor(() => expect(addUsersToAlbum).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('dialog', { name: 'Invite “Family”' })).toBeInTheDocument();
      expect(sheet.getByRole('checkbox', { name: /Dee/ })).toBeChecked();
      expect(sheet.getByRole('checkbox', { name: /Eve/ })).not.toBeChecked();
      expect(sheet.getByRole('button', { name: 'Send 1 invitation' })).toBeEnabled();
    });

    it('offers the shortcuts to the owner only', () => {
      signedInId = 'bo';
      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });
      expect(screen.queryByRole('button', { name: en.frameleaf_spaces_invite })).toBeNull();
      expect(getRecipientGroups).not.toHaveBeenCalled();
    });
  });

  describe('household groups (FL-805)', () => {
    const familyId = '6f3b1a52-4b9d-4c1e-8a7f-2d5e9c0b1a11';
    const shared = {
      ...space,
      groups: [
        {
          id: familyId,
          name: 'Family',
          color: 'green',
          role: AlbumUserRole.Editor,
          userIds: ['bo'],
          memberUserIds: ['bo'],
        },
      ],
    };

    it('tags who came through a group “via Family”, and leaves their role and removal to the group', async () => {
      vi.mocked(shareAlbumWithUserGroup).mockResolvedValue(undefined as never);
      const onChanged = vi.fn();
      render(SharedSpaceMembers, { space: shared, members, onChanged });

      const bo = screen.getByText('Bo').closest('li')!;
      expect(within(bo).getByText('via Family')).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Role for Bo' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Remove Bo from this shared space' })).toBeNull();
      expect(screen.getByText('1 person · Bo')).toBeInTheDocument();

      await fireEvent.change(screen.getByRole('combobox', { name: 'Role for Family' }), {
        target: { value: AlbumUserRole.Viewer },
      });
      await waitFor(() =>
        expect(shareAlbumWithUserGroup).toHaveBeenCalledWith({
          id: familyId,
          albumId: 'space-1',
          userGroupAlbumDto: { role: AlbumUserRole.Viewer },
        }),
      );
      await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('invites one of my groups from the invite panel', async () => {
      vi.mocked(getMyUserGroups).mockResolvedValue([
        {
          id: familyId,
          name: 'Family',
          color: 'green',
          createdAt: '',
          updatedAt: '',
          members: [
            { id: 'ada', name: 'Ada' },
            { id: 'dee', name: 'Dee' },
          ],
        },
      ]);
      vi.mocked(shareAlbumWithUserGroup).mockResolvedValue(undefined as never);
      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_invite }));
      await fireEvent.click(await screen.findByRole('button', { name: /^Family/ }));
      await fireEvent.click(screen.getByRole('button', { name: 'Share with Family' }));

      await waitFor(() =>
        expect(shareAlbumWithUserGroup).toHaveBeenCalledWith({
          id: familyId,
          albumId: 'space-1',
          userGroupAlbumDto: { role: AlbumUserRole.Viewer },
        }),
      );
      expect(await screen.findByText('Family is invited to this space. 1 person was invited.')).toBeInTheDocument();
    });

    it('shows a member the “via” tag without any group controls', () => {
      signedInId = 'bo';
      render(SharedSpaceMembers, { space: shared, members, onChanged: vi.fn() });

      expect(screen.getByText('via Family')).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Role for Family' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Remove Family' })).toBeNull();
    });
  });

  describe('Show in my memories (FL-829)', () => {
    it('gives every member, owner or not, their own switch under Just for you', () => {
      signedInId = 'bo';
      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

      expect(screen.getByText('Just for you')).toBeInTheDocument();
      const toggle = screen.getByRole('switch', { name: 'Show in my memories' });
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      expect(
        screen.getByText(
          'Photos from Family Space can appear in your Memories, marked “In Family Space”. This changes only your memories.',
        ),
      ).toBeInTheDocument();
    });

    it('says the space stays out of their memories when it is off', () => {
      render(SharedSpaceMembers, { space, members, includeInMemories: false, onChanged: vi.fn() });

      expect(screen.getByRole('switch', { name: 'Show in my memories' })).toHaveAttribute('aria-checked', 'false');
      expect(
        screen.getByText('Family Space stays out of your Memories. Other members choose for themselves.'),
      ).toBeInTheDocument();
    });

    it("changes only the member's own switch, then reloads", async () => {
      signedInId = 'bo';
      const onChanged = vi.fn();
      vi.mocked(updateSharedSpaceSettings).mockResolvedValue({ members } as never);
      render(SharedSpaceMembers, { space, members, onChanged });

      await fireEvent.click(screen.getByRole('switch', { name: 'Show in my memories' }));

      await waitFor(() =>
        expect(updateSharedSpaceSettings).toHaveBeenCalledWith({
          id: 'space-1',
          sharedSpaceSettingsDto: { includeInMemories: false },
        }),
      );
      await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });
  });

  describe('Sync to my library', () => {
    it('lets any accepted member enable library sync and toggle album sync', async () => {
      signedInId = 'bo';
      vi.mocked(updateSharedSpaceSync).mockResolvedValue({
        enabled: true,
        syncAlbums: true,
        shareLockedItems: false,
        lockedItemsShared: false,
        backfill: { state: 'done' as never, total: 5, done: 5 },
        copies: { assetCount: 5, albumCount: 2, lockedCount: 0, editedCount: 0, cleanup: null },
      });

      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

      const syncSwitch = screen.getByRole('switch', { name: en.frameleaf_spaces_sync_to_library });
      expect(syncSwitch).toHaveAttribute('aria-checked', 'false');

      await fireEvent.click(syncSwitch);

      await waitFor(() =>
        expect(updateSharedSpaceSync).toHaveBeenCalledWith({
          id: 'space-1',
          sharedSpaceSyncUpdateDto: { enabled: true },
        }),
      );

      const albumsSwitch = await screen.findByRole('switch', { name: en.frameleaf_spaces_sync_albums });
      expect(albumsSwitch).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText('5 synced items · 2 synced albums in your library')).toBeInTheDocument();

      vi.mocked(updateSharedSpaceSync).mockResolvedValue({
        enabled: true,
        syncAlbums: false,
        shareLockedItems: false,
        lockedItemsShared: false,
        backfill: { state: 'done' as never, total: 5, done: 5 },
        copies: { assetCount: 5, albumCount: 2, lockedCount: 0, editedCount: 0, cleanup: null },
      });

      await fireEvent.click(albumsSwitch);
      await waitFor(() =>
        expect(updateSharedSpaceSync).toHaveBeenCalledWith({
          id: 'space-1',
          sharedSpaceSyncUpdateDto: { enabled: true, syncAlbums: false },
        }),
      );
    });

    it('leaves “Locked items” off when the PIN it needs is not given (FL-2512)', async () => {
      signedInId = 'bo';
      const sync = {
        enabled: true,
        syncAlbums: true,
        shareLockedItems: true,
        lockedItemsShared: false,
        backfill: null,
        copies: { assetCount: 0, albumCount: 0, lockedCount: 0, editedCount: 0, cleanup: null },
      };
      vi.mocked(updateSharedSpaceSync).mockResolvedValue(sync);
      render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });
      const toggle = screen.getByRole('switch', { name: en.frameleaf_spaces_sync_share_locked });
      pin.entered = false;
      await fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeEnabled());
      expect(updateSharedSpaceSync).not.toHaveBeenCalled();
      expect(toggle).toHaveAttribute('aria-checked', 'false');

      pin.entered = true;
      await fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
      expect(updateSharedSpaceSync).toHaveBeenCalledWith({
        id: 'space-1',
        sharedSpaceSyncUpdateDto: { shareLockedItems: true },
      });
    });

    it('opens the remove synced copies confirmation dialog and triggers cleanup', async () => {
      signedInId = 'bo';
      vi.mocked(removeSharedSpaceSyncedCopies).mockResolvedValue({
        enabled: false,
        syncAlbums: true,
        shareLockedItems: false,
        lockedItemsShared: false,
        backfill: null,
        copies: {
          assetCount: 4,
          albumCount: 1,
          lockedCount: 0,
          editedCount: 0,
          cleanup: { state: 'done' as never, total: 4, done: 4 },
        },
      });
      render(SharedSpaceMembers, {
        space,
        members,
        sync: {
          enabled: true,
          syncAlbums: true,
          shareLockedItems: false,
          lockedItemsShared: false,
          backfill: { state: 'done' as never, total: 4, done: 4 },
          copies: { assetCount: 4, albumCount: 1, lockedCount: 0, editedCount: 0, cleanup: null },
        },
        onChanged: vi.fn(),
      });

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_sync_remove_copies }));
      const dialog = await screen.findByRole('dialog');
      await fireEvent.click(within(dialog).getByRole('button', { name: en.frameleaf_spaces_sync_remove_copies }));

      await waitFor(() => expect(removeSharedSpaceSyncedCopies).toHaveBeenCalledWith({ id: 'space-1' }));
    });

    it('shows the Share my Locked items toggle to contributors and hides it from viewers', async () => {
      signedInId = 'bo'; // Editor
      vi.mocked(updateSharedSpaceSync).mockResolvedValue({
        enabled: false,
        syncAlbums: true,
        shareLockedItems: true,
        lockedItemsShared: false,
        backfill: null,
        copies: { assetCount: 0, albumCount: 0, lockedCount: 0, editedCount: 0, cleanup: null },
      });
      const { unmount } = render(SharedSpaceMembers, { space, members, onChanged: vi.fn() });

      const lockedSwitch = screen.getByRole('switch', { name: en.frameleaf_spaces_sync_share_locked });
      expect(lockedSwitch).toHaveAttribute('aria-checked', 'false');
      await fireEvent.click(lockedSwitch);
      await waitFor(() =>
        expect(updateSharedSpaceSync).toHaveBeenCalledWith({
          id: 'space-1',
          sharedSpaceSyncUpdateDto: { shareLockedItems: true },
        }),
      );
      unmount();

      // Viewer does not see the contributor Locked-sync toggle.
      signedInId = 'viewer-1';
      render(SharedSpaceMembers, {
        space,
        members: [...members, { user: user('viewer-1', 'Val'), role: AlbumUserRole.Viewer, pending: false }],
        onChanged: vi.fn(),
      });
      expect(screen.queryByRole('switch', { name: en.frameleaf_spaces_sync_share_locked })).toBeNull();
    });
  });
});
