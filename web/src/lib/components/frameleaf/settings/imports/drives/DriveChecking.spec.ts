import { TakeoutPhase, TakeoutState } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveChecking from './DriveChecking.svelte';

describe('Checking a drive’s folders (FL-1016)', () => {
  const handlers = { onFix: vi.fn(), onRetry: vi.fn(), onBack: vi.fn() };
  const scanning = driveRun({
    state: TakeoutState.Scanning,
    phase: TakeoutPhase.Scanning,
    counts: { files: 5120 },
  });
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.resetAllMocks());

  it('says what has been found so far, that nothing is imported yet, and that the page can be closed', () => {
    render(DriveChecking, { source: DRIVE_SOURCES.dropbox, connection: driveConnection(), run: scanning, ...handlers });
    expect(screen.getByRole('region', { name: 'Looking through your folders' })).toBeInTheDocument();
    expect(screen.getByText(/Nothing is imported yet\./)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('5,120 files found so far');
    expect(screen.getByRole('progressbar', { name: 'Check' })).toHaveAttribute(
      'aria-valuetext',
      '5,120 files found so far',
    );
    expect(screen.getByText('You can close this page')).toBeInTheDocument();
  });

  it('asks for a new sign-in when the drive refused the saved one', async () => {
    render(DriveChecking, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      run: scanning,
      problem: 'sign-in',
      ...handlers,
    });
    expect(screen.getByText('Dropbox needs you to sign in again')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in to Dropbox' }));
    expect(handlers.onFix).toHaveBeenCalled();
  });

  it('asks for a new app password on a WebDAV server', () => {
    render(DriveChecking, {
      source: DRIVE_SOURCES.webdav,
      connection: driveConnection(),
      run: scanning,
      problem: 'sign-in',
      ...handlers,
    });
    expect(screen.getByRole('button', { name: 'Enter a new app password' })).toBeInTheDocument();
  });

  it('names the server itself, not Nextcloud, when it is another WebDAV server', () => {
    const connection = driveConnection({ provider: 'webdav', displayName: 'WebDAV (taylor on files.example.test)' });
    render(DriveChecking, { source: DRIVE_SOURCES.webdav, connection, run: scanning, problem: 'source', ...handlers });
    expect(screen.getByText('Frameleaf can’t reach WebDAV right now')).toBeInTheDocument();
    expect(screen.queryByText(/Nextcloud/)).not.toBeInTheDocument();
  });

  it('offers to try again, or to choose other folders, when the drive could not be read', async () => {
    render(DriveChecking, {
      source: DRIVE_SOURCES.onedrive,
      connection: driveConnection(),
      run: scanning,
      problem: 'source',
      ...handlers,
    });
    expect(screen.getByText('Frameleaf can’t reach OneDrive right now')).toBeInTheDocument();
    expect(screen.getByText('The check stopped before it finished. Nothing was imported.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(handlers.onRetry).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Choose other folders' }));
    expect(handlers.onBack).toHaveBeenCalled();
  });
});
