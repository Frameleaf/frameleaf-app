import {
  AssetMediaStatus,
  attachAssetCompanions,
  AssetRejectReason,
  AssetUploadAction,
  AssetVisibility,
  LibraryScope,
  getAssetInfo,
  updateAsset,
  checkBulkUpload,
  getBaseUrl,
  lockAssets,
  type AssetMediaResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { DateTime } from 'luxon';
import { tick } from 'svelte';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { uploadManager } from '$lib/managers/upload-manager.svelte';
import { addAssetsToAlbums } from '$lib/services/album.service';
import { uploadAssetsStore } from '$lib/stores/upload';
import { UploadState } from '$lib/types';
import { AbortError, ApiError, cancelUploadRequests, uploadRequest } from '$lib/utils';
import { ExecutorQueue } from '$lib/utils/executor-queue';
import { generateId } from '$lib/utils/generate-id';
import { canResumeLater, uploadInParts } from '$lib/utils/parallel-upload';
import { asQueryString } from '$lib/utils/shared-links';
import {
  claimUnfinished,
  forgetUnfinished,
  resumeKey,
  saveUnfinished,
  unfinishedUploads,
  whileSending,
} from '$lib/utils/upload-resume';
import { handleError } from './handle-error';
import { isAdjustmentData, pairAdjustmentData, pairXmpSidecars, uploadRelativePath } from './xmp-pairing';

const PARALLEL_UPLOAD_THRESHOLD = 64 * 2 ** 20;
export const uploadExecutionQueue = new ExecutorQueue({ concurrency: 2 });
const activeUploads = new Set<AbortController>();
type UploadContext = { current: () => boolean; owner: string | undefined; sharedLink: boolean; query: string };

type FilePickerParam = { multiple?: boolean; extensions?: string[]; directory?: boolean };
type FileUploadParam = {
  multiple?: boolean;
  albumId?: string;
  directory?: boolean;
  isLockedAssets?: boolean;
  libraryScope?: LibraryScope;
};

export const openFilePicker = async (options: FilePickerParam = {}) => {
  const { multiple = true, extensions, directory = false } = options;

  return new Promise<File[]>((resolve, reject) => {
    let mountedSelector: HTMLInputElement | undefined;
    try {
      const fileSelector = document.createElement('input');
      mountedSelector = fileSelector;

      fileSelector.type = 'file';
      fileSelector.multiple = multiple;

      if (extensions) {
        fileSelector.accept = extensions.join(',');
      }

      if (directory) {
        // Non-standard attributes with broad browser support for picking a whole folder;
        // both spellings are set for maximum compatibility (Chromium prefers the property,
        // older Firefox needed the attribute). The folder's own file-type restrictions
        // still apply through fileUploadHandler, which skips unsupported extensions.
        fileSelector.setAttribute('webkitdirectory', '');
        fileSelector.setAttribute('directory', '');
      }

      fileSelector.addEventListener(
        'change',
        () => {
          fileSelector.remove();
          resolve(Array.from(fileSelector.files ?? []));
        },
        { passive: true, once: true },
      );

      fileSelector.addEventListener(
        'cancel',
        () => {
          fileSelector.remove();
          resolve([]);
        },
        { passive: true, once: true },
      );

      // Safari requires the file selector to be mounted
      fileSelector.hidden = true;
      document.body.append(fileSelector);
      fileSelector.click();
    } catch (error) {
      mountedSelector?.remove();
      console.log('Error selecting file', error);
      reject(error);
    }
  });
};

/** FL-1359: Boards also takes fonts; the server accepts them nowhere else. */
const uploadExtensions = (libraryScope: LibraryScope | undefined) =>
  libraryScope === LibraryScope.Design ? uploadManager.getBoardsExtensions() : uploadManager.getExtensions();

export const openFileUploadDialog = async (options: FileUploadParam = {}) => {
  const { albumId, multiple = true, directory = false, isLockedAssets, libraryScope } = options;
  const current = authManager.captureSession();
  const extensions = uploadExtensions(libraryScope);
  const files = await openFilePicker({
    multiple,
    // A directory picker ignores `accept`; fileUploadHandler still filters unsupported
    // files out of whatever the folder contains, so nothing unsupported gets uploaded.
    extensions: directory || extensions.includes('*') ? undefined : [...extensions, '.xmp'],
    directory,
  });

  if (!current()) {
    return [];
  }
  return fileUploadHandler({ files, albumId, isLockedAssets, libraryScope });
};

type FileUploadHandlerParams = Omit<FileUploaderParams, 'deviceAssetId' | 'assetFile' | 'checksums' | 'sidecarFile'> & {
  files: File[];
  /** Checksums already worked out for these files (by file), so they are not read twice. */
  checksums?: Map<File, UploadChecksums>;
};

/** Files an operating system leaves in folders (Finder, Explorer, AppleDouble); never photos or designs. */
const isSystemFile = (name: string) => name === '.ds_store' || name === 'thumbs.db' || name.startsWith('._');

/** Browsers report no type for camera formats they don't know (Blackmagic RAW, RED R3D); name the extension. */
const fileExtension = (name: string) => (name.includes('.') ? `.${name.split('.').pop()}` : name);

export const fileUploadHandler = async ({
  files,
  albumId,
  isLockedAssets = false,
  libraryScope,
  checksums,
  onResult,
}: FileUploadHandlerParams): Promise<string[]> => {
  const extensions = uploadExtensions(libraryScope);
  const context: UploadContext = {
    current: authManager.captureSession(),
    owner: authManager.authenticated ? authManager.user.id : undefined,
    sharedLink: authManager.isSharedLink,
    query: asQueryString(authManager.params),
  };
  // FL-2107: a locked album locks what is uploaded into it
  if (albumId && authManager.authenticated && !authManager.isSharedLink) {
    const { mayAddToAlbums } = await import('$lib/frameleaf/locked-access');
    if (!(await mayAddToAlbums([albumId])) || !context.current()) {
      return [];
    }
  }
  const accepts = (file: File) =>
    extensions.includes('*') || extensions.some((extension) => file.name.toLowerCase().endsWith(extension));
  const { pairs, unmatched, originals } = pairXmpSidecars(files, accepts);
  const adjustments = pairAdjustmentData(files, accepts);
  for (const sidecar of unmatched) {
    toastManager.warning(get(t)('frameleaf_xmp_unmatched', { values: { file: sidecar.name } }), { timeout: 10_000 });
  }
  const promises = [];
  for (const file of originals) {
    const name = file.name.toLowerCase();
    // a folder brings its operating system's files along: leave them out quietly, not as "unsupported"
    if (uploadRelativePath(file).includes('/') && isSystemFile(name)) {
      continue;
    }
    // FL-2188: Photos adjustment data travels with its photo below; one with no photo is left out quietly
    if (isAdjustmentData(file)) {
      continue;
    }
    if (accepts(file)) {
      const deviceAssetId = getDeviceAssetId(file);
      const sidecarFile = pairs.get(file);
      const adjustmentFile = adjustments.get(file);
      uploadAssetsStore.addItem({
        id: deviceAssetId,
        file,
        sidecarFile,
        adjustmentFile,
        albumId,
        isLockedAssets,
        libraryScope,
      });
      promises.push(
        uploadExecutionQueue.addTask(() =>
          fileUploader(
            {
              deviceAssetId,
              assetFile: file,
              sidecarFile,
              adjustmentFile,
              albumId,
              isLockedAssets,
              libraryScope,
              checksums: checksums?.get(file),
              onResult,
            },
            context,
          ),
        ),
      );
    } else {
      toastManager.warning(
        get(t)('unsupported_file_type', { values: { file: file.name, type: file.type || fileExtension(name) } }),
        { timeout: 10_000 },
      );
    }
  }

  // fileUploader() already catches its own failures and resolves with undefined; the extra
  // catch here only guards the path a task takes when cancelRemainingUploads() rejects it
  // out of the queue before it starts, so one cancelled file never fails the whole batch.
  const results = await Promise.all(promises.map((promise) => promise.catch(() => undefined)));
  return results.filter((result): result is string => !!result);
};

/**
 * Re-runs every failed upload with the album and Locked destination it was first sent to. The
 * files join the shared queue together, so the panel's parallel uploads setting applies.
 */
export const retryFailedUploads = async () => {
  const readFailed = () => get(uploadAssetsStore).filter((item) => item.state === UploadState.ERROR);
  const albumIds = [...new Set(readFailed().flatMap(({ albumId }) => albumId ?? []))];
  let mayAdd = true;
  // FL-2107: asked once for all of them, while a declined file can still stay in the panel
  if (albumIds.length > 0 && authManager.authenticated && !authManager.isSharedLink) {
    const current = authManager.captureSession();
    const { mayAddToAlbums } = await import('$lib/frameleaf/locked-access');
    mayAdd = await mayAddToAlbums(albumIds);
    if (!current()) {
      return;
    }
  }
  const failed = readFailed().filter(({ albumId }) => mayAdd || !albumId);
  const uploads = Promise.all(
    failed.map(({ id, file, sidecarFile, adjustmentFile, albumId, isLockedAssets, libraryScope }) => {
      uploadAssetsStore.removeItem(id);
      return fileUploadHandler({
        files: [file, sidecarFile, adjustmentFile].filter((part): part is File => !!part),
        albumId,
        isLockedAssets,
        libraryScope,
      });
    }),
  ).then((uploaded) => uploaded.flat());
  // A share page shows what it is told was added (FL-2120).
  eventManager.emit('UploadRetry', uploads);
  await uploads;
};

/**
 * Stops the uploads the panel calls "remaining": in-flight requests are aborted (they
 * settle through fileUploader's own error handling, same as any other failed upload), and
 * anything still waiting for a queue slot is dropped from the executor queue and marked
 * failed. A cancelled upload is not kept to carry on from later (FL-835).
 * Uploads already finished, duplicated or failed are untouched.
 */
export const cancelRemainingUploads = () => {
  const controllers = [...activeUploads];
  const pending = get(uploadAssetsStore).filter((asset) => asset.state === UploadState.PENDING);
  uploadExecutionQueue.clear();
  cancelUploadRequests();

  const $t = get(t);
  for (const asset of pending) {
    uploadAssetsStore.track('error');
    uploadAssetsStore.updateItem(asset.id, {
      state: UploadState.ERROR,
      error: $t('frameleaf_transfer_upload_cancelled'),
    });
  }
  for (const controller of controllers) {
    controller.abort(new AbortError());
  }
};

function getDeviceAssetId(asset: File) {
  return `web-${asset.name}-${asset.lastModified}-${generateId()}`;
}

export type UploadChecksums = { sha256: string; sha1: string };

/** Both checksums of a file, read once in a worker: what the upload checks against the library. */
export async function hashUploadFile(file: File, signal: AbortSignal): Promise<UploadChecksums> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('$lib/workers/hash-file.ts', import.meta.url), { type: 'module' });
  let abort: () => void;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.addEventListener(
        'message',
        ({ data }: MessageEvent<{ result?: { sha256?: unknown; sha1?: unknown }; error?: string }>) => {
          const { sha256, sha1 } = data?.result ?? {};
          if (data?.error) {
            reject(new Error(data.error));
          } else if (typeof sha256 === 'string' && sha256 && typeof sha1 === 'string' && sha1) {
            resolve({ sha256, sha1 });
          } else {
            reject(new Error('Missing file checksum'));
          }
        },
        { once: true },
      );
      worker.addEventListener('error', (event) => reject(new Error(event.message)), { once: true });
      worker.addEventListener('messageerror', () => reject(new Error('Unable to read file checksum')), { once: true });
      // Both digests from one read: rows adopted from Immich keep SHA-1 (FL-529).
      worker.postMessage({ file, both: true });
    });
  } finally {
    signal.removeEventListener('abort', abort!);
    worker.terminate();
  }
}

/** FL-835: the server's 409 `deleted_by_owner`: the account deleted this and asked not to have it uploaded again. */
const isDeletedByOwner = (error: unknown) =>
  error instanceof ApiError &&
  error.statusCode === 409 &&
  JSON.stringify((error.details as unknown) ?? '').includes('deleted_by_owner');

type FileUploaderParams = {
  assetFile: File;
  sidecarFile?: File;
  /** FL-2188: the Photos adjustment data (AAE) found beside it, kept with it once it is in. */
  adjustmentFile?: File;
  albumId?: string;
  replaceAssetId?: string;
  libraryScope?: LibraryScope;
  isLockedAssets?: boolean;
  /** Checksums worked out before the upload started (the Eagle import's check). */
  checksums?: UploadChecksums;
  /** Told the item and whether the file was already in the library, once it is safely in. */
  onResult?: (file: File, result: { id: string; duplicate: boolean }) => void;
  // TODO rework the asset uploader and remove this
  deviceAssetId: string;
};

// TODO: should probably use the @api SDK
async function fileUploader(
  {
    assetFile,
    sidecarFile,
    adjustmentFile,
    deviceAssetId,
    albumId,
    isLockedAssets = false,
    libraryScope,
    checksums,
    onResult,
  }: FileUploaderParams,
  context: UploadContext,
): Promise<string | undefined> {
  const fileCreatedAt = new Date(assetFile.lastModified).toISOString();
  // FL-2055: a file with no date of its own is dated on the server in the zone it was uploaded from, not in UTC
  const timeZone = DateTime.local().zoneName;
  const $t = get(t);
  const wasInitiallyLoggedIn = !!authManager.authenticated;

  const controller = new AbortController();
  const { signal } = controller;
  /** FL-835: this file's unfinished-upload record in this browser, once a parts upload has one. */
  let unfinishedKey: string | undefined;
  activeUploads.add(controller);
  // Signing out stops the hashing and the parallel parts too, which `cancelUploadRequests` cannot reach.
  const stopWatchingSignOut = eventManager.on({ AuthLogout: () => controller.abort(new AbortError()) });
  const assertCurrent = (pending = true) => {
    if (pending) {
      signal.throwIfAborted();
    }
    const owner = authManager.authenticated ? authManager.user.id : undefined;
    if (
      !context.current() ||
      owner !== context.owner ||
      authManager.isSharedLink !== context.sharedLink ||
      asQueryString(authManager.params) !== context.query
    ) {
      throw new AbortError();
    }
  };

  try {
    assertCurrent();
    uploadAssetsStore.markStarted(deviceAssetId);
    assertCurrent();
    let responseData: { id: string; status: AssetMediaStatus; isTrashed?: boolean } | undefined;
    /** The copy already in the library, when the check below found it and the file was not sent. */
    let existingId: string | undefined;
    let fileSha256: string | undefined;
    if (!context.sharedLink) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_hashing') });
      await tick();
      try {
        assertCurrent();
        // New rows store SHA-256 and rows adopted from Immich keep SHA-1, so check both (FL-529).
        const { sha256, sha1 } = checksums ?? (await hashUploadFile(assetFile, signal));
        assertCurrent();
        fileSha256 = sha256;

        const { results } = await checkBulkUpload(
          {
            assetBulkUploadCheckDto: {
              assets: [
                { id: assetFile.name, checksum: sha256 },
                { id: assetFile.name, checksum: sha1 },
              ],
            },
          },
          { signal },
        );
        assertCurrent();
        // FL-835: deleted from this library with "don't upload what I deleted again" on: not sent, and said so.
        if (results.some((result) => result.deletedByOwner)) {
          uploadAssetsStore.track('skipped');
          uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.SKIPPED });
          return;
        }
        // A duplicate with no id is one this session may not see (Locked, not unlocked): still not sent again,
        // except into Locked, where the server locks the copy it finds
        const checkUploadResult = results.find(
          (result) =>
            result.action === AssetUploadAction.Reject &&
            (result.assetId || (result.reason === AssetRejectReason.Duplicate && !isLockedAssets)),
        );
        if (checkUploadResult) {
          responseData = {
            status: AssetMediaStatus.Duplicate,
            id: checkUploadResult.assetId ?? '',
            isTrashed: checkUploadResult.isTrashed,
          };
          existingId = checkUploadResult.isTrashed ? undefined : checkUploadResult.assetId;
          // FL-835: it finished after all (the page closed before the answer arrived); nothing is left to pick.
          const finished = context.owner && resumeKey(context.owner, sha256, assetFile.size);
          if (finished && get(unfinishedUploads).some((entry) => entry.key === finished)) {
            void forgetUnfinished(finished);
          }
        }
      } catch (error) {
        assertCurrent();
        if (error instanceof AbortError) {
          throw error;
        }
        console.error(`Error calculating checksum file=${assetFile.name})`, error);
      }
    }

    // FL-1268: large files go up as parallel parts (no size limit); shared links and Locked keep one request.
    if (
      !responseData &&
      fileSha256 &&
      assetFile.size > PARALLEL_UPLOAD_THRESHOLD &&
      !context.sharedLink &&
      !context.query &&
      !isLockedAssets &&
      /^(image|video|audio)\/[\w.+-]+$/.test(assetFile.type)
    ) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_uploading') });
      assertCurrent();
      // FL-835: the same file picked again carries on from what the server already has.
      const ownKey = context.owner ? resumeKey(context.owner, fileSha256, assetFile.size) : undefined;
      const send = async (mine: boolean) => {
        // Another tab is sending this file: leave its upload alone and send this one on its own.
        const key = mine ? ownKey : undefined;
        let unfinished = key ? await claimUnfinished(key) : undefined;
        assertCurrent();
        if (unfinished && (unfinished.libraryScope !== libraryScope || sidecarFile)) {
          // Going somewhere else now, or with a sidecar the first try did not have: start again.
          void fetch(unfinished.resourceUrl, { method: 'DELETE' }).catch(() => {});
          void forgetUnfinished(unfinished.key);
          unfinished = undefined;
        }
        if (unfinished) {
          unfinishedKey = key;
          uploadAssetsStore.updateItem(deviceAssetId, { resumed: true });
        }
        return await uploadInParts({
          file: assetFile,
          sidecarFile,
          sha256: fileSha256,
          metadata: {
            filename: assetFile.name,
            fileCreatedAt,
            fileModifiedAt: fileCreatedAt,
            isFavorite: false,
            ...(timeZone && { timeZone }),
            ...(libraryScope && { libraryScope }),
          },
          signal,
          onProgress: (loaded, total) => uploadAssetsStore.updateProgress(deviceAssetId, loaded, total),
          resumeUrl: unfinished?.resourceUrl,
          onSession: (resourceUrl, offset) => {
            if (key && context.owner) {
              unfinishedKey = key;
              void saveUnfinished({
                key,
                ownerId: context.owner,
                sha256: fileSha256!,
                size: assetFile.size,
                name: assetFile.name,
                type: assetFile.type,
                lastModified: assetFile.lastModified,
                resourceUrl,
                offset,
                albumId,
                libraryScope,
              });
            }
          },
          onPaused: (paused) =>
            uploadAssetsStore.updateItem(deviceAssetId, paused ? { paused: true } : { paused: false, resumed: true }),
        });
      };
      const result = ownKey ? await whileSending(ownKey, send) : await send(false);
      if (unfinishedKey) {
        // In, or handed to the single request below: either way there is nothing left to carry on from.
        void forgetUnfinished(unfinishedKey);
        unfinishedKey = undefined;
      }
      if (result) {
        responseData = { id: result.id, status: result.status };
      }
    }

    if (!responseData) {
      assertCurrent();
      const formData = new FormData();
      formData.append('fileCreatedAt', fileCreatedAt);
      formData.append('fileModifiedAt', fileCreatedAt);
      formData.append('isFavorite', 'false');
      if (timeZone) {
        formData.append('timeZone', timeZone);
      }
      if (libraryScope) {
        formData.append('libraryScope', libraryScope);
      }
      formData.append('assetData', new File([assetFile], assetFile.name));
      if (sidecarFile) {
        formData.append('sidecarData', sidecarFile);
      }
      if (isLockedAssets) {
        formData.append('visibility', AssetVisibility.Locked);
      }

      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_uploading') });
      assertCurrent();
      const response = await uploadRequest<AssetMediaResponseDto>({
        url: getBaseUrl() + '/assets' + (context.query ? `?${context.query}` : ''),
        data: formData,
        onUploadProgress: (event) => uploadAssetsStore.updateProgress(deviceAssetId, event.loaded, event.total),
      });

      if (![200, 201].includes(response.status)) {
        throw new Error($t('errors.unable_to_upload_file'));
      }

      responseData = response.data;
    }

    if (libraryScope === LibraryScope.Design && responseData.status === AssetMediaStatus.Duplicate && responseData.id) {
      assertCurrent(false);
      const existing = await getAssetInfo({ id: responseData.id }, { signal });
      assertCurrent(false);
      if (
        context.sharedLink ||
        existing.ownerId !== context.owner ||
        existing.isTrashed ||
        (existing.visibility === AssetVisibility.Locked && !isLockedAssets)
      ) {
        throw new Error($t('errors.unable_to_upload_file'));
      }
      if (!existing.libraryScope || existing.libraryScope === LibraryScope.Personal) {
        await updateAsset({ id: existing.id, updateAssetDto: { libraryScope: LibraryScope.Both } }, { signal });
        assertCurrent(false);
      }
    }

    // FL-1852: a photo dropped into Locked that the library already has goes to Locked too (one in the Trash stays
    // there). A file that was sent is locked by the server; a lock that fails is a failed upload, and Retry locks it.
    if (isLockedAssets && existingId) {
      assertCurrent(false);
      await lockAssets({ bulkIdsDto: { ids: [existingId] } }, { signal });
    }

    // An acknowledged upload is saved; cancelling the batch cannot undo it.
    assertCurrent(false);

    // FL-2188: best effort, as the iPhone app sends it: a photo is never failed for its AAE. Locked photos seal theirs.
    if (adjustmentFile && responseData.id && !context.sharedLink && !isLockedAssets && !responseData.isTrashed) {
      await attachAssetCompanions({ id: responseData.id, body: { adjustmentData: adjustmentFile } }, { signal }).catch(
        (error: unknown) => console.warn(`Could not keep ${adjustmentFile.name} with ${assetFile.name}`, error),
      );
      assertCurrent(false);
    }

    if (albumId && !context.sharedLink && responseData.id) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_adding_to_album') });
      assertCurrent(false);
      const added = await addAssetsToAlbums([albumId], [responseData.id], { notify: false });
      assertCurrent(false);
      if (!added) {
        // FL-53: the file is safely in the library, but it is not in the album. Say exactly that,
        // rather than "added to album"; retrying finds the uploaded original and only adds it.
        // It counts as a failure, so the panel offers Retry and Dismiss (FL-529).
        uploadAssetsStore.track('error');
        uploadAssetsStore.updateItem(deviceAssetId, {
          state: UploadState.ERROR,
          assetId: responseData.id,
          error: $t('frameleaf_upload_album_add_failed'),
        });
        return responseData.id;
      }
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_added_to_album') });
    }

    uploadAssetsStore.track(responseData.status === AssetMediaStatus.Duplicate ? 'duplicate' : 'success');

    uploadAssetsStore.updateItem(deviceAssetId, {
      state: responseData.status === AssetMediaStatus.Duplicate ? UploadState.DUPLICATED : UploadState.DONE,
      assetId: responseData.id || undefined,
      isTrashed: responseData.isTrashed,
    });

    if (responseData.id) {
      onResult?.(assetFile, { id: responseData.id, duplicate: responseData.status === AssetMediaStatus.Duplicate });
    }

    return responseData.id;
  } catch (error) {
    // If the user store no longer holds a user, it means they have logged out
    // In this case don't bother reporting any errors.
    if (wasInitiallyLoggedIn && !authManager.authenticated) {
      return;
    }

    // FL-835: cancelled or refused for good: forget it. A lost connection keeps it, and Retry carries on.
    if (unfinishedKey && !canResumeLater(error)) {
      void forgetUnfinished(unfinishedKey);
    }
    uploadAssetsStore.updateItem(deviceAssetId, { paused: false });
    if (isDeletedByOwner(error)) {
      uploadAssetsStore.track('skipped');
      uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.SKIPPED });
      return;
    }

    // Cancel remaining aborted it; handleError stays quiet about an AbortError.
    const errorMessage =
      error instanceof AbortError
        ? $t('frameleaf_transfer_upload_cancelled')
        : handleError(error, $t('errors.unable_to_upload_file'));
    uploadAssetsStore.track('error');
    uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.ERROR, error: errorMessage });
    return;
  } finally {
    stopWatchingSignOut();
    activeUploads.delete(controller);
  }
}
