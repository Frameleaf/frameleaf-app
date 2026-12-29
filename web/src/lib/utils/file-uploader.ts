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
import { get } from 'svelte/store';
import { t } from '$lib/frameleaf/american';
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

const PARALLEL_PART_THRESHOLD_BYTES = 64 * 2 ** 20;
const PARALLEL_MEDIA_MIME_PATTERN = /^(image|video|audio)\/[\w.+-]+$/;

export const uploadExecutionQueue = new ExecutorQueue({ concurrency: 2 });

const inflightControllers = new Set<AbortController>();

type UploadSessionSnapshot = {
  isCurrent: () => boolean;
  ownerId: string | undefined;
  isSharedLink: boolean;
  queryString: string;
};

type FilePickerParam = { multiple?: boolean; extensions?: string[]; directory?: boolean };

type FileUploadParam = {
  multiple?: boolean;
  albumId?: string;
  directory?: boolean;
  isLockedAssets?: boolean;
  libraryScope?: LibraryScope;
};

export type UploadChecksums = { sha256: string; sha1: string };

type FileUploaderParams = {
  assetFile: File;
  sidecarFile?: File;
  /** Companion Apple Photos adjustment file (.AAE) paired with this asset. */
  adjustmentFile?: File;
  albumId?: string;
  replaceAssetId?: string;
  libraryScope?: LibraryScope;
  isLockedAssets?: boolean;
  /** Precomputed digests (e.g. from import pre-scans) to avoid hashing a file twice. */
  checksums?: UploadChecksums;
  /** Invoked once the asset is stored in the library, reporting its ID and duplicate status. */
  onResult?: (file: File, result: { id: string; duplicate: boolean }) => void;
  deviceAssetId: string;
};

type FileUploadHandlerParams = Omit<FileUploaderParams, 'deviceAssetId' | 'assetFile' | 'checksums' | 'sidecarFile'> & {
  files: File[];
  checksums?: Map<File, UploadChecksums>;
};

type UploadOutcome = {
  id: string;
  status: AssetMediaStatus;
  isTrashed?: boolean;
};

type PreflightOutcome =
  | { kind: 'skipped' }
  | { kind: 'duplicate'; response: UploadOutcome; existingId: string | undefined; sha256: string }
  | { kind: 'proceed'; sha256: string | undefined };

const captureUploadSession = (): UploadSessionSnapshot => ({
  isCurrent: authManager.captureSession(),
  ownerId: authManager.authenticated ? authManager.user.id : undefined,
  isSharedLink: authManager.isSharedLink,
  queryString: asQueryString(authManager.params),
});

const allowedExtensionsForScope = (libraryScope: LibraryScope | undefined): string[] =>
  libraryScope === LibraryScope.Design ? uploadManager.getBoardsExtensions() : uploadManager.getExtensions();

const isOsMetadataFile = (lowercaseName: string): boolean =>
  lowercaseName === '.ds_store' || lowercaseName === 'thumbs.db' || lowercaseName.startsWith('._');

const inferExtensionLabel = (name: string): string => (name.includes('.') ? `.${name.split('.').pop()}` : name);

const createDeviceAssetId = (file: File): string => `web-${file.name}-${file.lastModified}-${generateId()}`;

const isDeletedByOwnerError = (error: unknown): boolean =>
  error instanceof ApiError &&
  error.statusCode === 409 &&
  JSON.stringify((error.details as unknown) ?? '').includes('deleted_by_owner');

export const openFilePicker = async (options: FilePickerParam = {}): Promise<File[]> => {
  const { multiple = true, extensions, directory = false } = options;

  return new Promise<File[]>((resolve, reject) => {
    let input: HTMLInputElement | undefined;
    try {
      input = document.createElement('input');
      input.type = 'file';
      input.multiple = multiple;

      if (extensions) {
        input.accept = extensions.join(',');
      }

      if (directory) {
        // Set both directory attributes for cross-browser folder selection support.
        input.setAttribute('webkitdirectory', '');
        input.setAttribute('directory', '');
      }

      const cleanupAndResolve = (selected: File[]) => {
        input?.remove();
        resolve(selected);
      };

      input.addEventListener('change', () => cleanupAndResolve(Array.from(input?.files ?? [])), {
        passive: true,
        once: true,
      });
      input.addEventListener('cancel', () => cleanupAndResolve([]), { passive: true, once: true });

      // Mount hidden input in the document so Safari dispatches picker events reliably.
      input.hidden = true;
      document.body.append(input);
      input.click();
    } catch (error) {
      input?.remove();
      console.log('Error selecting file', error);
      reject(error);
    }
  });
};

export const openFileUploadDialog = async (options: FileUploadParam = {}): Promise<string[]> => {
  const { albumId, multiple = true, directory = false, isLockedAssets, libraryScope } = options;
  const stillCurrent = authManager.captureSession();
  const extensions = allowedExtensionsForScope(libraryScope);

  const files = await openFilePicker({
    multiple,
    extensions: directory || extensions.includes('*') ? undefined : [...extensions, '.xmp'],
    directory,
  });

  if (!stillCurrent()) {
    return [];
  }

  return fileUploadHandler({ files, albumId, isLockedAssets, libraryScope });
};

/**
 * Computes both SHA-256 and SHA-1 digests for a file in a single worker pass.
 */
export async function hashUploadFile(file: File, signal: AbortSignal): Promise<UploadChecksums> {
  signal.throwIfAborted();

  const worker = new Worker(new URL('$lib/workers/hash-file.ts', import.meta.url), { type: 'module' });
  let handleAbort: (() => void) | undefined;

  try {
    return await new Promise<UploadChecksums>((resolve, reject) => {
      handleAbort = () => reject(signal.reason);
      signal.addEventListener('abort', handleAbort, { once: true });

      worker.addEventListener(
        'message',
        ({ data }: MessageEvent<{ result?: { sha256?: unknown; sha1?: unknown }; error?: string }>) => {
          if (data?.error) {
            reject(new Error(data.error));
            return;
          }
          const { sha256, sha1 } = data?.result ?? {};
          if (typeof sha256 === 'string' && sha256 && typeof sha1 === 'string' && sha1) {
            resolve({ sha256, sha1 });
          } else {
            reject(new Error('Missing file checksum'));
          }
        },
        { once: true },
      );

      worker.addEventListener('error', (event) => reject(new Error(event.message)), { once: true });
      worker.addEventListener('messageerror', () => reject(new Error('Unable to read file checksum')), { once: true });

      worker.postMessage({ file, both: true });
    });
  } finally {
    if (handleAbort) {
      signal.removeEventListener('abort', handleAbort);
    }
    worker.terminate();
  }
}

export const fileUploadHandler = async ({
  files,
  albumId,
  isLockedAssets = false,
  libraryScope,
  checksums,
  onResult,
}: FileUploadHandlerParams): Promise<string[]> => {
  const extensions = allowedExtensionsForScope(libraryScope);
  const session = captureUploadSession();

  // Verify access before queueing files into a potentially locked target album.
  if (albumId && authManager.authenticated && !authManager.isSharedLink) {
    const { mayAddToAlbums } = await import('$lib/frameleaf/locked-access');
    if (!(await mayAddToAlbums([albumId])) || !session.isCurrent()) {
      return [];
    }
  }

  const isAccepted = (file: File) =>
    extensions.includes('*') || extensions.some((ext) => file.name.toLowerCase().endsWith(ext));

  const { pairs: xmpPairs, unmatched: orphanSidecars, originals } = pairXmpSidecars(files, isAccepted);
  const aaePairs = pairAdjustmentData(files, isAccepted);
  const translate = get(t);

  for (const sidecar of orphanSidecars) {
    toastManager.warning(translate('frameleaf_xmp_unmatched', { values: { file: sidecar.name } }), {
      timeout: 10_000,
    });
  }

  const queuedTasks: Array<Promise<string | undefined>> = [];

  for (const file of originals) {
    const lowerName = file.name.toLowerCase();
    if (uploadRelativePath(file).includes('/') && isOsMetadataFile(lowerName)) {
      continue;
    }
    if (isAdjustmentData(file)) {
      continue;
    }

    if (!isAccepted(file)) {
      toastManager.warning(
        translate('unsupported_file_type', {
          values: { file: file.name, type: file.type || inferExtensionLabel(lowerName) },
        }),
        { timeout: 10_000 },
      );
      continue;
    }

    const deviceAssetId = createDeviceAssetId(file);
    const sidecarFile = xmpPairs.get(file);
    const adjustmentFile = aaePairs.get(file);

    uploadAssetsStore.addItem({
      id: deviceAssetId,
      file,
      sidecarFile,
      adjustmentFile,
      albumId,
      isLockedAssets,
      libraryScope,
    });

    queuedTasks.push(
      uploadExecutionQueue.addTask(() =>
        uploadSingleAsset(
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
          session,
        ),
      ),
    );
  }

  // Catch queue-level cancellation rejections per file so a cancelled queue settles the batch cleanly.
  const settledIds = await Promise.all(queuedTasks.map((task) => task.catch(() => undefined)));
  return settledIds.filter((id): id is string => Boolean(id));
};

/**
 * Re-queues all failed uploads with their original album, lock, scope, and companion file bindings.
 */
export const retryFailedUploads = async (): Promise<void> => {
  const listFailed = () => get(uploadAssetsStore).filter((item) => item.state === UploadState.ERROR);
  const targetAlbumIds = [...new Set(listFailed().flatMap(({ albumId }) => (albumId ? [albumId] : [])))];

  let allowAlbumAdds = true;
  if (targetAlbumIds.length > 0 && authManager.authenticated && !authManager.isSharedLink) {
    const stillCurrent = authManager.captureSession();
    const { mayAddToAlbums } = await import('$lib/frameleaf/locked-access');
    allowAlbumAdds = await mayAddToAlbums(targetAlbumIds);
    if (!stillCurrent()) {
      return;
    }
  }

  const retryable = listFailed().filter(({ albumId }) => allowAlbumAdds || !albumId);
  const retriedIds = Promise.all(
    retryable.map(({ id, file, sidecarFile, adjustmentFile, albumId, isLockedAssets, libraryScope }) => {
      uploadAssetsStore.removeItem(id);
      const bundle = [file, sidecarFile, adjustmentFile].filter((part): part is File => Boolean(part));
      return fileUploadHandler({ files: bundle, albumId, isLockedAssets, libraryScope });
    }),
  ).then((batches) => batches.flat());

  eventManager.emit('UploadRetry', retriedIds);
  await retriedIds;
};

/**
 * Cancels every pending and in-flight upload while leaving completed, duplicated, and failed rows intact.
 */
export const cancelRemainingUploads = (): void => {
  const activeSnapshot = [...inflightControllers];
  const pendingItems = get(uploadAssetsStore).filter((item) => item.state === UploadState.PENDING);

  uploadExecutionQueue.clear();
  cancelUploadRequests();

  const cancelledLabel = get(t)('frameleaf_transfer_upload_cancelled');
  for (const item of pendingItems) {
    uploadAssetsStore.track('error');
    uploadAssetsStore.updateItem(item.id, {
      state: UploadState.ERROR,
      error: cancelledLabel,
    });
  }

  // Abort in-flight controllers after clearing the queue so batches started inside abort listeners survive.
  for (const controller of activeSnapshot) {
    controller.abort(new AbortError());
  }
};

const createSessionAsserter =
  (session: UploadSessionSnapshot, signal: AbortSignal) =>
  (enforceAbort = true): void => {
    if (enforceAbort) {
      signal.throwIfAborted();
    }
    const activeOwner = authManager.authenticated ? authManager.user.id : undefined;
    if (
      !session.isCurrent() ||
      activeOwner !== session.ownerId ||
      authManager.isSharedLink !== session.isSharedLink ||
      asQueryString(authManager.params) !== session.queryString
    ) {
      throw new AbortError();
    }
  };

const buildMultipartFormData = ({
  assetFile,
  sidecarFile,
  fileCreatedAt,
  timeZone,
  libraryScope,
  isLockedAssets,
}: {
  assetFile: File;
  sidecarFile?: File;
  fileCreatedAt: string;
  timeZone: string | null;
  libraryScope?: LibraryScope;
  isLockedAssets: boolean;
}): FormData => {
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
  return formData;
};

const runDuplicatePreflight = async ({
  deviceAssetId,
  assetFile,
  checksums,
  isLockedAssets,
  session,
  signal,
  assertActive,
  hashingLabel,
}: {
  deviceAssetId: string;
  assetFile: File;
  checksums?: UploadChecksums;
  isLockedAssets: boolean;
  session: UploadSessionSnapshot;
  signal: AbortSignal;
  assertActive: (enforceAbort?: boolean) => void;
  hashingLabel: string;
}): Promise<PreflightOutcome> => {
  if (session.isSharedLink) {
    return { kind: 'proceed', sha256: undefined };
  }

  uploadAssetsStore.updateItem(deviceAssetId, { message: hashingLabel });
  await tick();

  let sha256: string | undefined;
  try {
    assertActive();
    const computed = checksums ?? (await hashUploadFile(assetFile, signal));
    sha256 = computed.sha256;
    const { sha1 } = computed;
    assertActive();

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
    assertActive();

    if (results.some((entry) => entry.deletedByOwner)) {
      return { kind: 'skipped' };
    }

    const rejectedDuplicate = results.find(
      (entry) =>
        entry.action === AssetUploadAction.Reject &&
        (entry.assetId || (entry.reason === AssetRejectReason.Duplicate && !isLockedAssets)),
    );

    if (rejectedDuplicate) {
      const completedKey = session.ownerId && resumeKey(session.ownerId, sha256, assetFile.size);
      if (completedKey && get(unfinishedUploads).some((record) => record.key === completedKey)) {
        void forgetUnfinished(completedKey);
      }
      return {
        kind: 'duplicate',
        sha256,
        existingId: rejectedDuplicate.isTrashed ? undefined : rejectedDuplicate.assetId,
        response: {
          status: AssetMediaStatus.Duplicate,
          id: rejectedDuplicate.assetId ?? '',
          isTrashed: rejectedDuplicate.isTrashed,
        },
      };
    }

    return { kind: 'proceed', sha256 };
  } catch (error) {
    assertActive();
    if (error instanceof AbortError) {
      throw error;
    }
    console.error(`Error calculating checksum file=${assetFile.name})`, error);
    return { kind: 'proceed', sha256 };
  }
};

const broadenDesignDuplicate = async ({
  assetId,
  isLockedAssets,
  session,
  signal,
  assertActive,
  fallbackErrorMessage,
}: {
  assetId: string;
  isLockedAssets: boolean;
  session: UploadSessionSnapshot;
  signal: AbortSignal;
  assertActive: (enforceAbort?: boolean) => void;
  fallbackErrorMessage: string;
}): Promise<void> => {
  assertActive(false);
  const existing = await getAssetInfo({ id: assetId }, { signal });
  assertActive(false);

  if (
    session.isSharedLink ||
    existing.ownerId !== session.ownerId ||
    existing.isTrashed ||
    (existing.visibility === AssetVisibility.Locked && !isLockedAssets)
  ) {
    throw new Error(fallbackErrorMessage);
  }

  if (!existing.libraryScope || existing.libraryScope === LibraryScope.Personal) {
    await updateAsset({ id: existing.id, updateAssetDto: { libraryScope: LibraryScope.Both } }, { signal });
    assertActive(false);
  }
};

async function uploadSingleAsset(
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
  session: UploadSessionSnapshot,
): Promise<string | undefined> {
  const fileCreatedAt = new Date(assetFile.lastModified).toISOString();
  const timeZone = DateTime.local().zoneName;
  const translate = get(t);
  const startedSignedIn = authManager.authenticated;

  const controller = new AbortController();
  const { signal } = controller;
  let activeResumeKey: string | undefined;

  inflightControllers.add(controller);
  const unsubscribeLogout = eventManager.on({ AuthLogout: () => controller.abort(new AbortError()) });
  const assertActive = createSessionAsserter(session, signal);

  try {
    assertActive();
    uploadAssetsStore.markStarted(deviceAssetId);
    assertActive();

    let outcome: UploadOutcome | undefined;
    let existingLibraryId: string | undefined;
    let fileSha256: string | undefined;

    const preflight = await runDuplicatePreflight({
      deviceAssetId,
      assetFile,
      checksums,
      isLockedAssets,
      session,
      signal,
      assertActive,
      hashingLabel: translate('asset_hashing'),
    });

    if (preflight.kind === 'skipped') {
      uploadAssetsStore.track('skipped');
      uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.SKIPPED });
      return;
    }

    if (preflight.kind === 'duplicate') {
      outcome = preflight.response;
      existingLibraryId = preflight.existingId;
      fileSha256 = preflight.sha256;
    } else {
      fileSha256 = preflight.sha256;
    }

    const canUseParallelUpload =
      !outcome &&
      Boolean(fileSha256) &&
      assetFile.size > PARALLEL_PART_THRESHOLD_BYTES &&
      !session.isSharedLink &&
      !session.queryString &&
      !isLockedAssets &&
      PARALLEL_MEDIA_MIME_PATTERN.test(assetFile.type);

    if (canUseParallelUpload && fileSha256) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: translate('asset_uploading') });
      assertActive();

      const ownerResumeKey = session.ownerId ? resumeKey(session.ownerId, fileSha256, assetFile.size) : undefined;
      const runParts = async (ownsLock: boolean) => {
        const key = ownsLock ? ownerResumeKey : undefined;
        let unfinished = key ? await claimUnfinished(key) : undefined;
        assertActive();

        if (unfinished && (unfinished.libraryScope !== libraryScope || sidecarFile)) {
          void fetch(unfinished.resourceUrl, { method: 'DELETE' }).catch(() => {});
          void forgetUnfinished(unfinished.key);
          unfinished = undefined;
        }

        if (unfinished) {
          activeResumeKey = key;
          uploadAssetsStore.updateItem(deviceAssetId, { resumed: true });
        }

        return uploadInParts({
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
            if (key && session.ownerId) {
              activeResumeKey = key;
              void saveUnfinished({
                key,
                ownerId: session.ownerId,
                sha256: fileSha256,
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

      const parallelResult = ownerResumeKey ? await whileSending(ownerResumeKey, runParts) : await runParts(false);
      if (activeResumeKey) {
        void forgetUnfinished(activeResumeKey);
        activeResumeKey = undefined;
      }
      if (parallelResult) {
        outcome = { id: parallelResult.id, status: parallelResult.status };
      }
    }

    if (!outcome) {
      assertActive();
      const formData = buildMultipartFormData({
        assetFile,
        sidecarFile,
        fileCreatedAt,
        timeZone,
        libraryScope,
        isLockedAssets,
      });

      uploadAssetsStore.updateItem(deviceAssetId, { message: translate('asset_uploading') });
      assertActive();

      const response = await uploadRequest<AssetMediaResponseDto>({
        url: `${getBaseUrl()}/assets${session.queryString ? `?${session.queryString}` : ''}`,
        data: formData,
        onUploadProgress: (event) => uploadAssetsStore.updateProgress(deviceAssetId, event.loaded, event.total),
      });

      if (response.status !== 200 && response.status !== 201) {
        throw new Error(translate('errors.unable_to_upload_file'));
      }

      outcome = response.data;
    }

    if (libraryScope === LibraryScope.Design && outcome.status === AssetMediaStatus.Duplicate && outcome.id) {
      await broadenDesignDuplicate({
        assetId: outcome.id,
        isLockedAssets,
        session,
        signal,
        assertActive,
        fallbackErrorMessage: translate('errors.unable_to_upload_file'),
      });
    }

    if (isLockedAssets && existingLibraryId) {
      assertActive(false);
      await lockAssets({ bulkIdsDto: { ids: [existingLibraryId] } }, { signal });
    }

    assertActive(false);

    // Attach Apple adjustment data on a best-effort basis without failing the photo upload.
    if (adjustmentFile && outcome.id && !session.isSharedLink && !isLockedAssets && !outcome.isTrashed) {
      await attachAssetCompanions({ id: outcome.id, body: { adjustmentData: adjustmentFile } }, { signal }).catch(
        (error: unknown) => console.warn(`Could not keep ${adjustmentFile.name} with ${assetFile.name}`, error),
      );
      assertActive(false);
    }

    if (albumId && !session.isSharedLink && outcome.id) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: translate('asset_adding_to_album') });
      assertActive(false);

      const added = await addAssetsToAlbums([albumId], [outcome.id], { notify: false });
      assertActive(false);

      if (!added) {
        uploadAssetsStore.track('error');
        uploadAssetsStore.updateItem(deviceAssetId, {
          state: UploadState.ERROR,
          assetId: outcome.id,
          error: translate('frameleaf_upload_album_add_failed'),
        });
        return outcome.id;
      }

      uploadAssetsStore.updateItem(deviceAssetId, { message: translate('asset_added_to_album') });
    }

    const isDuplicate = outcome.status === AssetMediaStatus.Duplicate;
    uploadAssetsStore.track(isDuplicate ? 'duplicate' : 'success');
    uploadAssetsStore.updateItem(deviceAssetId, {
      state: isDuplicate ? UploadState.DUPLICATED : UploadState.DONE,
      assetId: outcome.id || undefined,
      isTrashed: outcome.isTrashed,
    });

    if (outcome.id) {
      onResult?.(assetFile, { id: outcome.id, duplicate: isDuplicate });
    }

    return outcome.id;
  } catch (error) {
    if (startedSignedIn && !authManager.authenticated) {
      return;
    }

    if (activeResumeKey && !canResumeLater(error)) {
      void forgetUnfinished(activeResumeKey);
    }

    uploadAssetsStore.updateItem(deviceAssetId, { paused: false });

    if (isDeletedByOwnerError(error)) {
      uploadAssetsStore.track('skipped');
      uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.SKIPPED });
      return;
    }

    const errorMessage =
      error instanceof AbortError
        ? translate('frameleaf_transfer_upload_cancelled')
        : handleError(error, translate('errors.unable_to_upload_file'));

    uploadAssetsStore.track('error');
    uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.ERROR, error: errorMessage });
    return;
  } finally {
    unsubscribeLogout();
    inflightControllers.delete(controller);
  }
}
