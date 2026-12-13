import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveGooglePicked from './DriveGooglePicked.svelte';

const google = (roots: string[] = []) =>
  driveConnection({ provider: 'google-drive', displayName: 'Google Drive (taylor@example.test)', roots });

describe('Google Drive: folders picked in Google’s own window (FL-1016)', () => {
  const onChanged = vi.fn();
  const onBack = vi.fn();
  const onNext = vi.fn();
  const popup = { closed: false, close: vi.fn(), opener: {} as unknown, location: { replace: vi.fn() } };
  const props = (roots: string[] = []) => ({
    source: DRIVE_SOURCES['google-drive'],
    connection: google(roots),
    onChanged,
    onBack,
    onNext,
    pollMs: 5,
  });
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    popup.closed = false;
    vi.stubGlobal(
      'open',
      vi.fn(() => popup),
    );
    sdkMock.getImportConnectionFolders.mockResolvedValue({
      folders: [
        { path: 'id-photos', name: 'Photos' },
        { path: 'id-scans', name: 'Scans' },
      ],
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('says Frameleaf only sees what is picked in Google’s window, and nothing is picked yet', () => {
    render(DriveGooglePicked, props());
    expect(screen.getByRole('region', { name: 'Choose folders in Google’s window' })).toBeInTheDocument();
    expect(screen.getByText(/Frameleaf only ever sees the folders you pick there/)).toBeInTheDocument();
    expect(screen.getByText('No folders picked yet')).toBeInTheDocument();
    expect(screen.getByText('Pick at least one folder')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check these folders' })).toBeDisabled();
  });

  it('opens Google’s window through Frameleaf Cloud and takes up what was picked', async () => {
    sdkMock.startImportPick.mockResolvedValue({
      pickerUrl: 'https://cloud.example.test/pick/abc',
      pickToken: 'sealed',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    // The window reads as closed while Google's page is isolated: the wait goes on.
    popup.closed = true;
    for (let i = 0; i < 5; i++) {
      sdkMock.completeImportPick.mockResolvedValueOnce({ state: 'pending', connectionId: null, added: 0 });
    }
    sdkMock.completeImportPick.mockResolvedValue({ state: 'picked', connectionId: 'c1', added: 2 });
    sdkMock.getImportConnection.mockResolvedValue(google(['id-photos', 'id-scans']));
    render(DriveGooglePicked, props());
    await fireEvent.click(screen.getByRole('button', { name: 'Choose folders in Google Drive…' }));
    expect(await screen.findByText('Waiting for Google')).toBeInTheDocument();
    expect(sdkMock.startImportPick).toHaveBeenCalledWith({
      provider: 'google-drive',
      importPickStartDto: { connectionId: 'c1' },
    });
    expect(popup.location.replace).toHaveBeenCalledWith('https://cloud.example.test/pick/abc');
    await waitFor(() =>
      expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ roots: ['id-photos', 'id-scans'] })),
    );
    expect(sdkMock.completeImportPick).toHaveBeenCalledWith({
      provider: 'google-drive',
      importPickCompleteDto: { pickToken: 'sealed' },
    });
  });

  it('lists the picks by the names Google gives them and removes one', async () => {
    sdkMock.setImportConnectionRoots.mockResolvedValue(google(['id-scans']));
    render(DriveGooglePicked, props(['id-photos', 'id-scans']));
    const row = (await screen.findByText('Photos')).closest('li') as HTMLElement;
    expect(within(row).getByText('Picked')).toBeInTheDocument();
    expect(screen.getByText('2 folders chosen')).toBeInTheDocument();
    await fireEvent.click(within(row).getByRole('button', { name: 'Remove Photos' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ roots: ['id-scans'] })));
    expect(sdkMock.setImportConnectionRoots).toHaveBeenCalledWith({
      id: 'c1',
      importConnectionRootsDto: { roots: ['id-scans'] },
    });
  });

  it('checks the picked folders', async () => {
    render(DriveGooglePicked, props(['id-photos']));
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenCalledWith(['id-photos']);
  });

  it('says when Google’s window cannot be opened', async () => {
    sdkMock.startImportPick.mockRejectedValue(new Error('offline'));
    render(DriveGooglePicked, props());
    await fireEvent.click(screen.getByRole('button', { name: 'Choose folders in Google Drive…' }));
    expect(await screen.findAllByText('Google’s window could not be used')).not.toHaveLength(0);
    expect(popup.close).toHaveBeenCalled();
  });
});
