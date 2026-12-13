import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection, driveItem, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveReview from './DriveReview.svelte';

const found = driveRun({
  counts: { files: 8484, items: 6932, ready: 6930, rejected: 40, failed: 2 },
  albums: [
    { folder: 'Photos/Italy 2023', name: 'Italy 2023', count: 1810, selected: true, year: false },
    { folder: 'Photos/Family 2024', name: 'Family 2024', count: 5120, selected: true, year: false },
  ],
});

describe('Review what a drive will bring in (FL-1016)', () => {
  const handlers = { onBack: vi.fn(), onImport: vi.fn(), onFinish: vi.fn() };
  const fresh = driveConnection({ importedItems: 0, lastScanAt: null, dailyCheck: false });
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.resetAllMocks());

  it('says what is new, what can’t be imported and which albums are made, before anything is imported', () => {
    render(DriveReview, { source: DRIVE_SOURCES.dropbox, connection: fresh, run: found, ...handlers });
    const section = screen.getByRole('region', { name: 'What will come in' });
    expect(
      within(section).getByText(
        'Frameleaf looked through 2 folders in Dropbox and found 8,484 files. Nothing has been imported yet.',
      ),
    ).toBeInTheDocument();
    const fact = (label: string) => within(section).getByText(label).closest('div') as HTMLElement;
    expect(fact('New')).toHaveTextContent('6,930');
    expect(fact('New')).toHaveTextContent('Photos and videos to add');
    expect(fact('Already in your library')).toHaveTextContent('they join their albums');
    expect(fact('Can’t be imported')).toHaveTextContent('42');
    expect(fact('Can’t be imported')).toHaveTextContent('Not photos or videos, or damaged');
    expect(fact('Albums')).toHaveTextContent('2');
    expect(within(section).getByText('Becomes the album “Italy 2023”')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import 6,930 photos and videos' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is deleted at the source.')).toBeInTheDocument();
    expect(screen.getByText(/Frameleaf only reads from Dropbox\./)).toBeInTheDocument();
  });

  it('lists the files that could not be read, with the reason', () => {
    render(DriveReview, {
      source: DRIVE_SOURCES.dropbox,
      connection: fresh,
      run: found,
      unreadable: [driveItem()],
      ...handlers,
    });
    const list = screen.getByText('The 2 files that can’t be imported').closest('details') as HTMLElement;
    expect(within(list).getByText('IMG_2231.HEIC')).toBeInTheDocument();
    expect(within(list).getByText('In Photos')).toBeInTheDocument();
    expect(within(list).getByText('The file is damaged and can’t be opened.')).toBeInTheDocument();
    expect(within(list).getByText('And 1 more.')).toBeInTheDocument();
  });

  it('turns albums off and the daily check off, and says what each means', async () => {
    render(DriveReview, { source: DRIVE_SOURCES.dropbox, connection: fresh, run: found, ...handlers });
    expect(
      screen.getByText('Each night Frameleaf looks in these folders and brings in anything new.'),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('switch', { name: 'Check for new photos daily' }));
    expect(screen.getByText('This is a one-time import. You can turn the daily check on later.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('switch', { name: 'Make an album from each folder' }));
    expect(screen.getByText('Photos go to your timeline. No albums are made.')).toBeInTheDocument();
    expect(screen.getAllByText('Goes to your timeline')).toHaveLength(2);
    await fireEvent.click(screen.getByRole('button', { name: 'Import 6,930 photos and videos' }));
    expect(handlers.onImport).toHaveBeenCalled();
  });

  it('warns that photos outside any folder are left out, and goes back to add them', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [], loose: 214 });
    render(DriveReview, { source: DRIVE_SOURCES.dropbox, connection: fresh, run: found, ...handlers });
    expect(await screen.findByText('214 photos and videos are outside any folder')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Change what comes in' }));
    expect(handlers.onBack).toHaveBeenCalled();
  });

  it.each([
    {
      roots: ['Photos', '.'],
      looked: /^Frameleaf looked through 1 folder and the photos outside any folder in Dropbox and found/,
      nightly: en.frameleaf_drive_daily_folders_loose,
    },
    {
      roots: ['.'],
      looked: /^Frameleaf looked through the photos outside any folder in Dropbox and found/,
      nightly: en.frameleaf_drive_daily_loose,
    },
    {
      roots: [''],
      looked: /^Frameleaf looked through everything in Dropbox and found/,
      nightly: en.frameleaf_drive_daily_everything.replace('{name}', 'Dropbox'),
    },
  ])('says what was looked through for $roots', async ({ roots, looked, nightly }) => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [], loose: 214 });
    const connection = { ...fresh, roots };
    render(DriveReview, { source: DRIVE_SOURCES.dropbox, connection, run: found, ...handlers });
    expect(screen.getByText(looked)).toBeInTheDocument();
    expect(screen.getByText(nightly)).toBeInTheDocument();
    const row = (await screen.findByText('Goes to your timeline, no album')).closest('li');
    // Not how many of them are new, so no number is given.
    expect(row).not.toHaveTextContent('214');
    expect(screen.queryByText('214 photos and videos are outside any folder')).not.toBeInTheDocument();
  });

  it('says Google Drive’s daily check only sees the folders picked in Google’s window', () => {
    render(DriveReview, { source: DRIVE_SOURCES['google-drive'], connection: fresh, run: found, ...handlers });
    expect(screen.getByText(/a new folder comes in only after you pick it in Google’s window/)).toBeInTheDocument();
  });

  it('says so when there are no photos or videos in the folders', async () => {
    render(DriveReview, {
      source: DRIVE_SOURCES.dropbox,
      connection: fresh,
      run: driveRun({ counts: { files: 38, rejected: 38 } }),
      ...handlers,
    });
    expect(screen.getByRole('region', { name: 'Nothing to import' })).toBeInTheDocument();
    expect(screen.getByText('No photos or videos in these folders')).toBeInTheDocument();
    expect(
      screen.getByText('They hold 38 other files, such as documents, which Frameleaf doesn’t import.'),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Choose other folders' }));
    expect(handlers.onBack).toHaveBeenCalled();
  });

  it('says so when everything is already in the library, and offers the daily check', async () => {
    render(DriveReview, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection({ importedItems: 8442, dailyCheck: false }),
      run: driveRun({ counts: { files: 8442 } }),
      ...handlers,
    });
    expect(screen.getByRole('region', { name: 'Nothing new to import' })).toBeInTheDocument();
    expect(screen.getByText('All 8,442 photos and videos are already in your library')).toBeInTheDocument();
    expect(screen.getByText('Nothing is copied twice.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Turn on the daily check' }));
    expect(handlers.onFinish).toHaveBeenCalled();
  });
});
