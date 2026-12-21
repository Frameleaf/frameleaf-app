import {
  getAccountActivityAdmin,
  getServerStatistics,
  searchUsersAdmin,
  type UserAdminResponseDto,
} from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { addMessages } from 'svelte-i18n';
import { requestServerInfo } from '$lib/utils/auth';
import { getByteUnitString } from '$lib/utils/byte-units';
import en from '../../../../../../i18n/en.json';
import UsersSection from './UsersSection.svelte';

const state = vi.hoisted(() => ({
  url: new URL('http://localhost/user-settings?area=users&section=accounts'),
  goto: vi.fn(),
}));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({ goto: state.goto }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { supporter: false, configFile: false } },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'b1' } },
}));
vi.mock('$lib/utils/auth', () => ({ requestServerInfo: vi.fn().mockResolvedValue(undefined) }));
// FL-865: the settings page's draft, which "Who people can see when sharing" writes.
const config = vi.hoisted(() => ({ store: undefined as unknown }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', () => ({ getSystemConfigDraft: () => config.store }));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  searchUsersAdmin: vi.fn(),
  getServerStatistics: vi.fn(),
  getAccountActivityAdmin: vi.fn(),
  getAllUserGroupsAdmin: vi.fn().mockResolvedValue([]),
  getAccountRequests: vi.fn().mockResolvedValue([]),
}));
vi.mock('./UserDetail.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));

const id = '0b9f7a3e-5c1d-4e8a-9f2b-1a2b3c4d5e6f';
const person = (overrides: Partial<UserAdminResponseDto>) =>
  ({
    id,
    name: 'Jamie',
    email: 'jamie@example.test',
    isAdmin: false,
    status: 'active',
    deletedAt: null,
    createdAt: '2026-02-02T12:00:00.000Z',
    quotaSizeInBytes: null,
    quotaUsageInBytes: 45_000_000,
    uploadsPaused: false,
    license: null,
    avatarColor: 'blue',
    profileImagePath: '',
    ...overrides,
  }) as UserAdminResponseDto;

describe('Users manager (FL-71, AccountsLibraries.jsx)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.mocked(searchUsersAdmin).mockResolvedValue([] as UserAdminResponseDto[]);
    vi.mocked(getServerStatistics).mockResolvedValue({ photos: 0, videos: 0, usage: 0, usageByUser: [] } as never);
    vi.mocked(getAccountActivityAdmin).mockResolvedValue({ events: [], hasMore: false });
    state.goto.mockReset().mockResolvedValue(undefined);
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('chooses who people can see when sharing, keeping the older switch in step (FL-865)', async () => {
    const draft = {
      server: { userVisibility: 'sharedWith', publicUsers: true },
      user: { newUserStorageQuota: null },
      oauth: { defaultStorageQuota: null },
    };
    config.store = { draft };
    try {
      render(UsersSection);

      await screen.findByRole('radiogroup', { name: en.frameleaf_user_visibility_title });
      expect(screen.getByRole('radio', { name: new RegExp(en.frameleaf_user_visibility_shared) })).toBeChecked();
      await userEvent.click(screen.getByRole('radio', { name: new RegExp(`^${en.frameleaf_user_visibility_nobody}`) }));
      expect(draft.server).toEqual({ userVisibility: 'nobody', publicUsers: false });

      await userEvent.click(
        screen.getByRole('radio', { name: new RegExp(`^${en.frameleaf_user_visibility_everyone}`) }),
      );
      expect(draft.server).toEqual({ userVisibility: 'everyone', publicUsers: true });
    } finally {
      config.store = undefined;
    }
  });

  it("opens on the prototype's answer, then everyone as one list with Add a person on it (FL-516)", async () => {
    state.url = new URL('http://localhost/user-settings?area=users&section=accounts');
    vi.mocked(searchUsersAdmin).mockResolvedValue([
      person({}),
      person({ id: 'b1', name: 'Taylor', email: 'taylor@example.test', isAdmin: true }),
    ]);
    render(UsersSection);

    expect(screen.getByText('Server')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Users' })).toBeInTheDocument();
    expect(screen.getByText('Everyone with an account, and how much space each has.')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '2 people have an account on this server' })).toBeInTheDocument();
    expect(
      screen.getByText('One administrator and one member. Everyone has room to add more photos.'),
    ).toBeInTheDocument();
    expect(screen.getByText('jamie@example.test · Member')).toBeInTheDocument();
    expect(screen.getByText('taylor@example.test · Administrator')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Open Jamie' }));
    expect(state.goto).toHaveBeenLastCalledWith(`/user-settings?area=users&section=accounts&user=${id}`);
    await userEvent.click(screen.getByRole('button', { name: 'Add a person' }));
    expect(state.goto).toHaveBeenLastCalledWith('/user-settings?area=users&section=accounts&new=1');
  });

  it('says who is a child and who looks after them, and when a guest ends (FL-827)', async () => {
    vi.mocked(searchUsersAdmin).mockResolvedValue([
      person({ id: 'parent-1', name: 'Taylor', email: 'taylor@example.test', isAdmin: true }),
      person({
        id: 'kid-1',
        name: 'Alex',
        email: '',
        username: 'alex',
        accountKind: 'child',
        guardianIds: ['parent-1'],
      }),
      person({
        id: 'guest-1',
        name: 'Sam',
        email: 'sam@example.test',
        accountKind: 'guest',
        accessEndsAt: '2999-01-31T12:00:00.000Z',
      }),
    ] as UserAdminResponseDto[]);
    render(UsersSection);

    expect(await screen.findByText('Username alex · Child, guardian Taylor')).toBeInTheDocument();
    // the date follows the reader's locale ("Jan 31, 2999" in English)
    expect(screen.getByText(/^sam@example\.test · Guest until .*31.*2999$/)).toBeInTheDocument();
  });

  it('counts everyone’s space the way each row does, Trash included (FL-2232)', async () => {
    state.url = new URL('http://localhost/user-settings?area=users&section=accounts');
    vi.mocked(searchUsersAdmin).mockResolvedValue([
      person({ id: 'a1', name: 'Alex', quotaUsageInBytes: 352_053_765 }),
      person({ id: 'a2', name: 'Jamie', quotaUsageInBytes: 63_000_000 }),
      person({ id: 'a3', name: 'Taylor', quotaUsageInBytes: 63_000_000 }),
    ]);
    // the statistics leave Trash out, so they are smaller than Alex alone
    vi.mocked(getServerStatistics).mockResolvedValue({
      photos: 0,
      videos: 0,
      usage: 326_282_269,
      usageByUser: [],
    } as never);
    render(UsersSection);

    expect(await screen.findByText('By everyone’s photos and videos, Trash included')).toBeInTheDocument();
    const total = getByteUnitString(352_053_765 + 63_000_000 + 63_000_000, 'en');
    expect(await screen.findByText(total)).toBeInTheDocument();
    expect(screen.queryByText(getByteUnitString(326_282_269, 'en'))).not.toBeInTheDocument();
  });

  it('says when each person was last active, from the server statistics', async () => {
    state.url = new URL('http://localhost/user-settings?area=users&section=accounts');
    vi.mocked(searchUsersAdmin).mockResolvedValue([person({})]);
    vi.mocked(getServerStatistics).mockResolvedValue({
      photos: 0,
      videos: 0,
      usage: 0,
      usageByUser: [{ userId: id, lastActiveAt: new Date().toISOString() }],
    } as never);
    render(UsersSection);

    expect(await screen.findByText(/^Joined .+ · last active today$/)).toBeInTheDocument();
  });

  it('says who is almost out of space, with the way to give them more', async () => {
    state.url = new URL('http://localhost/user-settings?area=users&section=accounts');
    vi.mocked(searchUsersAdmin).mockResolvedValue([
      person({ quotaSizeInBytes: 200_000_000_000, quotaUsageInBytes: 192_000_000_000 }),
      person({ id: 'b1', name: 'Taylor', email: 'taylor@example.test', isAdmin: true }),
    ]);
    render(UsersSection);

    expect(await screen.findByRole('heading', { name: 'Jamie has almost run out of space' })).toBeInTheDocument();
    expect(screen.getByText('Almost full')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Give Jamie more space' }));
    expect(state.goto).toHaveBeenLastCalledWith(`/user-settings?area=users&section=accounts&user=${id}`);
  });

  it('opens one person in place of the list and scrolls it into view', async () => {
    state.url = new URL(`http://localhost/user-settings?area=users&section=accounts&user=${id}`);
    render(UsersSection);

    await waitFor(() => expect(searchUsersAdmin).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { level: 1, name: 'Users' })).toBeNull();
    await waitFor(() =>
      expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' }),
    );
  });

  it('links the household Activity log with the latest thing that happened (FL-824)', async () => {
    state.url = new URL('http://localhost/user-settings?area=users&section=accounts');
    vi.mocked(searchUsersAdmin).mockResolvedValue([
      person({}),
      person({ id: 'b1', name: 'Taylor', email: 'taylor@example.test', isAdmin: true }),
    ]);
    vi.mocked(getAccountActivityAdmin).mockResolvedValue({
      events: [{ id: 'e1', action: 'signed-in', source: 'account', userId: id, createdAt: new Date().toISOString() }],
      hasMore: false,
    } as never);
    render(UsersSection);

    expect(await screen.findByRole('heading', { name: 'What’s been happening' })).toBeInTheDocument();
    expect(screen.getByText('Activity log')).toBeInTheDocument();
    expect(await screen.findByText(/^Latest: today, /)).toBeInTheDocument();
    expect(screen.getByText('Kept for 400 days')).toBeInTheDocument();
    expect(getAccountActivityAdmin).toHaveBeenCalledWith({ take: 1 });

    await userEvent.click(screen.getByRole('button', { name: 'Open Activity log' }));
    expect(state.goto).toHaveBeenLastCalledWith('/user-settings?area=users&section=accounts&show=activity');
  });

  it('opens the Activity log in place of the list, for everyone or one person (FL-824)', async () => {
    state.url = new URL(`http://localhost/user-settings?area=users&section=accounts&show=activity&who=${id}`);
    vi.mocked(searchUsersAdmin).mockResolvedValue([
      person({}),
      person({ id: 'b1', name: 'Taylor', email: 'taylor@example.test', isAdmin: true }),
    ]);
    vi.mocked(getAccountActivityAdmin).mockResolvedValue({
      events: [
        {
          id: 'e1',
          action: 'password-changed',
          source: 'account',
          userId: id,
          subject: 'Jamie',
          detail: null,
          deviceType: null,
          deviceOS: null,
          via: null,
          actorId: null,
          actorName: null,
          createdAt: new Date().toISOString(),
        },
      ],
      hasMore: false,
    } as never);
    render(UsersSection);

    expect(screen.getByRole('heading', { level: 1, name: 'Activity log' })).toBeInTheDocument();
    expect(
      screen.getByText('What has happened on everyone’s accounts. Only administrators see this page.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Users' })).toHaveAttribute(
      'href',
      '/user-settings?area=users&section=accounts',
    );
    expect(await screen.findByText('Jamie changed their password')).toBeInTheDocument();
    expect(getAccountActivityAdmin).toHaveBeenCalledWith({ before: undefined, take: 50, userId: id });
    expect(screen.getByRole('combobox', { name: 'Whose activity' })).toHaveValue(id);

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Whose activity' }), 'everyone');
    expect(state.goto).toHaveBeenLastCalledWith(
      '/user-settings?area=users&section=accounts&show=activity',
      expect.objectContaining({ replaceState: true }),
    );
  });

  it('reads the accounts without waiting for the disk check', async () => {
    state.url = new URL('http://localhost/user-settings?area=users&section=accounts');
    vi.mocked(requestServerInfo).mockReturnValueOnce(new Promise(() => {}));
    vi.mocked(searchUsersAdmin).mockResolvedValue([person({})]);
    render(UsersSection);
    await waitFor(() => expect(searchUsersAdmin).toHaveBeenCalledWith({ withDeleted: true }));
    // The list renders while the disk check is still pending; alone on the server, the answer says so.
    expect(await screen.findByRole('heading', { name: 'You’re the only person on this server' })).toBeInTheDocument();
  });
});
