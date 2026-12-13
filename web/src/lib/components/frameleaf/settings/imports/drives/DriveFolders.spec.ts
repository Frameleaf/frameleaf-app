import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveFolders from './DriveFolders.svelte';

const TREE: Record<string, { path: string; name: string }[]> = {
  '': [
    { path: 'Camera Uploads', name: 'Camera Uploads' },
    { path: 'Photos', name: 'Photos' },
  ],
  Photos: [
    { path: 'Photos/Italy 2023', name: 'Italy 2023' },
    { path: 'Photos/Family 2024', name: 'Family 2024' },
  ],
  'Photos/Italy 2023': [],
};

describe('Choose the folders a drive brings in (FL-1016)', () => {
  const onBack = vi.fn();
  const onNext = vi.fn();
  const props = (roots: string[] = []) => ({
    source: DRIVE_SOURCES.dropbox,
    connection: driveConnection({ roots }),
    onBack,
    onNext,
  });
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.getImportConnectionFolders.mockImplementation(({ path }) =>
      Promise.resolve({ folders: TREE[path ?? ''] ?? [] }),
    );
  });

  it('lists the top folders and says who is signed in', async () => {
    render(DriveFolders, props());
    expect(screen.getByRole('region', { name: 'Choose folders in Dropbox' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'Signed in as taylor@example.test. Tick the folders to bring in; folders inside a ticked folder come too.',
      ),
    ).toBeInTheDocument();
    expect(await screen.findByRole('checkbox', { name: 'Photos' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Camera Uploads' })).toBeInTheDocument();
    expect(sdkMock.getImportConnectionFolders).toHaveBeenCalledTimes(1);
    expect(sdkMock.getImportConnectionFolders).toHaveBeenCalledWith({ id: 'c1', path: '' });
    expect(screen.getByText('Tick at least one folder')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check these folders' })).toBeDisabled();
  });

  it('asks the drive for a folder’s contents only when it is opened', async () => {
    render(DriveFolders, props());
    const opener = await screen.findByRole('button', { name: 'Show the folders inside Photos' });
    expect(opener).toHaveAttribute('aria-expanded', 'false');
    await fireEvent.click(opener);
    expect(await screen.findByRole('checkbox', { name: 'Italy 2023' })).toBeInTheDocument();
    expect(sdkMock.getImportConnectionFolders).toHaveBeenLastCalledWith({ id: 'c1', path: 'Photos' });
    expect(screen.getByRole('button', { name: 'Close Photos' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('ticking a folder brings the folders inside it too, and they cannot be unticked on their own', async () => {
    render(DriveFolders, props());
    await fireEvent.click(await screen.findByRole('button', { name: 'Show the folders inside Photos' }));
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Italy 2023' }));
    expect(screen.getByText('1 folder chosen')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Photos' }));
    expect(screen.getByRole('checkbox', { name: 'Italy 2023' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Italy 2023' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Family 2024' })).toBeChecked();
    // One folder is chosen: the one that covers the rest.
    expect(screen.getByText('1 folder chosen')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenCalledWith(['Photos']);
  });

  it('starts from the folders the connection already reads', async () => {
    render(DriveFolders, props(['Camera Uploads']));
    expect(await screen.findByRole('checkbox', { name: 'Camera Uploads' })).toBeChecked();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Photos' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenCalledWith(['Camera Uploads', 'Photos']);
  });

  it('lists a chosen folder the drive no longer has, so it can be unticked', async () => {
    render(DriveFolders, props(['Photos', 'Old name']));
    const gone = await screen.findByRole('checkbox', { name: 'Old name' });
    expect(gone).toBeChecked();
    await fireEvent.click(gone);
    expect(gone).not.toBeChecked();
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenCalledWith(['Photos']);
  });

  it('keeps the chosen folders when the drive lists none, until they are unticked', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [] });
    render(DriveFolders, props(['Photos']));
    const kept = await screen.findByRole('checkbox', { name: 'Photos' });
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenLastCalledWith(['Photos']);
    await fireEvent.click(kept);
    expect(screen.getByText('Everything will be checked')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenLastCalledWith([]);
  });

  it('says Camera Uploads goes to the timeline, and what happens with albums off', async () => {
    render(DriveFolders, props());
    expect(
      screen.getByText(
        'Each folder becomes an album with the same name. Camera Uploads is the exception: its photos go to your timeline without an album.',
      ),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('switch', { name: 'Make an album from each folder' }));
    expect(screen.getByText('Photos go to your timeline. No albums are made.')).toBeInTheDocument();
  });

  it('checks everything when the address holds no folders to choose between', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [] });
    render(DriveFolders, props());
    expect(await screen.findByText('Everything will be checked')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    expect(onNext).toHaveBeenCalledWith([]);
  });

  it('says when the folders cannot be listed and tries again', async () => {
    sdkMock.getImportConnectionFolders.mockRejectedValueOnce(new Error('offline'));
    render(DriveFolders, props());
    expect(await screen.findByText('The folders could not be listed')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('checkbox', { name: 'Photos' })).toBeInTheDocument();
  });

  it('goes back', async () => {
    render(DriveFolders, props());
    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(onBack).toHaveBeenCalled());
  });
});
