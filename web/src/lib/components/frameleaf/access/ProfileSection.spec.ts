import { ServerRole, UserAvatarColor } from '@frameleaf/sdk';
import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import ProfileSection from '$lib/components/frameleaf/access/ProfileSection.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { renderWithTooltips } from '$tests/helpers';
import { userAdminFactory } from '@test-data/factories/user-factory';

const navigation = vi.hoisted(() => ({ guard: undefined as ((event: unknown) => void) | undefined, goto: vi.fn() }));
vi.mock('$app/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$app/navigation')>()),
  beforeNavigate: (guard: (event: unknown) => void) => (navigation.guard = guard),
  goto: navigation.goto,
}));
const confirmFrameleaf = vi.hoisted(() => vi.fn());
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf, confirm: confirmFrameleaf }));

const choose = async (file: File) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await fireEvent.change(input);
};

describe('ProfileSection avatar (FL-67)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authManager.setUser(userAdminFactory.build({ name: 'Taylor', email: 'taylor@example.com' }));
  });

  it('refuses a file that is not an image before uploading anything', async () => {
    renderWithTooltips(ProfileSection, {});

    await choose(new File(['text'], 'notes.txt', { type: 'text/plain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('frameleaf_access_profile_photo_type');
    expect(sdkMock.createProfileImage).not.toHaveBeenCalled();
  });

  it('shows why an upload failed and keeps the current photo', async () => {
    sdkMock.createProfileImage.mockRejectedValue(
      Object.assign(new Error('Bad Request'), { status: 400, data: { message: 'File is too large' } }),
    );
    renderWithTooltips(ProfileSection, {});

    await choose(new File(['jpeg'], 'me.jpg', { type: 'image/jpeg' }));

    await waitFor(() => expect(sdkMock.createProfileImage).toHaveBeenCalled());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(sdkMock.getMyUser).not.toHaveBeenCalled();
  });

  it('does not replace another account with a late colour response', async () => {
    const previous = { ...authManager.user, avatarColor: UserAvatarColor.Primary };
    authManager.setUser(previous);
    let finish!: (value: typeof previous) => void;
    sdkMock.updateMyUser.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderWithTooltips(ProfileSection, {});
    await fireEvent.click(screen.getByRole('radio', { name: 'frameleaf_prefs_colour_pink' }));
    await waitFor(() => expect(sdkMock.updateMyUser).toHaveBeenCalledOnce());
    const next = userAdminFactory.build({ name: 'Next account' });
    authManager.setUser(next);
    finish({ ...previous, avatarColor: UserAvatarColor.Pink });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(authManager.user.id).toBe(next.id);
  });

  it('does not start a profile reload after the upload session changes', async () => {
    const previous = authManager.user;
    let finish!: (value: never) => void;
    sdkMock.createProfileImage.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    sdkMock.getMyUser.mockResolvedValue({ ...previous, canUpload: true, serverRole: ServerRole.Admin });
    renderWithTooltips(ProfileSection, {});
    await choose(new File(['png'], 'me.png', { type: 'image/png' }));
    await waitFor(() => expect(sdkMock.createProfileImage).toHaveBeenCalledOnce());
    const next = userAdminFactory.build({ name: 'Next account' });
    authManager.setUser(next);
    finish({} as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sdkMock.getMyUser).not.toHaveBeenCalled();
    expect(authManager.user.id).toBe(next.id);
  });

  it('ACCOUNT-P9: puts Save and Undo under the name and email fields, and saves from there', async () => {
    sdkMock.updateMyUser.mockResolvedValue({ ...authManager.user, name: 'Morgan' });
    renderWithTooltips(ProfileSection, {});

    const save = screen.getByRole('button', { name: 'save' });
    const undo = screen.getByRole('button', { name: 'frameleaf_prefs_profile_undo' });
    const email = screen.getByRole('textbox', { name: 'frameleaf_prefs_profile_email' });
    // after the fields in reading order, Save first as in the prototype
    expect(email.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(save.compareDocumentPosition(undo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(save).toBeDisabled();

    await fireEvent.input(screen.getByRole('textbox', { name: 'frameleaf_prefs_profile_name' }), {
      target: { value: 'Morgan' },
    });
    expect(save).toBeEnabled();
    await fireEvent.click(save);
    await waitFor(() =>
      expect(sdkMock.updateMyUser).toHaveBeenCalledWith({
        userUpdateMeDto: { name: 'Morgan', email: 'taylor@example.com' },
      }),
    );
  });

  it('says beside the box that an email is taken, until it is changed (FL-2122)', async () => {
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.updateMyUser.mockRejectedValue({ status: 400, data: { message: 'Email is not available' } });
    renderWithTooltips(ProfileSection, {});

    const email = screen.getByRole('textbox', { name: 'frameleaf_prefs_profile_email' });
    await fireEvent.input(email, { target: { value: 'emma@example.com' } });
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('frameleaf_userpage_email_taken');
    expect(email).toHaveAttribute('aria-invalid', 'true');
    expect(email).toHaveValue('emma@example.com');
    await fireEvent.input(email, { target: { value: 'morgan@example.com' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stops saying an email is taken once the same one is saved', async () => {
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.updateMyUser.mockRejectedValueOnce({ status: 400, data: { message: 'Email is not available' } });
    renderWithTooltips(ProfileSection, {});

    const email = screen.getByRole('textbox', { name: 'frameleaf_prefs_profile_email' });
    await fireEvent.input(email, { target: { value: 'emma@example.com' } });
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));
    await screen.findByRole('alert');

    sdkMock.updateMyUser.mockResolvedValueOnce({ ...authManager.user, email: 'emma@example.com' });
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('asks before an unsaved name is left behind (FL-2122)', async () => {
    renderWithTooltips(ProfileSection, {});
    const name = screen.getByRole('textbox', { name: 'frameleaf_prefs_profile_name' });
    const from = { url: new URL('http://localhost/user-settings?area=preferences&section=account') };
    const to = { url: new URL('http://localhost/photos') };
    const cancel = vi.fn();

    navigation.guard!({ cancel, from, to, type: 'link' });
    expect(cancel).not.toHaveBeenCalled();

    await fireEvent.input(name, { target: { value: 'Morgan' } });
    confirmFrameleaf.mockResolvedValueOnce(false);
    navigation.guard!({ cancel, from, to, type: 'link' });
    expect(cancel).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(name).toHaveValue('Morgan');
    expect(navigation.goto).not.toHaveBeenCalled();

    confirmFrameleaf.mockResolvedValueOnce(true);
    navigation.guard!({ cancel, from, to, type: 'link' });
    await waitFor(() => expect(navigation.goto).toHaveBeenCalledWith(to.url));
    expect(name).toHaveValue('Taylor');
  });

  it('does not hold someone whose stored name ends in a space (FL-2122)', async () => {
    authManager.setUser(userAdminFactory.build({ name: 'Taylor ', email: 'taylor@example.com' }));
    renderWithTooltips(ProfileSection, {});
    const cancel = vi.fn();
    navigation.guard!({
      cancel,
      from: { url: new URL('http://localhost/user-settings?area=preferences&section=account') },
      to: { url: new URL('http://localhost/photos') },
      type: 'link',
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'save' })).toBeDisabled();
  });

  it('does not show a previous account upload failure', async () => {
    let fail!: (error: Error) => void;
    sdkMock.createProfileImage.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    renderWithTooltips(ProfileSection, {});
    await choose(new File(['png'], 'me.png', { type: 'image/png' }));
    await waitFor(() => expect(sdkMock.createProfileImage).toHaveBeenCalledOnce());
    const next = userAdminFactory.build({ name: 'Next account' });
    authManager.setUser(next);
    fail(new Error('previous account upload failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(authManager.user.id).toBe(next.id);
  });
});
