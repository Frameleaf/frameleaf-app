import { TakeoutPhase, TakeoutState } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { driveConnection, driveItem, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import CloudDrivePage from './CloudDrivePage.svelte';

const state = vi.hoisted(() => ({ url: undefined as unknown as URL, goto: vi.fn() }));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({ goto: state.goto }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { user: { isAdmin: true } } }));

const BASE = '/user-settings?area=backup&section=cloud-drive';
const open = (query: string) => {
  state.url = new SvelteURL(`http://localhost${BASE}${query}`);
  return render(CloudDrivePage, { pollMs: 5 });
};
const HUB = '/user-settings?area=backup';

describe('One cloud drive’s page (FL-1016)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    // Going somewhere changes the address, as the router does.
    state.goto.mockImplementation((url: string) => {
      state.url.href = `http://localhost${url}`;
      return Promise.resolve();
    });
    sdkMock.getImportConnection.mockResolvedValue(driveConnection());
    sdkMock.getImportConnectionRuns.mockResolvedValue([]);
    sdkMock.getImportConnectionFolders.mockResolvedValue({ folders: [{ path: 'Photos', name: 'Photos' }] });
    sdkMock.getImportSignIn.mockResolvedValue({ available: true, reason: null, picks: false, picker: null });
    sdkMock.getImportConnectionRunItems.mockResolvedValue({ items: [], total: 0, hiddenLocked: 0 });
  });

  it('opens on Connect for a new drive, with the Beta label, the steps and the way back', () => {
    open('&source=dropbox&step=connect');
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('Import from Dropbox');
    expect(heading).toHaveTextContent('Beta');
    expect(
      screen.getByText('Choose folders, see what will come in, then import. Nothing is deleted at the source.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Import' })).toHaveAttribute('href', HUB);
    expect(screen.getByRole('list', { name: 'Import steps' }).querySelector('[aria-current="step"]')).toHaveTextContent(
      'Connect',
    );
    expect(screen.getByRole('button', { name: 'Sign in with Dropbox' })).toBeInTheDocument();
    expect(sdkMock.getImportConnection).not.toHaveBeenCalled();
  });

  it('shows the app-password form for Nextcloud or WebDAV, and goes on to the folders once connected', async () => {
    sdkMock.createImportConnection.mockResolvedValue(driveConnection({ id: 'new', provider: 'webdav' }));
    open('&source=webdav&step=connect');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Import from Nextcloud or WebDAV');
    await fireEvent.input(screen.getByLabelText('Nextcloud address'), {
      target: { value: 'https://cloud.example.test' },
    });
    await fireEvent.input(screen.getByLabelText('Username'), { target: { value: 'taylor' } });
    await fireEvent.input(screen.getByLabelText('App password'), { target: { value: 'abcd-efgh-ijkl' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Test and connect' }));
    await waitFor(() =>
      expect(state.goto).toHaveBeenCalledWith(`${BASE}&source=webdav&connection=new&step=folders`, {
        replaceState: false,
      }),
    );
  });

  it('goes back to the Import page when it is opened for no drive', async () => {
    open('');
    await waitFor(() => expect(state.goto).toHaveBeenCalledWith(HUB, { replaceState: true }));
  });

  it('takes a drive opened from the hub to the import that is waiting for the person', async () => {
    sdkMock.getImportConnectionRuns.mockResolvedValue([driveRun({ id: 'r9', counts: { ready: 3 } })]);
    sdkMock.getImportConnectionRun.mockResolvedValue(driveRun({ id: 'r9', counts: { ready: 3, files: 3 } }));
    open('&source=dropbox&connection=c1');
    await waitFor(() =>
      expect(state.goto).toHaveBeenCalledWith(`${BASE}&source=dropbox&connection=c1&run=r9`, { replaceState: true }),
    );
    expect(await screen.findByRole('region', { name: 'What will come in' })).toBeInTheDocument();
  });

  it('takes a drive that was never checked to its folders, and one that was to its own page', async () => {
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ lastScanAt: null, importedItems: 0, roots: [] }));
    const { unmount } = open('&source=dropbox&connection=c1');
    await waitFor(() =>
      expect(state.goto).toHaveBeenCalledWith(`${BASE}&source=dropbox&connection=c1&step=folders`, {
        replaceState: true,
      }),
    );
    expect(await screen.findByRole('region', { name: 'Choose folders in Dropbox' })).toBeInTheDocument();
    unmount();

    sdkMock.getImportConnection.mockResolvedValue(driveConnection());
    open('&source=dropbox&connection=c1');
    expect(await screen.findByRole('heading', { name: 'Dropbox is connected' })).toBeInTheDocument();
    // A connected drive is named by itself, and the steps are over.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^\s*Dropbox\s+Beta\s*$/);
    expect(screen.queryByRole('list', { name: 'Import steps' })).not.toBeInTheDocument();
  });

  it('saves the chosen folders, starts the check and follows it to the review', async () => {
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ roots: [], lastScanAt: null }));
    sdkMock.setImportConnectionRoots.mockResolvedValue(driveConnection({ roots: ['Photos'] }));
    const scanning = driveRun({ id: 'r2', state: TakeoutState.Scanning, phase: TakeoutPhase.Scanning });
    sdkMock.scanImportConnection.mockResolvedValue(scanning);
    sdkMock.getImportConnectionRun
      .mockResolvedValueOnce(scanning)
      .mockResolvedValue(driveRun({ id: 'r2', counts: { ready: 12, files: 14 } }));
    open('&source=dropbox&connection=c1&step=folders');
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Photos' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Check these folders' }));
    await waitFor(() =>
      expect(state.goto).toHaveBeenCalledWith(`${BASE}&source=dropbox&connection=c1&run=r2&albums=on`, {
        replaceState: false,
      }),
    );
    expect(sdkMock.setImportConnectionRoots).toHaveBeenCalledWith({
      id: 'c1',
      importConnectionRootsDto: { roots: ['Photos'] },
    });
    expect(sdkMock.scanImportConnection).toHaveBeenCalledWith({ id: 'c1' });
    // The check is asked again until it stops, then the review shows by itself.
    expect(await screen.findByRole('button', { name: 'Import 12 photos and videos' })).toBeInTheDocument();
  });

  it('saves the daily check and the album choice when the import starts, then shows it at work', async () => {
    const review = driveRun({ id: 'r2', counts: { ready: 12, files: 14, items: 12 } });
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ dailyCheck: false, importedItems: 0 }));
    sdkMock.getImportConnectionRun.mockResolvedValue(review);
    sdkMock.updateImportConnection.mockResolvedValue(driveConnection({ dailyCheck: true, importedItems: 0 }));
    const importing = { ...review, state: TakeoutState.Importing, phase: TakeoutPhase.Importing };
    sdkMock.startImportConnectionRun.mockImplementation(() => {
      sdkMock.getImportConnectionRun.mockResolvedValue(importing);
      return Promise.resolve(importing);
    });
    open('&source=dropbox&connection=c1&run=r2');
    await fireEvent.click(await screen.findByRole('button', { name: 'Import 12 photos and videos' }));
    expect(await screen.findByRole('heading', { name: 'Importing from Dropbox' })).toBeInTheDocument();
    // A first import starts with the daily check on, as the mock shows it.
    expect(sdkMock.updateImportConnection).toHaveBeenCalledWith({
      id: 'c1',
      importConnectionUpdateDto: { dailyCheck: true },
    });
    expect(sdkMock.startImportConnectionRun).toHaveBeenCalledWith({
      id: 'c1',
      runId: 'r2',
      takeoutOptionsDto: { albums: true },
    });
  });

  it('pauses an import and shows the finished page when it is done', async () => {
    const importing = driveRun({
      id: 'r2',
      state: TakeoutState.Importing,
      phase: TakeoutPhase.Importing,
      counts: { imported: 5, items: 12 },
    });
    sdkMock.getImportConnectionRun.mockResolvedValue(importing);
    sdkMock.controlImportConnectionRun.mockImplementation(() => {
      const finished = driveRun({
        id: 'r2',
        state: TakeoutState.Completed,
        phase: TakeoutPhase.Completed,
        counts: { imported: 11, failed: 1, items: 12 },
      });
      sdkMock.getImportConnectionRun.mockResolvedValue(finished);
      return Promise.resolve({ ...importing, state: TakeoutState.Paused });
    });
    sdkMock.getImportConnectionRunItems.mockResolvedValue({ items: [driveItem()], total: 1, hiddenLocked: 0 });
    open('&source=dropbox&connection=c1&run=r2');
    await fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    expect(sdkMock.controlImportConnectionRun).toHaveBeenCalledWith({
      id: 'c1',
      runId: 'r2',
      takeoutControlDto: { action: 'pause' },
    });
    expect(
      await screen.findByRole('heading', { name: '11 photos and videos added, 1 could not be' }),
    ).toBeInTheDocument();
    expect(await screen.findByText('IMG_2231.HEIC')).toBeInTheDocument();
    expect(sdkMock.getImportConnectionRunItems).toHaveBeenCalledWith({
      id: 'c1',
      runId: 'r2',
      state: 'failed',
      limit: 20,
    });
  });

  it('after a new sign-in, carries on with the import that had stopped', async () => {
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ provider: 'webdav', status: 'sign_in_required' }));
    const stopped = driveRun({
      id: 'r4',
      state: TakeoutState.Failed,
      phase: TakeoutPhase.Importing,
      errorCode: 'import_connection_sign_in_required',
      options: { albums: false },
    });
    sdkMock.getImportConnectionRuns.mockResolvedValue([stopped]);
    sdkMock.updateImportConnection.mockResolvedValue(driveConnection({ provider: 'webdav' }));
    sdkMock.startImportConnectionRun.mockResolvedValue({ ...stopped, state: TakeoutState.Importing });
    sdkMock.getImportConnectionRun.mockResolvedValue({ ...stopped, state: TakeoutState.Importing });
    open('&source=webdav&connection=c1&step=connect');
    await fireEvent.input(await screen.findByLabelText('Server address'), {
      target: { value: 'https://dav.example.test' },
    });
    await fireEvent.input(screen.getByLabelText('Username'), { target: { value: 'taylor' } });
    await fireEvent.input(screen.getByLabelText('App password'), { target: { value: 'new-app-password' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Test and connect' }));
    await waitFor(() =>
      expect(sdkMock.startImportConnectionRun).toHaveBeenCalledWith({
        id: 'c1',
        runId: 'r4',
        // The choices the import was started with.
        takeoutOptionsDto: { albums: false },
      }),
    );
    await waitFor(() =>
      expect(state.goto).toHaveBeenCalledWith(`${BASE}&source=webdav&connection=c1&run=r4`, { replaceState: false }),
    );
  });

  it('keeps the daily check and the album choice as they were left when checking again', async () => {
    const done = driveRun({
      id: 'r5',
      state: TakeoutState.Completed,
      phase: TakeoutPhase.Completed,
      options: { albums: false },
    });
    const found = driveRun({ id: 'r6', counts: { ready: 3 } });
    sdkMock.getImportConnection.mockResolvedValueOnce(driveConnection({ dailyCheck: true }));
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ dailyCheck: false }));
    sdkMock.getImportConnectionRuns.mockResolvedValue([done]);
    sdkMock.updateImportConnection.mockResolvedValue(driveConnection({ dailyCheck: false }));
    sdkMock.scanImportConnection.mockResolvedValue(found);
    sdkMock.getImportConnectionRun.mockResolvedValue(found);
    open('&source=dropbox&connection=c1&step=connected');
    const dailySwitch = await screen.findByRole('switch', { name: en.frameleaf_drive_daily_label });
    await fireEvent.click(dailySwitch);
    await waitFor(() => expect(sdkMock.updateImportConnection).toHaveBeenCalled());
    const checkNow = screen.getByRole('button', { name: 'Check now' });
    await waitFor(() => expect(checkNow).toBeEnabled());
    expect(dailySwitch).not.toBeChecked();
    await fireEvent.click(checkNow);
    expect(await screen.findByRole('switch', { name: en.frameleaf_drive_albums_label })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: en.frameleaf_drive_daily_label })).not.toBeChecked();
  });

  it('keeps showing the drive the person moved on to when an answer about the last one comes late', async () => {
    const other = driveConnection({ id: 'c2', provider: 'onedrive', displayName: 'OneDrive (taylor@example.test)' });
    const completed = driveRun({ id: 'r1', state: TakeoutState.Completed, phase: TakeoutPhase.Completed });
    let answerLate: (value: ReturnType<typeof driveConnection>) => void = () => {};
    sdkMock.getImportConnection
      .mockResolvedValueOnce(driveConnection())
      .mockReturnValueOnce(new Promise((resolve) => (answerLate = resolve)) as never)
      .mockResolvedValue(other);
    sdkMock.getImportConnectionRun
      .mockResolvedValueOnce(driveRun({ id: 'r1', state: TakeoutState.Importing, phase: TakeoutPhase.Importing }))
      .mockResolvedValue(completed);
    open('&source=dropbox&connection=c1&run=r1');
    await waitFor(() => expect(sdkMock.getImportConnection).toHaveBeenCalledTimes(2));
    state.url.href = `http://localhost${BASE}&source=onedrive&connection=c2&step=connected`;
    expect(await screen.findByRole('heading', { name: 'OneDrive is connected' })).toBeInTheDocument();
    answerLate(driveConnection());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole('heading', { name: 'OneDrive is connected' })).toBeInTheDocument();
  });

  it('shows neither drive’s folders while the next one is still loading', async () => {
    const other = driveConnection({ id: 'c2', provider: 'onedrive', displayName: 'OneDrive (taylor@example.test)' });
    let answerRuns: (value: []) => void = () => {};
    sdkMock.getImportConnection.mockResolvedValueOnce(driveConnection()).mockResolvedValue(other);
    sdkMock.getImportConnectionRuns
      .mockResolvedValueOnce([])
      .mockReturnValue(new Promise((resolve) => (answerRuns = resolve)) as never);
    open('&source=dropbox&connection=c1&step=folders');
    expect(await screen.findByRole('region', { name: 'Choose folders in Dropbox' })).toBeInTheDocument();
    state.url.href = `http://localhost${BASE}&source=onedrive&connection=c2&step=folders`;
    await waitFor(() => expect(sdkMock.getImportConnectionRuns).toHaveBeenCalledWith({ id: 'c2' }));
    expect(screen.queryByRole('button', { name: 'Check these folders' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Import from OneDrive');
    answerRuns([]);
    expect(await screen.findByRole('region', { name: 'Choose folders in OneDrive' })).toBeInTheDocument();
  });

  it('keeps the daily check off when an earlier import brought nothing in', async () => {
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ dailyCheck: false, importedItems: 0 }));
    sdkMock.getImportConnectionRuns.mockResolvedValue([
      driveRun({ id: 'r1', state: TakeoutState.Completed, phase: TakeoutPhase.Completed, counts: { failed: 3 } }),
    ]);
    sdkMock.getImportConnectionRun.mockResolvedValue(driveRun({ id: 'r2', counts: { ready: 3, files: 3 } }));
    open('&source=dropbox&connection=c1&run=r2');
    expect(await screen.findByRole('switch', { name: en.frameleaf_drive_daily_label })).not.toBeChecked();
  });

  it('leaves the daily check as saved when the earlier imports cannot be read', async () => {
    sdkMock.getImportConnection.mockResolvedValue(driveConnection({ dailyCheck: false, importedItems: 0 }));
    sdkMock.getImportConnectionRuns.mockRejectedValue(new Error('offline'));
    sdkMock.getImportConnectionRun.mockResolvedValue(driveRun({ id: 'r2', counts: { ready: 3, files: 3 } }));
    open('&source=dropbox&connection=c1&run=r2');
    expect(await screen.findByRole('switch', { name: en.frameleaf_drive_daily_label })).not.toBeChecked();
  });

  it('keeps the next drive on screen when a change to the last one is saved late', async () => {
    const other = driveConnection({ id: 'c2', provider: 'onedrive', displayName: 'OneDrive (taylor@example.test)' });
    let saveLate: (value: ReturnType<typeof driveConnection>) => void = () => {};
    sdkMock.getImportConnection.mockResolvedValueOnce(driveConnection()).mockResolvedValue(other);
    sdkMock.updateImportConnection.mockReturnValue(new Promise((resolve) => (saveLate = resolve)) as never);
    open('&source=dropbox&connection=c1&step=connected');
    await fireEvent.click(await screen.findByRole('switch', { name: en.frameleaf_drive_daily_label }));
    state.url.href = `http://localhost${BASE}&source=onedrive&connection=c2&step=connected`;
    expect(await screen.findByRole('heading', { name: 'OneDrive is connected' })).toBeInTheDocument();
    saveLate(driveConnection({ dailyCheck: false }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole('heading', { name: 'OneDrive is connected' })).toBeInTheDocument();
  });

  describe('when the answer comes after the person has moved on', () => {
    const other = driveConnection({ id: 'c2', provider: 'onedrive', displayName: 'OneDrive (taylor@example.test)' });
    const moveOn = async () => {
      state.url.href = `http://localhost${BASE}&source=onedrive&connection=c2&step=connected`;
      expect(await screen.findByRole('heading', { name: 'OneDrive is connected' })).toBeInTheDocument();
      state.goto.mockClear();
    };
    const settled = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByRole('heading', { name: 'OneDrive is connected' })).toBeInTheDocument();
      expect(state.goto).not.toHaveBeenCalled();
    };
    const late = <T>() => {
      let answer: (value: T) => void = () => {};
      const promise = new Promise<T>((resolve) => (answer = resolve));
      return { promise: promise as never, answer: (value: T) => answer(value) };
    };
    beforeEach(() => {
      sdkMock.getImportConnection.mockImplementation(({ id }) =>
        Promise.resolve(id === 'c2' ? other : driveConnection()),
      );
    });

    it('does not check the drive that was left when its folders are saved late', async () => {
      const { promise, answer } = late<ReturnType<typeof driveConnection>>();
      sdkMock.setImportConnectionRoots.mockReturnValue(promise);
      open('&source=dropbox&connection=c1&step=folders');
      await fireEvent.click(await screen.findByRole('button', { name: 'Check these folders' }));
      await moveOn();
      answer(driveConnection());
      await settled();
      expect(sdkMock.scanImportConnection).not.toHaveBeenCalled();
    });

    it('does not go to a check that starts late', async () => {
      const { promise, answer } = late<ReturnType<typeof driveRun>>();
      sdkMock.scanImportConnection.mockReturnValue(promise);
      open('&source=dropbox&connection=c1&step=connected');
      await fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
      await moveOn();
      answer(driveRun({ id: 'r2' }));
      await settled();
    });

    it('does not start an import when the daily check is saved late', async () => {
      const { promise, answer } = late<ReturnType<typeof driveConnection>>();
      sdkMock.updateImportConnection.mockReturnValue(promise);
      sdkMock.getImportConnectionRun.mockResolvedValue(driveRun({ id: 'r2', counts: { ready: 3, files: 3 } }));
      open('&source=dropbox&connection=c1&run=r2');
      await fireEvent.click(await screen.findByRole('switch', { name: en.frameleaf_drive_daily_label }));
      await fireEvent.click(screen.getByRole('button', { name: 'Import 3 photos and videos' }));
      await moveOn();
      answer(driveConnection({ dailyCheck: false }));
      await settled();
      expect(sdkMock.startImportConnectionRun).not.toHaveBeenCalled();
    });

    it('keeps the run that is open when another one answers', async () => {
      const importing = { state: TakeoutState.Importing, phase: TakeoutPhase.Importing };
      const { promise, answer } = late<ReturnType<typeof driveRun>>();
      sdkMock.controlImportConnectionRun.mockReturnValue(promise);
      sdkMock.getImportConnectionRun.mockImplementation(({ runId }) =>
        Promise.resolve(
          runId === 'r3'
            ? driveRun({ id: 'r3', counts: { ready: 3, files: 3 } })
            : driveRun({ id: 'r2', ...importing }),
        ),
      );
      open('&source=dropbox&connection=c1&run=r2');
      await fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
      state.url.href = `http://localhost${BASE}&source=dropbox&connection=c1&run=r3`;
      expect(await screen.findByRole('button', { name: 'Import 3 photos and videos' })).toBeInTheDocument();
      answer(driveRun({ id: 'r2', state: TakeoutState.Paused, phase: TakeoutPhase.Importing }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByRole('button', { name: 'Import 3 photos and videos' })).toBeInTheDocument();
    });
  });

  it('brings back the album choice of the check the person goes back to', async () => {
    sdkMock.getImportConnectionRun.mockImplementation(({ runId }) =>
      Promise.resolve(driveRun({ id: runId, counts: { ready: 3, files: 3 } })),
    );
    const review = `&source=dropbox&connection=c1&run=r1&albums=off`;
    open(review);
    const albums = () => screen.findByRole('switch', { name: en.frameleaf_drive_albums_label });
    expect(await albums()).not.toBeChecked();
    state.url.href = `http://localhost${BASE}&source=dropbox&connection=c1&step=folders`;
    expect(await screen.findByRole('region', { name: 'Choose folders in Dropbox' })).toBeInTheDocument();
    await fireEvent.click(await albums());
    expect(await albums()).toBeChecked();
    state.url.href = `http://localhost${BASE}${review}`;
    expect(await screen.findByRole('region', { name: 'What will come in' })).toBeInTheDocument();
    expect(await albums()).not.toBeChecked();
    // Changed here, it stays changed, also after another look at the folders.
    await fireEvent.click(await albums());
    state.url.href = `http://localhost${BASE}&source=dropbox&connection=c1&step=folders`;
    expect(await screen.findByRole('region', { name: 'Choose folders in Dropbox' })).toBeInTheDocument();
    state.url.href = `http://localhost${BASE}${review}`;
    expect(await screen.findByRole('region', { name: 'What will come in' })).toBeInTheDocument();
    expect(await albums()).toBeChecked();
  });

  it('stops waiting for one drive’s sign-in when another drive’s page opens', async () => {
    vi.spyOn(globalThis, 'open').mockReturnValue(null);
    sdkMock.startImportSignIn.mockResolvedValue({
      authorizationUrl: 'https://cloud.example.test/sign-in',
      signInToken: 'sealed',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as never);
    open('&source=dropbox&step=connect');
    const start = screen.getByRole('button', { name: 'Sign in with Dropbox' });
    await waitFor(() => expect(start).toBeEnabled());
    await fireEvent.click(start);
    expect(await screen.findByText('Waiting for Dropbox')).toBeInTheDocument();
    state.url.href = `http://localhost${BASE}&source=onedrive&step=connect`;
    expect(await screen.findByRole('button', { name: /^Sign in with/ })).toBeInTheDocument();
    expect(screen.queryByText(/^Waiting for/)).not.toBeInTheDocument();
  });

  it('shows the files that could not be added once they load, whatever an older request says', async () => {
    const done = driveRun({
      id: 'r1',
      state: TakeoutState.Completed,
      phase: TakeoutPhase.Completed,
      counts: { imported: 1, failed: 1, items: 2 },
    });
    let failFirst: (reason: Error) => void = () => {};
    sdkMock.getImportConnectionRun.mockResolvedValue(done);
    sdkMock.getImportConnectionRunItems
      .mockReturnValueOnce(new Promise((_, reject) => (failFirst = reject)) as never)
      .mockResolvedValue({ items: [driveItem()], total: 1, hiddenLocked: 0 });
    open('&source=dropbox&connection=c1&run=r1');
    await waitFor(() => expect(sdkMock.getImportConnectionRunItems).toHaveBeenCalledTimes(1));
    state.url.href = `http://localhost${BASE}&source=dropbox&connection=c1&step=connected`;
    expect(await screen.findByRole('heading', { name: 'Dropbox is connected' })).toBeInTheDocument();
    state.url.href = `http://localhost${BASE}&source=dropbox&connection=c1&run=r1`;
    expect(await screen.findByText('IMG_2231.HEIC')).toBeInTheDocument();
    failFirst(new Error('offline'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('IMG_2231.HEIC')).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_drive_missed_unlisted)).not.toBeInTheDocument();
  });

  it('starts the folders from the album choice of the last import', async () => {
    sdkMock.getImportConnectionRuns.mockResolvedValue([
      driveRun({ state: TakeoutState.Completed, phase: TakeoutPhase.Completed, options: { albums: false } }),
    ]);
    open('&source=dropbox&connection=c1&step=folders');
    const albums = await screen.findByRole('switch', { name: en.frameleaf_drive_albums_label });
    await waitFor(() => expect(albums).not.toBeChecked());
  });

  it('disconnects without touching the photos: only the connection is removed', async () => {
    open('&source=dropbox&connection=c1&step=connected');
    await fireEvent.click(await screen.findByRole('button', { name: 'Disconnect…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect Dropbox?' });
    await fireEvent.click(dialog.querySelector('button.primary') as HTMLButtonElement);
    await waitFor(() => expect(sdkMock.deleteImportConnection).toHaveBeenCalledWith({ id: 'c1' }));
    await waitFor(() => expect(state.goto).toHaveBeenCalledWith(HUB));
    expect(sdkMock.deleteAssets).not.toHaveBeenCalled();
  });

  it('says what the server refused, in its words', async () => {
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.scanImportConnection.mockRejectedValue(
      Object.assign(new Error('refused'), {
        status: 400,
        data: { message: 'A job is already working on this connection' },
      }),
    );
    open('&source=dropbox&connection=c1&step=connected');
    await fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('A job is already working on this connection')).toBeInTheDocument();
  });

  it('says so when the drive is no longer there', async () => {
    sdkMock.getImportConnection.mockRejectedValue(new Error('not found'));
    open('&source=dropbox&connection=gone&step=connected');
    expect(await screen.findByText('This drive can’t be opened')).toBeInTheDocument();
  });
});
