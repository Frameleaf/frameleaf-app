import { AlbumUserRole, type UserAdminResponseDto, type UserGroupResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import UserGroupDetail from './UserGroupDetail.svelte';
import UserGroupsSection from './UserGroupsSection.svelte';

const navigation = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto: navigation.goto }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'taylor', isAdmin: true, name: 'Taylor' }, params: {} },
}));

const account = (id: string, name: string, isAdmin = false) =>
  ({
    id,
    name,
    email: `${id}@example.test`,
    isAdmin,
    deletedAt: null,
    profileImagePath: '',
    avatarColor: 'blue',
    profileChangedAt: '2026-01-01T00:00:00.000Z',
  }) as unknown as UserAdminResponseDto;

const taylor = account('taylor', 'Taylor', true);
const morgan = account('morgan', 'Morgan');
const emma = account('emma', 'Emma');
const alex = account('alex', 'Alex');
const ruth = account('ruth', 'Grandma Ruth');
const users = [taylor, morgan, emma, alex, ruth];

const FAMILY = '6f3b1a52-4b9d-4c1e-8a7f-2d5e9c0b1a11';
const KIDS = '7a4c2b63-5cae-4d2f-9b80-3e6fad1c2b22';

const group = (overrides: Partial<UserGroupResponseDto>): UserGroupResponseDto => ({
  id: FAMILY,
  name: 'Family',
  color: 'green',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  members: [],
  albums: [],
  ...overrides,
});

const family = group({
  members: [
    { id: 'taylor', name: 'Taylor' },
    { id: 'morgan', name: 'Morgan' },
    { id: 'emma', name: 'Emma' },
    { id: 'alex', name: 'Alex' },
  ],
  albums: [
    {
      albumId: 'a1',
      albumName: 'Summer at the lake',
      isSpace: false,
      role: AlbumUserRole.Editor,
      sharedByName: 'Taylor',
      assetCount: 412,
      albumThumbnailAssetId: 'cover-lake',
    },
    {
      albumId: 's1',
      albumName: 'Family recipes',
      isSpace: true,
      role: AlbumUserRole.Editor,
      sharedByName: 'Morgan',
      assetCount: 86,
      albumThumbnailAssetId: 'cover-recipes',
    },
    {
      albumId: 'a2',
      albumName: 'Alex growing up',
      isSpace: false,
      role: AlbumUserRole.Viewer,
      sharedByName: 'Taylor',
      assetCount: 1,
      albumThumbnailAssetId: null,
    },
  ],
});
const kids = group({
  id: KIDS,
  name: 'Kids',
  color: 'blue',
  members: [
    { id: 'emma', name: 'Emma' },
    { id: 'alex', name: 'Alex' },
  ],
});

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
  navigation.goto.mockResolvedValue(undefined);
});

describe('Groups on Settings › Users (FL-805)', () => {
  it('lists each group with its people by name and how much is shared, and opens one', async () => {
    sdkMock.getAllUserGroupsAdmin.mockResolvedValue([kids, family]);
    render(UserGroupsSection, { users });

    expect(await screen.findByText('Family')).toBeInTheDocument();
    expect(screen.getByText('4 people · Taylor, Morgan and 2 others')).toBeInTheDocument();
    expect(screen.getByText('3 shared')).toBeInTheDocument();
    expect(screen.getByText('2 people · Emma and Alex')).toBeInTheDocument();
    expect(screen.getByText('Nothing shared')).toBeInTheDocument();
    // members by name only: an address never shows in a group
    expect(document.body.textContent).not.toContain('@example.test');

    await fireEvent.click(screen.getByRole('button', { name: 'Open Family' }));
    expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining(`group=${FAMILY}`));
  });

  it('makes a group in a few clicks: New group, a name, a colour, Make group, then opens it', async () => {
    sdkMock.getAllUserGroupsAdmin.mockResolvedValue([]);
    sdkMock.createUserGroup.mockResolvedValue(group({ id: KIDS, name: 'Grandparents', color: 'orange' }));
    render(UserGroupsSection, { users });

    expect(await screen.findByText('No groups yet')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'New group' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'New group' }));
    const name = sheet.getByRole('textbox', { name: 'Name' });
    await fireEvent.input(name, { target: { value: '  Grandparents ' } });
    await fireEvent.click(sheet.getByRole('button', { name: 'Orange' }));
    await fireEvent.click(sheet.getByRole('button', { name: 'Make group' }));

    await waitFor(() =>
      expect(sdkMock.createUserGroup).toHaveBeenCalledWith({
        userGroupCreateDto: { name: 'Grandparents', color: 'orange' },
      }),
    );
    await waitFor(() => expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining(`group=${KIDS}`)));
  });

  it('refuses a name another group already has, under the field', async () => {
    sdkMock.getAllUserGroupsAdmin.mockResolvedValue([family]);
    render(UserGroupsSection, { users });

    await fireEvent.click(await screen.findByRole('button', { name: 'New group' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'New group' }));
    await fireEvent.input(sheet.getByRole('textbox', { name: 'Name' }), { target: { value: 'family' } });

    expect(sheet.getByText('There’s already a group called family.')).toBeInTheDocument();
    expect(sheet.getByRole('button', { name: 'Make group' })).toBeDisabled();
  });

  it('says when the groups did not load, and tries again', async () => {
    sdkMock.getAllUserGroupsAdmin.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([family]);
    render(UserGroupsSection, { users });

    expect(
      await screen.findByText('Groups didn’t load. Check that this server is running, then try again.'),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Family')).toBeInTheDocument();
  });
});

describe("A group's page (FL-805)", () => {
  beforeEach(() => {
    sdkMock.getUserGroupAdmin.mockResolvedValue(family);
    sdkMock.getAllUserGroupsAdmin.mockResolvedValue([family, kids]);
  });

  it('shows the members by name and what is shared with the group, with its role, sharer, count and cover', async () => {
    render(UserGroupDetail, { id: FAMILY, users });

    expect(await screen.findByRole('heading', { name: 'Family', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('4 people')).toBeInTheDocument();
    expect(screen.getByText('3 albums and spaces shared with the group')).toBeInTheDocument();
    expect(screen.getByText('Taylor (you)')).toBeInTheDocument();
    expect(screen.getByText('Summer at the lake')).toBeInTheDocument();
    expect(screen.getByText('Album · 412 items')).toBeInTheDocument();
    expect(screen.getByText('Space · 86 items')).toBeInTheDocument();
    expect(screen.getByText('Album · 1 item')).toBeInTheDocument();
    expect(screen.getAllByText('Shared by Taylor')).toHaveLength(2);
    expect(screen.getByText('Shared by Morgan')).toBeInTheDocument();
    expect(screen.getAllByText('Contributor')).toHaveLength(2);
    expect(screen.getByText('Viewer')).toBeInTheDocument();
    expect(document.querySelectorAll('img.cover')).toHaveLength(2);
    expect(document.querySelectorAll('.cover-fallback')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('@example.test');
  });

  it("shows a member's read-only view of a group with no edit controls (FL-2007)", async () => {
    sdkMock.getUserGroup.mockResolvedValue(family);
    render(UserGroupDetail, { id: FAMILY, readOnly: true, users: [taylor, morgan] });

    expect(await screen.findByRole('heading', { name: 'Family', level: 1 })).toBeInTheDocument();
    expect(sdkMock.getUserGroup).toHaveBeenCalledWith({ id: FAMILY });
    expect(sdkMock.getUserGroupAdmin).not.toHaveBeenCalled();
    expect(
      screen.getByText('Only administrators can make and change groups. You can see the groups you’re in.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Summer at the lake')).toBeInTheDocument();
    expect(screen.getByText('Album · 412 items')).toBeInTheDocument();
    expect(screen.getByText('Shared by Morgan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename…' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete…' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add people' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove .* from Family/ })).not.toBeInTheDocument();
  });

  it("lists only the member's own groups in read-only mode without New group (FL-2007)", async () => {
    sdkMock.getMyUserGroups.mockResolvedValue([family]);
    render(UserGroupsSection, { readOnly: true, users: [taylor, morgan] });

    expect(await screen.findByText('Family')).toBeInTheDocument();
    expect(sdkMock.getMyUserGroups).toHaveBeenCalled();
    expect(sdkMock.getAllUserGroupsAdmin).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'New group' })).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Open Family' }));
    expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining(`area=sharing`));
    expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining(`group=${FAMILY}`));
  });

  it("labels each member with their account type and shows the Users list's avatar", async () => {
    const child = { ...emma, accountKind: 'child', guardianIds: ['morgan'] } as unknown as UserAdminResponseDto;
    const guest = { ...alex, accountKind: 'guest' } as unknown as UserAdminResponseDto;
    render(UserGroupDetail, { id: FAMILY, users: [taylor, morgan, child, guest, ruth] });

    expect(await screen.findByText('Taylor (you)')).toBeInTheDocument();
    expect(screen.getByText('Administrator')).toBeInTheDocument();
    expect(screen.getByText('Member')).toBeInTheDocument();
    expect(screen.getByText('Child, guardian Morgan')).toBeInTheDocument();
    expect(screen.getByText('Guest')).toBeInTheDocument();

    const avatars = document.querySelectorAll('.avatar');
    expect(avatars).toHaveLength(4);
    for (const avatar of avatars) {
      expect(avatar.querySelector('.person-photo')).toBeNull();
      expect(avatar.querySelector('figure.fl-squircle.w-full.h-full')).not.toBeNull();
    }
  });

  it('adds people who are not in the group yet, with the search field focused', async () => {
    sdkMock.addUserGroupMembers.mockResolvedValue(
      group({ ...family, members: [...family.members, { id: 'ruth', name: 'Grandma Ruth' }] }),
    );
    render(UserGroupDetail, { id: FAMILY, users });

    await fireEvent.click(await screen.findByRole('button', { name: 'Add people' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Add people to Family' }));
    const search = sheet.getByRole('searchbox', { name: 'Search people' });
    await waitFor(() => expect(search).toHaveFocus());
    // only people outside the group are offered
    expect(sheet.queryByText('Morgan')).not.toBeInTheDocument();
    await fireEvent.click(sheet.getByRole('checkbox'));
    await fireEvent.click(sheet.getByRole('button', { name: 'Add' }));

    await waitFor(() =>
      expect(sdkMock.addUserGroupMembers).toHaveBeenCalledWith({
        id: FAMILY,
        userGroupMembersDto: { userIds: ['ruth'] },
      }),
    );
  });

  it('asks before removing someone, then removes only them', async () => {
    sdkMock.removeUserGroupMembers.mockResolvedValue(family);
    render(UserGroupDetail, { id: FAMILY, users });

    await fireEvent.click(await screen.findByRole('button', { name: 'Remove Morgan from Family' }));
    expect(sdkMock.removeUserGroupMembers).not.toHaveBeenCalled();
    const confirm = within(await screen.findByRole('dialog', { name: 'Remove Morgan from Family?' }));
    expect(
      confirm.getByText('Morgan stops seeing what is shared only with Family. Photos they added stay where they are.'),
    ).toBeInTheDocument();
    await fireEvent.click(confirm.getByRole('button', { name: 'Remove' }));

    await waitFor(() =>
      expect(sdkMock.removeUserGroupMembers).toHaveBeenCalledWith({
        id: FAMILY,
        userGroupMembersDto: { userIds: ['morgan'] },
      }),
    );
  });

  it('renames and recolours the group, refusing a name that is taken', async () => {
    sdkMock.updateUserGroup.mockResolvedValue(group({ ...family, name: 'Our family', color: 'purple' }));
    render(UserGroupDetail, { id: FAMILY, users });

    await fireEvent.click(await screen.findByRole('button', { name: 'Rename…' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Rename group' }));
    const name = sheet.getByRole('textbox', { name: 'Name' });
    await fireEvent.input(name, { target: { value: 'Kids' } });
    expect(sheet.getByRole('button', { name: 'Save' })).toBeDisabled();

    await fireEvent.input(name, { target: { value: 'Our family' } });
    await fireEvent.click(sheet.getByRole('button', { name: 'Purple' }));
    await fireEvent.click(sheet.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(sdkMock.updateUserGroup).toHaveBeenCalledWith({
        id: FAMILY,
        userGroupUpdateDto: { name: 'Our family', color: 'purple' },
      }),
    );
  });

  it('deletes the group after saying albums and photos stay, then goes back to Users', async () => {
    sdkMock.deleteUserGroup.mockResolvedValue(undefined as never);
    render(UserGroupDetail, { id: FAMILY, users });

    await fireEvent.click(await screen.findByRole('button', { name: 'Delete…' }));
    const confirm = within(await screen.findByRole('dialog', { name: 'Delete Family?' }));
    expect(confirm.getByText('The group goes away. Albums and photos are not deleted.')).toBeInTheDocument();
    await fireEvent.click(confirm.getByRole('button', { name: 'Delete group' }));

    await waitFor(() => expect(sdkMock.deleteUserGroup).toHaveBeenCalledWith({ id: FAMILY }));
    await waitFor(() =>
      expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining('area=users'), expect.anything()),
    );
  });
});
