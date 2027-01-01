import { type Mocked, vi } from 'vitest';
import type {
  AssetFileMove,
  AssetFileMoveOperations,
  AssetFileMoveResult,
  AssetRepository,
} from 'src/repositories/asset.repository.js';
import type { RepositoryInterface } from 'src/types.js';

type AssetRepositoryMock = Mocked<RepositoryInterface<AssetRepository>>;

const resolvedArray = () => vi.fn().mockResolvedValue([]);
const resolvedSet = () => vi.fn().mockResolvedValue(new Set());
const resolvedMap = () => vi.fn().mockResolvedValue(new Map());

async function simulateFileMove(
  _move: AssetFileMove,
  operations: AssetFileMoveOperations,
): Promise<AssetFileMoveResult> {
  if (!(await operations.rename())) {
    return 'failed';
  }
  await operations.finish();
  return 'moved';
}

export function newAssetRepositoryMock(): AssetRepositoryMock {
  return {
    // Core CRUD & lifecycle
    create: vi.fn(),
    createAll: vi.fn(),
    update: vi.fn(),
    updateAll: vi.fn(),
    updateByLibraryId: vi.fn(),
    remove: vi.fn(),
    deleteAll: vi.fn(),
    setLibraryScope: vi.fn(),
    setExternalFileSizes: vi.fn(),
    updateIsNsfw: vi.fn(),

    // Lookups & read projections
    getById: vi.fn(),
    getByIds: resolvedArray(),
    getByIdsWithAllRelationsButStacks: resolvedArray(),
    getByLibraryIdAndOriginalPath: vi.fn(),
    getByDayOfYear: vi.fn(),
    getForCopy: vi.fn(),
    getNote: vi.fn(),
    setNote: vi.fn(),
    replaceNote: vi.fn().mockResolvedValue(true),
    getNoteMarks: vi.fn().mockResolvedValue(new Map()),
    restoreNote: vi.fn(),
    needsPin: vi.fn().mockResolvedValue(false),
    carryNotes: vi.fn().mockResolvedValue(true),
    getForOriginal: vi.fn(),
    getForOriginals: vi.fn(),
    getForThumbnail: vi.fn(),
    getForOnDemandThumbnail: vi.fn(),
    recordPreviewViews: vi.fn().mockResolvedValue(undefined),
    findStaleOnDemandPreviews: vi.fn().mockResolvedValue([]),
    evictOnDemandPreviews: vi.fn().mockResolvedValue([]),
    getForVideo: vi.fn(),
    getForEdit: vi.fn(),
    getForOcr: vi.fn(),
    getForFaces: vi.fn(),
    getForMetadataExtractionTags: vi.fn(),
    getForUpdateTags: vi.fn(),
    getVideoStreamsForDecode: resolvedArray(),
    getVideoColor: vi.fn(),
    getFont: vi.fn(),
    upsertFont: vi.fn(),
    getFileSamples: vi.fn(),
    getOriginalBytes: vi.fn(),
    getStatistics: vi.fn(),
    getDescriptionStats: vi.fn(),
    getEventStoryCandidates: vi.fn(),
    getFrequentLandmarkIds: resolvedArray(),
    getYearInReviewCandidates: vi.fn(),
    getAssetIdByCity: vi.fn(),
    getRecentlyCreatedAssetIds: vi.fn(),
    getBurstFrames: resolvedArray(),
    getVideosAwaitingKindScan: resolvedArray(),
    getLibraryAssetCount: vi.fn(),
    getStackSiblingIds: resolvedArray(),
    getNotFavoriteIds: resolvedArray(),
    getExcludedExternalAssetIds: resolvedArray(),
    filterNewExternalAssetPaths: vi.fn(),

    // EXIF, dates, & custom metadata
    upsertExif: vi.fn(),
    updateAllExif: vi.fn(),
    clearLocation: vi.fn(),
    updateDateTimeOriginal: resolvedArray(),
    setDateTimeOriginal: vi.fn(),
    setDateTimeOriginals: resolvedArray(),
    updateDateTimes: vi.fn(),
    getCaptureDate: vi.fn(),
    unlockProperties: resolvedArray(),
    isMetadataExtracted: vi.fn(),
    upsertJobStatus: vi.fn(),
    getMetadata: vi.fn(),
    getMetadataByKey: vi.fn(),
    upsertMetadata: vi.fn(),
    upsertBulkMetadata: vi.fn(),
    deleteMetadataByKey: vi.fn(),
    deleteBulkMetadata: vi.fn(),
    updateTagsForAssets: vi.fn(),
    withMetadataUpdate: vi.fn() as AssetRepositoryMock['withMetadataUpdate'],

    // Checksums, uploads, & companions
    getByChecksum: vi.fn(),
    getByChecksums: vi.fn(),
    getByChecksumsForAnyOwner: vi.fn(),
    getUploadAssetIdByChecksum: vi.fn(),
    getUploadSkipped: resolvedArray(),
    getLockedDeletionOwner: vi.fn().mockResolvedValue(undefined),
    getUploadSkipList: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    allowUploadSkips: vi.fn().mockResolvedValue(0),
    countUploadedOriginals: vi.fn().mockResolvedValue(0),
    getReuploadWanted: resolvedSet(),
    getRepairedByOriginal: vi.fn().mockResolvedValue(undefined),
    getRepairedByOriginalForAnyOwner: resolvedArray(),
    isVisibleToUploader: vi.fn().mockResolvedValue(true),
    hasSha1OnlyRepairs: vi.fn().mockResolvedValue(false),
    addAdjustmentCompanion: vi.fn().mockResolvedValue(true),
    getCompanionFilesByOwner: resolvedArray(),
    getOwnSidecar: vi.fn(),
    isSharedLinkUpload: vi.fn(),
    resendSharedDetails: vi.fn(),

    // Live photos & print backs
    getLivePhotoCount: vi.fn(),
    getLivePhotoVideoIds: resolvedArray(),
    getPrintBackIds: resolvedArray(),
    withLivePhotoUpdate: vi.fn() as AssetRepositoryMock['withLivePhotoUpdate'],
    createLivePhotoUpload: vi.fn(),
    findLivePhotoMatch: vi.fn(),

    // Files & storage paths
    moveFile: vi.fn(simulateFileMove),
    isPathNamedByOthers: vi.fn().mockResolvedValue(false),
    upsertFile: vi.fn(),
    addMissingFile: vi.fn(),
    upsertFiles: vi.fn(),
    deleteFile: vi.fn(),
    deleteFiles: vi.fn(),

    // Timeline & sharing
    getSharedFavoriteIds: vi.fn(),
    getICloudContributors: vi.fn(),
    setSharedFavorites: vi.fn(),
    getSharedFavoritePlaces: vi.fn(),
    getCalendarHeatmap: vi.fn(),
    getTimeBucket: vi.fn(),
    getTimelineOrdered: vi.fn(),
    getTimeBuckets: vi.fn(),
    currentSnapshot: vi.fn().mockResolvedValue(undefined),
    timelineUnchangedSince: vi.fn().mockResolvedValue(undefined),
    mayHaveHiddenSince: vi.fn().mockResolvedValue(true),
    pruneTimelineChanges: vi.fn().mockResolvedValue(undefined),
    getTimelineHighlights: vi.fn(),
    recordView: vi.fn(),

    // Locking, safety, & visibility
    countLockedRuleMatches: vi.fn(),
    getNsfwAssetIds: resolvedSet(),
    getHiddenContentAssetIds: resolvedSet(),
    getLockedAssetIds: resolvedSet(),
    getLockedAssetOwners: resolvedMap(),
    getLockReasons: resolvedArray(),
    getLockedEncryptionItems: resolvedArray(),
    getUnlockedDetectionIds: resolvedArray(),
    isCastable: vi.fn().mockResolvedValue(true),
    lock: resolvedArray(),
    lockGroupRows: vi.fn().mockResolvedValue(undefined),
    lockGroupMembers: resolvedArray(),
    findLockGroupIds: resolvedArray(),
    unlock: resolvedArray(),

    // Develop & Studio HDR intermediates
    getCurrentDevelop: vi.fn(),
    getCurrentDevelops: resolvedArray(),
    getSavedDevelops: resolvedArray(),
    getCurrentStudioHdrIntermediates: resolvedMap(),
    getStudioHdrIntermediateStates: resolvedArray(),
    getStudioHdrSourceFingerprint: vi.fn().mockResolvedValue(Buffer.from('fingerprint')),
    touchStudioHdrIntermediates: vi.fn().mockResolvedValue(undefined),
    recordStudioHdrIntermediate: vi.fn().mockResolvedValue({ recorded: true }),
    releaseStudioHdrIntermediates: resolvedArray(),
  };
}
