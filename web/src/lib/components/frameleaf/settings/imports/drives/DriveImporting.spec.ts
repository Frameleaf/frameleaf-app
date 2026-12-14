import { TakeoutPhase, TakeoutState } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveImporting from './DriveImporting.svelte';

const auth = vi.hoisted(() => ({ user: { isAdmin: true } }));
const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));

const counts = { imported: 2000, matched: 140, items: 6930 };
const importing = (state = TakeoutState.Importing, errorCode: string | null = null) =>
  driveRun({ state, phase: TakeoutPhase.Importing, errorCode, counts });

describe('A cloud-drive import at work (FL-1016)', () => {
  const handlers = {
    onPause: vi.fn(),
    onResume: vi.fn(),
    onCancel: vi.fn(),
    onFix: vi.fn(),
    onRetry: vi.fn(),
  };
  const show = (run = importing(), source = DRIVE_SOURCES.dropbox, connection = driveConnection()) =>
    render(DriveImporting, { source, connection, run, ...handlers });
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    auth.user.isAdmin = true;
  });

  it('shows how far the import is and that it carries on by itself', () => {
    show();
    expect(screen.getByRole('heading', { name: 'Importing from Dropbox' })).toBeInTheDocument();
    expect(screen.getByText(/It carries on by itself on the server/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2,140 of 6,930 photos and videos added');
    expect(screen.getByRole('progressbar', { name: 'Import' })).toHaveAttribute('aria-valuenow', '31');
    expect(screen.getByText('Nothing is deleted at the source.')).toBeInTheDocument();
  });

  it('names the server itself, not Nextcloud, when it is another WebDAV server', () => {
    const connection = driveConnection({ provider: 'webdav', displayName: 'WebDAV (taylor on files.example.test)' });
    show(importing(), DRIVE_SOURCES.webdav, connection);
    expect(screen.getByRole('heading', { name: 'Importing from WebDAV' })).toBeInTheDocument();
  });

  it('pauses, and carries on from a pause', async () => {
    const { unmount } = show();
    await fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(handlers.onPause).toHaveBeenCalled();
    unmount();
    show(importing(TakeoutState.Paused));
    expect(screen.getByRole('status')).toHaveTextContent('paused');
    await fireEvent.click(screen.getByRole('button', { name: 'Carry on' }));
    expect(handlers.onResume).toHaveBeenCalled();
  });

  it('asks before cancelling, and says the photos already added stay', async () => {
    show();
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel import' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel this import?' });
    expect(dialog).toHaveTextContent('Photos already added stay in your library; the rest are left out.');
    expect(handlers.onCancel).not.toHaveBeenCalled();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Cancel import' }).at(-1)!);
    await waitFor(() => expect(handlers.onCancel).toHaveBeenCalled());
  });

  it('asks to sign in again when the drive’s sign-in ran out', async () => {
    show(importing(TakeoutState.Failed, 'import_connection_sign_in_required'));
    expect(screen.getByRole('heading', { name: 'Dropbox needs you to sign in again' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'The import stopped at 2,140 of 6,930. Photos already added stay. Sign in and the import carries on from there.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('stopped');
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in to Dropbox' }));
    expect(handlers.onFix).toHaveBeenCalled();
  });

  it('asks for a new app password when a Nextcloud stopped accepting the old one', () => {
    show(
      importing(TakeoutState.Failed, 'import_connection_sign_in_required'),
      DRIVE_SOURCES.webdav,
      driveConnection({ provider: 'webdav', displayName: 'Nextcloud (taylor on cloud.example.test)' }),
    );
    expect(screen.getByRole('heading', { name: 'Nextcloud stopped accepting the app password' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Enter a new app password' })).toBeInTheDocument();
  });

  it('says the library is out of room, opens Storage for an administrator and carries on', async () => {
    show(importing(TakeoutState.Failed, 'takeout_no_space'));
    expect(screen.getByRole('heading', { name: 'Your library is out of room' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Open Storage' }));
    expect(goto).toHaveBeenCalledWith('/user-settings?area=storage');
    await fireEvent.click(screen.getByRole('button', { name: 'Carry on' }));
    expect(handlers.onRetry).toHaveBeenCalled();
  });

  it('does not send a member to the server’s storage settings', () => {
    auth.user.isAdmin = false;
    show(importing(TakeoutState.Failed, 'takeout_no_space'));
    expect(screen.queryByRole('button', { name: 'Open Storage' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Carry on' })).toBeInTheDocument();
  });

  it('says the drive can’t be reached, that nothing is lost, and tries now', async () => {
    show(importing(TakeoutState.Failed, 'import_connection_source_failed'));
    expect(screen.getByRole('heading', { name: 'Frameleaf can’t reach Dropbox right now' })).toBeInTheDocument();
    expect(screen.getByText(/2,140 photos are already in and nothing is lost\./)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
    expect(handlers.onRetry).toHaveBeenCalled();
  });
});
