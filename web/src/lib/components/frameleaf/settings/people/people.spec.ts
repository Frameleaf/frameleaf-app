import { UserStatus, type UserAdminResponseDto, type UserPreferencesResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AddPerson from '$lib/components/frameleaf/settings/people/AddPerson.svelte';
import PersonPage from '$lib/components/frameleaf/settings/people/PersonPage.svelte';
import { bytesOfGb, gbOfBytes, spaceChoiceOf, spaceWords } from '$lib/components/frameleaf/settings/people/space';
import en from '../../../../../../../i18n/en.json';

vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { authenticated: true, user: { id: 'admin-1' } } }));
const flags = vi.hoisted(() => ({ oauth: false, configFile: false, email: false }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: flags } }));
vi.mock('$lib/components/frameleaf/AccountSecurityPanel.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/AccountLifecyclePanel.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/DesktopMemberApproval.svelte', () => ({ default: () => {} }));

const user = (overrides: Partial<UserAdminResponseDto> = {}) =>
  ({
    id: 'emma-1',
    name: 'Emma',
    email: 'emma@example.test',
    isAdmin: false,
    quotaSizeInBytes: 200_000_000_000,
    quotaUsageInBytes: 192_400_000_000,
    storageLabel: null,
    status: UserStatus.Active,
    deletedAt: null,
    ...overrides,
  }) as unknown as UserAdminResponseDto;

const preferences = {
  memories: { enabled: true },
  people: { enabled: true },
  folders: { enabled: true },
  tags: { enabled: false },
  ratings: { enabled: true },
  emailNotifications: { enabled: true, albumInvite: true, albumUpdate: false },
} as unknown as UserPreferencesResponseDto;

describe('Users as People (FL-516)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    flags.email = false;
  });

  it('reads space as a short list with Other… and plain sizes', () => {
    expect(spaceChoiceOf(null)).toBe('none');
    expect(spaceChoiceOf(200)).toBe('200');
    expect(spaceChoiceOf(300)).toBe('other');
    expect(gbOfBytes(200_000_000_000)).toBe(200);
    expect(bytesOfGb(1000)).toBe(1_000_000_000_000);
    expect(spaceWords(1000)).toBe('1 TB');
    expect(spaceWords(192.4)).toBe('192 GB');
    // decimal units only (D5), as in the Users list
    expect(spaceWords(0.063)).toBe('63 MB');
    expect(spaceWords(1.5)).toBe('1.5 GB');
  });

  it('says an older 500 GiB quota in GB like every other size, and saves nothing until changed (FL-2122)', async () => {
    render(PersonPage, {
      user: user({ quotaSizeInBytes: 500 * 1024 ** 3 }),
      preferences,
      sessions: [],
      savePreferences: vi.fn(),
      loadPreferences: vi.fn(),
    });

    expect(screen.getByRole('combobox', { name: 'Space for Emma' })).toHaveValue('other');
    expect(screen.getByRole('spinbutton')).toHaveValue(537);
    expect(screen.getByText(/of 537 GB\./)).toBeInTheDocument();
    expect(screen.queryByText(/GiB/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    // typing the number shown asks for exactly that many GB
    await fireEvent.input(screen.getByRole('spinbutton'), { target: { value: '537' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    // a listed size typed on the way to another number keeps the field open
    await fireEvent.input(screen.getByRole('spinbutton'), { target: { value: '50' } });
    expect(screen.getByRole('spinbutton')).toHaveValue(50);
  });

  it('opens one person in three parts and saves only what changed in About', async () => {
    sdkMock.updateUserAdmin.mockResolvedValue(user({ quotaSizeInBytes: 500_000_000_000 }));
    render(PersonPage, {
      user: user(),
      preferences,
      sessions: [],
      savePreferences: vi.fn(),
      loadPreferences: vi.fn(),
    });

    expect(screen.getByRole('heading', { name: 'About' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sign-in & security' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'What they’ve turned on' })).toBeInTheDocument();
    expect(screen.getByText('Emma has used 192 GB of 200 GB. 7.6 GB is free.')).toBeInTheDocument();
    expect(screen.getByText('Folders, Ratings')).toBeInTheDocument();
    expect(screen.getByText('Album invites')).toBeInTheDocument();

    await fireEvent.change(screen.getByRole('combobox', { name: 'Space for Emma' }), { target: { value: '500' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateUserAdmin).toHaveBeenCalledWith({
      id: 'emma-1',
      userAdminUpdateDto: { quotaSizeInBytes: 500_000_000_000 },
    });
  });

  it('shows their own choices read-only until "Change for them…" is confirmed', async () => {
    render(PersonPage, {
      user: user(),
      preferences,
      sessions: [],
      savePreferences: vi.fn(),
      loadPreferences: vi.fn(),
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Change for them…' }));
    expect(screen.getByText('Change Emma’s own choices?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
  });

  it('adds a person with "Space for new people" and a temporary password shown once', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: 200 } } as never);
    sdkMock.createUserAdmin.mockResolvedValue(user({ id: 'alex-1', name: 'Alex' }));
    const onDone = vi.fn();
    render(AddPerson, { onDone });

    expect(await screen.findByText(/Starts from “Space for new people” \(200 GB\)/)).toBeInTheDocument();
    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Alex' } });
    await fireEvent.input(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'alex@example.test' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    expect(sdkMock.createUserAdmin).toHaveBeenCalledWith({
      userAdminCreateDto: expect.objectContaining({
        name: 'Alex',
        email: 'alex@example.test',
        isAdmin: false,
        quotaSizeInBytes: 200_000_000_000,
        shouldChangePassword: true,
        notify: false,
        password: expect.stringMatching(/^[A-Za-z2-9]{14}$/),
      }),
    });
    expect(await screen.findByText('Their sign-in details')).toBeInTheDocument();
  });

  it('sends the username as typed, then shows and copies it with the password (FL-2122)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    sdkMock.createUserAdmin.mockResolvedValue(user({ name: 'Sam Test', email: '', username: 'bad name!' }));
    render(AddPerson, { onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Sam Test' } });
    const box = screen.getByRole('textbox', { name: 'Username' });
    // leaving the box drops the spaces around the name, as saving does
    await fireEvent.input(box, { target: { value: 'bad name! ' } });
    await fireEvent.blur(box);
    expect(box).toHaveValue('bad name!');
    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    const sent = sdkMock.createUserAdmin.mock.calls[0][0].userAdminCreateDto;
    expect(sent.username).toBe('bad name!');
    expect(await screen.findByText('bad name!')).toBeInTheDocument();
    expect(screen.getByText(sent.password)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(`Username: bad name!\nTemporary password: ${sent.password}`);
    vi.unstubAllGlobals();
  });

  it('refuses a username the server refuses, with the reason (FL-2122)', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    render(AddPerson, { onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Sam' } });
    const box = screen.getByRole('textbox', { name: 'Username' });
    for (const value of ['sam@home', 'a'.repeat(65)]) {
      await fireEvent.input(box, { target: { value } });
      expect(screen.getByRole('alert')).toHaveTextContent('Use up to 64 characters without @.');
      expect(screen.getByRole('button', { name: 'Add person' })).toBeDisabled();
    }
  });

  it('labels the space for this person and keeps naming the server default after Other…', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: 20 } } as never);
    render(AddPerson, { onDone: vi.fn() });

    expect(await screen.findByText(/Starts from “Space for new people” \(20 GB\)/)).toBeInTheDocument();
    await fireEvent.change(screen.getByRole('combobox', { name: 'Space for this person' }), {
      target: { value: 'other' },
    });
    const amount = screen.getByRole('spinbutton', { name: 'Space for this person, in GB' });
    await fireEvent.input(amount, { target: { value: '75' } });
    expect(screen.getByText(/Starts from “Space for new people” \(20 GB\)/)).toBeInTheDocument();
  });

  it('says on the email field when the email belongs to another account', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.createUserAdmin.mockRejectedValue({ status: 400, data: { message: 'Email is not available' } });
    render(AddPerson, { onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Alex' } });
    const field = screen.getByRole('textbox', { name: 'Email' });
    await fireEvent.input(field, { target: { value: 'emma@example.test' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('That email is already used by another account.');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await fireEvent.input(field, { target: { value: 'alex@example.test' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('holds "Email them their sign-in details" off, with the reason, without email set up', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    render(AddPerson, { onDone: vi.fn() });

    const notify = screen.getByRole('switch', { name: 'Email them their sign-in details' });
    expect(notify).toBeDisabled();
    expect(notify).not.toBeChecked();
    expect(
      screen.getByText('Email isn’t set up on this server yet, so you pass the password on yourself.'),
    ).toBeInTheDocument();
  });

  it('pauses new uploads for one person as soon as it is switched (FL-538)', async () => {
    sdkMock.updateUserAdmin.mockResolvedValue(user({ uploadsPaused: true }));
    render(PersonPage, {
      user: user({ uploadsPaused: false }),
      preferences,
      sessions: [],
      savePreferences: vi.fn(),
      loadPreferences: vi.fn(),
    });

    expect(
      screen.getByText(
        'Their photos stay and they can still look at them. Nothing new can be added until you turn this off.',
      ),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('switch', { name: 'Pause new uploads' }));
    expect(sdkMock.updateUserAdmin).toHaveBeenCalledWith({
      id: 'emma-1',
      userAdminUpdateDto: { uploadsPaused: true },
    });
  });

  it('adds a person with an emailed link to choose a password and a colour (FL-538)', async () => {
    flags.email = true;
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    sdkMock.createUserAdmin.mockResolvedValue(user({ id: 'alex-1', name: 'Alex', email: 'alex@example.test' }));
    render(AddPerson, { onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Alex' } });
    await fireEvent.input(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'alex@example.test' } });
    expect(screen.getByText(/They choose their own password. You never see it./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Green' })).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'Blue' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    expect(sdkMock.createUserAdmin).toHaveBeenCalledWith({
      userAdminCreateDto: expect.objectContaining({ passwordLink: true, password: '', avatarColor: 'blue' }),
    });
    expect(sdkMock.createUserAdmin.mock.calls[0][0].userAdminCreateDto).not.toHaveProperty('shouldChangePassword');
    expect(
      await screen.findByText('An email with a link to choose a password is on its way to alex@example.test.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Temporary password')).not.toBeInTheDocument();
  });

  it('adds a username-only child account with a guardian and temporary password (FL-790, FL-814)', async () => {
    flags.email = true;
    const adult = user({ id: 'parent-1', name: 'Taylor', email: 'taylor@example.test', accountKind: 'standard' });
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    sdkMock.createUserAdmin.mockResolvedValue(
      user({ id: 'kid-1', name: 'Sam', email: '', username: 'sam', accountKind: 'child', guardianIds: ['parent-1'] }),
    );
    render(AddPerson, { users: [adult], onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Sam' } });
    await fireEvent.input(screen.getByRole('textbox', { name: 'Username' }), { target: { value: 'sam' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Child' }));

    // Child requires at least one guardian
    expect(screen.getByRole('button', { name: 'Add person' })).toBeDisabled();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Taylor' }));
    expect(screen.getByRole('button', { name: 'Add person' })).not.toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));
    expect(sdkMock.createUserAdmin).toHaveBeenCalledWith({
      userAdminCreateDto: expect.objectContaining({
        name: 'Sam',
        username: 'sam',
        accountKind: 'child',
        guardianIds: ['parent-1'],
        isAdmin: false,
      }),
    });
    expect(sdkMock.createUserAdmin.mock.calls[0][0].userAdminCreateDto).not.toHaveProperty('email');
    expect(sdkMock.createUserAdmin.mock.calls[0][0].userAdminCreateDto.password.length).toBeGreaterThanOrEqual(8);
  });

  it('adds a guest account with an end date and zero default space (FL-814)', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: 50 } } as never);
    sdkMock.createUserAdmin.mockResolvedValue(
      user({ id: 'guest-1', name: 'Pat', email: 'pat@example.test', accountKind: 'guest' }),
    );
    render(AddPerson, { users: [], onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Pat' } });
    await fireEvent.input(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'pat@example.test' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Guest' }));
    await fireEvent.input(screen.getByLabelText('Ends on'), { target: { value: '2027-01-15' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    expect(sdkMock.createUserAdmin).toHaveBeenCalledWith({
      userAdminCreateDto: expect.objectContaining({
        accountKind: 'guest',
        quotaSizeInBytes: 0,
        accessEndsAt: expect.stringMatching(/^2027-01-1[56]T/),
      }),
    });
  });

  it('rejects a guest end date that has passed, and a child without a guardian (FL-827)', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    render(AddPerson, { users: [], onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Pat' } });
    await fireEvent.input(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'pat@example.test' } });
    // with an email address there is no username to choose
    expect(screen.queryByRole('textbox', { name: 'Username' })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Guest' }));
    // a guest has no role to choose
    expect(screen.queryByRole('group', { name: 'Role' })).not.toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText('Ends on'), { target: { value: '2020-01-15' } });
    expect(screen.getByText('Choose today or a later day.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add person' })).toBeDisabled();
    await fireEvent.input(screen.getByLabelText('Ends on'), { target: { value: '2999-01-15' } });
    expect(screen.getByRole('button', { name: 'Add person' })).not.toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'Child' }));
    expect(screen.getByText('No adult accounts are available yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add person' })).toBeDisabled();
  });

  it('says at the top of the form when nothing was added (FL-827)', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    sdkMock.createUserAdmin.mockRejectedValue(new Error('offline'));
    render(AddPerson, { users: [], onDone: vi.fn() });

    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Ruth' } });
    await fireEvent.input(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'ruth@example.test' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    expect(await screen.findByText('That didn’t save. Nothing was added. Try again in a moment.')).toBeInTheDocument();
  });

  it('lets a guardian set a child account password on PersonPage (FL-814)', async () => {
    sdkMock.setChildPassword.mockResolvedValue(undefined as never);
    render(PersonPage, {
      user: user({
        id: 'kid-1',
        name: 'Sam',
        email: '',
        username: 'sam',
        accountKind: 'child',
        guardianIds: ['admin-1'],
      }),
      users: [user({ id: 'admin-1', name: 'Admin', email: 'admin@example.test', isAdmin: true })],
      preferences,
      sessions: [],
      savePreferences: vi.fn(),
      loadPreferences: vi.fn(),
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Set child password' }));
    await fireEvent.input(screen.getByLabelText('New password (8+ characters)'), {
      target: { value: 'sunshine-123' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.setChildPassword).toHaveBeenCalledWith({
      id: 'kid-1',
      userChildPasswordDto: { password: 'sunshine-123' },
    });
  });
});
