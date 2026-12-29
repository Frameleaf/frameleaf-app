import {
  AssetDevelopFileKind,
  AssetMediaSize,
  AssetVisibility,
  bulkTagAssets,
  deleteAssets,
  deleteStacks,
  downloadArchive as requestArchive,
  downloadAsset as requestAsset,
  getBaseUrl,
  getDownloadInfo,
  getStack,
  untagAssets,
  updateAsset,
  updateAssets,
  viewAssetDevelopFile,
  type AssetResponseDto,
  type DownloadArchiveInfo,
  type DownloadFormat,
  type DownloadInfoDto,
  type DownloadResponseDto,
  type StackResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { DateTime } from 'luxon';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { askDownloadFormat } from '$lib/frameleaf/download-format';
import { authManager } from '$lib/managers/auth-manager.svelte';
import {
  downloadManager,
  EmptyDownloadError,
  bufferLimit,
  holdOrStream,
  StreamedDownload,
  type DownloadContext,
  type DownloadTask,
} from '$lib/managers/download-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { downloadBlob, downloadUrl, downloadUrlPost, getAssetMediaUrl } from '$lib/utils';
import { getByteUnitString } from '$lib/utils/byte-units';
import { getFormatter } from '$lib/utils/i18n';
import { navigate } from '$lib/utils/navigation';
import { asQueryString } from '$lib/utils/shared-links';
import { toTimelineAsset } from '$lib/utils/timeline-util';
import { handleError } from './handle-error';

export const tagAssets = async ({
  assetIds,
  tagIds,
  showNotification = true,
}: {
  assetIds: string[];
  tagIds: string[];
  showNotification?: boolean;
}): Promise<string[]> => {
  await bulkTagAssets({ tagBulkAssetsDto: { tagIds, assetIds } });

  if (showNotification) {
    const translate = await getFormatter();
    toastManager.primary(translate('tagged_assets', { values: { count: assetIds.length } }));
  }

  return assetIds;
};

export const removeTag = async ({
  assetIds,
  tagIds,
  showNotification = true,
}: {
  assetIds: string[];
  tagIds: string[];
  showNotification?: boolean;
}): Promise<string[]> => {
  for (const tagId of tagIds) {
    await untagAssets({ id: tagId, bulkIdsDto: { ids: assetIds } });
  }

  if (showNotification) {
    const translate = await getFormatter();
    toastManager.primary(translate('removed_tagged_assets', { values: { count: assetIds.length } }));
  }

  return assetIds;
};

/**
 * Reports non-empty download errors to the shared handler without duplicating toast notifications,
 * since the download panel displays per-row status while shared-link 401 handling still runs.
 */
const forwardDownloadError = (error: unknown): void => {
  if (error instanceof EmptyDownloadError) {
    return;
  }
  handleError(error, get(t)('errors.unable_to_download_files'), { notify: false });
};

const guardDownloadTask =
  (task: DownloadTask): DownloadTask =>
  async (context) => {
    try {
      return await task(context);
    } catch (error) {
      if (!context.signal.aborted) {
        forwardDownloadError(error);
      }
      throw error;
    }
  };

const activeDownloadSurface = () => (authManager.isSharedLink ? ('share' as const) : undefined);

const createCancelError = () => new DOMException('The download was cancelled', 'AbortError');

/**
 * Swallows user-initiated download cancellations (`AbortError`) while rethrowing real failures.
 */
export const ignoreCancelledDownload = (error: unknown): void => {
  if ((error as { name?: unknown } | null)?.name === 'AbortError') {
    return;
  }
  throw error;
};

/**
 * Extra packaging options for archive exports (Boards metadata, original-only exports, or preselected format).
 */
export type ArchiveContents = {
  /** Export original files rather than the rendered screen version. */
  originals?: boolean;
  /**
   * Include `frameleaf-library.json` alongside originals, plus saved bookmark links in the first part.
   * Implies original files.
   */
  library?: { bookmarkIds: string[] };
  /** Skip the interactive format prompt when a format has already been selected. */
  format?: DownloadFormat;
};

const buildLibraryMetadataFields = (
  library: ArchiveContents['library'],
  includeBookmarks: boolean,
): Record<string, boolean | string[]> => {
  if (!library) {
    return {};
  }
  return {
    includeLibraryMetadata: true,
    includeSources: true,
    ...(includeBookmarks && library.bookmarkIds.length > 0 && { bookmarkIds: library.bookmarkIds }),
  };
};

const stringifyPostFields = (fields: Record<string, boolean | string[]>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : String(value)]),
  );

const buildArchiveEndpoint = (params: typeof authManager.params): string => {
  const query = asQueryString(params);
  return `${getBaseUrl()}/download/archive${query ? `?${query}` : ''}`;
};

const runArchiveDownload = (
  fileName: string,
  options: Omit<DownloadInfoDto, 'archiveSize'>,
  contents: ArchiveContents = {},
): Promise<void> => {
  const chosenFormat = options.format;
  const archiveSize = authManager.authenticated ? authManager.preferences.download.archiveSize : undefined;
  const infoPayload = { ...options, archiveSize };
  const authParams = authManager.params;
  const group = activeDownloadSurface();
  const timestamp = DateTime.now().toFormat('yyyyLLdd_HHmmss');
  const library = contents.library;
  const edited = !library && !contents.originals;

  const partBaseName = (index: number, totalParts: number): string =>
    `${fileName}${totalParts > 1 ? `+${index + 1}` : ''}-${timestamp}`;

  const toRowDescriptor = (archive: DownloadArchiveInfo, archiveName: string) => ({
    name: `${archiveName}.zip`,
    assetIds: archive.assetIds,
    count: archive.assetIds.length,
    total: archive.size,
    group,
  });

  // Serialize buffered parts one at a time so the manager accounts for held bytes before the next part decides.
  let activeTurn: Promise<unknown> = Promise.resolve();
  const runSequentially = ({ key, signal }: DownloadContext, execute: () => Promise<Blob | StreamedDownload>) => {
    const step = activeTurn.then(() => {
      if (signal.aborted) {
        throw createCancelError();
      }
      return execute();
    });
    activeTurn = downloadManager.settled(key).catch(() => {});
    return step;
  };

  const createPartFetcher =
    (archive: DownloadArchiveInfo, archiveName: string, isFirstPart = false): DownloadTask =>
    (context) => {
      const streamed = new StreamedDownload(() => {
        const extraFields = library
          ? stringifyPostFields(buildLibraryMetadataFields(library, isFirstPart))
          : chosenFormat
            ? { format: chosenFormat }
            : {};
        return downloadUrlPost(buildArchiveEndpoint(authParams), archive.assetIds, archiveName, edited, extraFields);
      });

      if (archive.size > bufferLimit()) {
        return Promise.resolve(streamed);
      }

      return runSequentially(context, () =>
        holdOrStream(context, {
          size: archive.size,
          request: (fetchImpl) =>
            requestArchive(
              {
                ...authParams,
                downloadArchiveDto: {
                  assetIds: archive.assetIds,
                  archiveName,
                  edited,
                  ...(chosenFormat && { format: chosenFormat }),
                  ...buildLibraryMetadataFields(library, isFirstPart),
                },
              },
              { signal: context.signal, fetch: fetchImpl },
            ),
          stream: streamed,
        }),
      );
    };

  // Cache the server plan after the first success so retrying part 0 never duplicates subsequent parts.
  let cachedPlan: DownloadResponseDto | undefined;
  let shouldSpawnRemainingParts = false;
  const trailingOutcomes: Promise<void>[] = [];

  const firstKey = downloadManager.start(
    {
      name: `${partBaseName(0, 1)}.zip`,
      assetIds: options.assetIds ?? [],
      count: options.assetIds?.length ?? 0,
      group,
    },
    guardDownloadTask(async (context) => {
      if (!cachedPlan) {
        const response = await getDownloadInfo(
          { ...authParams, downloadInfoDto: infoPayload },
          { signal: context.signal },
        );
        if (response.archives.length === 0) {
          throw new EmptyDownloadError();
        }
        if (context.signal.aborted) {
          throw createCancelError();
        }
        cachedPlan = response;
        shouldSpawnRemainingParts = true;
      }

      const partCount = cachedPlan.archives.length;
      const firstArchive = cachedPlan.archives[0];
      const firstName = partBaseName(0, partCount);
      context.describe(toRowDescriptor(firstArchive, firstName));

      // Claim part 0's sequential turn before enqueueing parts 1..N behind it.
      const firstResult = createPartFetcher(firstArchive, firstName, true)(context);

      if (shouldSpawnRemainingParts) {
        shouldSpawnRemainingParts = false;
        for (let index = 1; index < partCount; index++) {
          const archive = cachedPlan.archives[index];
          const archiveName = partBaseName(index, partCount);
          const partKey = downloadManager.start(
            toRowDescriptor(archive, archiveName),
            guardDownloadTask(createPartFetcher(archive, archiveName, false)),
          );
          const settled = downloadManager.settled(partKey);
          settled.catch(() => {});
          trailingOutcomes.push(settled);
        }
      }

      return firstResult;
    }),
  );

  return downloadManager
    .settled(firstKey)
    .then(() => Promise.all(trailingOutcomes))
    .then(() => undefined);
};

/**
 * Prompts for export format when needed and downloads assets as one or more zip archives
 * managed through the download panel or share strip.
 */
export const downloadArchive = async (
  fileName: string,
  options: Omit<DownloadInfoDto, 'archiveSize' | 'format'>,
  contents: ArchiveContents = {},
): Promise<void> => {
  if (contents.library || contents.originals) {
    return runArchiveDownload(fileName, options, contents);
  }

  const chosenFormat =
    contents.format ??
    (await askDownloadFormat({ count: options.assetIds?.length, info: options, hasVideo: true, withEdits: true }));
  if (!chosenFormat) {
    return undefined;
  }

  return runArchiveDownload(fileName, { ...options, format: chosenFormat }, contents);
};

const MIME_TO_EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

const alignFilenameWithContentType = (filename: string, contentType: string | null): string | undefined => {
  const mime = contentType?.split(';', 1)[0].trim().toLowerCase() ?? '';
  const targetExtension = MIME_TO_EXTENSION[mime];
  if (!targetExtension) {
    return undefined;
  }

  const currentExtension = filename
    .match(/\.([^.]+)$/)?.[1]
    .toLowerCase()
    .replace('jpeg', 'jpg');
  return targetExtension === currentExtension ? filename : `${filename.replace(/\.[^.]+$/, '')}.${targetExtension}`;
};

const developMasterDownloadUrl = (assetId: string, revisionId: string): string =>
  `${getBaseUrl()}/assets/${encodeURIComponent(assetId)}/develop/revisions/${encodeURIComponent(revisionId)}/file?kind=${AssetDevelopFileKind.Master}`;

/**
 * Downloads a single asset file (original, screen version, converted format, or develop master)
 * through the download manager with automatic streaming fallback above the buffer cap.
 */
export const downloadAssetFile = ({
  id,
  filename,
  edited,
  size,
  format,
  revisionId,
}: {
  id: string;
  filename: string;
  edited: boolean;
  size?: number;
  /** Explicit HDR or JPEG/web conversion format. */
  format?: 'sdr-jpeg' | 'hdr-jpeg' | 'hdr-heic' | 'jpeg' | 'web';
  /** Specific develop revision whose rendered master should be downloaded. */
  revisionId?: string;
}) => {
  const dynamicVariant = Boolean(edited || format || revisionId);

  return downloadManager.start(
    {
      name: filename,
      assetIds: [id],
      count: 1,
      total: format ? 0 : (size ?? 0),
      group: activeDownloadSurface(),
    },
    guardDownloadTask((context) =>
      holdOrStream(context, {
        size: dynamicVariant || !size ? undefined : size,
        fetcher: async (input, init) => {
          const response = await fetch(input, init);
          if (dynamicVariant && response.ok) {
            const resolvedName = alignFilenameWithContentType(filename, response.headers.get('content-type'));
            if (resolvedName) {
              context.describe({ name: resolvedName });
            }
          }
          return response;
        },
        request: (fetchImpl) =>
          revisionId
            ? viewAssetDevelopFile(
                { id, revisionId, kind: AssetDevelopFileKind.Master },
                { signal: context.signal, fetch: fetchImpl },
              )
            : requestAsset(
                { ...authManager.params, id, edited, ...(format && { format }) },
                { signal: context.signal, fetch: fetchImpl },
              ),
        stream: new StreamedDownload((resolvedName) =>
          downloadUrl(
            revisionId
              ? developMasterDownloadUrl(id, revisionId)
              : getAssetMediaUrl({ id, size: AssetMediaSize.Original, edited, format }),
            resolvedName,
          ),
        ),
      }),
    ),
    downloadBlob,
  );
};

export function getFileSize(asset: AssetResponseDto, maxPrecision = 4): string {
  const bytes = asset.exifInfo?.fileSizeInByte || 0;
  return bytes > 0 ? getByteUnitString(bytes, undefined, maxPrecision) : get(t)('invalid_data');
}

export function getAssetResolution(asset: AssetResponseDto): string {
  if (!asset.width || !asset.height) {
    return get(t)('invalid_data');
  }
  return `${asset.width} x ${asset.height}`;
}

/**
 * Computes the intrinsic width-to-height aspect ratio, or `null` when dimensions are unavailable.
 */
export function getAssetRatio(asset: AssetResponseDto): number | null {
  return asset.width && asset.height ? asset.width / asset.height : null;
}

const webSupportedImageMimes = new Set([
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const isFirefox = typeof navigator !== 'undefined' && navigator.userAgent.includes('Firefox');

const SAFARI_ENGINE_PATTERN = /^((?!chrome|android).)*safari/i;
const SAFARI_MAJOR_VERSION_PATTERN = /Version\/(\d+)/;
const SAFARI_NEXTGEN_MIN_VERSION = 17;

const CODEC_PROBES: ReadonlyArray<{ mime: string; aliases: readonly string[]; dataUrl: string }> = [
  {
    mime: 'image/jxl',
    aliases: [],
    dataUrl: 'data:image/jxl;base64,/woIAAAMABKIAgC4AF3lEgA=',
  },
  {
    mime: 'image/heic',
    aliases: ['image/heif'],
    dataUrl:
      'data:image/heic;base64,AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABrW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAADnBpdG0AAAAAAAIAAAAQaWRhdAAAAAAAAQABAAAAOGlsb2MBAAAAREAAAgABAAAAAAAAAc0AAQAAAAAAAAAsAAIAAQAAAAAAAAABAAAAAAAAAAgAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAQABAABodmMxAAAAABVpbmZlAgAAAAACAABncmlkAAAAANhpcHJwAAAAtmlwY28AAAB2aHZjQwEDcAAAAAAAAAAAAB7wAPz9+PgAAA8DIAABABhAAQwB//8DcAAAAwCQAAADAAADAB66AkAhAAEAKkIBAQNwAAADAJAAAAMAAAMAHqAggQWW6q6a5uBAQMCAAAADAIAAAAMAhCIAAQAGRAHBc8GJAAAAFGlzcGUAAAAAAAAAAQAAAAEAAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAaaXBtYQAAAAAAAAACAAECgQMAAgIChAAAABppcmVmAAAAAAAAAA5kaW1nAAIAAQABAAAANG1kYXQAAAAoKAGvCchMZYA50NoPIfzz81Qfsm577GJt3lf8kLAr+NbNIoeRR7JeYA==',
  },
];

async function probeExtendedImageCodecs(): Promise<void> {
  const userAgent = navigator.userAgent;
  if (SAFARI_ENGINE_PATTERN.test(userAgent)) {
    const versionMatch = userAgent.match(SAFARI_MAJOR_VERSION_PATTERN);
    if (versionMatch && Number.parseInt(versionMatch[1]) >= SAFARI_NEXTGEN_MIN_VERSION) {
      webSupportedImageMimes.add('image/jxl').add('image/heic').add('image/heif');
    }
    return;
  }

  await Promise.all(
    CODEC_PROBES.map(async ({ mime, aliases, dataUrl }) => {
      const register = () => {
        webSupportedImageMimes.add(mime);
        for (const alias of aliases) {
          webSupportedImageMimes.add(alias);
        }
      };

      if (globalThis.isSecureContext && typeof ImageDecoder !== 'undefined') {
        try {
          if (await ImageDecoder.isTypeSupported(mime)) {
            register();
          }
          return;
        } catch {
          // Fall back to decoding a tiny inline sample when ImageDecoder rejects.
        }
      }

      const probeImage = new Image();
      probeImage.addEventListener('load', register, { once: true });
      probeImage.src = dataUrl;
    }),
  );
}

// eslint-disable-next-line unicorn/no-top-level-side-effects
void probeExtendedImageCodecs();

/**
 * Checks whether the current browser can natively render the asset's original image MIME type.
 */
export function isWebCompatibleImage(asset: AssetResponseDto): boolean {
  return Boolean(asset.originalMimeType && webSupportedImageMimes.has(asset.originalMimeType));
}

export type StackResponse = {
  stack?: StackResponseDto;
  toDeleteIds: string[];
};

export const deleteStack = async (stackIds: string[]): Promise<AssetResponseDto[] | undefined> => {
  const uniqueIds = [...new Set(stackIds)];
  if (uniqueIds.length === 0) {
    return;
  }

  const translate = get(t);
  try {
    const loadedStacks = await Promise.all(uniqueIds.map((id) => getStack({ id })));
    const unstackedCount = loadedStacks.reduce((total, stack) => total + stack.assets.length, 0);

    await deleteStacks({ bulkIdsDto: { ids: uniqueIds } });
    toastManager.primary(translate('unstacked_assets_count', { values: { count: unstackedCount } }));

    const assets = loadedStacks.flatMap((stack) => stack.assets);
    for (const asset of assets) {
      asset.stack = null;
    }
    return assets;
  } catch (error) {
    handleError(error, translate('errors.failed_to_unstack_assets'));
  }
};

export const keepThisDeleteOthers = async (
  keepAsset: AssetResponseDto,
  stack: StackResponseDto,
): Promise<AssetResponseDto | undefined> => {
  const translate = get(t);
  const stillCurrent = authManager.captureSession();

  try {
    const discardIds = stack.assets.filter((item) => item.id !== keepAsset.id).map((item) => item.id);
    await deleteAssets({ assetBulkDeleteDto: { ids: discardIds } });
    if (!stillCurrent()) {
      return;
    }

    await deleteStacks({ bulkIdsDto: { ids: [stack.id] } });
    if (!stillCurrent()) {
      return;
    }

    toastManager.primary(translate('kept_this_deleted_others', { values: { count: discardIds.length } }));
    keepAsset.stack = null;
    return keepAsset;
  } catch (error) {
    if (stillCurrent()) {
      handleError(error, translate('errors.failed_to_keep_this_delete_others'));
    }
  }
};

const restoreArchivedAssets = async (assets: TimelineAsset[]): Promise<void> => {
  const translate = get(t);
  try {
    const ids = assets.map((item) => item.id);
    if (ids.length > 0) {
      await updateAssets({
        assetBulkUpdateDto: {
          ids,
          visibility: AssetVisibility.Timeline,
        },
      });
    }

    for (const item of assets) {
      item.visibility = AssetVisibility.Timeline;
    }

    eventManager.emit('AssetsUnarchive', assets);
    eventManager.emit('AssetsUndoArchive', assets);
    toastManager.success(translate('unarchived_count', { values: { count: assets.length } }));
  } catch (error) {
    handleError(error, translate('errors.unable_to_archive_unarchive', { values: { archived: false } }));
  }
};

const notifyArchiveWithUndo = (description: string, assets: TimelineAsset[]): void => {
  const translate = get(t);
  toastManager.primary({
    description,
    button: (close) => ({
      label: translate('undo'),
      onclick: () => {
        close();
        void restoreArchivedAssets(assets);
      },
    }),
  });
};

export const toggleArchive = async (asset: AssetResponseDto): Promise<AssetResponseDto | undefined> => {
  const translate = get(t);
  try {
    const updated = await updateAsset({
      id: asset.id,
      updateAssetDto: {
        visibility: asset.isArchived ? AssetVisibility.Timeline : AssetVisibility.Archive,
      },
    });

    asset.isArchived = updated.isArchived;
    asset.visibility = updated.visibility;

    if (asset.isArchived) {
      notifyArchiveWithUndo(translate('added_to_archive'), [toTimelineAsset(asset)]);
    } else {
      toastManager.primary(translate('removed_from_archive'));
    }

    return asset;
  } catch (error) {
    handleError(error, translate('errors.unable_to_add_remove_archive', { values: { archived: asset.isArchived } }));
  }
};

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const findAdjacentAsset = (
  assets: AssetResponseDto[],
  currentAsset: AssetResponseDto | undefined,
  offset: 1 | -1,
): AssetResponseDto | undefined => {
  if (!currentAsset) {
    return undefined;
  }
  const index = assets.findIndex((item) => item.id === currentAsset.id);
  return index !== -1 ? assets[index + offset] : undefined;
};

export const getNextAsset = (
  assets: AssetResponseDto[],
  currentAsset: AssetResponseDto | undefined,
): AssetResponseDto | undefined => findAdjacentAsset(assets, currentAsset, 1);

export const getPreviousAsset = (
  assets: AssetResponseDto[],
  currentAsset: AssetResponseDto | undefined,
): AssetResponseDto | undefined => findAdjacentAsset(assets, currentAsset, -1);

export const canCopyImageToClipboard = (): boolean => Boolean(navigator.clipboard && globalThis.ClipboardItem);
/** Why it cannot: the address is a plain http one, or the browser never could. */
export const copyImageRefusal = () =>
  globalThis.isSecureContext ? 'frameleaf_copy_picture_unsupported' : 'errors.unable_to_copy_to_clipboard';

const rasterizeImageToPng = (image: HTMLImageElement): Promise<Blob> => {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;

  const context = canvas.getContext('2d');
  if (!context) {
    return Promise.reject(new Error('Canvas context is null'));
  }

  context.drawImage(image, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('Canvas conversion to Blob failed'));
      }
    });
  });
};

const decodeImageUrl = (src: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.addEventListener('load', () => resolve(img), { once: true });
    img.addEventListener('error', () => reject(new Error('The image could not be loaded')), { once: true });
    img.src = src;
  });

export const copyImageToClipboard = async (source: HTMLImageElement): Promise<void> => {
  // Pass the unawaited PNG promise directly so Safari initiates clipboard write inside the user gesture.
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': rasterizeImageToPng(source) })]);
};

/**
 * Copies an off-screen asset's preview PNG to the clipboard while keeping the write inside the click gesture.
 */
export const copyAssetImageToClipboard = async (id: string): Promise<void> => {
  const pngPromise = decodeImageUrl(getAssetMediaUrl({ id, size: AssetMediaSize.Preview })).then(rasterizeImageToPng);
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
};

export const navigateToAsset = async (
  targetAsset: Pick<AssetResponseDto, 'id'> | undefined | null,
): Promise<boolean> => {
  if (!targetAsset) {
    return false;
  }

  await navigate({ targetRoute: 'current', assetId: targetAsset.id });
  return true;
};
