import { MediaImportItemState, MediaImportState, type MediaDownloadListDto } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { inspectionFixture } from '$lib/components/frameleaf/creators/creators.fixture';
import {
  creatorsDownloads,
  downloadCounts,
  downloadIsDead,
  downloadShow,
  downloadStop,
  stopReason,
} from '$lib/frameleaf/creators-downloads.svelte';

const [file] = inspectionFixture().items;
const job = (state: MediaImportState, states: MediaImportItemState[]) =>
  inspectionFixture({
    albumId: 'album-1',
    state,
    items: states.map((item, id) => ({ ...file, id: String(id), state: item })),
  });

const page = (
  imports: MediaDownloadListDto['imports'],
  change: Partial<MediaDownloadListDto> = {},
): MediaDownloadListDto => ({ imports, nextCursor: null, paused: false, counts: null, ...change });

afterEach(() => {
  creatorsDownloads.stop();
});

describe('downloadCounts', () => {
  it('sorts the files of a download that is going into running, waiting and saved', () => {
    const { Saved, Downloading, Assembling, Discovered, Skipped } = MediaImportItemState;
    expect(
      downloadCounts(
        job(MediaImportState.Downloading, [Saved, Downloading, Assembling, Discovered, Discovered, Skipped]),
      ),
    ).toEqual({ running: 2, waiting: 2, needs: 0, saved: 1 });
  });

  it('counts what a paused or failed download left as needing the owner, not as waiting', () => {
    const { Saved, Discovered, Failed } = MediaImportItemState;
    for (const state of [MediaImportState.Paused, MediaImportState.Failed, MediaImportState.Partial]) {
      expect(downloadCounts(job(state, [Saved, Discovered, Failed]))).toEqual({
        running: 0,
        waiting: 0,
        needs: 2,
        saved: 1,
      });
    }
  });

  it('leaves the rest of a download the owner stopped out of every list', () => {
    const { Saved, Discovered } = MediaImportItemState;
    expect(downloadCounts(job(MediaImportState.Cancelled, [Saved, Discovered]))).toEqual({
      running: 0,
      waiting: 0,
      needs: 0,
      saved: 1,
    });
  });
});

it('reads only a known list from the address', () => {
  expect(downloadShow('needs')).toBe('needs');
  expect(downloadShow('everything')).toBe('all');
  expect(downloadShow(null)).toBe('all');
});

it('leaves the list cleared when an action answers after Creators was closed', async () => {
  const paused = job(MediaImportState.Paused, [MediaImportItemState.Discovered]);
  sdkMock.getMediaDownloads.mockResolvedValue(page([paused]));
  await creatorsDownloads.load();
  let answer!: (value: typeof paused) => void;
  sdkMock.retryMediaImport.mockReturnValue(new Promise<typeof paused>((resolve) => (answer = resolve)));
  const retry = creatorsDownloads.change(paused, true);
  creatorsDownloads.stop();
  sdkMock.getMediaDownloads.mockClear();
  answer({ ...paused, state: MediaImportState.Queued });
  await retry;
  expect(creatorsDownloads.jobs).toEqual([]);
  expect(creatorsDownloads.list).toEqual([]);
  expect(creatorsDownloads.pending).toBe('');
  expect(sdkMock.getMediaDownloads).not.toHaveBeenCalled();
});

it('carries on a stopped subscription once instead of retrying each of its runs', async () => {
  const run = (id: string) => ({
    ...job(MediaImportState.Partial, [MediaImportItemState.Discovered]),
    id,
    subscriptionId: 'subscription-1',
  });
  sdkMock.getMediaDownloads.mockResolvedValue(page([run('a'), run('b')]));
  sdkMock.updateMediaSubscription.mockResolvedValue({} as never);
  await creatorsDownloads.load();
  expect(creatorsDownloads.retryable.map(({ id }) => id)).toEqual(['a']);
  await creatorsDownloads.retryAll();
  // every download that needs the owner is asked for, not only the ones on the page
  expect(sdkMock.getMediaDownloads).toHaveBeenCalledWith(
    expect.objectContaining({ show: 'needs', limit: 100 }),
    expect.anything(),
  );
  expect(sdkMock.updateMediaSubscription).toHaveBeenCalledTimes(1);
  expect(sdkMock.updateMediaSubscription).toHaveBeenCalledWith({
    id: 'subscription-1',
    mediaSubscriptionUpdateDto: { action: 'resume' },
  });
  expect(sdkMock.retryMediaImport).not.toHaveBeenCalled();
  creatorsDownloads.stop();
});

describe('the Downloads list, a page at a time (FL-1745)', () => {
  const saved = (id: string, createdAt: string) => ({
    ...job(MediaImportState.Saved, [MediaImportItemState.Saved]),
    id,
    createdAt,
  });
  const counts = { all: 1254, running: 2, waiting: 936, needs: 3, saved: 313 };

  it('shows the Library’s counts of every file, not a count of the page', async () => {
    sdkMock.getMediaDownloads.mockResolvedValue(page([saved('a', '2026-10-03')], { counts, nextCursor: 'a' }));
    await creatorsDownloads.load();
    expect(creatorsDownloads.counts).toEqual(counts);
    expect(creatorsDownloads.cursor).toBe('a');
    expect(sdkMock.getMediaDownloads).toHaveBeenCalledWith(
      { show: undefined, cursor: undefined, limit: 50, counts: true },
      expect.anything(),
    );
  });

  it('asks for the counts less often than the rows: at first, every fourth read, and after a state change', async () => {
    const going = (state: MediaImportState) => ({
      ...job(state, [MediaImportItemState.Discovered]),
      id: 'a',
      createdAt: '2026-10-03',
    });
    sdkMock.getMediaDownloads.mockResolvedValue(page([going(MediaImportState.Queued)], { counts }));
    const counted = () =>
      sdkMock.getMediaDownloads.mock.calls.map(([query]) => (query as { counts?: boolean }).counts === true);
    await creatorsDownloads.load();
    // the counts stay while later reads leave them out
    sdkMock.getMediaDownloads.mockResolvedValue(page([going(MediaImportState.Queued)]));
    await creatorsDownloads.load();
    await creatorsDownloads.load();
    expect(creatorsDownloads.counts).toEqual(counts);
    // a download moved on: the next read counts again
    sdkMock.getMediaDownloads.mockResolvedValue(page([going(MediaImportState.Downloading)]));
    await creatorsDownloads.load();
    await creatorsDownloads.load();
    await creatorsDownloads.load();
    expect(counted()).toEqual([true, false, false, false, true, false]);
  });

  it('tries again every stopped download over every page, leaving sign-ins and dead ones', async () => {
    const stopped = (id: string, change: Record<string, unknown> = {}) => ({
      ...job(MediaImportState.Failed, [MediaImportItemState.Failed]),
      id,
      ...change,
    });
    const signIn = stopped('sign-in', { errorCode: 'authentication_required' });
    const dead = stopped('dead', { errorCode: 'no_media' });
    sdkMock.getMediaDownloads.mockResolvedValue(page([signIn, dead]));
    await creatorsDownloads.load();
    // nothing on the list can be tried again: the button is not offered
    expect(creatorsDownloads.retryable).toEqual([]);

    sdkMock.getMediaDownloads.mockImplementation(({ show, cursor }) =>
      Promise.resolve(
        show === 'needs'
          ? cursor
            ? page([stopped('second')])
            : page([stopped('first'), signIn, dead], { nextCursor: 'dead' })
          : page([]),
      ),
    );
    sdkMock.retryMediaImport.mockImplementation(({ id }) =>
      Promise.resolve({ ...stopped(id), state: MediaImportState.Queued }),
    );
    await creatorsDownloads.retryAll();
    expect(sdkMock.getMediaDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ show: 'needs', cursor: 'dead', limit: 100 }),
      expect.anything(),
    );
    expect(sdkMock.retryMediaImport.mock.calls.map(([{ id }]) => id)).toEqual(['first', 'second']);
  });

  it('adds the next page when asked and keeps it while the newest page is read again', async () => {
    sdkMock.getMediaDownloads.mockResolvedValueOnce(
      page([saved('c', '2026-10-03'), saved('b', '2026-10-02')], { nextCursor: 'b' }),
    );
    await creatorsDownloads.load();
    sdkMock.getMediaDownloads.mockResolvedValueOnce(page([saved('a', '2026-10-01')]));
    await creatorsDownloads.loadMore();
    expect(sdkMock.getMediaDownloads).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'b' }),
      expect.anything(),
    );
    expect(creatorsDownloads.list.map(({ id }) => id)).toEqual(['c', 'b', 'a']);
    expect(creatorsDownloads.cursor).toBeNull();

    // a new download arrives: it joins the top, and what was read further down stays
    sdkMock.getMediaDownloads.mockResolvedValueOnce(
      page([saved('d', '2026-10-04'), saved('c', '2026-10-03')], { nextCursor: 'c' }),
    );
    await creatorsDownloads.load();
    expect(creatorsDownloads.list.map(({ id }) => id)).toEqual(['d', 'c', 'b', 'a']);
    // the tray's newest downloads are the first page only
    expect(creatorsDownloads.jobs.map(({ id }) => id)).toEqual(['d', 'c']);
    expect(creatorsDownloads.cursor).toBeNull();
  });

  it('asks the Library for one list when the page is narrowed, beside the newest downloads', async () => {
    const stopped = { ...job(MediaImportState.Failed, [MediaImportItemState.Failed]), id: 'old' };
    sdkMock.getMediaDownloads.mockImplementation(({ show }) =>
      Promise.resolve(show ? page([stopped]) : page([saved('new', '2026-10-03')], { counts })),
    );
    creatorsDownloads.view('needs');
    await vi.waitFor(() => expect(creatorsDownloads.list.map(({ id }) => id)).toEqual(['old']));
    expect(creatorsDownloads.jobs.map(({ id }) => id)).toEqual(['new']);
    expect(sdkMock.getMediaDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ show: 'needs' }),
      expect.anything(),
    );
    creatorsDownloads.leave();
    expect(creatorsDownloads.show).toBe('all');
  });

  it('falls back to the latest hundred on a Library without the paged list', async () => {
    sdkMock.isHttpError.mockImplementation((error) => (error as { status?: number } | null)?.status !== undefined);
    sdkMock.getMediaDownloads.mockRejectedValue({ status: 404 });
    const preview = { ...job(MediaImportState.Ready, [MediaImportItemState.Discovered]), albumId: null };
    sdkMock.getMediaImports.mockResolvedValue({
      imports: [preview, job(MediaImportState.Paused, [MediaImportItemState.Discovered, MediaImportItemState.Saved])],
    });
    await creatorsDownloads.load();
    expect(creatorsDownloads.failed).toBe(false);
    expect(creatorsDownloads.list).toHaveLength(1);
    expect(creatorsDownloads.counts).toEqual({ all: 2, running: 0, waiting: 0, needs: 1, saved: 1 });
    expect(creatorsDownloads.cursor).toBeNull();
  });

  it('pauses all and carries on, and says so only when the Library did it', async () => {
    sdkMock.getMediaDownloads.mockResolvedValue(page([], { paused: true }));
    sdkMock.pauseMediaDownloads.mockResolvedValue({ paused: true });
    expect(await creatorsDownloads.setPaused(true)).toBe(true);
    expect(sdkMock.pauseMediaDownloads).toHaveBeenCalledWith({ mediaDownloadsPauseDto: { paused: true } });
    expect(creatorsDownloads.paused).toBe(true);

    sdkMock.pauseMediaDownloads.mockRejectedValue(new Error('offline'));
    expect(await creatorsDownloads.setPaused(false)).toBe(false);
    expect(creatorsDownloads.paused).toBe(true);
    expect(creatorsDownloads.actionFailed).toBe(true);
  });

  it('takes a removed download off both lists', async () => {
    const [keep, gone] = [saved('keep', '2026-10-02'), saved('gone', '2026-10-01')];
    sdkMock.getMediaDownloads.mockResolvedValue(page([keep, gone]));
    await creatorsDownloads.load();
    sdkMock.getMediaDownloads.mockResolvedValue(page([keep]));
    sdkMock.removeMediaImport.mockResolvedValue('' as never);
    expect(await creatorsDownloads.remove(gone)).toBe(true);
    expect(sdkMock.removeMediaImport).toHaveBeenCalledWith({ id: 'gone' });
    expect(creatorsDownloads.list.map(({ id }) => id)).toEqual(['keep']);
    expect(creatorsDownloads.jobs.map(({ id }) => id)).toEqual(['keep']);
  });
});

describe('why a download stopped (FL-1745)', () => {
  it('translates a reason it knows and keeps the Library’s sentence for one it does not', () => {
    expect(
      stopReason({
        error: 'The provider requires a valid connection or session.',
        errorCode: 'authentication_required',
      }),
    ).toEqual({
      code: 'authentication_required',
      key: 'frameleaf_creators_stop_sign_in',
      text: 'The provider requires a valid connection or session.',
    });
    expect(stopReason({ error: 'A reason from a newer Library.', errorCode: 'brand_new' })).toEqual({
      code: 'brand_new',
      key: undefined,
      text: 'A reason from a newer Library.',
    });
    // an older Library sends only the sentence
    expect(stopReason({ error: 'Media extraction failed.' }).key).toBeUndefined();
  });

  it('explains a download that only did not finish by what stopped its files', () => {
    const gone = {
      ...job(MediaImportState.Failed, [MediaImportItemState.Failed]),
      error: 'The provider did not return a complete media file.',
      errorCode: 'incomplete',
    };
    gone.items[0] = { ...gone.items[0], error: 'The provider returned no downloadable media.', errorCode: 'no_media' };
    expect(downloadStop(gone).key).toBe('frameleaf_creators_stop_no_media');
    // nothing brings a deleted post back: it can only be taken off the list
    expect(downloadIsDead(gone)).toBe(true);

    const signIn = { ...gone, errorCode: 'authentication_required' };
    expect(downloadStop(signIn).code).toBe('authentication_required');
    expect(downloadIsDead(signIn)).toBe(false);
  });
});
