import { AssetMediaStatus } from '@frameleaf/sdk';
import { AbortError, ApiError, uploadRequest } from '$lib/utils';
import { partPolicy, splitRange, uploadInParts } from '$lib/utils/parallel-upload';

vi.mock('$lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/utils')>()),
  sleep: () => Promise.resolve(),
  uploadRequest: vi.fn(),
}));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getBaseUrl: () => '/api',
}));

const MiB = 2 ** 20;
const upload = vi.mocked(uploadRequest);
const sha256 = 'ab'.repeat(32);
const result = { id: '00000000-0000-4000-8000-000000000001', status: AssetMediaStatus.Created };

const respond = (status: number, headers: Record<string, string> = {}, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

let listing: unknown = { offset: 0, size: null, parts: [] };
const stubServer = (optionsHeaders: Record<string, string>) => {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/parts')) {
      return Promise.resolve(respond(200, {}, listing));
    }
    if (init?.method === 'OPTIONS') {
      return Promise.resolve(respond(204, optionsHeaders));
    }
    if (init?.method === 'POST') {
      return Promise.resolve(respond(201, { Location: '/api/assets/uploads/abc' }));
    }
    if (init?.method === 'DELETE') {
      return Promise.resolve(respond(204));
    }
    return Promise.resolve(respond(200, {}, result));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const bigFile = (size: number) =>
  ({
    size,
    type: 'video/mp4',
    name: 'long.mp4',
    slice: (a: number, b: number) => new Blob([`${a}-${b}`]),
  }) as unknown as File;

describe('parallel upload', () => {
  beforeEach(() => {
    upload.mockReset();
    vi.unstubAllGlobals();
  });

  it('uses large parts on Wi-Fi and small ones on cellular', () => {
    expect(partPolicy(undefined)).toEqual({ partSize: 256 * MiB, parallel: 4 });
    expect(partPolicy({ type: 'cellular' })).toEqual({ partSize: 16 * MiB, parallel: 2 });
    expect(partPolicy({ saveData: true })).toEqual({ partSize: 16 * MiB, parallel: 2 });
  });

  it('splits a range into parts no larger than the part size', () => {
    expect(splitRange({ offset: 10, size: 25 }, 10)).toEqual([
      { offset: 10, size: 10 },
      { offset: 20, size: 10 },
      { offset: 30, size: 5 },
    ]);
  });

  it('falls back on servers without parallel parts', async () => {
    const fetchMock = stubServer({ 'Upload-Limit': 'max-size=99999999999, max-append-size=67108864' });
    const outcome = await uploadInParts({
      file: bigFile(600 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it('sends every part once, capped by the server, and returns the result of the completing part', async () => {
    stubServer({ 'Upload-Limit': 'max-size=99999999999, max-append-size=134217728', 'Upload-Parts': 'max-parallel=6' });
    let inFlight = 0;
    let peak = 0;
    upload.mockImplementation(async (options) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight--;
      const last = options.headers?.['Upload-Offset'] === String(4 * 128 * MiB);
      return { status: last ? 200 : 204, data: (last ? result : null) as never };
    });
    const outcome = await uploadInParts({
      file: bigFile(600 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual(result);
    const offsets = upload.mock.calls.map(([options]) => Number(options.headers?.['Upload-Offset']));
    expect([...offsets].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4].map((index) => index * 128 * MiB));
    expect(peak).toBe(4);
  });

  it('resends a dropped part as smaller pieces and gives up on a conflict', async () => {
    stubServer({ 'Upload-Limit': 'max-size=99999999999, max-append-size=33554432', 'Upload-Parts': 'max-parallel=1' });
    let dropped = false;
    upload.mockImplementation(() => {
      if (!dropped) {
        dropped = true;
        return Promise.reject(new ProgressEvent('error'));
      }
      return Promise.resolve({ status: 204, data: null as never });
    });
    // The final GET :id/result supplies the outcome when no part returned it.
    const outcome = await uploadInParts({
      file: bigFile(32 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual(result);
    const sizes = upload.mock.calls.slice(1).map(([options]) => (options.data as Blob).size);
    expect(upload.mock.calls.slice(1).map(([options]) => options.headers?.['Upload-Offset'])).toEqual([
      '0',
      String(16 * MiB),
    ]);
    expect(sizes).toHaveLength(2);
  });

  it('resends only the missing bytes when a lost response left part of a range on the server', async () => {
    stubServer({ 'Upload-Limit': 'max-append-size=33554432', 'Upload-Parts': 'max-parallel=1' });
    listing = { offset: 0, size: 32 * MiB, parts: [{ offset: 0, size: 16 * MiB }] };
    upload
      .mockRejectedValueOnce(
        new ApiError('Conflict', 409, { message: 'Part overlaps a different received part' } as never),
      )
      .mockResolvedValue({ status: 200, data: result as never });
    const outcome = await uploadInParts({
      file: bigFile(32 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual(result);
    expect(upload.mock.calls.map(([options]) => options.headers?.['Upload-Offset'])).toEqual(['0', String(16 * MiB)]);
  });

  it('asks for the result when a part finds the upload already complete, and retries a busy part', async () => {
    listing = { offset: 32 * MiB, size: 32 * MiB, parts: [{ offset: 0, size: 32 * MiB }] };
    const fetchMock = stubServer({ 'Upload-Limit': 'max-append-size=33554432', 'Upload-Parts': 'max-parallel=1' });
    upload
      .mockRejectedValueOnce(new ApiError('Conflict', 409, { message: 'Upload has an active request' } as never))
      .mockRejectedValueOnce(
        new ApiError('Conflict', 409, { message: 'Upload is no longer accepting bytes' } as never),
      );
    const outcome = await uploadInParts({
      file: bigFile(32 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual(result);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('retries a parts listing dropped while reconciling an overlap', async () => {
    const fetchMock = stubServer({ 'Upload-Limit': 'max-append-size=33554432', 'Upload-Parts': 'max-parallel=1' });
    listing = { offset: 32 * MiB, size: 32 * MiB, parts: [{ offset: 0, size: 32 * MiB }] };
    const answer = fetchMock.getMockImplementation()!;
    let dropped = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/parts') && !dropped) {
        dropped = true;
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return answer(url, init);
    });
    upload.mockRejectedValue(
      new ApiError('Conflict', 409, { message: 'Part overlaps a different received part' } as never),
    );
    const outcome = await uploadInParts({
      file: bigFile(32 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual(result);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('keeps asking for the result through a dropped connection', async () => {
    const fetchMock = stubServer({ 'Upload-Limit': 'max-append-size=33554432', 'Upload-Parts': 'max-parallel=1' });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/result') && fetchMock.mock.calls.filter(([called]) => called.endsWith('/result')).length === 1
        ? Promise.reject(new TypeError('Failed to fetch'))
        : answer(url, init),
    );
    upload.mockResolvedValue({ status: 204, data: null as never });
    const outcome = await uploadInParts({
      file: bigFile(32 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual(result);
  });

  it('sends the file in one request when the account has too many unfinished uploads', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === 'OPTIONS'
          ? respond(204, { 'Upload-Limit': 'max-append-size=33554432', 'Upload-Parts': 'max-parallel=2' })
          : respond(429),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await uploadInParts({
      file: bigFile(32 * MiB),
      sha256,
      metadata: {},
      signal: new AbortController().signal,
    });
    expect(outcome).toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
  });

  describe('carrying on (FL-835)', () => {
    const headers = { 'Upload-Limit': 'max-append-size=16777216', 'Upload-Parts': 'max-parallel=1' };

    it('sends only what the server lacks of an upload started before the page reloaded', async () => {
      const fetchMock = stubServer(headers);
      listing = { offset: 0, size: null, parts: [{ offset: 0, size: 16 * MiB }] };
      upload.mockResolvedValue({ status: 200, data: result as never });
      const progress: number[] = [];
      const saved: number[] = [];
      const outcome = await uploadInParts({
        file: bigFile(48 * MiB),
        sha256,
        metadata: {},
        signal: new AbortController().signal,
        resumeUrl: '/api/assets/uploads/abc',
        onProgress: (loaded) => {
          progress.push(loaded);
        },
        onSession: (_url, committed) => {
          saved.push(committed);
        },
      });
      expect(outcome).toEqual(result);
      expect(upload.mock.calls.map(([options]) => options.headers?.['Upload-Offset'])).toEqual([
        String(16 * MiB),
        String(32 * MiB),
      ]);
      // It starts from what the server already had, and no new upload was made for the file.
      expect(progress[0]).toBe(16 * MiB);
      expect(saved).toEqual([32 * MiB, 48 * MiB]);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    });

    it('starts a new upload when the server no longer has the old one', async () => {
      const fetchMock = vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/assets/uploads/old/parts') {
          return Promise.resolve(respond(404));
        }
        if (init?.method === 'OPTIONS') {
          return Promise.resolve(respond(204, headers));
        }
        if (init?.method === 'POST') {
          return Promise.resolve(respond(201, { Location: '/api/assets/uploads/new' }));
        }
        return Promise.resolve(respond(200, {}, result));
      });
      vi.stubGlobal('fetch', fetchMock);
      upload.mockResolvedValue({ status: 200, data: result as never });
      const sessions: string[] = [];
      await uploadInParts({
        file: bigFile(16 * MiB),
        sha256,
        metadata: {},
        signal: new AbortController().signal,
        resumeUrl: '/api/assets/uploads/old',
        onSession: (url) => {
          sessions.push(url);
        },
      });
      expect(sessions[0]).toContain('/api/assets/uploads/new');
      expect(upload.mock.calls[0][0].headers?.['Upload-Offset']).toBe('0');
    });

    it('waits for the connection instead of failing, and says when it paused and carried on', async () => {
      stubServer(headers);
      listing = { offset: 0, size: null, parts: [] };
      let online = false;
      vi.stubGlobal('navigator', {
        get onLine() {
          return online;
        },
      });
      const paused: boolean[] = [];
      upload
        .mockRejectedValueOnce(new ProgressEvent('error'))
        .mockResolvedValue({ status: 200, data: result as never });
      const done = uploadInParts({
        file: bigFile(16 * MiB),
        sha256,
        metadata: {},
        signal: new AbortController().signal,
        onPaused: (value) => {
          paused.push(value);
        },
      });
      await vi.waitFor(() => expect(paused).toEqual([true]));
      online = true;
      dispatchEvent(new Event('online'));
      await expect(done).resolves.toEqual(result);
      expect(paused).toEqual([true, false]);
      // The same part, whole: waiting did not use up an attempt or shrink it.
      expect(upload.mock.calls.map(([options]) => (options.data as Blob).size)).toHaveLength(2);
    });

    it('keeps the upload on the server after a lost connection and frees it when cancelled', async () => {
      const fetchMock = stubServer(headers);
      listing = { offset: 0, size: null, parts: [] };
      upload.mockRejectedValue(new ProgressEvent('error'));
      const file = bigFile(8 * MiB);
      await expect(
        uploadInParts({ file, sha256, metadata: {}, signal: new AbortController().signal }),
      ).rejects.toBeInstanceOf(ProgressEvent);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

      upload.mockRejectedValue(new AbortError());
      await expect(
        uploadInParts({ file, sha256, metadata: {}, signal: new AbortController().signal }),
      ).rejects.toBeInstanceOf(AbortError);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true);
    });
  });
});
