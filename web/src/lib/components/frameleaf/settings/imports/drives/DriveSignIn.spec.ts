import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveSignIn from './DriveSignIn.svelte';

const auth = vi.hoisted(() => ({ user: { isAdmin: true } }));
const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));

const started = {
  authorizationUrl: 'https://cloud.example.test/sign-in/abc',
  signInToken: 'sealed',
  expiresAt: '2099-01-01T00:00:00.000Z',
};

describe('Connect a drive by signing in (FL-1016)', () => {
  const onConnected = vi.fn();
  const popup = { closed: false, close: vi.fn(), opener: {} as unknown, location: { replace: vi.fn() } };
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    popup.closed = false;
    vi.stubGlobal(
      'open',
      vi.fn(() => popup),
    );
    sdkMock.getImportSignIn.mockResolvedValue({ available: true, reason: null, picks: false, picker: null });
    sdkMock.startImportSignIn.mockResolvedValue(started);
    sdkMock.completeImportSignIn.mockResolvedValue({ state: 'pending', connectionId: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('says what Frameleaf is allowed to do in Dropbox and that the password is typed in Dropbox’s window', async () => {
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected });
    expect(screen.getByRole('region', { name: 'Sign in to Dropbox' })).toBeInTheDocument();
    expect(
      screen.getByText('A Dropbox window opens for you to sign in. Your password is typed there, never here.'),
    ).toBeInTheDocument();
    expect(screen.getByText('See your folders and download your photos and videos')).toBeInTheDocument();
    expect(screen.getByText('Can’t change, move or delete anything in Dropbox')).toBeInTheDocument();
    await waitFor(() => expect(sdkMock.getImportSignIn).toHaveBeenCalledWith({ provider: 'dropbox' }));
    expect(screen.getByRole('button', { name: 'Sign in with Dropbox' })).toBeEnabled();
  });

  it('names Microsoft for OneDrive and Google’s own window for Google Drive', () => {
    const { unmount } = render(DriveSignIn, { source: DRIVE_SOURCES.onedrive, onConnected });
    expect(screen.getByRole('button', { name: 'Sign in with Microsoft' })).toBeInTheDocument();
    unmount();
    render(DriveSignIn, { source: DRIVE_SOURCES['google-drive'], onConnected });
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
    expect(screen.getByText('See and download only the folders you pick in Google’s own window')).toBeInTheDocument();
    expect(screen.getByText('Can’t see anything else in your Drive')).toBeInTheDocument();
  });

  it('asks an unlinked server to be linked to a Frameleaf account first', async () => {
    sdkMock.getImportSignIn.mockResolvedValue({ available: false, reason: 'not-linked', picks: false, picker: null });
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected });
    expect(await screen.findByText('Link this server to a Frameleaf account first')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Dropbox' })).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Link a Frameleaf account' }));
    expect(goto).toHaveBeenCalledWith('/user-settings?area=cloud&section=cloud-account');
  });

  it('opens the provider’s window, waits, and carries on by itself once the person has allowed it', async () => {
    sdkMock.completeImportSignIn
      .mockResolvedValueOnce({ state: 'pending', connectionId: null })
      .mockResolvedValue({ state: 'connected', connectionId: 'c9' });
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Waiting for Dropbox');
    expect(window.open).toHaveBeenCalled();
    expect(popup.location.replace).toHaveBeenCalledWith(started.authorizationUrl);
    // The page that opened it is not handed to the provider's window.
    expect(popup.opener).toBeNull();
    expect(sdkMock.startImportSignIn).toHaveBeenCalledWith({ provider: 'dropbox', importSignInStartDto: {} });
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('c9'));
    expect(sdkMock.completeImportSignIn).toHaveBeenCalledWith({
      provider: 'dropbox',
      importSignInCompleteDto: { signInToken: 'sealed' },
    });
    expect(popup.close).toHaveBeenCalled();
  });

  it('says the sign-in was closed when the person refuses, and lets them try again', async () => {
    sdkMock.completeImportSignIn.mockResolvedValue({ state: 'denied', connectionId: null });
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    expect(await screen.findByText('Dropbox sign-in was closed before it finished')).toBeInTheDocument();
    expect(screen.getByText('Nothing was connected. Press the button to try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Dropbox' })).toBeEnabled();
    expect(onConnected).not.toHaveBeenCalled();
  });

  it('keeps waiting when the window reads as closed, as it does while a provider isolates its page', async () => {
    popup.closed = true;
    for (let i = 0; i < 6; i++) {
      sdkMock.completeImportSignIn.mockResolvedValueOnce({ state: 'pending', connectionId: null });
    }
    sdkMock.completeImportSignIn.mockResolvedValue({ state: 'connected', connectionId: 'c9' });
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('c9'));
  });

  it('stops waiting when the person presses Cancel', async () => {
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 50 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Dropbox sign-in was closed before it finished')).toBeInTheDocument();
    expect(popup.close).toHaveBeenCalled();
  });

  it('ignores the answer to a sign-in that was cancelled, even once another has started', async () => {
    let answerFirst: (value: { state: string; connectionId: null }) => void = () => {};
    sdkMock.completeImportSignIn.mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)) as never);
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    await waitFor(() => expect(sdkMock.completeImportSignIn).toHaveBeenCalledTimes(1));
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    await screen.findByRole('button', { name: 'Cancel' });
    answerFirst({ state: 'denied', connectionId: null });
    await waitFor(() => expect(sdkMock.completeImportSignIn.mock.calls.length).toBeGreaterThan(3));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('stops waiting at the time limit while an answer is still outstanding', async () => {
    sdkMock.startImportSignIn.mockResolvedValue({ ...started, expiresAt: new Date(Date.now() + 100).toISOString() });
    sdkMock.completeImportSignIn.mockReturnValue(new Promise(() => {}) as never);
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    expect(await screen.findByText('Dropbox sign-in was closed before it finished')).toBeInTheDocument();
    // Not known, so it does not say that nothing was connected.
    expect(screen.getByText(en.frameleaf_drive_closed_unsure)).toBeInTheDocument();
  });

  it('carries on when the answer that it connected comes after the time limit', async () => {
    let answerLate: (value: { state: string; connectionId: string }) => void = () => {};
    sdkMock.startImportSignIn.mockResolvedValue({ ...started, expiresAt: new Date(Date.now() + 100).toISOString() });
    sdkMock.completeImportSignIn.mockReturnValue(new Promise((resolve) => (answerLate = resolve)) as never);
    render(DriveSignIn, { source: DRIVE_SOURCES.dropbox, onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dropbox' }));
    await screen.findByText(en.frameleaf_drive_closed_unsure);
    answerLate({ state: 'connected', connectionId: 'c9' });
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('c9'));
  });

  it('signs in again to a connection whose sign-in ran out', async () => {
    sdkMock.completeImportSignIn.mockResolvedValue({ state: 'connected', connectionId: 'c1' });
    render(DriveSignIn, { source: DRIVE_SOURCES.onedrive, connectionId: 'c1', onConnected, pollMs: 5 });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Microsoft' }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('c1'));
    expect(sdkMock.startImportSignIn).toHaveBeenCalledWith({
      provider: 'onedrive',
      importSignInStartDto: { connectionId: 'c1' },
    });
  });
});
