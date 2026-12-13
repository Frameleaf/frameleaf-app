import { TakeoutPhase, TakeoutState } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveConnected from './DriveConnected.svelte';

const done = (id: string, imported: number) =>
  driveRun({ id, state: TakeoutState.Completed, phase: TakeoutPhase.Completed, counts: { imported } });

describe('A connected cloud drive (FL-1016)', () => {
  const handlers = {
    onCheck: vi.fn(),
    onChange: vi.fn(),
    onDaily: vi.fn(),
    onFix: vi.fn(),
    onDisconnect: vi.fn(),
  };
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.resetAllMocks());

  it('says the drive is connected, when it was last checked and what it has brought in', async () => {
    render(DriveConnected, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      runs: [done('r2', 12), done('r1', 0)],
      ...handlers,
    });
    expect(screen.getByRole('heading', { name: 'Dropbox is connected' })).toBeInTheDocument();
    expect(screen.getByText(/^Checked on .*6,942 photos and videos so far\.$/)).toBeInTheDocument();
    const folders = screen.getByRole('region', { name: 'Folders' });
    expect(within(folders).getByText('Signed in as taylor@example.test.')).toBeInTheDocument();
    expect(within(folders).getByText('Camera Uploads')).toBeInTheDocument();
    const recent = screen.getByRole('region', { name: 'Recent checks' });
    expect(within(recent).getByText('12 new photos')).toBeInTheDocument();
    expect(within(recent).getByText('Nothing new')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(handlers.onCheck).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Change folders' }));
    expect(handlers.onChange).toHaveBeenCalled();
  });

  it('says a one-time import is not checked again, and turns the daily check on', async () => {
    render(DriveConnected, {
      source: DRIVE_SOURCES.webdav,
      connection: driveConnection({
        provider: 'webdav',
        displayName: 'Nextcloud (taylor on cloud.example.test)',
        dailyCheck: false,
        importedItems: 6930,
      }),
      // Checked on the 10th, imported on the 12th.
      runs: [
        driveRun({
          state: TakeoutState.Completed,
          phase: TakeoutPhase.Completed,
          counts: { imported: 6930 },
          createdAt: '2026-11-10T12:00:00.000Z',
          updatedAt: '2026-11-12T12:00:00.000Z',
        }),
      ],
      ...handlers,
    });
    expect(screen.getByRole('heading', { name: 'Nextcloud is connected' })).toBeInTheDocument();
    expect(
      screen.getByText(/^Imported once, on .*12.*: 6,930 photos and videos\. The daily check is off\.$/),
    ).toBeInTheDocument();
    expect(screen.getByText('Nothing more comes in unless you press Check now.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('switch', { name: 'Check for new photos daily' }));
    expect(handlers.onDaily).toHaveBeenCalledWith(true);
  });

  it('asks to sign in again when the sign-in ran out, and holds Check now', async () => {
    render(DriveConnected, {
      source: DRIVE_SOURCES.onedrive,
      connection: driveConnection({ provider: 'onedrive', status: 'sign_in_required' }),
      runs: [
        driveRun({
          state: TakeoutState.Failed,
          phase: TakeoutPhase.Scanning,
          errorCode: 'import_connection_sign_in_required',
        }),
      ],
      ...handlers,
    });
    expect(screen.getByRole('heading', { name: 'OneDrive needs you to sign in again' })).toBeInTheDocument();
    expect(
      screen.getByText(/^Nothing has come in since .*The photos already here are not affected\.$/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check now' })).not.toBeInTheDocument();
    const recent = screen.getByRole('region', { name: 'Recent checks' });
    expect(within(recent).getByText('Could not check')).toBeInTheDocument();
    expect(within(recent).getByText('Sign-in has run out')).toBeInTheDocument();
    expect(within(recent).getByText('Needs you')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in to OneDrive' }));
    expect(handlers.onFix).toHaveBeenCalled();
  });

  it('says photos outside any folder are left out, and goes to add them', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [], loose: 214 });
    render(DriveConnected, { source: DRIVE_SOURCES.dropbox, connection: driveConnection(), ...handlers });
    expect(await screen.findByText('214 photos and videos are outside any folder')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Add them' }));
    expect(handlers.onChange).toHaveBeenCalled();
  });

  it.each([{ roots: [''] }, { roots: [] }])('shows the whole drive as one line for $roots', ({ roots }) => {
    render(DriveConnected, { source: DRIVE_SOURCES.dropbox, connection: driveConnection({ roots }), ...handlers });
    const section = screen.getByRole('region', { name: 'What comes in' });
    expect(within(section).getByText('Everything in Dropbox')).toBeInTheDocument();
    expect(within(section).getAllByText('Included')).toHaveLength(1);
    expect(within(section).getByText(/^Each night Frameleaf looks through everything in Dropbox/)).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Change what comes in' })).toBeInTheDocument();
  });

  it('lists the photos outside any folder beside the folders', () => {
    const connection = driveConnection({ roots: ['Photos', '.'] });
    render(DriveConnected, { source: DRIVE_SOURCES.dropbox, connection, ...handlers });
    const section = screen.getByRole('region', { name: 'What comes in' });
    expect(within(section).getByText('Photos')).toBeInTheDocument();
    expect(within(section).getByText('Photos outside any folder')).toBeInTheDocument();
    expect(within(section).getByText(en.frameleaf_drive_daily_folders_loose)).toBeInTheDocument();
  });

  it('names Google Drive’s folders as Google does and says how to add a new one', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [{ path: 'id-scans', name: 'Scans' }] });
    render(DriveConnected, {
      source: DRIVE_SOURCES['google-drive'],
      connection: driveConnection({ provider: 'google-drive', roots: ['id-scans'] }),
      ...handlers,
    });
    expect(await screen.findByText('Scans')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pick folders in Google…' })).toBeInTheDocument();
    expect(screen.getByText('Made a new folder in Google Drive?')).toBeInTheDocument();
  });

  it('does not say all of Google Drive is included when nothing is picked', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [] });
    render(DriveConnected, {
      source: DRIVE_SOURCES['google-drive'],
      connection: driveConnection({ provider: 'google-drive', roots: [] }),
      ...handlers,
    });
    expect(await screen.findByText('No folders picked yet')).toBeInTheDocument();
    expect(screen.queryByText('Everything in Google Drive')).not.toBeInTheDocument();
  });

  it('links to a check that is waiting for the person', () => {
    render(DriveConnected, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      runs: [driveRun({ id: 'r7', counts: { ready: 4 } })],
      ...handlers,
    });
    const recent = screen.getByRole('region', { name: 'Recent checks' });
    expect(within(recent).getByText('4 new photos found')).toBeInTheDocument();
    expect(within(recent).getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      '/user-settings?area=backup&section=cloud-drive&source=dropbox&connection=c1&run=r7',
    );
  });

  it('keeps a finished import with files it could not add within reach', () => {
    render(DriveConnected, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      runs: [
        driveRun({ id: 'r8', state: TakeoutState.Completed, phase: TakeoutPhase.Completed, counts: { failed: 2 } }),
      ],
      ...handlers,
    });
    const recent = screen.getByRole('region', { name: 'Recent checks' });
    expect(within(recent).getByText('Could not be added')).toBeInTheDocument();
    expect(within(recent).queryByText('Up to date')).not.toBeInTheDocument();
    expect(within(recent).getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      expect.stringMatching(/run=r8$/),
    );
  });

  it('asks before disconnecting, and says the photos stay and nothing is deleted in the drive', async () => {
    render(DriveConnected, { source: DRIVE_SOURCES.dropbox, connection: driveConnection(), ...handlers });
    expect(
      screen.getByText(
        'Frameleaf stops checking and forgets the sign-in. Photos already in your library stay. Nothing is deleted at the source.',
      ),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Disconnect…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect Dropbox?' });
    expect(dialog).toHaveTextContent(
      'The 6,942 photos and videos it brought in stay in your library, with their albums.',
    );
    expect(dialog).toHaveTextContent('Nothing is deleted in Dropbox.');
    expect(dialog).toHaveTextContent('Frameleaf stops checking for new photos and forgets the sign-in.');
    expect(handlers.onDisconnect).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(handlers.onDisconnect).toHaveBeenCalled());
  });
});
