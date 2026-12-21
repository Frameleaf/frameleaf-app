import {
  AssetMediaStatus,
  AssetVisibility,
  LibraryScope,
  type AssetMediaResponseDto,
  type UserAdminResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { addMessages } from 'svelte-i18n';
import { get as readStore } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import * as lockedAccess from '$lib/frameleaf/locked-access';
import { authManager as auth } from '$lib/managers/auth-manager.svelte';
import { uploadManager as uploads } from '$lib/managers/upload-manager.svelte';
import * as albumService from '$lib/services/album.service';
import { uploadAssetsStore as uploadQueueStore } from '$lib/stores/upload';
import { UploadState as QueueState } from '$lib/types';
import * as requestUtils from '$lib/utils';
import { preferencesFactory as buildPreferences } from '@test-data/factories/preferences-factory';
import {
  cancelRemainingUploads,
  fileUploadHandler as handleFileUploads,
  retryFailedUploads,
  uploadExecutionQueue,
} from './file-uploader';

const fileUploadHandler = handleFileUploads;
const get = readStore;
const authManager = auth;
const uploadManager = uploads;
const uploadAssetsStore = uploadQueueStore;
const UploadState = QueueState;
const utils = requestUtils;
const preferencesFactory = buildPreferences;
const sampleFile = new File(['content'], 'test.jpg', { type: 'image/jpeg' });
const sampleUser = { id: 'user-123', email: 'test@example.com' } as UserAdminResponseDto;
const uploadFailure = new Error('Upload failed');
const createdResponse = { id: 'mock-id', status: AssetMediaStatus.Created } as AssetMediaResponseDto;
const resetUploadFixture = () => {
  vi.clearAllMocks();
  vi.spyOn(uploads, 'getExtensions').mockReturnValue(['.jpg']);
  uploadQueueStore.reset();
  auth.reset();
};
function uploadsForAudienceSuite({ audience, authenticated }: { audience: string; authenticated: boolean }) {
  function seedAudience() {
    if (authenticated) {
      auth.setUser(sampleUser);
    }
  }
  beforeEach(seedAudience);
  async function marksCompletedTransferDone() {
    vi.spyOn(requestUtils, 'uploadRequest').mockResolvedValue({ status: 200, data: createdResponse });
    await handleFileUploads({ files: [sampleFile] });
    const queued = readStore(uploadQueueStore);
    expect(queued).toHaveLength(1);
    expect(queued[0].state).toBe(QueueState.DONE);
  }
  async function recordsRejectedTransferError() {
    vi.spyOn(requestUtils, 'uploadRequest').mockRejectedValue(uploadFailure);
    await handleFileUploads({ files: [sampleFile] });
    const queued = readStore(uploadQueueStore);
    expect(queued).toHaveLength(1);
    expect(queued[0].state).toBe(QueueState.ERROR);
  }
  it(`marks a completed transfer as DONE (${audience})`, marksCompletedTransferDone);
  it(`records a rejected transfer as ERROR (${audience})`, recordsRejectedTransferError);
}
async function suppressesErrorsAfterMidRequestLogout() {
  auth.setUser(sampleUser);
  auth.setPreferences(buildPreferences.build());
  function rejectAfterReset() {
    auth.reset();
    return Promise.reject(uploadFailure);
  }
  vi.spyOn(requestUtils, 'uploadRequest').mockImplementationOnce(rejectAfterReset);
  await handleFileUploads({ files: [sampleFile] });
  const queued = readStore(uploadQueueStore);
  expect(queued).toHaveLength(1);
  expect(queued[0].state).toBe(QueueState.STARTED);
}
describe('unsupported files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(uploadManager, 'getExtensions').mockReturnValue(['.jpg']);
    uploadAssetsStore.reset();
    addMessages('dev', { unsupported_file_type: '{file}|{type}' });
  });

  it('names the extension when the browser reports no file type', async () => {
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => undefined as never);

    await fileUploadHandler({
      files: [new File(['x'], 'A001.braw'), new File(['x'], 'scan.tga', { type: 'image/x-tga' })],
    });

    expect(warning).toHaveBeenCalledWith('A001.braw|.braw', { timeout: 10_000 });
    expect(warning).toHaveBeenCalledWith('scan.tga|image/x-tga', { timeout: 10_000 });
    expect(get(uploadAssetsStore)).toHaveLength(0);
  });

  it('reports an unmatched sidecar without queuing it as an original', async () => {
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => undefined as never);
    addMessages('dev', { frameleaf_xmp_unmatched: 'Unmatched {file}' });

    await fileUploadHandler({ files: [new File(['xmp'], 'IMG_1.xmp')] });

    expect(warning).toHaveBeenCalledWith('Unmatched IMG_1.xmp', { timeout: 10_000 });
    expect(get(uploadAssetsStore)).toHaveLength(0);
  });

  it("leaves out the operating system's files a folder brings, without a warning", async () => {
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => undefined as never);
    const inFolder = (name: string) => {
      const file = new File(['x'], name);
      Object.defineProperty(file, 'webkitRelativePath', { value: `Trip/${name}` });
      return file;
    };

    await fileUploadHandler({ files: [inFolder('.DS_Store'), inFolder('Thumbs.db'), inFolder('._IMG_1.jpg')] });

    expect(warning).not.toHaveBeenCalled();
    expect(get(uploadAssetsStore)).toHaveLength(0);
  });
});
function fileUploadSuite() {
  const mockFile = sampleFile;
  const mockUserObject = sampleUser;
  const mockError = uploadFailure;
  const mockUploadResponse = createdResponse;
  beforeEach(resetUploadFixture);
  describe.each([
    { audience: 'authenticated users', authenticated: true },
    { audience: 'unauthenticated users', authenticated: false },
  ])('when uploading for $audience', uploadsForAudienceSuite);
  // FL-2127: the panel closed itself about a second after the last file, before it could be read
  it('keeps a finished upload listed until it is dismissed', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(utils, 'uploadRequest').mockResolvedValue({ status: 201, data: mockUploadResponse });
      const uploaded = fileUploadHandler({ files: [mockFile] });
      await vi.advanceTimersByTimeAsync(60_000);
      await uploaded;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(get(uploadAssetsStore)).toMatchObject([{ state: UploadState.DONE, assetId: 'mock-id' }]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('leaves the upload in STARTED when the session logs out mid-request', suppressesErrorsAfterMidRequestLogout);

  it('should mark duplicate uploads without an asset id as duplicated', async () => {
    vi.spyOn(utils, 'uploadRequest').mockResolvedValue({
      status: 201,
      data: { id: '', status: AssetMediaStatus.Duplicate } as AssetMediaResponseDto,
    });

    await fileUploadHandler({ files: [mockFile] });

    const items = get(uploadAssetsStore);
    expect(items.length).toBe(1);
    expect(items[0].state).toBe(UploadState.DUPLICATED);
    expect(items[0].assetId).toBeUndefined();
    expect(get(uploadAssetsStore.stats).duplicates).toBe(1);
    expect(get(uploadAssetsStore.stats).errors).toBe(0);
  });

  it("keeps a folder's AAE with Apple's edit, quietly, and never fails the photo for it (FL-2188)", async () => {
    authManager.setUser(mockUserObject);
    vi.spyOn(uploadManager, 'getExtensions').mockReturnValue(['.heic']);
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => undefined as never);
    const inFolder = (name: string) => {
      const file = new File(['x'], name, { type: name.endsWith('.AAE') ? '' : 'image/heic' });
      Object.defineProperty(file, 'webkitRelativePath', { value: `iPhone/${name}` });
      return file;
    };
    const aae = inFolder('IMG_1.AAE');
    vi.spyOn(utils, 'uploadRequest').mockImplementation(({ data }) =>
      Promise.resolve({
        status: 201,
        data: { id: ((data as FormData).get('assetData') as File).name, status: AssetMediaStatus.Created },
      }),
    );
    sdkMock.attachAssetCompanions.mockRejectedValue(new Error('offline'));

    await fileUploadHandler({ files: [inFolder('IMG_1.HEIC'), inFolder('IMG_E1.HEIC'), aae] });

    expect(sdkMock.attachAssetCompanions).toHaveBeenCalledTimes(1);
    expect(sdkMock.attachAssetCompanions).toHaveBeenCalledWith(
      { id: 'IMG_E1.HEIC', body: { adjustmentData: aae } },
      expect.anything(),
    );
    expect(warning).not.toHaveBeenCalled();
    expect(get(uploadAssetsStore).map(({ state }) => state)).toEqual([UploadState.DONE, UploadState.DONE]);
  });

  it("sends the AAE again when its photo's upload is retried (FL-2188)", async () => {
    authManager.setUser(mockUserObject);
    vi.spyOn(uploadManager, 'getExtensions').mockReturnValue(['.heic']);
    const photo = new File(['x'], 'IMG_E2.HEIC', { type: 'image/heic' });
    const aae = new File(['x'], 'IMG_2.AAE');
    vi.spyOn(utils, 'uploadRequest')
      .mockRejectedValueOnce(mockError)
      .mockResolvedValue({ status: 201, data: { id: 'edit', status: AssetMediaStatus.Created } });
    sdkMock.attachAssetCompanions.mockResolvedValue(undefined as never);

    await fileUploadHandler({ files: [photo, aae] });
    expect(sdkMock.attachAssetCompanions).not.toHaveBeenCalled();
    await retryFailedUploads();

    expect(sdkMock.attachAssetCompanions).toHaveBeenCalledWith(
      { id: 'edit', body: { adjustmentData: aae } },
      expect.anything(),
    );
  });

  it('should add the uploaded asset to the target album', async () => {
    authManager.setUser(mockUserObject);
    vi.spyOn(utils, 'uploadRequest').mockResolvedValue({ status: 200, data: mockUploadResponse });
    const addAssetsToAlbumsSpy = vi.spyOn(albumService, 'addAssetsToAlbums').mockResolvedValue(true);

    await fileUploadHandler({ files: [mockFile], albumId: 'album-1' });

    expect(addAssetsToAlbumsSpy).toHaveBeenCalledWith(['album-1'], [mockUploadResponse.id], { notify: false });
    const items = get(uploadAssetsStore);
    expect(items[0].state).toBe(UploadState.DONE);
  });

  it('uploads every file of a partly failing batch into the album that could be uploaded (FL-53)', async () => {
    authManager.setUser(mockUserObject);
    const second = new File(['content-2'], 'second.jpg', { type: 'image/jpeg' });
    vi.spyOn(utils, 'uploadRequest')
      .mockResolvedValueOnce({ status: 200, data: mockUploadResponse })
      .mockRejectedValueOnce(mockError);
    const addAssetsToAlbumsSpy = vi.spyOn(albumService, 'addAssetsToAlbums').mockResolvedValue(true);

    const ids = await fileUploadHandler({ files: [mockFile, second], albumId: 'album-1' });

    expect(ids).toEqual([mockUploadResponse.id]);
    // Only the file that uploaded is added; the failed one is reported, not silently dropped.
    expect(addAssetsToAlbumsSpy).toHaveBeenCalledTimes(1);
    expect(addAssetsToAlbumsSpy).toHaveBeenCalledWith(['album-1'], [mockUploadResponse.id], { notify: false });
    const states = get(uploadAssetsStore).map(({ state }) => state);
    expect(states).toContain(UploadState.DONE);
    expect(states).toContain(UploadState.ERROR);
  });

  it('says so when the upload worked but adding it to the album did not (FL-53)', async () => {
    authManager.setUser(mockUserObject);
    vi.spyOn(utils, 'uploadRequest').mockResolvedValue({ status: 200, data: mockUploadResponse });
    vi.spyOn(albumService, 'addAssetsToAlbums').mockResolvedValue(false);

    const ids = await fileUploadHandler({ files: [mockFile], albumId: 'album-1' });

    // The original is kept in the library either way.
    expect(ids).toEqual([mockUploadResponse.id]);
    const [item] = get(uploadAssetsStore);
    expect(item.state).toBe(UploadState.ERROR);
    expect(item.assetId).toBe(mockUploadResponse.id);
    expect(item.error).toBeTruthy();
    expect(item.message).not.toBe('asset_added_to_album');
    // FL-529: it counts as a failure, so the panel offers Retry and Dismiss.
    expect(get(uploadAssetsStore.stats)).toMatchObject({ errors: 1, success: 0 });
  });

  it('publishes a new Pro upload directly into Design and preserves that scope on retry', async () => {
    authManager.setUser(mockUserObject);
    authManager.setPreferences(preferencesFactory.build());
    const upload = vi
      .spyOn(utils, 'uploadRequest')
      .mockRejectedValueOnce(mockError)
      .mockResolvedValue({ status: 201, data: mockUploadResponse });
    await fileUploadHandler({ files: [mockFile], libraryScope: LibraryScope.Design });
    expect((upload.mock.calls[0][0].data as FormData).get('libraryScope')).toBe('design');
    expect(get(uploadAssetsStore)[0].libraryScope).toBe('design');
    await retryFailedUploads();
    expect((upload.mock.calls[1][0].data as FormData).get('libraryScope')).toBe('design');
  });

  it('adds an eligible personal duplicate to both workspaces without uploading another original', async () => {
    authManager.setUser(mockUserObject);
    authManager.setPreferences(preferencesFactory.build());
    const upload = vi
      .spyOn(utils, 'uploadRequest')
      .mockResolvedValue({ status: 200, data: { id: 'existing', status: AssetMediaStatus.Duplicate } });
    sdkMock.getAssetInfo.mockResolvedValue({
      id: 'existing',
      ownerId: mockUserObject.id,
      libraryScope: LibraryScope.Personal,
      visibility: AssetVisibility.Timeline,
      isTrashed: false,
    } as never);
    await fileUploadHandler({ files: [mockFile], libraryScope: LibraryScope.Design });
    expect(upload).toHaveBeenCalledOnce();
    expect(sdkMock.updateAsset).toHaveBeenCalledWith(
      { id: 'existing', updateAssetDto: { libraryScope: LibraryScope.Both } },
      expect.anything(),
    );
  });

  it.each([
    { libraryScope: LibraryScope.Design, visibility: AssetVisibility.Timeline },
    { libraryScope: LibraryScope.Both, visibility: AssetVisibility.Timeline },
    { libraryScope: LibraryScope.Personal, visibility: AssetVisibility.Locked },
  ])('does not broaden an existing $libraryScope / $visibility duplicate', async (existing) => {
    authManager.setUser(mockUserObject);
    authManager.setPreferences(preferencesFactory.build());
    vi.spyOn(utils, 'uploadRequest').mockResolvedValue({
      status: 200,
      data: { id: 'existing', status: AssetMediaStatus.Duplicate },
    });
    sdkMock.getAssetInfo.mockResolvedValue({
      id: 'existing',
      ownerId: mockUserObject.id,
      isTrashed: false,
      ...existing,
    } as never);
    await fileUploadHandler({ files: [mockFile], libraryScope: LibraryScope.Design });
    expect(sdkMock.updateAsset).not.toHaveBeenCalled();
  });

  // FL-529: rows adopted from Immich keep a SHA-1 checksum, so the pre-check sends both digests.
  it('finds a duplicate stored under a SHA-1 checksum before uploading', async () => {
    authManager.setUser(mockUserObject);
    const sha1 = 'a'.repeat(40);
    const sha256 = 'b'.repeat(64);
    class FakeWorker extends EventTarget {
      postMessage({ both }: { file: File; both?: boolean }) {
        const result = both ? { sha256, sha1 } : undefined;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { result } })));
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', FakeWorker);
    sdkMock.checkBulkUpload.mockResolvedValue({
      results: [
        { id: mockFile.name, action: 'accept' },
        { id: mockFile.name, action: 'reject', reason: 'duplicate', assetId: 'old-asset' },
      ],
    } as never);
    const upload = vi.spyOn(utils, 'uploadRequest');
    try {
      const ids = await fileUploadHandler({ files: [mockFile] });

      expect(sdkMock.checkBulkUpload).toHaveBeenCalledWith(
        {
          assetBulkUploadCheckDto: {
            assets: [
              { id: mockFile.name, checksum: sha256 },
              { id: mockFile.name, checksum: sha1 },
            ],
          },
        },
        expect.anything(),
      );
      expect(upload).not.toHaveBeenCalled();
      expect(ids).toEqual(['old-asset']);
      expect(get(uploadAssetsStore)[0].state).toBe(UploadState.DUPLICATED);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips a file the account deleted and asked not to have uploaded again (FL-835)', async () => {
    authManager.setUser(mockUserObject);
    class FakeWorker extends EventTarget {
      postMessage() {
        const result = { sha256: 'b'.repeat(64), sha1: 'a'.repeat(40) };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { result } })));
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', FakeWorker);
    sdkMock.checkBulkUpload.mockResolvedValue({
      results: [
        { id: mockFile.name, action: 'reject', deletedByOwner: true },
        { id: mockFile.name, action: 'accept' },
      ],
    } as never);
    const upload = vi.spyOn(utils, 'uploadRequest');
    try {
      const ids = await fileUploadHandler({ files: [mockFile] });

      expect(upload).not.toHaveBeenCalled();
      expect(ids).toEqual([]);
      expect(get(uploadAssetsStore)[0].state).toBe(UploadState.SKIPPED);
      expect(get(uploadAssetsStore.stats)).toMatchObject({ skipped: 1, errors: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips a file the server refuses as deleted by its owner, rather than failing it (FL-835)', async () => {
    vi.spyOn(utils, 'uploadRequest').mockRejectedValue(
      new utils.ApiError('Conflict', 409, { message: 'deleted_by_owner' } as never),
    );

    await fileUploadHandler({ files: [mockFile] });

    expect(get(uploadAssetsStore)[0].state).toBe(UploadState.SKIPPED);
    expect(get(uploadAssetsStore.stats)).toMatchObject({ skipped: 1, errors: 0 });
  });

  it('does not send a file whose only copy is Locked and not named (no asset id)', async () => {
    authManager.setUser(mockUserObject);
    class FakeWorker extends EventTarget {
      postMessage() {
        const result = { sha256: 'b'.repeat(64), sha1: 'a'.repeat(40) };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { result } })));
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', FakeWorker);
    sdkMock.checkBulkUpload.mockResolvedValue({
      results: [
        { id: mockFile.name, action: 'reject', reason: 'duplicate' },
        { id: mockFile.name, action: 'accept' },
      ],
    } as never);
    const upload = vi.spyOn(utils, 'uploadRequest');
    try {
      const ids = await fileUploadHandler({ files: [mockFile] });

      expect(upload).not.toHaveBeenCalled();
      expect(ids).toEqual([]);
      const [item] = get(uploadAssetsStore);
      expect(item.state).toBe(UploadState.DUPLICATED);
      expect(item.assetId).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('a file dropped into Locked that the library already has (FL-1852)', () => {
    class FakeWorker extends EventTarget {
      postMessage() {
        const result = { sha256: 'b'.repeat(64), sha1: 'a'.repeat(40) };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { result } })));
      }
      terminate() {}
    }
    const found = (match: object) =>
      sdkMock.checkBulkUpload.mockResolvedValue({
        results: [{ id: mockFile.name, action: 'reject', reason: 'duplicate', ...match }],
      } as never);
    beforeEach(() => {
      authManager.setUser(mockUserObject);
      vi.stubGlobal('Worker', FakeWorker);
      sdkMock.lockAssets.mockReset();
    });
    afterEach(() => void vi.unstubAllGlobals());

    it('locks the copy in the library instead of sending the file', async () => {
      found({ assetId: 'existing' });
      const upload = vi.spyOn(utils, 'uploadRequest');
      await fileUploadHandler({ files: [mockFile], isLockedAssets: true });
      expect(sdkMock.lockAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['existing'] } }, expect.anything());
      expect(upload).not.toHaveBeenCalled();
      expect(get(uploadAssetsStore)[0].state).toBe(UploadState.DUPLICATED);
    });

    it('fails the row when the copy could not be locked', async () => {
      found({ assetId: 'existing' });
      sdkMock.lockAssets.mockRejectedValue(new Error('no'));
      await fileUploadHandler({ files: [mockFile], isLockedAssets: true });
      expect(get(uploadAssetsStore)[0].state).toBe(UploadState.ERROR);
    });

    it('sends the file when the copy is not named, so the server locks it', async () => {
      found({});
      const upload = vi.spyOn(utils, 'uploadRequest').mockResolvedValue({
        status: 200,
        data: { id: '00000000-0000-0000-0000-000000000000', status: AssetMediaStatus.Duplicate },
      });
      await fileUploadHandler({ files: [mockFile], isLockedAssets: true });
      expect((upload.mock.calls[0][0].data as FormData).get('visibility')).toBe('locked');
      expect(sdkMock.lockAssets).not.toHaveBeenCalled();
      expect(get(uploadAssetsStore)[0].state).toBe(UploadState.DUPLICATED);
    });

    it('leaves a copy in the Trash, and an upload into the library, alone', async () => {
      found({ assetId: 'existing', isTrashed: true });
      await fileUploadHandler({ files: [mockFile], isLockedAssets: true });
      expect(get(uploadAssetsStore)[0]).toMatchObject({ state: UploadState.DUPLICATED, isTrashed: true });
      found({ assetId: 'existing' });
      await fileUploadHandler({ files: [mockFile] });
      expect(sdkMock.lockAssets).not.toHaveBeenCalled();
    });
  });

  it('retrying a failed upload clears the previous error and re-runs the same file', async () => {
    authManager.setUser(mockUserObject);
    const uploadRequestSpy = vi
      .spyOn(utils, 'uploadRequest')
      .mockRejectedValueOnce(mockError)
      .mockResolvedValueOnce({ status: 200, data: mockUploadResponse });

    await fileUploadHandler({ files: [mockFile] });
    expect(get(uploadAssetsStore)[0].state).toBe(UploadState.ERROR);

    const failedItem = get(uploadAssetsStore)[0];
    uploadAssetsStore.removeItem(failedItem.id);
    await fileUploadHandler({ files: [mockFile] });

    expect(uploadRequestSpy).toHaveBeenCalledTimes(2);
    const items = get(uploadAssetsStore);
    expect(items.length).toBe(1);
    expect(items[0].state).toBe(UploadState.DONE);
  });

  it('cancelRemainingUploads() fails the uploads still waiting for a queue slot', async () => {
    authManager.setUser(mockUserObject);
    // Force one slot so the second file stays queued behind the first instead of both
    // starting together (the module singleton defaults to concurrency 2).
    const concurrencySpy = vi.spyOn(uploadExecutionQueue, 'concurrency', 'get').mockReturnValue(1);

    let releaseFirst: (() => void) | undefined;
    vi.spyOn(utils, 'uploadRequest').mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ status: 200, data: mockUploadResponse });
        }),
    );

    const secondFile = new File(['content-2'], 'test-2.jpg', { type: 'image/jpeg' });
    const handled = fileUploadHandler({ files: [mockFile, secondFile] });

    // Let the first file's request start (and the second land in the store as PENDING)
    // before cancelling the one still queued behind it. The first file hashes and checks for
    // duplicates before it reaches the request, so wait for the request itself.
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    expect(get(uploadAssetsStore).find((item) => item.file === secondFile)?.state).toBe(UploadState.PENDING);

    cancelRemainingUploads();
    releaseFirst?.();
    await handled;

    const items = get(uploadAssetsStore);
    expect(items.find((item) => item.file === mockFile)?.state).toBe(UploadState.DONE);
    expect(items.find((item) => item.file === secondFile)?.state).toBe(UploadState.ERROR);

    concurrencySpy.mockRestore();
  });

  it('cancelRemainingUploads() stops an upload already on its way and says it was cancelled', async () => {
    authManager.setUser(mockUserObject);
    vi.spyOn(utils, 'uploadRequest').mockImplementation(
      () =>
        new Promise((_, reject) => {
          vi.spyOn(utils, 'cancelUploadRequests').mockImplementation(() => reject(new utils.AbortError()));
        }),
    );

    const handled = fileUploadHandler({ files: [mockFile] });
    await vi.waitFor(() => expect(get(uploadAssetsStore)[0].state).toBe(UploadState.STARTED));
    await vi.waitFor(() => expect(vi.isMockFunction(utils.cancelUploadRequests)).toBe(true));

    cancelRemainingUploads();
    await handled;

    const [item] = get(uploadAssetsStore);
    expect(item.state).toBe(UploadState.ERROR);
    expect(item.error).toBe('frameleaf_transfer_upload_cancelled');
    expect(get(uploadAssetsStore.stats).errors).toBe(1);
  });

  it('retrying a failed Locked upload sends it to the Locked folder again', async () => {
    authManager.setUser(mockUserObject);
    const uploadRequestSpy = vi
      .spyOn(utils, 'uploadRequest')
      .mockRejectedValueOnce(mockError)
      .mockResolvedValueOnce({ status: 200, data: mockUploadResponse });

    await fileUploadHandler({ files: [mockFile], isLockedAssets: true });
    expect(get(uploadAssetsStore)[0].state).toBe(UploadState.ERROR);

    await retryFailedUploads();

    expect(uploadRequestSpy).toHaveBeenCalledTimes(2);
    const retried = uploadRequestSpy.mock.calls[1][0].data as FormData;
    expect(retried.get('visibility')).toBe('locked');
    expect(get(uploadAssetsStore)[0].state).toBe(UploadState.DONE);
  });

  it('asks once for a PIN before retrying into a locked album, and keeps the files when it is declined (FL-2107)', async () => {
    authManager.setUser(mockUserObject);
    authManager.setPreferences(preferencesFactory.build());
    const mayAdd = vi.spyOn(lockedAccess, 'mayAddToAlbums').mockResolvedValue(true);
    const upload = vi.spyOn(utils, 'uploadRequest').mockRejectedValue(mockError);
    const second = new File(['content-2'], 'test-2.jpg', { type: 'image/jpeg' });
    await fileUploadHandler({ files: [mockFile, second], albumId: 'locked' });
    upload.mockClear();
    mayAdd.mockClear().mockResolvedValue(false);

    await retryFailedUploads();

    expect(mayAdd).toHaveBeenCalledExactlyOnceWith(['locked']);
    expect(upload).not.toHaveBeenCalled();
    expect(get(uploadAssetsStore).map(({ state }) => state)).toEqual([UploadState.ERROR, UploadState.ERROR]);
    mayAdd.mockRestore();
  });

  it('retries every failed upload through the queue together, each into its own album', async () => {
    authManager.setUser(mockUserObject);
    const addSpy = vi.spyOn(albumService, 'addAssetsToAlbums').mockResolvedValue(true);
    const secondFile = new File(['content-2'], 'test-2.jpg', { type: 'image/jpeg' });
    const uploadRequestSpy = vi
      .spyOn(utils, 'uploadRequest')
      .mockRejectedValueOnce(mockError)
      .mockRejectedValueOnce(mockError);

    await fileUploadHandler({ files: [mockFile], albumId: 'album-a' });
    await fileUploadHandler({ files: [secondFile], albumId: 'album-b' });
    expect(get(uploadAssetsStore).every((item) => item.state === UploadState.ERROR)).toBe(true);

    const releases: Array<() => void> = [];
    uploadRequestSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ status: 200, data: mockUploadResponse }));
        }),
    );

    const retried = retryFailedUploads();
    // Both requests are in flight at once: the queue's concurrency applies, not one file at a time.
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    for (const release of releases) {
      release();
    }
    await retried;

    expect(addSpy).toHaveBeenCalledWith(['album-a'], [mockUploadResponse.id], { notify: false });
    expect(addSpy).toHaveBeenCalledWith(['album-b'], [mockUploadResponse.id], { notify: false });
    expect(get(uploadAssetsStore).every((item) => item.state === UploadState.DONE)).toBe(true);
  });
}
describe('fileUploadHandler queue, retries, and error handling', fileUploadSuite);
