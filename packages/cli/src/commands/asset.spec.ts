import { SingleBar } from 'cli-progress';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, MockedFunction, vi } from 'vitest';

import {
  AssetRejectReason,
  AssetUploadAction,
  AssetVisibility,
  attachAssetUploadSidecar,
  cancelResumableUpload,
  checkBulkUpload,
  defaults,
  getSupportedMediaTypes,
  getUploadLimits,
  lockAssets,
  ResumableUploadError,
  resumeResumableUpload,
  startResumableUpload,
} from '@frameleaf/sdk';
import createFetchMock from 'vitest-fetch-mock';

import {
  checkForDuplicates,
  deleteFiles,
  findAdjustmentData,
  findSidecar,
  getAlbumName,
  startWatch,
  uploadFiles,
  UploadOptionsDto,
} from 'src/commands/asset';

vi.mock('@frameleaf/sdk');

// a failed upload sets the exit code, which would otherwise be the test run's own
afterEach(() => {
  process.exitCode = undefined;
});

describe('getAlbumName', () => {
  it('should return a non-undefined value', () => {
    if (os.platform() === 'win32') {
      // This is meaningless for Unix systems.
      expect(getAlbumName(String.raw`D:\test\Filename.txt`, {} as UploadOptionsDto)).toBe('test');
    }
    expect(getAlbumName('D:/parentfolder/test/Filename.txt', {} as UploadOptionsDto)).toBe('test');
  });

  it('has higher priority to return `albumName` in `options`', () => {
    expect(getAlbumName('/parentfolder/test/Filename.txt', { albumName: 'example' } as UploadOptionsDto)).toBe(
      'example',
    );
  });
});

describe('uploadFiles', () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-'));
  const testFilePath = path.join(testDir, 'test.png');
  const testFileData = 'test';
  const baseUrl = 'https://example.com';
  const apiKey = 'key';
  const retry = 3;

  const fetchMocker = createFetchMock(vi);

  beforeEach(() => {
    // Create a test file
    fs.writeFileSync(testFilePath, testFileData);

    // Defaults
    vi.mocked(defaults).baseUrl = baseUrl;
    vi.mocked(defaults).headers = { 'x-api-key': apiKey };

    fetchMocker.enableMocks();
    fetchMocker.resetMocks();
  });

  it('returns new assets when upload file is successful', async () => {
    fetchMocker.doMockIf(new RegExp(`${baseUrl}/assets$`), function () {
      return {
        status: 200,
        body: JSON.stringify({ id: 'fc5621b1-86f6-44a1-9905-403e607df9f5', status: 'created' }),
      };
    });

    await expect(uploadFiles([testFilePath], { concurrency: 1 })).resolves.toEqual([
      {
        filepath: testFilePath,
        id: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
      },
    ]);
  });

  it.each(['created', 'duplicate'])('advances progress for completed %s uploads', async (status) => {
    const progress = vi.spyOn(SingleBar.prototype, 'update').mockImplementation(() => {});
    fetchMocker.doMockIf(new RegExp(`${baseUrl}/assets$`), () => ({
      status: 200,
      body: JSON.stringify({ id: 'uploaded', status }),
    }));
    try {
      await uploadFiles([testFilePath], { concurrency: 1, progress: true });
      expect(progress).toHaveBeenCalledWith(
        testFileData.length,
        expect.objectContaining({ value_formatted: expect.anything() }),
      );
    } finally {
      progress.mockRestore();
    }
  });

  it('returns new assets when upload file retry is successful', async () => {
    let counter = 0;
    fetchMocker.doMockIf(new RegExp(`${baseUrl}/assets$`), function () {
      counter++;
      if (counter < retry) {
        throw new Error('Network error');
      }

      return {
        status: 200,
        body: JSON.stringify({ id: 'fc5621b1-86f6-44a1-9905-403e607df9f5', status: 'created' }),
      };
    });

    await expect(uploadFiles([testFilePath], { concurrency: 1 })).resolves.toEqual([
      {
        filepath: testFilePath,
        id: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
      },
    ]);
  });

  it('returns new assets when upload file retry is failed', async () => {
    fetchMocker.doMockIf(new RegExp(`${baseUrl}/assets$`), function () {
      throw new Error('Network error');
    });

    await expect(uploadFiles([testFilePath], { concurrency: 1 })).resolves.toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('leaves the exit code alone when an upload fails in watch mode', async () => {
    fetchMocker.doMockIf(new RegExp(`${baseUrl}/assets$`), function () {
      throw new Error('Network error');
    });

    await expect(uploadFiles([testFilePath], { concurrency: 1, watch: true })).resolves.toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('uploads assets with the specified visibility', async () => {
    fetchMocker.doMockIf(new RegExp(`${baseUrl}/assets$`), function () {
      return {
        status: 200,
        body: JSON.stringify({ id: 'fc5621b1-86f6-44a1-9905-403e607df9f5', status: 'created' }),
      };
    });

    await uploadFiles([testFilePath], { concurrency: 1, visibility: AssetVisibility.Hidden });

    const formData = fetchMocker.mock.calls[0]?.[1]?.body as FormData;
    expect(formData.get('visibility')).toBe('hidden');
  });
});

describe('uploadFiles with resumable uploads (FL-849)', () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-state-'));
  const testFilePath = path.join(testDir, 'big.png');
  const sha = 'a'.repeat(64);
  const url = 'https://example.com/assets/uploads/6f1f8c0e-2d1b-4c55-9a77-0f6f0d9f3b21';
  const stateFile = path.join(stateDir, 'frameleaf', 'uploads.json');
  const done = { id: 'fc5621b1-86f6-44a1-9905-403e607df9f5', status: 'created', sha256: sha };
  const run = (extra: Partial<UploadOptionsDto> = {}) =>
    uploadFiles([testFilePath], { concurrency: 1, ...extra }, new Map([[testFilePath, sha]]));
  const savedUrls = () =>
    fs.existsSync(stateFile) ? Object.values(JSON.parse(fs.readFileSync(stateFile, 'utf8'))) : [];

  beforeEach(() => {
    vi.resetAllMocks();
    process.env.XDG_STATE_HOME = stateDir;
    fs.rmSync(path.join(stateDir, 'frameleaf'), { recursive: true, force: true });
    fs.writeFileSync(testFilePath, 'twenty bytes of data');
    vi.mocked(defaults).baseUrl = 'https://example.com';
    vi.mocked(defaults).headers = { 'x-api-key': 'key' };
    vi.mocked(getUploadLimits).mockResolvedValue({ maxSize: 1e12, maxAppendSize: 8, maxAge: 86_400, maxParallel: 4 });
    vi.mocked(getSupportedMediaTypes).mockResolvedValue({
      image: ['.png'],
      video: ['.mp4'],
      sidecar: ['.xmp'],
      font: [],
    });
  });

  afterEach(() => {
    delete process.env.XDG_STATE_HOME;
  });

  it.skipIf(os.platform() === 'win32')(
    'a killed upload continues from the saved resource on the next run',
    async () => {
      vi.mocked(startResumableUpload).mockImplementation(async (input) => {
        await input.onResource?.(url);
        expect(input).toMatchObject({ size: 20, sha256: sha, contentType: 'image/png' });
        expect(input.metadata).toMatchObject({ filename: 'big.png', isFavorite: false });
        expect(Buffer.from(await input.readChunk(4, 6)).toString()).toBe(' bytes');
        throw new Error('socket hang up');
      });
      vi.mocked(resumeResumableUpload).mockRejectedValue(new Error('socket hang up'));

      await expect(run()).resolves.toEqual([]);
      expect(savedUrls()).toEqual([expect.objectContaining({ url })]);

      // The next run: the saved resource is resumed, nothing is created.
      vi.mocked(startResumableUpload).mockClear();
      vi.mocked(resumeResumableUpload).mockResolvedValue(done);
      await expect(run()).resolves.toEqual([{ id: done.id, filepath: testFilePath }]);
      expect(resumeResumableUpload).toHaveBeenLastCalledWith(url, expect.objectContaining({ size: 20 }));
      expect(startResumableUpload).not.toHaveBeenCalled();
      expect(savedUrls()).toEqual([]);
    },
  );

  it.skipIf(os.platform() === 'win32')('never resumes an upload whose XMP was not attached', async () => {
    const sidecar = `${testFilePath}.xmp`;
    fs.writeFileSync(sidecar, '<x:xmpmeta/>');
    vi.mocked(attachAssetUploadSidecar).mockRejectedValueOnce(new Error('socket hang up'));
    vi.mocked(startResumableUpload).mockImplementation(async (input) => {
      await input.onResource?.(url);
      return done;
    });

    await expect(run()).resolves.toEqual([{ id: done.id, filepath: testFilePath }]);

    expect(cancelResumableUpload).toHaveBeenCalledWith(url, expect.anything());
    expect(attachAssetUploadSidecar).toHaveBeenCalledTimes(2);
    expect(startResumableUpload).toHaveBeenCalledTimes(2);
    expect(resumeResumableUpload).not.toHaveBeenCalled();
    fs.rmSync(sidecar);
  });

  it.skipIf(os.platform() === 'win32')('--no-resume starts again even when an upload was saved', async () => {
    vi.mocked(startResumableUpload).mockImplementationOnce(async (input) => {
      await input.onResource?.(url);
      throw new Error('socket hang up');
    });
    vi.mocked(resumeResumableUpload).mockRejectedValue(new Error('socket hang up'));
    await run();
    vi.mocked(startResumableUpload).mockResolvedValue(done);
    vi.mocked(resumeResumableUpload).mockClear();

    await expect(run({ resume: false })).resolves.toEqual([{ id: done.id, filepath: testFilePath }]);
    expect(resumeResumableUpload).not.toHaveBeenCalled();
  });

  it('counts a file deleted in Frameleaf as skipped, not failed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(startResumableUpload).mockRejectedValue(
      Object.assign(new ResumableUploadError(409, 'deleted_by_owner', 'append: HTTP 409'), {
        status: 409,
        reason: 'deleted_by_owner',
      }),
    );
    try {
      await expect(run()).resolves.toEqual([]);
      expect(startResumableUpload).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith('Skipped 1 file deleted in Frameleaf');
      expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/^Failed to upload/));
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      log.mockRestore();
    }
  });

  it('sends a file in one piece when the server has too many incomplete uploads', async () => {
    vi.mocked(startResumableUpload).mockRejectedValue(
      Object.assign(new ResumableUploadError(429, 'other', 'create: HTTP 429 Too many incomplete uploads'), {
        status: 429,
        reason: 'other',
        message: 'create: HTTP 429 Too many incomplete uploads',
      }),
    );
    const fetchMocker = createFetchMock(vi);
    fetchMocker.enableMocks();
    fetchMocker.doMockIf(/\/assets$/, () => ({
      status: 201,
      body: JSON.stringify({ id: done.id, status: 'created' }),
    }));
    try {
      await expect(run()).resolves.toEqual([{ id: done.id, filepath: testFilePath }]);
      expect(startResumableUpload).toHaveBeenCalledTimes(1);
      expect(savedUrls()).toEqual([]);
    } finally {
      fetchMocker.disableMocks();
    }
  });

  it('falls back to one-piece uploads on a server without resumable uploads', async () => {
    // eslint-disable-next-line unicorn/no-null
    vi.mocked(getUploadLimits).mockResolvedValue(null);
    const fetchMocker = createFetchMock(vi);
    fetchMocker.enableMocks();
    fetchMocker.doMockIf(/\/assets$/, () => ({
      status: 201,
      body: JSON.stringify({ id: done.id, status: 'created' }),
    }));
    try {
      await expect(run()).resolves.toEqual([{ id: done.id, filepath: testFilePath }]);
      expect(startResumableUpload).not.toHaveBeenCalled();
    } finally {
      fetchMocker.disableMocks();
    }
  });
});

describe('checkForDuplicates', () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-'));
  const testFilePath = path.join(testDir, 'test.png');
  const testFileData = 'test';
  const testFileChecksumSha1 = 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3';
  const testFileChecksumSha256 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
  const retry = 3;

  beforeEach(() => {
    // Create a test file
    fs.writeFileSync(testFilePath, testFileData);
  });

  it('checks duplicates', async () => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Accept,
          id: testFilePath,
        },
      ],
    });

    await checkForDuplicates([testFilePath], { concurrency: 1 });

    expect(checkBulkUpload).toHaveBeenCalledWith({
      assetBulkUploadCheckDto: {
        assets: [
          {
            checksum: testFileChecksumSha256,
            id: testFilePath,
          },
          {
            checksum: testFileChecksumSha1,
            id: testFilePath,
          },
        ],
      },
    });
  });

  it('returns duplicates when check duplicates is rejected', async () => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Reject,
          id: testFilePath,
          assetId: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
          reason: AssetRejectReason.Duplicate,
        },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [
        {
          filepath: testFilePath,
          id: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
        },
      ],
      newFiles: [],
    });
  });

  describe('into Locked', () => {
    const rejected = { action: AssetUploadAction.Reject, id: testFilePath, reason: AssetRejectReason.Duplicate };
    const options = { concurrency: 1, visibility: AssetVisibility.Locked };
    beforeEach(() => void vi.mocked(lockAssets).mockReset());
    afterEach(() => {
      process.exitCode = 0;
    });

    it('locks every copy the server names outside Trash', async () => {
      vi.mocked(checkBulkUpload).mockResolvedValue({ results: [{ ...rejected, assetId: 'trashed', isTrashed: true }] });
      await checkForDuplicates([testFilePath], options);
      vi.mocked(checkBulkUpload).mockResolvedValue({
        results: [
          { ...rejected, assetId: 'existing' },
          { ...rejected, assetId: 'older' },
        ],
      });
      await checkForDuplicates([testFilePath], { concurrency: 1 });
      await checkForDuplicates([testFilePath], { ...options, dryRun: true });
      expect(lockAssets).not.toHaveBeenCalled();

      await expect(checkForDuplicates([testFilePath], options)).resolves.toMatchObject({
        duplicates: [{ filepath: testFilePath, id: 'existing' }],
      });
      expect(lockAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['existing', 'older'] } });
    });

    it('sends a file whose copy is not named, so the server locks it', async () => {
      vi.mocked(checkBulkUpload).mockResolvedValue({ results: [rejected, rejected] });
      await expect(checkForDuplicates([testFilePath], options)).resolves.toEqual({
        newFiles: [testFilePath],
        duplicates: [],
      });
    });

    it('keeps one refusal to its own file, neither sent nor a duplicate to delete', async () => {
      const other = path.join(testDir, 'other.png');
      fs.writeFileSync(other, 'other');
      vi.mocked(checkBulkUpload).mockResolvedValue({
        results: [
          { ...rejected, assetId: 'refused' },
          { ...rejected, id: other, assetId: 'existing' },
        ],
      });
      vi.mocked(lockAssets).mockImplementation(({ bulkIdsDto: { ids } }) =>
        ids.includes('refused') ? Promise.reject(new Error('Forbidden')) : (Promise.resolve() as Promise<never>),
      );
      await expect(checkForDuplicates([testFilePath, other], options)).resolves.toEqual({
        newFiles: [],
        duplicates: [{ filepath: other, id: 'existing' }],
      });
      expect(process.exitCode).toBe(1);
      fs.unlinkSync(other);
    });
  });

  it('marks a duplicate whose only copy on the server is in Trash', async () => {
    const trashed = {
      action: AssetUploadAction.Reject,
      id: testFilePath,
      assetId: 'trashed',
      isTrashed: true,
      reason: AssetRejectReason.Duplicate,
    };
    vi.mocked(checkBulkUpload).mockResolvedValue({ results: [trashed, trashed] });
    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [{ filepath: testFilePath, id: 'trashed', isTrashed: true }],
      newFiles: [],
    });

    const live = { ...trashed, assetId: 'live', isTrashed: false };
    for (const results of [
      [trashed, live],
      [live, trashed],
    ]) {
      vi.mocked(checkBulkUpload).mockResolvedValue({ results });
      await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
        duplicates: [{ filepath: testFilePath, id: 'live' }],
        newFiles: [],
      });
    }
  });

  it.each([
    [{ reason: AssetRejectReason.Duplicate }, 'Skipped 1 file the server has but does not show here'],
    [{ deletedByOwner: true }, 'Skipped 1 file deleted in Frameleaf'],
  ])('neither uploads nor takes as a duplicate a file refused with %o', async (rejection, message) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const refused = { action: AssetUploadAction.Reject, id: testFilePath, ...rejection };
    const accepted = { action: AssetUploadAction.Accept, id: testFilePath };
    try {
      for (const results of [
        [refused, refused],
        [refused, accepted],
        [accepted, refused],
      ]) {
        log.mockClear();
        vi.mocked(checkBulkUpload).mockResolvedValue({ results });
        await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
          duplicates: [],
          newFiles: [],
        });
        expect(log).toHaveBeenCalledWith('Found 0 new files and 0 duplicates');
        expect(log).toHaveBeenCalledWith(message);
      }
    } finally {
      log.mockRestore();
    }
  });

  it('takes no unsupported format for a copy on the server', async () => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Reject,
          id: testFilePath,
          assetId: 'other',
          reason: AssetRejectReason.UnsupportedFormat,
        },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [],
      newFiles: [testFilePath],
    });
  });

  it('treats a file as a duplicate when only one of its two digests is rejected', async () => {
    // The sha256 item is accepted (no row hashed that way yet) while the sha1
    // item matches a legacy row — the file is already on the server either way.
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Accept,
          id: testFilePath,
        },
        {
          action: AssetUploadAction.Reject,
          id: testFilePath,
          assetId: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
          reason: AssetRejectReason.Duplicate,
        },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [
        {
          filepath: testFilePath,
          id: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
        },
      ],
      newFiles: [],
    });
  });

  it('treats a file as a duplicate regardless of the order the digest results arrive in', async () => {
    // Same as above but reject-then-accept: the server does not promise result
    // ordering, so a later accept must never clear an earlier reject.
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Reject,
          id: testFilePath,
          assetId: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
          reason: AssetRejectReason.Duplicate,
        },
        {
          action: AssetUploadAction.Accept,
          id: testFilePath,
        },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [
        {
          filepath: testFilePath,
          id: 'fc5621b1-86f6-44a1-9905-403e607df9f5',
        },
      ],
      newFiles: [],
    });
  });

  it('counts a file once when both of its digests are accepted', async () => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        { action: AssetUploadAction.Accept, id: testFilePath },
        { action: AssetUploadAction.Accept, id: testFilePath },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [],
      newFiles: [testFilePath],
    });
  });

  it('returns new assets when check duplicates is accepted', async () => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Accept,
          id: testFilePath,
        },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [],
      newFiles: [testFilePath],
    });
  });

  it('returns results when check duplicates retry is successful', async () => {
    let mocked = vi.mocked(checkBulkUpload);
    for (let i = 1; i < retry; i++) {
      mocked = mocked.mockRejectedValueOnce(new Error('Network error'));
    }
    mocked.mockResolvedValue({
      results: [
        {
          action: AssetUploadAction.Accept,
          id: testFilePath,
        },
      ],
    });

    await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
      duplicates: [],
      newFiles: [testFilePath],
    });
  });

  it('returns results when check duplicates retry is failed', async () => {
    vi.mocked(checkBulkUpload).mockRejectedValue(new Error('Network error'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await expect(checkForDuplicates([testFilePath], { concurrency: 1 })).resolves.toEqual({
        duplicates: [],
        newFiles: [],
      });
      expect(log).toHaveBeenCalledWith('Failed to check 1 file for duplicates:');
      expect(log).toHaveBeenCalledWith(`- ${testFilePath} - Error: Network error`);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
      log.mockRestore();
    }
  });
});

// Each test waits up to 5 s for the watcher; the default 5 s test budget leaves no room for setup on Windows.
describe('startWatch', { timeout: 15_000 }, () => {
  let testFolder: string;
  let checkBulkUploadMocked: MockedFunction<typeof checkBulkUpload>;
  let stopWatch: Awaited<ReturnType<typeof startWatch>> | undefined;

  beforeEach(async () => {
    vi.restoreAllMocks();
    stopWatch = undefined;

    vi.mocked(getSupportedMediaTypes).mockResolvedValue({
      image: ['.jpg'],
      sidecar: ['.xmp'],
      video: ['.mp4'],
      font: [],
    });

    testFolder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'test-startWatch-'));
    checkBulkUploadMocked = vi.mocked(checkBulkUpload);
    checkBulkUploadMocked.mockResolvedValue({
      results: [],
    });
  });

  it('should start watching a directory and upload new files', async () => {
    const testFilePath = path.join(testFolder, 'test.jpg');

    stopWatch = await startWatch([testFolder], { concurrency: 1 }, { batchSize: 1, debounceTimeMs: 10, stableMs: 100 });
    await fs.promises.writeFile(testFilePath, 'testjpg');

    await vi.waitFor(
      () =>
        expect(checkBulkUpload).toHaveBeenCalledWith({
          assetBulkUploadCheckDto: {
            // one item per digest (SHA-256 and SHA-1), both keyed by the file path
            assets: expect.arrayContaining([
              expect.objectContaining({
                id: testFilePath,
                checksum: '179c781562b6b81841d785abc9c16ad838712b97474aabb477584d860a03fab8',
              }),
              expect.objectContaining({
                id: testFilePath,
                checksum: 'ba3b66a0a285b1a8f6c845e9324f75ddd99b9c56',
              }),
            ]),
          },
        }),
      { timeout: 5000 },
    );
  });

  it('should filter out unsupported files', async () => {
    const testFilePath = path.join(testFolder, 'test.jpg');
    const unsupportedFilePath = path.join(testFolder, 'test.txt');

    stopWatch = await startWatch([testFolder], { concurrency: 1 }, { batchSize: 1, debounceTimeMs: 10, stableMs: 100 });
    await fs.promises.writeFile(testFilePath, 'testjpg');
    await fs.promises.writeFile(unsupportedFilePath, 'testtxt');

    await vi.waitFor(
      () =>
        expect(checkBulkUpload).toHaveBeenCalledWith({
          assetBulkUploadCheckDto: {
            assets: expect.arrayContaining([
              expect.objectContaining({
                id: testFilePath,
              }),
            ]),
          },
        }),
      { timeout: 5000 },
    );

    expect(checkBulkUpload).not.toHaveBeenCalledWith({
      assetBulkUploadCheckDto: {
        assets: expect.arrayContaining([
          expect.objectContaining({
            id: unsupportedFilePath,
          }),
        ]),
      },
    });
  });

  it('should filter out ignored patterns', async () => {
    const testFilePath = path.join(testFolder, 'test.jpg');
    const ignoredPattern = 'ignored';
    const ignoredFolder = path.join(testFolder, ignoredPattern);
    await fs.promises.mkdir(ignoredFolder, { recursive: true });
    const ignoredFilePath = path.join(ignoredFolder, 'ignored.jpg');

    stopWatch = await startWatch(
      [testFolder],
      { concurrency: 1, ignore: ignoredPattern },
      { batchSize: 1, debounceTimeMs: 10, stableMs: 100 },
    );
    await fs.promises.writeFile(testFilePath, 'testjpg');
    await fs.promises.writeFile(ignoredFilePath, 'ignoredjpg');

    await vi.waitFor(
      () =>
        expect(checkBulkUpload).toHaveBeenCalledWith({
          assetBulkUploadCheckDto: {
            assets: expect.arrayContaining([
              expect.objectContaining({
                id: testFilePath,
              }),
            ]),
          },
        }),
      { timeout: 5000 },
    );

    expect(checkBulkUpload).not.toHaveBeenCalledWith({
      assetBulkUploadCheckDto: {
        assets: expect.arrayContaining([
          expect.objectContaining({
            id: ignoredFilePath,
          }),
        ]),
      },
    });
  });

  afterEach(async () => {
    await stopWatch?.();
    await fs.promises.rm(testFolder, { recursive: true, force: true });
  });
});

describe('findSidecar', () => {
  let testDir: string;
  let testFilePath: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-sidecar-'));
    testFilePath = path.join(testDir, 'test.jpg');
    fs.writeFileSync(testFilePath, 'test');
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('should find sidecar file with photo.xmp naming convention', () => {
    const sidecarPath = path.join(testDir, 'test.xmp');
    fs.writeFileSync(sidecarPath, 'xmp data');

    const result = findSidecar(testFilePath);
    expect(result).toBe(sidecarPath);
  });

  it('should find sidecar file with photo.ext.xmp naming convention', () => {
    const sidecarPath = path.join(testDir, 'test.jpg.xmp');
    fs.writeFileSync(sidecarPath, 'xmp data');

    const result = findSidecar(testFilePath);
    expect(result).toBe(sidecarPath);
  });

  it('should prefer photo.ext.xmp over photo.xmp when both exist', () => {
    const sidecarPath1 = path.join(testDir, 'test.xmp');
    const sidecarPath2 = path.join(testDir, 'test.jpg.xmp');
    fs.writeFileSync(sidecarPath1, 'xmp data 1');
    fs.writeFileSync(sidecarPath2, 'xmp data 2');

    const result = findSidecar(testFilePath);
    expect(result).toBe(sidecarPath2);
  });

  it('should return undefined when no sidecar file exists', () => {
    const result = findSidecar(testFilePath);
    expect(result).toBeUndefined();
  });
});

describe('findAdjustmentData (FL-2188)', () => {
  let dir: string;
  const touch = (...names: string[]) => names.map((name) => fs.writeFileSync(path.join(dir, name), 'x'));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-aae-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("goes with Apple's edit, not the original, when both are in the folder", () => {
    touch('IMG_1.HEIC', 'IMG_E1.HEIC', 'IMG_1.AAE');
    const found = findAdjustmentData(path.join(dir, 'IMG_E1.HEIC'));
    expect(path.basename(found!).toLowerCase()).toBe('img_1.aae');
    expect(findAdjustmentData(path.join(dir, 'IMG_1.HEIC'))).toBeUndefined();
  });

  it("goes with a photo of its own name, and a Live Photo's still rather than its video", () => {
    touch('IMG_2.HEIC', 'IMG_2.MOV', 'IMG_2.AAE', 'IMG_3.JPG');
    expect(findAdjustmentData(path.join(dir, 'IMG_2.HEIC'))).toBeTruthy();
    expect(findAdjustmentData(path.join(dir, 'IMG_2.MOV'))).toBeUndefined();
    expect(findAdjustmentData(path.join(dir, 'IMG_3.JPG'))).toBeUndefined();
  });

  it('goes with an edited video', () => {
    touch('IMG_4.MOV', 'IMG_E4.MOV', 'IMG_4.AAE');
    expect(findAdjustmentData(path.join(dir, 'IMG_E4.MOV'))).toBeTruthy();
    expect(findAdjustmentData(path.join(dir, 'IMG_4.MOV'))).toBeUndefined();
  });

  it("goes with an edited Live Photo's still rather than its video", () => {
    touch('IMG_E5.HEIC', 'IMG_E5.MOV', 'IMG_5.AAE');
    expect(findAdjustmentData(path.join(dir, 'IMG_E5.HEIC'))).toBeTruthy();
    expect(findAdjustmentData(path.join(dir, 'IMG_E5.MOV'))).toBeUndefined();
  });
});

describe('deleteFiles', () => {
  let testDir: string;
  let testFilePath: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-delete-'));
    testFilePath = path.join(testDir, 'test.jpg');
    fs.writeFileSync(testFilePath, 'test');
    vi.mocked(checkBulkUpload)
      .mockReset()
      .mockImplementation(({ assetBulkUploadCheckDto: { assets } }) =>
        Promise.resolve({
          results: assets.map(({ id }) => ({
            action: AssetUploadAction.Reject,
            id,
            assetId: 'existing',
            reason: AssetRejectReason.Duplicate,
          })),
        }),
      );
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('should delete asset and sidecar file when main file is deleted', async () => {
    const sidecarPath = path.join(testDir, 'test.xmp');
    fs.writeFileSync(sidecarPath, 'xmp data');

    await deleteFiles([{ id: 'test-id', filepath: testFilePath }], [], { delete: true, concurrency: 1 });

    expect(fs.existsSync(testFilePath)).toBe(false);
    expect(fs.existsSync(sidecarPath)).toBe(false);
  });

  it('should not delete sidecar file when delete option is false', async () => {
    const sidecarPath = path.join(testDir, 'test.xmp');
    fs.writeFileSync(sidecarPath, 'xmp data');

    await deleteFiles([{ id: 'test-id', filepath: testFilePath }], [], { delete: false, concurrency: 1 });

    expect(fs.existsSync(testFilePath)).toBe(true);
    expect(fs.existsSync(sidecarPath)).toBe(true);
  });

  it('deletes a path once when uploaded and duplicate lists overlap', async () => {
    const asset = { id: 'test-id', filepath: testFilePath };
    await expect(
      deleteFiles([asset], [asset], { delete: true, deleteDuplicates: true, concurrency: 1 }),
    ).resolves.toBeUndefined();
    expect(fs.existsSync(testFilePath)).toBe(false);
  });

  it('deletes a shared sidecar once after its selected originals', async () => {
    const raw = path.join(testDir, 'test.nef');
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(raw, 'raw');
    fs.writeFileSync(sidecar, 'metadata');
    await deleteFiles(
      [
        { id: 'jpeg', filepath: testFilePath },
        { id: 'raw', filepath: raw },
      ],
      [],
      { delete: true, concurrency: 2 },
    );
    expect([testFilePath, raw, sidecar].map((file) => fs.existsSync(file))).toEqual([false, false, false]);
  });

  it('keeps a shared sidecar while another original with the same stem stays on disk', async () => {
    const raw = path.join(testDir, 'test.nef');
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(raw, 'raw');
    fs.writeFileSync(sidecar, 'metadata');
    await deleteFiles([{ id: 'jpeg', filepath: testFilePath }], [], { delete: true, concurrency: 1 });
    expect([testFilePath, raw, sidecar].map((file) => fs.existsSync(file))).toEqual([false, true, true]);
  });

  it('keeps a shared sidecar when the remaining original differs only by case', async () => {
    const raw = path.join(testDir, 'TEST.nef');
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(raw, 'raw');
    fs.writeFileSync(sidecar, 'metadata');
    await deleteFiles([{ id: 'jpeg', filepath: testFilePath }], [], { delete: true, concurrency: 1 });
    expect([testFilePath, raw, sidecar].map((file) => fs.existsSync(file))).toEqual([false, true, true]);
  });

  it.skipIf(os.platform() === 'win32' || process.getuid?.() === 0)(
    'keeps the sidecar but deletes the original when the directory cannot be listed',
    async () => {
      const sidecar = path.join(testDir, 'test.xmp');
      fs.writeFileSync(sidecar, 'metadata');
      fs.chmodSync(testDir, 0o300); // write + search, no read: unlink works, readdir fails with EACCES
      try {
        await deleteFiles([{ id: 'jpeg', filepath: testFilePath }], [], { delete: true, concurrency: 1 });
      } finally {
        fs.chmodSync(testDir, 0o700);
      }
      expect(fs.existsSync(testFilePath)).toBe(false);
      expect(fs.existsSync(sidecar)).toBe(true);
    },
  );

  it('keeps the XMP of a file found as a duplicate before upload, since it was never sent', async () => {
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(sidecar, 'edits only here');
    await deleteFiles([], [{ id: 'existing', filepath: testFilePath }], { deleteDuplicates: true, concurrency: 1 });
    expect(fs.existsSync(testFilePath)).toBe(false);
    expect(fs.existsSync(sidecar)).toBe(true);
  });

  it('keeps a duplicate whose only copy on the server is in Trash, and says so', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await deleteFiles([], [{ id: 'trashed', filepath: testFilePath, isTrashed: true }], {
        deleteDuplicates: true,
        concurrency: 1,
      });
      expect(fs.existsSync(testFilePath)).toBe(true);
      expect(log.mock.calls).toEqual([
        ['Keeping 1 local file, because the copy on the server is in Trash:'],
        [`- ${testFilePath}`],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['is in Trash', { assetId: 'existing', isTrashed: true, reason: AssetRejectReason.Duplicate }],
    ['is not named', { reason: AssetRejectReason.Duplicate }],
    ['is another rejection', { assetId: 'existing', reason: AssetRejectReason.UnsupportedFormat }],
  ])('keeps an upload answered as a duplicate when the copy %s', async (_, rejection) => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [{ action: AssetUploadAction.Reject, id: testFilePath, ...rejection }],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await deleteFiles([{ id: 'existing', filepath: testFilePath, duplicate: true }], [], {
        delete: true,
        concurrency: 1,
      });
      expect(fs.existsSync(testFilePath)).toBe(true);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Keeping 1 local file, because /));
    } finally {
      log.mockRestore();
    }
  });

  it('keeps an upload answered as a duplicate when the copy cannot be checked', async () => {
    vi.mocked(checkBulkUpload).mockRejectedValue(new Error('Network error'));
    await deleteFiles([{ id: 'existing', filepath: testFilePath, duplicate: true }], [], {
      delete: true,
      concurrency: 1,
    });
    expect(fs.existsSync(testFilePath)).toBe(true);
  });

  it.each([
    ['went to Trash', { assetId: 'existing', isTrashed: true, reason: AssetRejectReason.Duplicate }],
    ['was removed', { action: AssetUploadAction.Accept }],
  ])('keeps a duplicate whose copy %s since the first check', async (_, answer) => {
    vi.mocked(checkBulkUpload).mockResolvedValue({
      results: [{ action: AssetUploadAction.Reject, id: testFilePath, ...answer }],
    });
    await deleteFiles([], [{ id: 'existing', filepath: testFilePath }], { deleteDuplicates: true, concurrency: 1 });
    expect(fs.existsSync(testFilePath)).toBe(true);
  });

  it('asks about a duplicate by its contents at the time it is deleted', async () => {
    fs.writeFileSync(testFilePath, 'edited');
    await deleteFiles([], [{ id: 'existing', filepath: testFilePath }], { deleteDuplicates: true, concurrency: 1 });
    expect(checkBulkUpload).toHaveBeenCalledWith({
      assetBulkUploadCheckDto: {
        assets: expect.arrayContaining([
          { id: testFilePath, checksum: createHash('sha256').update('edited').digest('hex') },
        ]),
      },
    });
  });

  it('keeps a duplicate edited while the server answers', async () => {
    const answer = vi.mocked(checkBulkUpload).getMockImplementation()!;
    vi.mocked(checkBulkUpload).mockImplementation((...args) => {
      fs.writeFileSync(testFilePath, 'edited meanwhile');
      return answer(...args);
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await deleteFiles([], [{ id: 'existing', filepath: testFilePath }], { deleteDuplicates: true, concurrency: 1 });
      expect(fs.readFileSync(testFilePath, 'utf8')).toBe('edited meanwhile');
      expect(log).toHaveBeenCalledWith(
        'Keeping 1 local file, because the file changed or is gone since it was checked:',
      );
    } finally {
      log.mockRestore();
    }
  });

  it('checks nothing again in a dry run', async () => {
    await deleteFiles([], [{ id: 'existing', filepath: testFilePath }], {
      deleteDuplicates: true,
      dryRun: true,
      concurrency: 1,
    });
    expect(checkBulkUpload).not.toHaveBeenCalled();
    expect(fs.existsSync(testFilePath)).toBe(true);
  });

  it('keeps the XMP of an upload the server answered as a duplicate', async () => {
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(sidecar, 'edits only here');
    await deleteFiles([{ id: 'existing', filepath: testFilePath, duplicate: true }], [], {
      delete: true,
      concurrency: 1,
    });
    expect(fs.existsSync(testFilePath)).toBe(false);
    expect(fs.existsSync(sidecar)).toBe(true);
  });

  it('keeps a shared XMP when one of its originals was a duplicate', async () => {
    const raw = path.join(testDir, 'test.nef');
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(raw, 'raw');
    fs.writeFileSync(sidecar, 'metadata');
    await deleteFiles([{ id: 'jpeg', filepath: testFilePath }], [{ id: 'raw', filepath: raw }], {
      delete: true,
      deleteDuplicates: true,
      concurrency: 2,
    });
    expect([testFilePath, raw, sidecar].map((file) => fs.existsSync(file))).toEqual([false, false, true]);
  });

  it('keeps originals and shared sidecars during dry runs', async () => {
    const sidecar = path.join(testDir, 'test.xmp');
    fs.writeFileSync(sidecar, 'metadata');
    await deleteFiles([{ id: 'jpeg', filepath: testFilePath }], [], { delete: true, dryRun: true, concurrency: 2 });
    expect(fs.existsSync(testFilePath)).toBe(true);
    expect(fs.existsSync(sidecar)).toBe(true);
  });
});
