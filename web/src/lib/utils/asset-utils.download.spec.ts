import {
  AssetDevelopFileKind,
  AssetMediaSize,
  downloadArchive as requestArchive,
  downloadAsset as requestAsset,
  getDownloadInfo,
  viewAssetDevelopFile,
} from '@frameleaf/sdk';
import { downloadManager, EmptyDownloadError, bufferLimit } from '$lib/managers/download-manager.svelte';
import * as utils from '$lib/utils';
import { downloadArchive, downloadAssetFile } from './asset-utils';

/**
 * FL-45 D-1…D-3 and the review's B1: every download goes through the download manager. Parts up to
 * the buffer limit are fetched one at a time with the row's abort signal; larger parts are not
 * fetched, and Save hands them to the browser as a streamed download.
 */

const auth = vi.hoisted(() => ({
  authenticated: false,
  isSharedLink: false,
  params: {} as { key?: string; slug?: string },
}));

vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getDownloadInfo: vi.fn(),
  downloadArchive: vi.fn(),
  downloadAsset: vi.fn(),
  viewAssetDevelopFile: vi.fn(),
}));

vi.mock('./handle-error', () => ({ handleError: vi.fn() }));
// FL-826: every download asks which format first; these tests answer Original unless they say otherwise.
const ask = vi.hoisted(() => ({ format: 'original' as string | undefined }));
vi.mock('$lib/frameleaf/download-format', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  askDownloadFormat: vi.fn(() => Promise.resolve(ask.format)),
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const rows = () => [...downloadManager.assets.entries()];
const never = () => new Promise<Blob>(() => {});
const settle = (promise: Promise<unknown>) => promise.then(() => 'resolved').catch((error: unknown) => error);

const plan = (...sizes: number[]) => ({
  totalSize: sizes.reduce((sum, size) => sum + size, 0),
  archives: sizes.map((size, index) => ({ size, assetIds: [`asset-${index}`] })),
});

let downloadUrl: ReturnType<typeof vi.spyOn>;
let downloadUrlPost: ReturnType<typeof vi.spyOn>;
let downloadBlob: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  // Spied rather than module-mocked: `$lib/utils` and `asset-utils` import each other.
  downloadUrl = vi.spyOn(utils, 'downloadUrl').mockImplementation(() => {});
  downloadBlob = vi.spyOn(utils, 'downloadBlob').mockImplementation(() => {});
  downloadUrlPost = vi.spyOn(utils, 'downloadUrlPost').mockImplementation(() => {});
  downloadManager.clearAll();
  Object.assign(auth, { authenticated: false, isSharedLink: false, params: {} });
});

describe('downloadArchive', () => {
  it('shows one row at once, fetches a small archive with an abort signal, and resolves when ready', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(20));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));

    const started = settle(downloadArchive('trip', { assetIds: ['asset-0'] }));
    // FL-826: the row appears once the format question is answered
    await Promise.resolve();
    expect(rows()).toHaveLength(1);
    expect(rows()[0][1].status).toBe('preparing');

    expect(await started).toBe('resolved');
    const [, row] = rows()[0];
    expect(row).toMatchObject({ status: 'ready', count: 1, total: 20, buffered: true });
    expect(row.name).toMatch(/^trip-\d{8}_\d{6}\.zip$/);
    // Each item as it is shown: `edited` asks for the version on screen (the original when unedited)
    expect(requestArchive).toHaveBeenCalledWith(
      { downloadArchiveDto: { assetIds: ['asset-0'], archiveName: row.archiveName, edited: true, format: 'original' } },
      expect.objectContaining({ signal: expect.any(AbortSignal), fetch: expect.any(Function) }),
    );
  });

  it('does not fetch an archive above the buffer limit; Save streams it through the browser', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(bufferLimit() + 1));

    expect(await settle(downloadArchive('big', { assetIds: ['asset-0'] }))).toBe('resolved');

    const [key, row] = rows()[0];
    expect(requestArchive).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'ready', buffered: false });
    expect(downloadManager.hasUnsavedFiles).toBe(false);

    downloadManager.save(key, vi.fn());
    // the streamed archive asks for each item as it is shown, too
    expect(downloadUrlPost).toHaveBeenCalledWith(
      expect.stringMatching(/\/download\/archive$/),
      ['asset-0'],
      row.archiveName,
      true,
      { format: 'original' },
    );
    expect(rows()).toHaveLength(0);
  });

  it('adds one row per part and fetches buffered parts one at a time', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(10, 20, 30));
    const resolvers: Array<(blob: Blob) => void> = [];
    vi.mocked(requestArchive).mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const started = settle(downloadArchive('trip', { albumId: 'album-1' }));
    await flush();

    const names = rows().map(([, row]) => row.name);
    expect(names[0]).toMatch(/^trip\+1-/);
    expect(names[1]).toMatch(/^trip\+2-/);
    expect(names[2]).toMatch(/^trip\+3-/);
    expect(requestArchive).toHaveBeenCalledTimes(1);

    resolvers[0](new Blob(['1']));
    await flush();
    expect(requestArchive).toHaveBeenCalledTimes(2);

    resolvers[1](new Blob(['2']));
    await flush();
    expect(requestArchive).toHaveBeenCalledTimes(3);
    resolvers[2](new Blob(['3']));

    expect(await started).toBe('resolved');
  });

  it('starts no later part when cancelled while the plan loads (M2)', async () => {
    let answer!: (value: ReturnType<typeof plan>) => void;
    vi.mocked(getDownloadInfo).mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);

    const started = settle(downloadArchive('trip', { albumId: 'album-1' }));
    await Promise.resolve();
    const [key] = rows()[0];
    downloadManager.cancel(key);
    answer(plan(10, 20));
    await flush();

    expect(rows()).toHaveLength(0);
    expect(requestArchive).not.toHaveBeenCalled();
    expect(((await started) as Error).name).toBe('AbortError');
  });

  it('rejects with the failure, keeps an error row and plans again on retry (M3, D-2)', async () => {
    vi.mocked(getDownloadInfo).mockRejectedValueOnce(new Error('offline'));
    expect(((await settle(downloadArchive('trip', { assetIds: ['a'] }))) as Error).message).toBe('offline');

    const [key, row] = rows()[0];
    expect(row.status).toBe('error');

    vi.mocked(getDownloadInfo).mockResolvedValue(plan(1));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));
    downloadManager.retry(key);
    await flush();

    expect(downloadManager.assets.get(key)?.status).toBe('ready');
  });

  it('retries a later part without planning again', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(1, 1));
    vi.mocked(requestArchive)
      .mockResolvedValueOnce(new Blob(['1']))
      .mockRejectedValueOnce(new Error('dropped'))
      .mockResolvedValue(new Blob(['2']));

    await settle(downloadArchive('trip', { assetIds: ['asset-0', 'asset-1'] }));
    await flush();
    const [laterKey, later] = rows()[1];
    expect(later.status).toBe('error');

    downloadManager.retry(laterKey);
    await flush();

    expect(getDownloadInfo).toHaveBeenCalledTimes(1);
    expect(requestArchive).toHaveBeenCalledTimes(3);
    expect(rows().every(([, row]) => row.status === 'ready')).toBe(true);
  });

  it('shows "nothing to download" when the plan has no archive', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue({ totalSize: 0, archives: [] });

    await settle(downloadArchive('trip', { assetIds: [] }));

    expect(rows()[0][1].error).toBeInstanceOf(EmptyDownloadError);
  });

  it('passes the share key and slug on a shared link and shows the rows in the share strip', async () => {
    Object.assign(auth, { isSharedLink: true, params: { key: 'share-key', slug: 'share-slug' } });
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(bufferLimit() + 1, 5));
    vi.mocked(requestArchive).mockReturnValue(never());

    void settle(downloadArchive('trip', { assetIds: ['asset-0', 'asset-1'] }));
    await flush();

    expect(getDownloadInfo).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'share-key', slug: 'share-slug' }),
      expect.anything(),
    );
    // a shared link asks for each item as it is shown as well
    expect(requestArchive).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'share-key',
        slug: 'share-slug',
        downloadArchiveDto: expect.objectContaining({ edited: true }),
      }),
      expect.anything(),
    );
    expect(rows().every(([, row]) => row.group === 'share')).toBe(true);
    expect(downloadManager.panelRows).toHaveLength(0);

    downloadManager.save(rows()[0][0], vi.fn());
    expect(downloadUrlPost).toHaveBeenCalledWith(
      expect.stringContaining('key=share-key'),
      ['asset-0'],
      expect.any(String),
      true,
      { format: 'original' },
    );
  });
});

describe('downloadArchive asks for a format (FL-826)', () => {
  afterEach(() => (ask.format = 'original'));

  it('plans and fetches in the chosen format', async () => {
    ask.format = 'web';
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(20));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));

    expect(await settle(downloadArchive('trip', { assetIds: ['asset-0'] }))).toBe('resolved');

    expect(vi.mocked(getDownloadInfo).mock.calls[0][0].downloadInfoDto).toMatchObject({ format: 'web' });
    expect(vi.mocked(requestArchive).mock.calls[0][0].downloadArchiveDto).toMatchObject({ format: 'web' });
  });

  it('downloads nothing when the question is cancelled', async () => {
    ask.format = undefined;

    expect(await settle(downloadArchive('trip', { assetIds: ['asset-0'] }))).toBe('resolved');

    expect(rows()).toHaveLength(0);
    expect(getDownloadInfo).not.toHaveBeenCalled();
  });

  it('does not ask for an archive of originals, or when the format is already chosen', async () => {
    const { askDownloadFormat } = await import('$lib/frameleaf/download-format');
    vi.mocked(askDownloadFormat).mockClear();
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(20));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));

    await settle(downloadArchive('trip', { albumId: 'album-1' }, { originals: true }));
    await settle(downloadArchive('trip', { albumId: 'album-1' }, { format: 'jpeg' as never }));

    expect(askDownloadFormat).not.toHaveBeenCalled();
    expect(vi.mocked(getDownloadInfo).mock.calls[0][0].downloadInfoDto).not.toHaveProperty('format');
    expect(vi.mocked(getDownloadInfo).mock.calls[1][0].downloadInfoDto).toMatchObject({ format: 'jpeg' });
  });
});

describe('downloadArchive with a library file (FL-660)', () => {
  it('asks for the originals and frameleaf-library.json, with the saved links in the first part only', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(10, 20));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));

    expect(
      await settle(
        downloadArchive('boards', { assetIds: ['asset-0', 'asset-1'] }, { library: { bookmarkIds: ['link-1'] } }),
      ),
    ).toBe('resolved');

    const archives = vi.mocked(requestArchive).mock.calls.map(([request]) => request.downloadArchiveDto);
    expect(archives).toEqual([
      {
        assetIds: ['asset-0'],
        archiveName: expect.any(String),
        edited: false,
        includeLibraryMetadata: true,
        includeSources: true,
        bookmarkIds: ['link-1'],
      },
      {
        assetIds: ['asset-1'],
        archiveName: expect.any(String),
        edited: false,
        includeLibraryMetadata: true,
        includeSources: true,
      },
    ]);
  });

  it('sends the library file fields with a streamed archive', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(bufferLimit() + 1));

    await settle(downloadArchive('boards', { assetIds: ['asset-0'] }, { library: { bookmarkIds: ['a', 'b'] } }));
    const [key, row] = rows()[0];
    downloadManager.save(key, vi.fn());

    expect(downloadUrlPost).toHaveBeenCalledWith(
      expect.stringMatching(/\/download\/archive$/),
      ['asset-0'],
      row.archiveName,
      false,
      { includeLibraryMetadata: 'true', includeSources: 'true', bookmarkIds: 'a,b' },
    );
  });

  it('leaves out the saved links when there are none', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(10));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));

    await settle(downloadArchive('boards', { assetIds: ['asset-0'] }, { library: { bookmarkIds: [] } }));

    expect(vi.mocked(requestArchive).mock.calls[0][0].downloadArchiveDto).not.toHaveProperty('bookmarkIds');
  });

  it('can ask for the originals without a library file', async () => {
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(10));
    vi.mocked(requestArchive).mockResolvedValue(new Blob(['zip']));

    await settle(downloadArchive('boards', { albumId: 'album-1' }, { originals: true }));

    expect(vi.mocked(requestArchive).mock.calls[0][0].downloadArchiveDto).toEqual({
      assetIds: ['asset-0'],
      archiveName: expect.any(String),
      edited: false,
    });
  });
});

describe('downloadArchive, what the tab holds (review)', () => {
  it('streams a later part that would take the held total over the limit', async () => {
    const part = Math.floor(bufferLimit() * 0.6);
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(part, part));
    vi.mocked(requestArchive).mockImplementation(() =>
      Promise.resolve(new Blob([new Uint8Array(8)]) as Blob & { size: number }),
    );
    // Stand in for a part of `part` bytes without allocating it.
    vi.mocked(requestArchive).mockImplementationOnce(() => {
      const blob = new Blob(['x']);
      Object.defineProperty(blob, 'size', { value: part });
      return Promise.resolve(blob);
    });

    expect(await settle(downloadArchive('trip', { assetIds: ['asset-0', 'asset-1'] }))).toBe('resolved');

    expect(requestArchive).toHaveBeenCalledTimes(1);
    const [first, second] = rows().map(([, row]) => row);
    expect(first.buffered).toBe(true);
    expect(second).toMatchObject({ status: 'ready', buffered: false });
  });

  it('still resolves when a streamed part is saved before the first part is ready', async () => {
    let finish!: (blob: Blob) => void;
    vi.mocked(getDownloadInfo).mockResolvedValue(plan(10, bufferLimit() + 1));
    vi.mocked(requestArchive).mockReturnValue(
      new Promise<Blob>((resolve) => {
        finish = resolve;
      }),
    );

    const started = settle(downloadArchive('trip', { assetIds: ['asset-0', 'asset-1'] }));
    await flush();
    const [streamedKey, streamed] = rows()[1];
    expect(streamed.status).toBe('ready');
    downloadManager.save(streamedKey, vi.fn());

    finish(new Blob(['zip']));
    expect(await started).toBe('resolved');
  });
});

describe('the held cap across concurrent downloads (review)', () => {
  it('reserves at once, so two downloads started together never exceed the cap', async () => {
    vi.mocked(requestAsset).mockReturnValue(never());
    const size = Math.floor(bufferLimit() * 0.6);

    const first = downloadAssetFile({ id: 'asset-1', filename: 'a.mov', edited: false, size });
    const second = downloadAssetFile({ id: 'asset-2', filename: 'b.mov', edited: false, size });
    await flush();

    expect(downloadManager.reservedBytes()).toBe(size);
    expect(downloadManager.reservedBytes()).toBeLessThanOrEqual(bufferLimit());
    expect(downloadManager.assets.get(first)?.status).toBe('preparing');
    // the second does not fit beside it: the browser downloads it itself
    expect(downloadManager.assets.has(second)).toBe(false);
    expect(downloadUrl).toHaveBeenCalledWith(expect.stringContaining('/assets/asset-2/original'), 'b.mov');
    expect(requestAsset).toHaveBeenCalledTimes(1);
  });

  it('holds two concurrent downloads that fit together, and releases their reservations', async () => {
    const answers: Array<(blob: Blob) => void> = [];
    vi.mocked(requestAsset).mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          answers.push(resolve);
        }),
    );

    downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: false, size: 3 });
    downloadAssetFile({ id: 'asset-2', filename: 'b.jpg', edited: false, size: 3 });
    await flush();
    expect(downloadManager.reservedBytes()).toBe(6);

    for (const answer of answers) {
      answer(new Blob(['abc']));
    }
    await flush();

    expect(downloadManager.reservedBytes()).toBe(0);
    // the first is saved at once, the second waits a moment for Safari
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(downloadManager.heldBytes()).toBe(3);
    await vi.waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(2));
    expect(downloadManager.heldBytes()).toBe(0);
  });

  it('releases the reservation when a download is cancelled', async () => {
    vi.mocked(requestAsset).mockReturnValue(never());
    const key = downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: false, size: 3 });
    await flush();

    downloadManager.cancel(key);

    expect(downloadManager.reservedBytes()).toBe(0);
  });
});

describe('downloadAssetFile, files of unknown size (review B1)', () => {
  /** Calls the provided `fetch` the way the SDK's `fetchBlob` does, swallowing a failed body. */
  const throughSdk = () =>
    vi.mocked(requestAsset).mockImplementation(async (_args, options) => {
      const response = await options!.fetch!('/assets/asset-1/original');
      try {
        return await response.blob();
      } catch {
        return undefined as unknown as Blob;
      }
    });

  const serve = (headers: Record<string, string>) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers })),
    );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['3', String(bufferLimit() + 1)])(
    'names an edited HEIC download from its actual MIME type: %s',
    async (length) => {
      throughSdk();
      serve({ 'content-length': length, 'content-type': 'image/jpeg' });
      const key = downloadAssetFile({ id: 'asset-1', filename: 'IMG_1.HEIC', edited: true });
      await flush();
      expect(downloadManager.assets.has(key)).toBe(false);
      if (Number(length) > bufferLimit()) {
        expect(downloadUrl).toHaveBeenCalledWith(expect.any(String), 'IMG_1.jpg');
      } else {
        expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'IMG_1.jpg');
      }
    },
  );

  it.each(['3', String(bufferLimit() + 1)])(
    'downloads the develop version on screen from its own file, named from its MIME type: %s',
    async (length) => {
      vi.mocked(viewAssetDevelopFile).mockImplementation(async (_args, options) => {
        const response = await options!.fetch!('/assets/asset-1/develop/revisions/revision-2/file?kind=master');
        try {
          return await response.blob();
        } catch {
          return undefined as unknown as Blob;
        }
      });
      serve({ 'content-length': length, 'content-type': 'image/webp' });

      const key = downloadAssetFile({ id: 'asset-1', filename: 'IMG_1.HEIC', edited: true, revisionId: 'revision-2' });
      await flush();

      expect(viewAssetDevelopFile).toHaveBeenCalledWith(
        { id: 'asset-1', revisionId: 'revision-2', kind: AssetDevelopFileKind.Master },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(requestAsset).not.toHaveBeenCalled();
      expect(downloadManager.assets.has(key)).toBe(false);
      if (Number(length) > bufferLimit()) {
        expect(downloadUrl).toHaveBeenCalledWith(
          expect.stringMatching(/\/assets\/asset-1\/develop\/revisions\/revision-2\/file\?kind=master$/),
          'IMG_1.webp',
        );
      } else {
        expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'IMG_1.webp');
      }
    },
  );

  it('streams a file with no Content-Length', async () => {
    throughSdk();
    serve({});

    downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: false });
    await flush();

    expect(downloadBlob).not.toHaveBeenCalled();
    expect(downloadUrl).toHaveBeenCalledWith(expect.stringContaining('/assets/asset-1/original'), 'a.jpg');
  });

  it('holds a file whose Content-Length is small', async () => {
    throughSdk();
    serve({ 'content-length': '3' });

    downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: false });
    await flush();

    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ size: 3 }), 'a.jpg');
    expect(downloadUrl).not.toHaveBeenCalled();
  });

  it('streams a file whose Content-Length is over the limit', async () => {
    throughSdk();
    serve({ 'content-length': String(bufferLimit() + 1) });

    downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: false });
    await flush();

    expect(downloadUrl).toHaveBeenCalledWith(expect.stringContaining('/assets/asset-1/original'), 'a.jpg');
  });

  it('streams a body that outgrows what the tab can still hold part-way through', async () => {
    // A held file leaves room for 2 more bytes; the next file is planned at 1 byte but sends 3.
    downloadManager.start({ name: 'held.jpg' }, () => {
      const blob = new Blob(['x']);
      Object.defineProperty(blob, 'size', { value: bufferLimit() - 2 });
      return Promise.resolve(blob);
    });
    await flush();
    throughSdk();
    serve({});

    downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: false, size: 1 });
    await flush();

    expect(downloadManager.reservedBytes()).toBe(0);
    expect(downloadUrl).toHaveBeenCalledWith(expect.stringContaining('/assets/asset-1/original'), 'a.jpg');
  });

  it('trusts the headers, not the original size, for an edited file', async () => {
    throughSdk();
    serve({ 'content-length': String(bufferLimit() + 1) });

    downloadAssetFile({ id: 'asset-1', filename: 'a.jpg', edited: true, size: 3 });
    await flush();

    expect(downloadUrl).toHaveBeenCalledWith(expect.stringContaining('/assets/asset-1/original'), 'a.jpg');
  });
});

describe('downloadAssetFile', () => {
  it('saves one file under its own name after the one click, and leaves no row (FL-2112)', async () => {
    vi.mocked(requestAsset).mockResolvedValue(new Blob(['jpg']));

    downloadAssetFile({ id: 'asset-1', filename: 'IMG_1.jpg', edited: false, size: 3 });
    await flush();

    expect(requestAsset).toHaveBeenCalledWith(
      { id: 'asset-1', edited: false },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'IMG_1.jpg');
    expect(rows()).toEqual([]);
  });

  it.each(['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'] as const)(
    'fetches an explicit %s still without trusting the original size',
    async (format) => {
      vi.mocked(requestAsset).mockResolvedValue(new Blob(['converted']));
      downloadAssetFile({ id: 'asset-1', filename: 'IMG_still.jpg', edited: false, size: bufferLimit() + 1, format });
      await flush();
      expect(requestAsset).toHaveBeenCalledWith(
        { id: 'asset-1', edited: false, format },
        expect.objectContaining({ signal: expect.any(AbortSignal), fetch: expect.any(Function) }),
      );
      expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'IMG_still.jpg');
      expect(utils.getAssetMediaUrl({ id: 'asset-1', size: AssetMediaSize.Original, edited: false, format })).toContain(
        `format=${format}`,
      );
    },
  );

  it('streams a large original through the browser instead of fetching it', async () => {
    downloadAssetFile({ id: 'asset-1', filename: 'movie.mov', edited: false, size: bufferLimit() + 1 });
    await flush();

    expect(requestAsset).not.toHaveBeenCalled();
    expect(downloadUrl).toHaveBeenCalledWith(expect.stringContaining('/assets/asset-1/original'), 'movie.mov');
  });

  it.each(['IMG_1.JPG', 'IMG_1.jpeg'])('keeps the own name of %s', async (filename) => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('jpg', { headers: { 'content-type': 'image/jpeg', 'content-length': '3' } })),
    );
    vi.mocked(requestAsset).mockImplementation(async (_args, options) => (await options!.fetch!('/original')).blob());
    downloadAssetFile({ id: 'asset-1', filename, edited: true });
    await flush();
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), filename);
    vi.unstubAllGlobals();
  });

  it('takes its own name back when a Retry answers with the original type', async () => {
    const answer = (type: string, body: BodyInit | null) =>
      new Response(body, { headers: { 'content-type': type, 'content-length': '3' } });
    const broken = new ReadableStream({ start: (controller) => controller.error(new Error('cut off')) });
    const answers = [answer('image/jpeg', broken), answer('image/png', 'png')];
    vi.stubGlobal('fetch', () => Promise.resolve(answers.shift()));
    vi.mocked(requestAsset).mockImplementation(async (_args, options) => (await options!.fetch!('/original')).blob());
    const key = downloadAssetFile({ id: 'asset-1', filename: 'IMG_1.PNG', edited: true });
    await vi.waitFor(() => expect(downloadManager.assets.get(key)?.status).toBe('error'));
    expect(downloadManager.assets.get(key)?.name).toBe('IMG_1.jpg');
    downloadManager.retry(key);
    await vi.waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'IMG_1.PNG'));
    vi.unstubAllGlobals();
  });

  it('keeps half a second between saves even when the page was busy', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(requestAsset).mockResolvedValue(new Blob(['jpg']));
      for (const id of ['1', '2', '3']) {
        downloadAssetFile({ id, filename: `${id}.jpg`, edited: false, size: 3 });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(downloadBlob).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 5000);
      await vi.advanceTimersByTimeAsync(500);
      expect(downloadBlob).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(downloadBlob).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves the file by itself after a Retry too', async () => {
    vi.mocked(requestAsset)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Blob(['jpg']));
    const key = downloadAssetFile({ id: 'asset-1', filename: 'IMG_1.jpg', edited: false, size: 3 });
    await flush();
    expect(downloadManager.assets.get(key)?.status).toBe('error');
    downloadManager.retry(key);
    await flush();
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'IMG_1.jpg');
  });
});
