import { TakeoutPhase, TakeoutSourceKind, TakeoutState, type TakeoutResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { driveItem, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import ExportImportPage from './ExportImportPage.svelte';

const state = vi.hoisted(() => ({ url: undefined as unknown as URL, goto: vi.fn() }));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({ goto: state.goto }));

const HUB = '/user-settings?area=backup';
const open = (kind: 'flickr' | 'chat-export', query = '') => {
  state.url = new SvelteURL(`http://localhost${HUB}&section=${kind}${query}`);
  return render(ExportImportPage, { kind, pollMs: 5 });
};
const part = (name: string, received: number, size = 10) => ({
  id: name,
  kind: TakeoutSourceKind.Zip,
  name,
  received,
  size,
  rejected: 0,
  scanned: false,
});
const uploading = (overrides: Partial<TakeoutResponseDto> = {}, format = 'flickr') =>
  driveRun({
    id: 'i1',
    state: TakeoutState.Sources,
    phase: TakeoutPhase.Sources,
    options: { albums: true, format },
    ...(overrides as object),
  });
const review = (format: string, overrides: object = {}) =>
  driveRun({
    id: 'i1',
    sources: [part('export.zip', 10)],
    options: { albums: true, format },
    counts: { files: 20, items: 14, newAssets: 12, matchedOriginals: 2, ready: 14 },
    albums: [
      { folder: 'a', name: 'Summer', count: 9, selected: true, year: false },
      { folder: 'b', name: 'Winter', count: 3, selected: true, year: false },
    ],
    ...overrides,
  });
const choose = (container: HTMLElement, files: File[]) =>
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } });

describe('One Flickr or chat export’s page (FL-1045, FL-1048)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    state.goto.mockImplementation((url: string) => {
      state.url.href = `http://localhost${url}`;
      return Promise.resolve();
    });
    sdkMock.listTakeoutImports.mockResolvedValue([]);
    sdkMock.getTakeoutItems.mockResolvedValue({ items: [], total: 0, hiddenLocked: 0 });
  });

  it('opens on how to get a Flickr export, with the Beta label and the way back', async () => {
    open('flickr');
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('Import from Flickr');
    expect(heading).toHaveTextContent('Beta');
    expect(await screen.findByRole('button', { name: 'Choose the ZIP files…' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  });

  it('asks which chat app an export is from, and keeps the choice in the address', async () => {
    open('chat-export');
    await fireEvent.click(await screen.findByRole('radio', { name: /Telegram/ }));
    expect(state.goto).toHaveBeenCalledWith(`${HUB}&section=chat-export&app=telegram`, { replaceState: true });
    expect(await screen.findByRole('button', { name: 'Choose the ZIP file…' })).toBeInTheDocument();
  });

  it('goes back to an import of its own kind that is still under way', async () => {
    const run = review('whatsapp');
    sdkMock.listTakeoutImports.mockResolvedValue([
      review('flickr', { id: 'f1' }),
      driveRun({ id: 'google', options: { albums: true } }),
      run,
    ]);
    sdkMock.getTakeoutImport.mockResolvedValue(run);
    open('chat-export');
    await waitFor(() =>
      expect(state.goto).toHaveBeenCalledWith(`${HUB}&section=chat-export&import=i1`, { replaceState: true }),
    );
    expect(await screen.findByRole('button', { name: 'Import 12 photos and videos' })).toBeInTheDocument();
  });

  it('refuses a file that is not a ZIP before an import is made', async () => {
    const { container } = open('flickr');
    await screen.findByRole('button', { name: 'Choose the ZIP files…' });
    await choose(container, [new File(['x'], 'photo.jpg')]);
    expect(await screen.findByText(en.frameleaf_flickr_error_not_zip)).toBeInTheDocument();
    expect(sdkMock.createTakeoutImport).not.toHaveBeenCalled();
  });

  it('makes the import in the format of the page and uploads each file', async () => {
    let run = uploading();
    sdkMock.createTakeoutImport.mockResolvedValue(run);
    sdkMock.getTakeoutImport.mockImplementation(() => Promise.resolve(run) as never);
    sdkMock.createTakeoutArchive.mockImplementation((({
      takeoutArchiveCreateDto: { name, size },
    }: Parameters<typeof sdkMock.createTakeoutArchive>[0]) => {
      const added = part(name, 0, size);
      run = { ...run, sources: [...run.sources, added] };
      return Promise.resolve(added);
    }) as never);
    sdkMock.uploadTakeoutArchiveChunk.mockImplementation((({
      archiveId,
      body,
    }: Parameters<typeof sdkMock.uploadTakeoutArchiveChunk>[0]) => {
      const sources = run.sources.map((each) =>
        each.id === archiveId ? { ...each, received: (body as Blob).size } : each,
      );
      run = { ...run, sources };
      return Promise.resolve(sources.find(({ id }) => id === archiveId));
    }) as never);
    const { container } = open('flickr');
    await screen.findByRole('button', { name: 'Choose the ZIP files…' });
    await choose(container, [new File(['one'], 'data-download-1.zip'), new File(['two!'], 'data-download-2.zip')]);
    expect(await screen.findByText('All 2 files are uploaded')).toBeInTheDocument();
    expect(sdkMock.createTakeoutImport).toHaveBeenCalledWith({
      takeoutCreateDto: expect.objectContaining({ format: 'flickr' }),
    });
    expect(sdkMock.createTakeoutImport).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check this export' })).toBeEnabled());
  });

  it('warns about a gap in Flickr’s numbered parts, and can check without it', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(
      uploading({ sources: [part('data-download-1.zip', 10), part('data-download-3.zip', 10)] }),
    );
    sdkMock.scanTakeoutImport.mockResolvedValue(
      uploading({ phase: TakeoutPhase.Scanning, state: TakeoutState.Scanning }),
    );
    open('flickr', '&import=i1');
    expect(await screen.findByText('A part seems to be missing')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Check without it' }));
    expect(sdkMock.scanTakeoutImport).toHaveBeenCalledWith({ id: 'i1' });
  });

  it('says where an upload stopped, and waits for the rest before checking', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(uploading({ sources: [part('data-download-1.zip', 4)] }));
    open('flickr', '&import=i1');
    expect(await screen.findByText('data-download-1.zip stopped at 40%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check this export' })).toBeDisabled();
  });

  it('imports private Flickr photos as normal ones unless Locked is turned on', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(review('flickr'));
    sdkMock.startTakeoutImport.mockResolvedValue(
      review('flickr', { state: TakeoutState.Importing, phase: TakeoutPhase.Importing }),
    );
    open('flickr', '&import=i1');
    const locked = await screen.findByRole('switch', { name: 'Put private photos in Locked' });
    expect(locked).not.toBeChecked();
    await fireEvent.click(locked);
    await fireEvent.click(screen.getByRole('button', { name: 'Import 12 photos and videos' }));
    expect(sdkMock.startTakeoutImport).toHaveBeenCalledWith({
      id: 'i1',
      takeoutOptionsDto: expect.objectContaining({ albums: true, lockPrivate: true, selectedAlbums: ['a', 'b'] }),
    });
  });

  it('sends the chat choices: no albums, and who sent each photo', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(review('whatsapp'));
    sdkMock.startTakeoutImport.mockResolvedValue(review('whatsapp'));
    open('chat-export', '&import=i1');
    await fireEvent.click(await screen.findByRole('switch', { name: 'Make an album for each chat' }));
    await fireEvent.click(screen.getByRole('switch', { name: 'Add who sent it to the description' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Import 12 photos and videos' }));
    expect(sdkMock.startTakeoutImport).toHaveBeenCalledWith({
      id: 'i1',
      takeoutOptionsDto: expect.objectContaining({ albumPerChat: false, senderInDescription: true }),
    });
  });

  it('removes a file that is not an export, and starts over', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(
      review('flickr', { counts: { files: 3, items: 3, newAssets: 3 }, albums: [], report: { missingMetadata: 3 } }),
    );
    open('flickr', '&import=i1');
    expect(await screen.findByText('This isn’t a Flickr export')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Choose other files' }));
    await waitFor(() => expect(sdkMock.deleteTakeoutImport).toHaveBeenCalledWith({ id: 'i1' }));
    expect(await screen.findByRole('button', { name: 'Choose the ZIP files…' })).toBeInTheDocument();
    // Asked to start over, so no earlier import is gone back to.
    expect(sdkMock.listTakeoutImports).not.toHaveBeenCalled();
  });

  it.each([
    ['flickr', { newAssets: 12, matchedOriginals: 2 }],
    ['whatsapp', { newAssets: 0, matchedOriginals: 2 }],
  ])('tells photos that are only in the Trash from ones the library has (%s)', async (format, counts) => {
    sdkMock.getTakeoutImport.mockResolvedValue(
      review(format, { counts: { files: 17, items: 17, ...counts, inTrash: 3 } }),
    );
    open(format === 'flickr' ? 'flickr' : 'chat-export', '&import=i1');
    expect(await screen.findByText(/^3 photos are only in your Trash/)).toBeInTheDocument();
    expect(screen.queryByText(/^5 /)).not.toBeInTheDocument();
  });

  it('asks before cancelling from the review, then removes what was uploaded', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(review('flickr'));
    open('flickr', '&import=i1');
    await fireEvent.click(await screen.findByRole('button', { name: 'Cancel import' }));
    const dialog = await screen.findByRole('dialog');
    expect(sdkMock.deleteTakeoutImport).not.toHaveBeenCalled();
    await fireEvent.click(
      [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel import')!,
    );
    await waitFor(() => expect(sdkMock.deleteTakeoutImport).toHaveBeenCalledWith({ id: 'i1' }));
  });

  it('lists what was not added, with a way to try again', async () => {
    const done = review('whatsapp', {
      state: TakeoutState.Completed,
      phase: TakeoutPhase.Completed,
      counts: { files: 20, items: 14, imported: 12, matched: 1, failed: 1 },
      report: { missingMetadata: 0, skippedVoiceNotes: 4, skippedStickers: 3 },
    });
    sdkMock.getTakeoutImport.mockResolvedValue(done);
    sdkMock.getTakeoutItems.mockResolvedValue({ items: [driveItem()], total: 1, hiddenLocked: 0 });
    open('chat-export', '&import=i1');
    expect(await screen.findByText('IMG_2231.HEIC')).toBeInTheDocument();
    expect(screen.getByText(/7 other files/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(sdkMock.startTakeoutImport).toHaveBeenCalledWith(expect.objectContaining({ id: 'i1' }));
  });

  it('shows how much of an import is done while the server leaves the count of new photos out', async () => {
    const run = review('flickr', {
      state: TakeoutState.Importing,
      phase: TakeoutPhase.Importing,
      counts: { items: 3406, imported: 500, newAssets: 0 },
    });
    sdkMock.getTakeoutImport.mockResolvedValue(run);
    sdkMock.controlTakeoutImport.mockResolvedValue({ ...run, state: TakeoutState.Paused });
    open('flickr', '&import=i1');
    expect(await screen.findByRole('status')).toHaveTextContent('500 of 3,406 photos and videos added');
    sdkMock.getTakeoutImport.mockResolvedValue({ ...run, state: TakeoutState.Paused });
    await fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(await screen.findByRole('button', { name: 'Carry on' })).toBeInTheDocument();
  });

  it('does not let an answer asked for before Carry on undo it', async () => {
    const run = review('flickr', {
      state: TakeoutState.Importing,
      phase: TakeoutPhase.Importing,
      counts: { items: 9 },
    });
    const pausedRun = { ...run, state: TakeoutState.Paused };
    let late!: (value: TakeoutResponseDto) => void;
    sdkMock.getTakeoutImport.mockResolvedValue(run);
    sdkMock.controlTakeoutImport.mockResolvedValueOnce(pausedRun);
    sdkMock.controlTakeoutImport.mockResolvedValue(run);
    open('flickr', '&import=i1');
    const pause = await screen.findByRole('button', { name: 'Pause' });
    sdkMock.getTakeoutImport.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    const asked = sdkMock.getTakeoutImport.mock.calls.length;
    await waitFor(() => expect(sdkMock.getTakeoutImport.mock.calls.length).toBeGreaterThan(asked));
    await fireEvent.click(pause);
    await fireEvent.click(await screen.findByRole('button', { name: 'Carry on' }));
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeInTheDocument();
    late(pausedRun);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  it('says an import stopped, why, and offers to carry on or remove it', async () => {
    const run = review('flickr', {
      state: TakeoutState.Failed,
      phase: TakeoutPhase.Importing,
      error: 'Uploads are paused on this server',
      counts: { items: 14, imported: 5, failed: 1 },
    });
    sdkMock.getTakeoutImport.mockResolvedValue(run);
    sdkMock.startTakeoutImport.mockResolvedValue(run);
    open('flickr', '&import=i1');
    expect(await screen.findByText('The import stopped before it finished')).toBeInTheDocument();
    expect(screen.getByText('Uploads are paused on this server')).toBeInTheDocument();
    expect(screen.queryByText(/albums were made/)).not.toBeInTheDocument();
    expect(screen.getByText('The report')).toBeInTheDocument();
    expect(screen.queryByText(/arrived as usual/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel import' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(sdkMock.startTakeoutImport).toHaveBeenCalledWith(expect.objectContaining({ id: 'i1' }));
  });

  it('keeps a file that was refused in the list, and still sends the ones after it', async () => {
    const sent = part('data-download-2.zip', 4, 4);
    sdkMock.getTakeoutImport.mockResolvedValueOnce(uploading());
    sdkMock.getTakeoutImport.mockResolvedValueOnce(uploading());
    sdkMock.getTakeoutImport.mockResolvedValue(uploading({ sources: [sent] }));
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.createTakeoutArchive.mockRejectedValueOnce({ data: { message: 'No room' } });
    sdkMock.createTakeoutArchive.mockResolvedValue(sent);
    const { container } = open('flickr', '&import=i1');
    await screen.findByRole('button', { name: /Add more/ });
    await choose(container, [new File(['one'], 'data-download-1.zip'), new File(['two!'], 'data-download-2.zip')]);
    expect(await screen.findByText('data-download-1.zip stopped at 0%')).toBeInTheDocument();
    // The server's reason, not a dropped connection.
    expect(screen.getByText('No room')).toBeInTheDocument();
    expect(screen.queryByText(/connection dropped/)).not.toBeInTheDocument();
    expect(screen.getByText('data-download-2.zip')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check this export' })).toBeDisabled();
    // Taking the refused one out lets the rest be checked.
    await fireEvent.click(screen.getByRole('button', { name: /Remove\s*data-download-1\.zip/ }));
    expect(await screen.findByRole('button', { name: 'Check without it' })).toBeEnabled();
    expect(sdkMock.deleteTakeoutArchive).not.toHaveBeenCalled();
  });

  it('names the refused file when another one stopped earlier', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(uploading({ sources: [part('data-download-1.zip', 4)] }));
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.createTakeoutArchive.mockRejectedValue({ data: { message: 'No room' } });
    const { container } = open('flickr', '&import=i1');
    expect(await screen.findByText('data-download-1.zip stopped at 40%')).toBeInTheDocument();
    await choose(container, [new File(['two!'], 'data-download-2.zip')]);
    expect(await screen.findByText('data-download-2.zip stopped at 0%')).toBeInTheDocument();
    expect(screen.getByText('No room')).toBeInTheDocument();
  });

  it('says so when a different file has the name and size of one that is already here', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(uploading({ sources: [part('data-download-1.zip', 4, 4)] }));
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.verifyTakeoutArchiveChunk.mockRejectedValue({ data: { message: 'Not the same file' } });
    const { container } = open('flickr', '&import=i1');
    await screen.findByRole('button', { name: /Add more/ });
    await choose(container, [new File(['one!'], 'data-download-1.zip')]);
    expect(await screen.findByText('Not the same file')).toBeInTheDocument();
  });

  it('still has the files when trying again fails before the first one goes', async () => {
    sdkMock.getTakeoutImport.mockResolvedValueOnce(uploading());
    sdkMock.getTakeoutImport.mockRejectedValue(new Error('offline'));
    const { container } = open('flickr', '&import=i1');
    await screen.findByRole('button', { name: /Add more/ });
    await choose(container, [new File(['one'], 'data-download-1.zip'), new File(['two!'], 'data-download-2.zip')]);
    for (const name of ['data-download-1.zip', 'data-download-2.zip']) {
      expect(await screen.findByRole('button', { name: new RegExp(String.raw`Remove\s*${name}`) })).toBeInTheDocument();
    }
    expect(sdkMock.createTakeoutArchive).not.toHaveBeenCalled();
  });

  it('lists a file chosen twice once', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(uploading());
    sdkMock.createTakeoutArchive.mockReturnValue(new Promise(() => {}) as never);
    const { container } = open('flickr', '&import=i1');
    await screen.findByRole('button', { name: /Add more/ });
    const file = new File(['two'], 'data-download-2.zip');
    await choose(container, [new File(['one'], 'data-download-1.zip'), file, file]);
    expect(await screen.findAllByText('data-download-2.zip')).toHaveLength(1);
  });

  it('can take out a file the check could not read', async () => {
    const failedCheck = uploading({
      state: TakeoutState.Failed,
      phase: TakeoutPhase.Scanning,
      error: 'A file is damaged',
      sources: [part('data-download-1.zip', 10), part('data-download-2.zip', 10)],
    });
    sdkMock.getTakeoutImport.mockResolvedValue(failedCheck);
    open('flickr', '&import=i1');
    expect(await screen.findByText('A file is damaged')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /Remove\s*data-download-2\.zip/ }));
    expect(sdkMock.deleteTakeoutArchive).toHaveBeenCalledWith({ id: 'i1', archiveId: 'data-download-2.zip' });
  });

  it('does not pull a person back who left while it looked for an import', async () => {
    let answer: (runs: TakeoutResponseDto[]) => void = () => {};
    sdkMock.listTakeoutImports.mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    const { unmount } = open('flickr');
    unmount();
    answer([review('flickr')]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.goto).not.toHaveBeenCalled();
  });

  it('says so when the address names an import of another kind', async () => {
    sdkMock.getTakeoutImport.mockResolvedValue(review('whatsapp'));
    open('flickr', '&import=i1');
    expect(await screen.findByText('This import can’t be found')).toBeInTheDocument();
  });
});
