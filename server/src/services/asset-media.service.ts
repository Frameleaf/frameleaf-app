import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import type { Transaction } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { RunOrigin } from 'src/queue/types.js';
import type { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import type { DB } from 'src/schema/index.js';
import type { JobItem, UploadFile, UploadRequest } from 'src/types.js';
import type { FrameleafVia } from 'src/utils/frameleaf-sign-in.js';
import type { SharedLinkVisitor } from 'src/utils/shared-link-activity.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { Asset, AuthSharedLink, type LockableProperty, lockableProperties } from 'src/database.js';
import { OnEvent } from 'src/decorators.js';
import {
  AssetBulkUploadCheckResponseDto,
  AssetMediaResponseDto,
  AssetMediaStatus,
  AssetRejectReason,
  AssetUploadAction,
} from 'src/dtos/asset-media-response.dto.js';
import {
  AssetBulkUploadCheckDto,
  AssetMediaCreateDto,
  AssetMediaOptionsDto,
  AssetMediaSize,
  UploadFieldName,
} from 'src/dtos/asset-media.dto.js';
import { AssetDownloadOriginalDto } from 'src/dtos/asset.dto.js';
import {
  AssetFileType,
  AssetLockReason,
  AssetStatus,
  AssetType,
  AssetVisibility,
  CacheControl,
  ChecksumAlgorithm,
  DOWNLOAD_FORMATS,
  type DownloadFormat,
  ImageFormat,
  JobName,
  LibraryScope,
  LibraryThumbnailMode,
  Permission,
  StorageFolder,
} from 'src/enum.js';
import { AuthRequest } from 'src/middleware/auth.guard.js';
import { HDR_ENCODED_INPUT_LIMIT } from 'src/queue/image-hdr.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { AssetRepository, getStagedMovePath } from 'src/repositories/asset.repository.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { lockFilePath } from 'src/repositories/physical-file.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { recordAssetEdit, spaceCopyJobs } from 'src/services/partner-copy.service.js';
import { SHARED_LINK_FULL_MESSAGE, isGranted, requireUploadAccess, requireUploadsNotPaused } from 'src/utils/access.js';
import { asUploadRequest, getAssetFiles } from 'src/utils/asset.util.js';
import { hexOrBufferToBase64 } from 'src/utils/bytes.js';
import { isAssetChecksumConstraint } from 'src/utils/database.js';
import { hasPublishedDevelopRendition } from 'src/utils/develop-envelope.js';
import {
  conversionSourcesOf,
  convertedFileName,
  downloadConversionFor,
  downloadFormatFor,
  renderDownloadFile,
} from 'src/utils/download-format.js';
import { isPhoneSession, phoneName } from 'src/utils/file-steps.js';
import { moveFileWithin, storedCopyChecks } from 'src/utils/file-trash.js';
import {
  FileDownloadResponse,
  getFileNameWithoutExtension,
  getFilenameExtension,
  lockedViewerOf,
} from 'src/utils/file.js';
import { hasFontSignature } from 'src/utils/font-file.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { JXL_MIME_TYPE, JXL_VARIANT_FORMAT } from 'src/utils/jxl-variant.js';
import { isLockedPath, isPlainCopyPath, makeWorkDir, withPlainCopy } from 'src/utils/locked-read.js';
import { getLockedOwnerId, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { isLockedRow } from 'src/utils/locked.js';
import { LIBRARY_CARE_FOLDER, isPathWithin } from 'src/utils/media-health-roots.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { isOfficePreviewFile, withOfficePreview } from 'src/utils/office-preview.js';
import {
  OriginalAsset,
  OriginalLocationPolicy,
  OriginalPurpose,
  getOriginalLocationPolicies,
} from 'src/utils/partner-location.js';
import { getPreferences, isTrashReuploadOpen, uploadSkipSince } from 'src/utils/preferences.js';
import { fromChecksum } from 'src/utils/request.js';
import { isFileRootReachable, pathState } from 'src/utils/storage-reach.js';
import { MAX_XMP_BYTES, validateXmp } from 'src/utils/xmp-sidecar.js';

/** How long a finished document PDF may take to download before the response is ended. */
const DOCUMENT_REVIEW_HOLD = 5 * 60 * 1000;

const NIL_ASSET_UUID = '00000000-0000-0000-0000-000000000000';
const SIDECAR_EXTENSION = '.xmp';

export type AssetMediaRedirectResponse = {
  targetSize: AssetMediaSize | 'original';
};

/** FL-980: the thumbnail is being made; the request gets a 202 and a placeholder, and asks again later. */
export class ThumbnailPendingResponse {
  readonly retryAfterSeconds = 2;
}

/** FL-980: a first view waits this long for a thumbnail of an on-demand library before its job takes over. */
const ON_DEMAND_BUDGET_MS = 5000;
/** FL-980: at most this many first-view thumbnails are made at once in this process; the rest go to the job. */
const ON_DEMAND_CONCURRENCY = 4;
let onDemandRenders = 0;
/** FL-2034: how long on-demand thumbnail/preview views buffer before a single batched upsert, and max batch size. */
const ON_DEMAND_VIEW_FLUSH_MS = 10_000;
const ON_DEMAND_VIEW_BATCH_SIZE = 500;
/** FL-2120: how long a visitor is told a new photo is getting ready; one that can't be shown then says so. */
const JUST_ADDED_MS = 15 * 60_000;

/** Internal callers decide privacy and record their receipt in the asset's publication transaction. */
export type AssetUploadPublication = (
  create: (tx: Transaction<DB>, locked: boolean) => Promise<Asset>,
) => Promise<Asset>;

/** FL-813: the 409 an upload gets when its owner deleted the item and asked for it not to be uploaded again. */
export const DELETED_BY_OWNER = 'deleted_by_owner';

/**
 * Where an upload goes; `locked` is the Locked view. `mayLockExisting` is false for a resumable upload a key without
 * asset.update began: whoever finishes it holds no more than that key did.
 */
type UploadDestination = Pick<AssetMediaCreateDto, 'visibility'> & { mayLockExisting?: boolean };

/**
 * The copies an upload locked already, and where it records those it locks, in the transaction that locks them: tried
 * again, it never locks what the owner unlocked since.
 */
type LockedOnce = { done: string[]; record: (tx: Transaction<DB>, ids: string[]) => Promise<unknown> };

type PreparedUploadOriginal = {
  stored: Awaited<ReturnType<PhysicalFileRepository['linkUploadedOriginal']>>;
};

@Injectable()
export class AssetMediaService extends BaseService {
  private readonly pendingPreviewViews = new Map<string, Date>();
  private previewViewFlushTimer?: NodeJS.Timeout;
  private previewViewFlushPromise: Promise<void> = Promise.resolve();

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown(): Promise<void> {
    await this.flushOnDemandPreviewViews();
  }

  /**
   * FL-2034: records that an on-demand asset's thumbnail or preview was served, without issuing a query per tile.
   * Deduplicates repeated views in memory and flushes in one batched upsert on a timer or when the batch fills.
   */
  private recordOnDemandPreviewView(assetId: string): void {
    this.pendingPreviewViews.set(assetId, new Date());
    if (this.pendingPreviewViews.size >= ON_DEMAND_VIEW_BATCH_SIZE) {
      void this.flushOnDemandPreviewViews();
      return;
    }
    if (!this.previewViewFlushTimer) {
      this.previewViewFlushTimer = setTimeout(() => {
        this.previewViewFlushTimer = undefined;
        void this.flushOnDemandPreviewViews();
      }, ON_DEMAND_VIEW_FLUSH_MS);
      this.previewViewFlushTimer.unref();
    }
  }

  async flushOnDemandPreviewViews(): Promise<void> {
    if (this.previewViewFlushTimer) {
      clearTimeout(this.previewViewFlushTimer);
      this.previewViewFlushTimer = undefined;
    }
    if (this.pendingPreviewViews.size === 0) {
      return this.previewViewFlushPromise;
    }
    const batch = this.pendingPreviewViews
      .entries()
      .map(([assetId, viewedAt]) => ({ assetId, viewedAt }))
      .toArray();
    this.pendingPreviewViews.clear();
    const run = this.previewViewFlushPromise.then(async () => {
      try {
        await this.assetRepository.recordPreviewViews(batch);
      } catch (error) {
        this.logger.warn(`Unable to record ${batch.length} on-demand preview view(s): ${error}`);
      }
    });
    this.previewViewFlushPromise = run;
    return run;
  }

  async getUploadAssetIdByChecksum(auth: AuthDto, checksum?: string): Promise<AssetMediaResponseDto | undefined> {
    requireUploadAccess(auth);
    if (auth.sharedLink || !checksum) {
      return undefined;
    }

    const submittedDigest = fromChecksum(checksum);
    const [translated] = await this.forkSchemaRepository.getChecksumTranslations(auth.user.id, [submittedDigest]);
    const effectiveDigest = translated?.checksum ?? submittedDigest;
    await this.partnerOriginRepository.markAddedByOwner(auth.user.id, [effectiveDigest]);

    const filterOptions = this.getDuplicateCheckOptions(auth);
    const matchedAssetId = filterOptions
      ? await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, effectiveDigest, filterOptions)
      : await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, effectiveDigest);

    if (!matchedAssetId) {
      const hiddenMatches = await this.withheldDuplicates(auth, [effectiveDigest]);
      return hiddenMatches.size > 0 ? { id: NIL_ASSET_UUID, status: AssetMediaStatus.DUPLICATE } : undefined;
    }

    const digestList = [effectiveDigest];
    const needsRestore =
      (await this.lostOriginalMatches(auth, digestList)).length > 0 ||
      (await this.trashedMatches(auth, digestList)).length > 0;
    if (needsRestore) {
      return undefined;
    }

    return { id: matchedAssetId, status: AssetMediaStatus.DUPLICATE };
  }

  /**
   * Media health: the owner's assets with these bytes that a re-upload puts right. Their original file is
   * gone, or (FL-1472) it is damaged and its finding asks for a re-upload (`damaged`). Those are not
   * duplicates of a re-upload; the upload restores them. Empty when any match still has a good file
   * (a real duplicate), or for trashed, hidden, external or shared-link matches.
   */
  private async lostOriginalMatches(auth: AuthDto, checksums: Buffer[], { includeHidden = false } = {}) {
    if (auth.sharedLink) {
      return [];
    }
    const options = includeHidden ? undefined : this.getDuplicateCheckOptions(auth);
    const matches = options
      ? await this.assetRepository.getByChecksums(auth.user.id, checksums, options)
      : await this.assetRepository.getByChecksums(auth.user.id, checksums);
    const files = await this.originalFiles(matches);
    if (matches.length === 0 || files.includes('good')) {
      return [];
    }
    return matches
      .map((match, index) => ({ ...match, damaged: files[index] === 'damaged' }))
      .filter((match) => !match.deletedAt && !match.libraryId && !match.isExternal);
  }

  /**
   * What each match's original file is: `gone`, `damaged` (FL-1472: there, but its open finding asks for a
   * re-upload) or `good`.
   */
  private async originalFiles(matches: { id: string; originalPath: string }[]) {
    const exists = await Promise.all(matches.map(({ originalPath }) => this.originalMayExist(originalPath)));
    const there = matches.filter((_, index) => exists[index]).map(({ id }) => id);
    const wanted = there.length > 0 ? await this.assetRepository.getReuploadWanted(there) : new Set<string>();
    return matches.map(({ id }, index) => (exists[index] ? (wanted.has(id) ? 'damaged' : 'good') : 'gone'));
  }

  /**
   * Only "no such file" makes an original lost: a drive that cannot answer right now has not lost it, and
   * neither has a media folder that is not mounted at all (its `.frameleaf` mount file is missing too),
   * which also answers "no such file" for everything under it.
   */
  private async originalMayExist(originalPath: string) {
    if (await this.storageRepository.checkFileExists(originalPath)) {
      return true;
    }
    const state = await pathState(this.storageRepository, originalPath);
    if (state !== 'missing') {
      return true;
    }
    return !(await isFileRootReachable(this.storageRepository, originalPath, []));
  }

  /**
   * FL-556: while the account lets uploads bring photos back from the Trash, its own photos in the Trash
   * with these bytes. Empty when the window is closed, or when a photo outside the Trash already has
   * them (a real duplicate). Photos awaiting removal and photos this session may not see stay put.
   */
  private async trashedMatches(auth: AuthDto, checksums: Buffer[]) {
    if (auth.sharedLink || !isTrashReuploadOpen(getPreferences(await this.userRepository.getMetadata(auth.user.id)))) {
      return [];
    }
    const options = this.getDuplicateCheckOptions(auth);
    const matches = options
      ? await this.assetRepository.getByChecksums(auth.user.id, checksums, options)
      : await this.assetRepository.getByChecksums(auth.user.id, checksums);
    if (matches.some(({ deletedAt }) => !deletedAt)) {
      return [];
    }
    return matches.filter(
      ({ status, libraryId, isExternal }) => status === AssetStatus.Trashed && !libraryId && !isExternal,
    );
  }

  /**
   * FL-813: of these bytes, the ones this account permanently deleted since it asked for deleted items not
   * to be uploaded again, and has not allowed again. Empty while that is off (the default), and for a
   * shared link. Bytes the library still holds, in the Trash included, are never among them, so the FL-556
   * bring-back window and the duplicate answers come first. Another account's deletions never count.
   */
  private async deletedByOwner(auth: AuthDto, checksums: Buffer[]): Promise<Buffer[]> {
    if (auth.sharedLink || checksums.length === 0) {
      return [];
    }
    const since = uploadSkipSince(getPreferences(await this.userRepository.getMetadata(auth.user.id)));
    return since ? this.assetRepository.getUploadSkipped(auth.user.id, checksums, since) : [];
  }

  /**
   * FL-813: an upload of an item on the account's skip list is refused with 409 `deleted_by_owner`, which
   * an app treats as "leave this one out", like FL-296's `icloud_claimed`. Nothing is ever deleted on the
   * device that sent it.
   */
  async refuseDeletedByOwner(auth: AuthDto, checksums: (Buffer | null | undefined)[]): Promise<void> {
    const known = checksums.filter((checksum): checksum is Buffer => !!checksum);
    if ((await this.deletedByOwner(auth, known)).length > 0) {
      throw new ConflictException({ message: DELETED_BY_OWNER, code: DELETED_BY_OWNER });
    }
  }

  /**
   * FL-813: removing the row of an upload that failed half-way is recorded like any removal. It was not the
   * owner's deletion, so those bytes are allowed again at once. FL-2458: also while the option is off, or a check
   * of the drive would take them for a photo that was permanently deleted.
   */
  private async allowFailedUpload(auth: AuthDto, file: UploadFile): Promise<void> {
    if (auth.sharedLink) {
      return;
    }
    await this.assetRepository.allowUploadSkips(auth.user.id, [file.checksum], new Date(0), { includeLocked: true });
  }

  /** FL-813: `refuseDeletedByOwner` for a file that is already here (multipart): a refused file is removed. */
  async refuseDeletedUpload(auth: AuthDto, file: UploadFile, sidecarFile?: UploadFile): Promise<void> {
    try {
      await this.refuseDeletedByOwner(auth, [file.checksum, file.legacyChecksum]);
    } catch (error) {
      await this.jobRepository.queue({
        name: JobName.FileDelete,
        data: { files: [file.originalPath, sidecarFile?.originalPath] },
      });
      throw error;
    }
  }

  /**
   * A re-upload puts a photo back, keeping its albums, faces and history:
   * - FL-556, while the account allows it: a photo in the Trash with these bytes leaves the Trash, and
   *   takes the upload as its file only if its own is gone;
   * - a lost original goes back under the asset it belonged to. Hidden photos (Locked, or hidden by this
   *   session's content settings) are repaired too, but their id is only returned when this session may
   *   see them.
   * `fileUsed` says whether the uploaded file became the photo's original.
   */
  async restoreLostOriginal(auth: AuthDto, dto: AssetMediaCreateDto, file: UploadFile) {
    const checksums = [file.checksum, ...(file.legacyChecksum ? [file.legacyChecksum] : [])];
    for (const asset of await this.trashedMatches(auth, checksums)) {
      let sequenced: string[] = [];
      const [restored] = await this.trashRepository.restoreAll([asset.id], auth, (ids) => {
        sequenced = ids;
      });
      if (!restored) {
        continue;
      }
      // As the Trash's own restore announces it (TrashService.afterChange).
      if (sequenced.length > 0) {
        await this.trashRepository.enqueueLocalEffects();
      } else {
        await this.eventRepository.emit('AssetRestoreAll', { assetIds: [restored], userId: auth.user.id });
      }
      this.logger.log(`Upload brought asset ${restored} back from the Trash`);
      const fileUsed =
        !(await this.originalMayExist(asset.originalPath)) &&
        (await this.restoreOriginalFrom(auth, asset, dto, file, checksums));
      return { id: restored, visible: true, fileUsed };
    }
    const lost = await this.lostOriginalMatches(auth, checksums, { includeHidden: true });
    if (lost.length === 0) {
      return this.restoreOverRepair(auth, file, checksums);
    }
    const isVisible = async (assetId: string) => {
      const options = this.getDuplicateCheckOptions(auth);
      const visible = options ? await this.assetRepository.getByChecksums(auth.user.id, checksums, options) : lost;
      return visible.some(({ id }) => id === assetId);
    };
    // a lost original goes back at once; a damaged one is replaced by Library care, which keeps it beside the copy
    for (const asset of lost) {
      if (!asset.damaged && (await this.restoreOriginalFrom(auth, asset, dto, file, checksums))) {
        return { id: asset.id, visible: await isVisible(asset.id), fileUsed: true };
      }
    }
    const damaged = lost.find(({ damaged }) => damaged);
    if (damaged) {
      await this.queuePutBack(auth, damaged.id, file);
      return { id: damaged.id, visible: await isVisible(damaged.id), fileUsed: true };
    }
  }

  /**
   * FL-1472: the true original of a photo Library care repaired, which no longer has these bytes as its checksum.
   * Library care puts it back in the repair's place. A photo this session may not see answers as hidden.
   */
  private async restoreOverRepair(auth: AuthDto, file: UploadFile, checksums: Buffer[]) {
    if (auth.sharedLink) {
      return;
    }
    if (!file.legacyChecksum && (await this.assetRepository.hasSha1OnlyRepairs(auth.user.id))) {
      // a SHA-1 photo repaired with no SHA-256 of its original on record matches only by SHA-1: hash for it, which
      // is only ever done for an owner who has such a repair
      checksums = [...checksums, (await this.cryptoRepository.hashFileDigests(file.originalPath)).sha1];
    }
    // a Locked photo is repaired too, as a lost one is; its id is only answered when this session may see it
    const id = await this.assetRepository.getRepairedByOriginal(auth.user.id, checksums, {
      lockedOwnerId: auth.user.id,
    });
    if (!id) {
      return;
    }
    await this.queuePutBack(auth, id, file);
    // this very photo, as this session may see it: another repaired photo with the same original never answers for it
    const visible =
      (await this.assetRepository.getRepairedByOriginal(
        auth.user.id,
        checksums,
        this.getDuplicateCheckOptions(auth) ?? {},
      )) === id;
    return { id, visible, fileUsed: true };
  }

  /**
   * FL-1472: Library care's job owns the upload from here, and removes it once it is done with it. The upload moves
   * into the owner's hidden Library care folder first, which neither an upload's clean-up nor the search for
   * untracked files ever touches, so it is there when the job runs.
   */
  private async queuePutBack(auth: AuthDto, id: string, file: UploadFile) {
    const pending = path.join(
      path.dirname(StorageCore.getNestedPath(StorageFolder.Upload, auth.user.id, id)),
      LIBRARY_CARE_FOLDER,
      `${id}-pending-${this.cryptoRepository.randomUUID()}${path.extname(file.originalPath).toLowerCase()}`,
    );
    this.storageRepository.mkdirSync(path.dirname(pending));
    await this.storageRepository.rename(file.originalPath, pending);
    try {
      const device = await this.uploadingDevice(auth);
      await this.jobRepository.queue({
        name: JobName.MediaHealthPutBackUpload,
        data: { id, path: pending, ...(device && { device }) },
      });
    } catch (error) {
      // no job owns it, so the upload goes back where the upload's own clean-up finds it
      await this.storageRepository
        .rename(pending, file.originalPath)
        .catch((moveError) => this.logger.warn(`Could not move ${pending} back after queueing failed: ${moveError}`));
      throw error;
    }
    this.logger.log(`Upload for asset ${id} queued to take its damaged or repaired file's place`);
  }

  /** FL-1472: the owner's repaired photo whose true original has these bytes, if any (the repair is still in place). */
  async repairedPhotoFor(ownerId: string, checksums: Buffer[]): Promise<{ id: string } | undefined> {
    // the owner's own Locked photos too: only the owner's work asks, never a session that may not see them
    const id = await this.assetRepository.getRepairedByOriginal(ownerId, checksums, { lockedOwnerId: ownerId });
    return id ? { id } : undefined;
  }

  /**
   * FL-1472: whether this session may see the photo an upload put its bytes back under. An upload whose put-back is
   * still queued has no checksum match to prove it by yet. A shared link never sees one, as it never probes.
   */
  async canSeeUploadResult(auth: AuthDto, assetId: string): Promise<boolean> {
    if (auth.sharedLink) {
      return false;
    }
    // without options a session still never sees Locked media: the repository's default leaves it out
    return this.assetRepository.isVisibleToUploader(auth.user.id, assetId, this.getDuplicateCheckOptions(auth) ?? {});
  }

  /**
   * FL-1472: whether a copy of these bytes would put one of the owner's photos right: its original is lost, damaged
   * and its finding asks for a re-upload, or repaired. Hidden photos count, as `restoreLostOriginal` repairs them too.
   */
  async needsOriginal(auth: AuthDto, { checksum, legacyChecksum }: { checksum: Buffer; legacyChecksum?: Buffer }) {
    const checksums = [checksum, ...(legacyChecksum ? [legacyChecksum] : [])];
    return (
      (await this.lostOriginalMatches(auth, checksums, { includeHidden: true })).length > 0 ||
      (!auth.sharedLink &&
        !!(await this.assetRepository.getRepairedByOriginal(auth.user.id, checksums, { lockedOwnerId: auth.user.id })))
    );
  }

  /**
   * FL-1472: an importer's verified copy of a photo the library already has goes back under it when its original is
   * lost or damaged (`restoreLostOriginal`). The copy is removed when no photo took it.
   */
  async restoreFromCopy(auth: AuthDto, dto: AssetMediaCreateDto, file: UploadFile) {
    const restored = await this.restoreLostOriginal(auth, dto, file);
    if (!restored?.fileUsed) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [file.originalPath] } });
    }
    return restored;
  }

  /** What the history calls the device that uploaded: its session's model, else its system. */
  private async uploadingDevice(auth: AuthDto): Promise<string | undefined> {
    if (!auth.session) {
      return;
    }
    const sessionId = auth.session.id;
    const session = (await this.sessionRepository.getByUserId(auth.user.id)).find(({ id }) => id === sessionId);
    // only a phone or tablet is the phone that was asked
    return (session && isPhoneSession(session) && phoneName(session)) || undefined;
  }

  /** FL-1459: where an upload came from, for its run: its session's phone or computer, else the app or shared link. */
  private async uploadOrigin(auth: AuthDto): Promise<{ origin: RunOrigin; label: string | null }> {
    if (auth.sharedLink) {
      return { origin: 'link', label: null };
    }
    if (auth.session) {
      const sessionId = auth.session.id;
      const session = (await this.sessionRepository.getByUserId(auth.user.id)).find(({ id }) => id === sessionId);
      return {
        origin: session && isPhoneSession(session) ? 'phone' : 'computer',
        label: (session && phoneName(session)) || null,
      };
    }
    if (auth.oauthApp) {
      return { origin: 'client', label: auth.oauthApp.clientName };
    }
    const key = auth.apiKey ? await this.apiKeyRepository.getById(auth.user.id, auth.apiKey.id) : undefined;
    return { origin: 'client', label: key?.name ?? null };
  }

  private async restoreOriginalFrom(
    auth: AuthDto,
    asset: { id: string; originalPath: string },
    dto: AssetMediaCreateDto,
    file: UploadFile,
    checksums: Buffer[],
  ) {
    const sha1 = file.legacyChecksum ?? (await this.cryptoRepository.hashFileDigests(file.originalPath)).sha1;
    const device = await this.uploadingDevice(auth);
    const restored = await this.physicalFileRepository.restoreLostOriginal({
      assetId: asset.id,
      expectedOriginalPath: asset.originalPath,
      originalPath: file.originalPath,
      sha1,
      sha256: checksums[0],
      sizeInBytes: file.size,
      reason: 'restored_by_upload',
      // FL-1337: the upload is the true original, so the history gets no undo
      finding: {
        evidence: { fixState: 'found-again' },
        steps: [
          ...(device ? [{ step: 'asked-phones' as const, outcome: 'ok' as const, facts: { device } }] : []),
          { step: 'put-back', outcome: 'ok' },
        ],
      },
    });
    if (restored) {
      await this.storageRepository.utimes(file.originalPath, new Date(), new Date(dto.fileModifiedAt));
      // FL-1983: the sidecar check leads to metadata and the storage template move, which then queues the thumbnails
      // and the video encode; a thumbnail job queued beside it would queue the encode on the path about to move
      await this.jobRepository.queueAll([{ name: JobName.SidecarCheck, data: { id: asset.id, source: 'upload' } }]);
      this.logger.log(`Upload restored the lost original of asset ${asset.id}`);
    }
    return restored;
  }

  canUploadFile(request: UploadRequest): true {
    const validatedAuth = requireUploadAccess(request.auth);
    const candidateName = request.body.filename || request.file.originalName;

    if (request.fieldName === UploadFieldName.ASSET_DATA) {
      requireUploadsNotPaused(validatedAuth);
      const isDesignUpload =
        request.body.libraryScope === LibraryScope.Design &&
        (mimeTypes.isFont(candidateName) || (!request.auth?.sharedLink && request.body.publication === undefined));
      if (mimeTypes.isAsset(candidateName) || isDesignUpload) {
        return true;
      }
    } else if (request.fieldName === UploadFieldName.SIDECAR_DATA) {
      if (mimeTypes.isSidecar(request.file.originalName)) {
        return true;
      }
    } else if (request.fieldName === UploadFieldName.PROFILE_DATA && mimeTypes.isProfile(candidateName)) {
      return true;
    }

    const rejectedName = request.fieldName === UploadFieldName.SIDECAR_DATA ? request.file.originalName : candidateName;
    this.logger.error(`Unsupported file type ${rejectedName}`);
    throw new BadRequestException(`Unsupported file type ${rejectedName}`);
  }

  getUploadFilename(request: UploadRequest): string {
    requireUploadAccess(request.auth);
    const sourceName = request.body.filename || request.file.originalName;
    const extensionByField: Record<UploadFieldName, string> = {
      [UploadFieldName.ASSET_DATA]: mimeTypes.uploadExtension(sourceName),
      [UploadFieldName.SIDECAR_DATA]: SIDECAR_EXTENSION,
      [UploadFieldName.PROFILE_DATA]: getFilenameExtension(sourceName),
    };
    return sanitize(`${request.file.uuid}${extensionByField[request.fieldName]}`);
  }

  getUploadFolder(request: UploadRequest): string {
    const validatedAuth = requireUploadAccess(request.auth);
    const targetDirectory =
      request.fieldName === UploadFieldName.PROFILE_DATA
        ? StorageCore.getFolderLocation(StorageFolder.Profile, validatedAuth.user.id)
        : StorageCore.getNestedFolder(StorageFolder.Upload, validatedAuth.user.id, request.file.uuid);

    this.storageRepository.mkdirSync(targetDirectory);
    return targetDirectory;
  }

  async onUploadError(request: AuthRequest, file: Express.Multer.File): Promise<void> {
    const uploadRequest = asUploadRequest(request, file);
    const failedPath = `${this.getUploadFolder(uploadRequest)}/${this.getUploadFilename(uploadRequest)}`;
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [failedPath] } });
  }

  /**
   * FL-939: attaches a sidecar to a photo, or replaces the one it has. A sidecar the photo has to itself is replaced
   * where it is (FL-2140), so it stays beside the photo and later edits go to it. The storage move cannot do that:
   * it never puts a sidecar onto another file. Otherwise (no sidecar yet, one in a read-only library or one another
   * photo uses) the photo is linked to a new file in the upload folder, which the storage template files.
   */
  async replaceSidecar(auth: AuthDto, id: string, data: Buffer, useFileValues: boolean): Promise<void> {
    if (auth.sharedLink) throw new ForbiddenException('Only the owner can replace a sidecar');
    const check = (asset: Awaited<ReturnType<AssetRepository['getById']>>) => {
      if (!asset || asset.ownerId !== auth.user.id || asset.deletedAt || isLockedRow(asset)) {
        throw new ForbiddenException('Only the owner of an unlocked asset can replace its sidecar');
      }
      if (asset.type !== AssetType.Image || asset.isOffline) {
        throw new BadRequestException('An XMP sidecar requires an available photo');
      }
      return asset;
    };
    check(await this.assetRepository.getById(id));
    validateXmp(data);
    const uploadRoot = path.resolve(StorageCore.getFolderLocation(StorageFolder.Upload, auth.user.id));
    const directory = path.resolve(StorageCore.getNestedFolder(StorageFolder.Upload, auth.user.id, id));
    const next = path.resolve(directory, `${id}-${randomUUID()}.xmp`);
    const backup = `${next}.bak`;
    if (
      !directory.startsWith(`${uploadRoot}${path.sep}`) ||
      !next.startsWith(`${directory}${path.sep}`) ||
      !backup.startsWith(`${directory}${path.sep}`)
    ) {
      throw new BadRequestException('Invalid sidecar upload path');
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(next, data, { flag: 'wx' });
    let staged: string | null = null;
    let placedAt: string | undefined;
    try {
      const tags = useFileValues ? await this.metadataRepository.readTags(next) : {};
      const properties: LockableProperty[] = [];
      if ('Description' in tags || 'ImageDescription' in tags) properties.push('description');
      if ('DateTimeOriginal' in tags || 'CreateDate' in tags) properties.push('dateTimeOriginal', 'timeZone');
      if ('GPSLatitude' in tags && 'GPSLongitude' in tags)
        properties.push('latitude', 'longitude', 'city', 'state', 'country');
      if ('Rating' in tags) properties.push('rating');
      if (['TagsList', 'HierarchicalSubject', 'Subject', 'Keywords'].some((key) => key in tags))
        properties.push('tags');
      const creditFields: Record<string, string[]> = {
        title: ['Title', 'ObjectName', 'XPTitle'],
        artist: ['Creator', 'Artist', 'ByLine'],
        copyright: ['Rights', 'Copyright', 'CopyrightNotice'],
      };
      for (const property of lockableProperties) {
        if (creditFields[property]?.some((key) => key in tags)) properties.push(property);
      }

      await this.databaseRepository.withAssetSidecarLock(id, async (tx) => {
        const assets = new AssetRepository(tx);
        let asset = check(await assets.getById(id, { files: true }));
        let current = getAssetFiles(asset.files ?? []).sidecarFile?.path;
        // a storage move holds this lock: once it is ours, the sidecar stays where its row says it is
        for (let locked: string | undefined; current && current !== locked;) {
          await lockFilePath(tx, current);
          locked = current;
          asset = check(await assets.getById(id, { files: true }));
          current = getAssetFiles(asset.files ?? []).sidecarFile?.path;
        }
        if (current) await copyFile(current, backup);
        if (current && (await this.canReplaceInPlace(asset, current, tx))) {
          staged = await this.stageSidecar(next, current);
        }
        if (!staged) await assets.upsertFile({ assetId: id, path: next, type: AssetFileType.Sidecar }, tx);
        if (properties.length > 0) await assets.unlockProperties(id, properties, tx);
        await this.jobRepository.queueInTransaction(tx, {
          name: JobName.AssetExtractMetadata,
          data: { id, replacementSidecar: next },
        });
        if (staged) {
          // last, so anything that failed before it left the old sidecar in place
          await rename(staged, current!);
          placedAt = current;
        }
      });
    } catch (error) {
      if (staged) await rm(staged, { force: true });
      const isRestored = !placedAt || (await this.putSidecarBack(id, data, backup));
      // Once published, a retry must never remove bytes the asset references.
      const current = await this.assetRepository.getById(id, { files: true });
      if (current && getAssetFiles(current.files ?? []).sidecarFile?.path !== next) {
        await Promise.all([rm(next, { force: true }), ...(isRestored ? [rm(backup, { force: true })] : [])]);
      }
      throw error;
    }
    if (placedAt) await rm(next, { force: true });
  }

  /** FL-2140: whether the photo's sidecar at `sidecar` is its own to write over. */
  private async canReplaceInPlace(
    asset: { id: string; ownerId: string; originalPath: string; physicalOriginalFileId?: string | null },
    sidecar: string,
    tx: Transaction<DB>,
  ): Promise<boolean> {
    const own = await new AssetRepository(tx).getOwnSidecar(asset.id, sidecar, sidecar, tx);
    if (!own) {
      return false;
    }
    const { dir, name } = path.parse(asset.originalPath);
    if (sidecar === `${asset.originalPath}.xmp` || sidecar === path.join(dir, `${name}.xmp`)) {
      // beside an original kept for another photo, the sidecar is that photo's
      return (
        !own.isLibraryReadOnly &&
        (!asset.physicalOriginalFileId ||
          (await this.physicalFileRepository.isOriginalCanonical(asset.id, asset.physicalOriginalFileId, tx)))
      );
    }
    return (
      !own.isLibraryReadOnly ||
      isPathWithin(StorageCore.getFolderLocation(StorageFolder.Upload, asset.ownerId), sidecar)
    );
  }

  /** Copies the new sidecar beside the one it replaces, or returns null where that folder cannot be written. */
  private async stageSidecar(next: string, sidecar: string): Promise<string | null> {
    const staged = getStagedMovePath(sidecar, randomUUID());
    try {
      const { mode } = await stat(sidecar);
      await copyFile(next, staged, constants.COPYFILE_EXCL);
      await chmod(staged, mode & 0o777);
      await this.storageRepository.syncFile(staged);
      return staged;
    } catch (error) {
      await rm(staged, { force: true });
      if (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        this.logger.warn(`Unable to replace ${sidecar} where it is: ${error}`);
        return null;
      }
      throw error;
    }
  }

  /** The change was not saved after the new sidecar was placed. Whether the old one is the photo's again. */
  private async putSidecarBack(id: string, data: Buffer, backup: string): Promise<boolean> {
    try {
      return await this.databaseRepository.withAssetSidecarLock(id, async (tx) => {
        const asset = await new AssetRepository(tx).getById(id, { files: true });
        const sidecar = getAssetFiles(asset?.files ?? []).sidecarFile?.path;
        if (!sidecar) return false;
        await lockFilePath(tx, sidecar);
        const staged = (await readFile(sidecar)).equals(data) ? await this.stageSidecar(backup, sidecar) : null;
        if (!staged) {
          // written to since, or its folder turned read-only: both versions stay
          this.logger.warn(`Keeping ${sidecar}; the former sidecar of asset ${id} is at ${backup}`);
          return false;
        }
        await rename(staged, sidecar);
        return true;
      });
    } catch (error) {
      this.logger.error(`Unable to put the former sidecar of asset ${id} back; it is kept at ${backup}: ${error}`);
      return false;
    }
  }

  /** Upload policy and asset values shared by multipart and verified resumable publication. */
  async prepareUploadAsset(auth: AuthDto, dto: AssetMediaCreateDto, file: UploadFile) {
    await this.requireAccess({
      auth,
      permission: Permission.AssetUpload,
      // do not need an id here, but the interface requires it
      ids: [auth.user.id],
    });

    requireUploadsNotPaused(auth);
    this.requireQuota(auth, file.size);
    await this.requireUploadLimit(auth);
    // A shared link uploads as its owner, so what only the owner decides is left out: a visitor may not name
    // another of the owner's videos, or choose its visibility.
    const visibility = auth.sharedLink ? undefined : dto.visibility;
    if (
      mimeTypes.isBoardOriginal(file.originalPath) &&
      (dto.libraryScope !== LibraryScope.Design || auth.sharedLink || dto.livePhotoVideoId)
    ) {
      throw new BadRequestException(`Unsupported file type ${dto.filename || file.originalName}`);
    }
    if (mimeTypes.isFont(file.originalPath)) {
      // FL-1359: fonts live in Boards only, and the file must be the font type its name says.
      const head = await this.storageRepository.readFile(file.originalPath, { buffer: Buffer.alloc(8), length: 8 });
      if (dto.libraryScope !== LibraryScope.Design || !hasFontSignature(head, file.originalPath)) {
        throw new BadRequestException(`Unsupported file type ${dto.filename || file.originalName}`);
      }
    }

    return {
      asset: {
        ownerId: auth.user.id,
        libraryId: null,

        checksum: file.checksum,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
        originalPath: file.originalPath,

        fileCreatedAt: dto.fileCreatedAt,
        fileModifiedAt: dto.fileModifiedAt,
        localDateTime: dto.fileCreatedAt,

        type: mimeTypes.assetType(file.originalPath),
        isFavorite: auth.sharedLink ? false : dto.isFavorite,
        libraryScope: dto.libraryScope ?? LibraryScope.Personal,
        duration: dto.duration || null,
        // `locked` is a lock record, never a stored visibility (FL-34): an upload into the Locked view
        // is stored on the timeline and locked in the same transaction, so nothing lists it unlocked
        visibility: visibility && visibility !== AssetVisibility.Locked ? visibility : AssetVisibility.Timeline,
        livePhotoVideoId: auth.sharedLink ? undefined : dto.livePhotoVideoId,
        originalFileName: dto.filename || file.originalName,
      },
      lock:
        visibility === AssetVisibility.Locked ? { reason: AssetLockReason.Marked, lockedBy: auth.user.id } : undefined,
    };
  }

  private uploadOriginalChecks(assetId: string, file: UploadFile) {
    const checks = storedCopyChecks(
      this.storageRepository,
      this.cryptoRepository,
      { checksum: file.checksum, sizeInBytes: file.size },
      (path) => this.logger.warn(`Upload ${assetId} keeps its own file: the stored copy at ${path} holds other bytes`),
    );
    return {
      ...checks,
      // A sealed Locked file cannot stand in for a plaintext upload, including one sealed meanwhile.
      verify: async (path: string) => ((await isLockedPath(path)) ? null : checks.verify(path)),
    };
  }

  /** Post-publication ingestion is retried against the recorded asset, never another creation. */
  async finishUploadAsset(
    auth: AuthDto,
    dto: AssetMediaCreateDto,
    file: UploadFile,
    asset: Asset,
    sidecarFile?: UploadFile,
    options: {
      preparedFile?: boolean;
      preparedOriginal?: PreparedUploadOriginal;
      quotaCharged?: boolean;
      ingestion?: { resourceId: string; token: string; ownerId: string };
      checkIngestion?: () => Promise<void>;
      /** FL-1478: an importer names itself; otherwise the upload's own session, app or link does. */
      origin?: { origin: RunOrigin; label: string | null };
    } = {},
  ) {
    if (options.quotaCharged && !options.ingestion) {
      throw new BadRequestException('Durable ingestion claim is required');
    }
    await options.checkIngestion?.();

    const modifiedTimestamp = new Date(dto.fileModifiedAt);
    if (!options.quotaCharged && !auth.sharedLink && dto.metadata?.length) {
      await this.assetRepository.upsertMetadata(asset.id, dto.metadata);
    }

    if (sidecarFile) {
      await this.assetRepository.upsertFile({
        assetId: asset.id,
        path: sidecarFile.originalPath,
        type: AssetFileType.Sidecar,
      });
      await this.storageRepository.utimes(sidecarFile.originalPath, new Date(), modifiedTimestamp);
    }

    if (!options.preparedFile && !options.preparedOriginal) {
      await this.storageRepository.utimes(file.originalPath, new Date(), modifiedTimestamp);
    }

    if (!options.quotaCharged && !options.preparedOriginal) {
      await this.assetRepository.upsertExif({
        exif: { assetId: asset.id, fileSizeInByte: file.size, ...(dto.timeZone && { timeZone: dto.timeZone }) },
        lockedPropertiesBehavior: 'override',
      });
    }

    const expectedFile = { checksum: file.checksum, sizeInBytes: file.size };
    const linkedOriginal = options.preparedOriginal
      ? options.preparedOriginal.stored
      : await this.physicalFileRepository.linkUploadedOriginal(asset.id, expectedFile, {
          ...this.uploadOriginalChecks(asset.id, file),
          untrash: (from, to) => moveFileWithin(this.storageRepository, from, to),
          ...(options.quotaCharged && { ingestion: options.ingestion }),
        });

    if (linkedOriginal?.linked) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [file.originalPath] } });
      asset.originalPath = linkedOriginal.physicalFile.path;
    }
    if (linkedOriginal) {
      asset.physicalOriginalFileId = linkedOriginal.physicalFile.id;
    }

    if (!options.quotaCharged && file.legacyChecksum) {
      await this.forkSchemaRepository.recordAssetChecksums({
        assetId: asset.id,
        sha1: file.legacyChecksum,
        sha256: file.checksum,
        sizeInBytes: file.size,
        path: asset.originalPath,
        source: 'upload',
      });
    }

    await options.checkIngestion?.();
    const originMeta = options.origin ?? (await this.uploadOrigin(auth));
    await this.jobRepository.queueUpload(
      { name: JobName.AssetExtractMetadata, data: { id: asset.id, source: 'upload' } },
      {
        ownerId: asset.ownerId,
        ...originMeta,
        count: asset.visibility === AssetVisibility.Hidden ? 0 : 1,
      },
    );

    if (auth.sharedLink) {
      await this.addToSharedLink(auth.sharedLink, asset.id, dto.uploaderName);
    }

    await options.checkIngestion?.();
    await this.eventRepository.emit('AssetCreate', { asset, file: options.quotaCharged ? undefined : file });
  }

  async uploadAsset(
    auth: AuthDto,
    dto: AssetMediaCreateDto,
    file: UploadFile,
    sidecarFile?: UploadFile,
    publication?: AssetUploadPublication,
    origin?: { origin: RunOrigin; label: string | null },
  ): Promise<AssetMediaResponseDto> {
    let createdAsset: Asset | undefined;
    try {
      if (publication && (sidecarFile || dto.livePhotoVideoId)) {
        throw new BadRequestException('Guarded publication requires an independent original without a sidecar');
      }
      if (sidecarFile) {
        if (sidecarFile.size > MAX_XMP_BYTES) {
          throw new BadRequestException('An XMP sidecar is limited to 1 MiB');
        }
        validateXmp(await readFile(sidecarFile.originalPath));
      }

      const prepared = await this.prepareUploadAsset(auth, dto, file);
      if (publication) {
        const published = await this.publishGuardedUpload(auth, dto, file, prepared, publication);
        createdAsset = published.asset;
        await this.finishUploadAsset(auth, dto, file, createdAsset, undefined, {
          preparedOriginal: published.preparedOriginal,
          origin,
        });
        return { id: createdAsset.id, status: AssetMediaStatus.CREATED };
      }

      const candidateChecksums = [file.checksum, ...(file.legacyChecksum ? [file.legacyChecksum] : [])];
      await this.requireMayLockDuplicates(auth, dto, candidateChecksums);

      const restored = await this.restoreLostOriginal(auth, dto, file);
      if (restored) {
        await this.partnerOriginRepository.markAddedByOwner(auth.user.id, candidateChecksums);
        const discardPaths = [...(restored.fileUsed ? [] : [file.originalPath]), sidecarFile?.originalPath].filter(
          (item): item is string => Boolean(item),
        );
        if (discardPaths.length > 0) {
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: discardPaths } });
        }
        await this.lockExistingCopy(auth, dto, restored.id);
        return restored.visible
          ? { id: restored.id, status: AssetMediaStatus.CREATED }
          : { id: NIL_ASSET_UUID, status: AssetMediaStatus.DUPLICATE };
      }

      if (file.legacyChecksum) {
        await this.lockUploadedDuplicates(auth, dto, [file.legacyChecksum]);
      }

      if (prepared.asset.livePhotoVideoId) {
        const published = await this.assetRepository.createLivePhotoUpload(prepared.asset, prepared.lock);
        createdAsset = published.asset;
        if (published.lockedIds.length > 0) {
          await this.afterAssetsLocked(published.lockedIds);
        }
        if (published.hiddenId) {
          await this.eventRepository.emit('AssetHide', { assetId: published.hiddenId, userId: auth.user.id });
        }
      } else {
        createdAsset = auth.sharedLink
          ? await this.assetRepository.create(prepared.asset, prepared.lock, undefined, 'shared-link')
          : await this.assetRepository.create(prepared.asset, prepared.lock);
      }

      await this.finishUploadAsset(auth, dto, file, createdAsset, sidecarFile, { origin });
      return { id: createdAsset.id, status: AssetMediaStatus.CREATED };
    } catch (error: any) {
      return this.handleUploadFailure(auth, dto, file, sidecarFile, createdAsset, error);
    }
  }

  private async publishGuardedUpload(
    auth: AuthDto,
    dto: AssetMediaCreateDto,
    file: UploadFile,
    prepared: Awaited<ReturnType<AssetMediaService['prepareUploadAsset']>>,
    publication: AssetUploadPublication,
  ): Promise<{ asset: Asset; preparedOriginal: PreparedUploadOriginal }> {
    const assetId = this.cryptoRepository.randomUUID();
    const expected = { checksum: file.checksum, sizeInBytes: file.size };
    const checks = this.uploadOriginalChecks(assetId, file);
    await this.storageRepository.utimes(file.originalPath, new Date(), new Date(dto.fileModifiedAt));
    const proof = await this.physicalFileRepository.proveStoredCopy(assetId, expected, checks.verify);
    let preparedOriginal: PreparedUploadOriginal | undefined;

    const published = await publication(async (tx, locked) => {
      const created = await this.assetRepository.create(
        { ...prepared.asset, id: assetId },
        prepared.lock ?? (locked ? { reason: AssetLockReason.Marked, lockedBy: auth.user.id } : undefined),
        tx,
      );
      await this.assetRepository.upsertExif(
        {
          exif: { assetId: created.id, fileSizeInByte: file.size, ...(dto.timeZone && { timeZone: dto.timeZone }) },
          lockedPropertiesBehavior: 'override',
        },
        tx,
      );
      preparedOriginal = {
        stored: await this.physicalFileRepository.linkUploadedOriginal(created.id, expected, checks, {
          transaction: tx,
          proof,
        }),
      };
      return created;
    });

    if (!preparedOriginal || published.id !== assetId) {
      // the caller learns of the row only from the return value, so one that was published is removed here
      await this.assetRepository.remove({ id: published.id });
      throw new InternalServerErrorException('Upload was not published');
    }

    return { asset: published, preparedOriginal };
  }

  private async handleUploadFailure(
    auth: AuthDto,
    dto: AssetMediaCreateDto,
    file: UploadFile,
    sidecarFile: UploadFile | undefined,
    createdAsset: Asset | undefined,
    error: any,
  ): Promise<AssetMediaResponseDto> {
    const isChecksumConflict = isAssetChecksumConstraint(error);
    if (createdAsset && !isChecksumConflict) {
      await this.assetRepository.remove({ id: createdAsset.id });
      await this.allowFailedUpload(auth, file).catch((allowError: unknown) => {
        this.logger.warn(`A failed upload could not be kept off the skip list: ${String(allowError)}`);
      });
    }

    await this.jobRepository.queue({
      name: JobName.FileDelete,
      data: { files: [file.originalPath, sidecarFile?.originalPath] },
    });

    if (!isChecksumConflict) {
      this.logger.error(`Error uploading file ${error}`, error?.stack);
      throw error;
    }

    if (!auth.sharedLink) {
      await this.partnerOriginRepository.markAddedByOwner(auth.user.id, [file.checksum]);
    }

    const filterOptions = this.getDuplicateCheckOptions(auth);
    const existingId = filterOptions
      ? await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, file.checksum, filterOptions)
      : await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, file.checksum);
    await this.lockUploadedDuplicates(auth, dto, [file.checksum]);

    if (!existingId) {
      if (auth.hideNsfwAssets || (await this.isWithheldLockedDuplicate(auth, file.checksum))) {
        this.logger.debug('Duplicate asset upload rejected while the existing asset is hidden');
        return { status: AssetMediaStatus.DUPLICATE, id: NIL_ASSET_UUID };
      }
      this.logger.error('Error locating duplicate for checksum constraint');
      throw new InternalServerErrorException();
    }

    if (auth.sharedLink) {
      await this.addToSharedLink(auth.sharedLink, existingId, dto.uploaderName);
    }

    this.logger.debug(`Duplicate asset upload rejected: existing asset ${existingId}`);
    return { status: AssetMediaStatus.DUPLICATE, id: existingId };
  }

  /**
   * FL-1852: an upload into Locked whose bytes the owner's library already holds locks every such copy, exactly as Move
   * to Locked does (the owner's own lock, with its stack and live photo). Session rules decide what the answer may name,
   * never whether the copy is locked: a lock only hides. A shared link's upload never locks anything, and a copy in
   * the Trash stays as it is. `checksums` also holds the SHA-1 a copy from before SHA-256 is stored under.
   */
  async lockUploadedDuplicates(
    auth: AuthDto,
    dto: UploadDestination,
    checksums: Buffer[],
    once?: LockedOnce,
  ): Promise<void> {
    await this.lockCopies(auth, dto, await this.findUploadedCopies(auth, dto, checksums), once);
  }

  /** `lockUploadedDuplicates` for a copy the upload is known to have put back. */
  async lockExistingCopy(auth: AuthDto, dto: UploadDestination, assetId: string, once?: LockedOnce): Promise<void> {
    await this.lockCopies(auth, dto, [assetId], once);
  }

  /** FL-1036: companions added to a photo that is Locked and encrypted are encrypted now, not by the hourly sweep. */
  async sealCompanions(assetId: string): Promise<void> {
    await this.queueLockedSeal([assetId]);
  }

  private async lockCopies(auth: AuthDto, dto: UploadDestination, copies: string[], once?: LockedOnce) {
    const ids: string[] = [];
    for (const id of copies) {
      if (!once?.done.includes(id) && (await this.mustLockCopy(auth, dto, id))) {
        ids.push(id);
      }
    }
    if (ids.length === 0) {
      return;
    }
    // FL-326: locking a partner copy makes its visibility the owner's; copies of it follow, as in `AssetService.lock`
    await this.lockAssetsAs(
      auth.user.id,
      ids,
      (visibilityIds) =>
        recordAssetEdit(
          { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
          auth.user.id,
          visibilityIds,
          [AssetOriginField.Visibility],
        ),
      once && ((tx) => once.record(tx, ids)),
    );
  }

  /**
   * FL-1852: the answer to an upload its checksum header named as a duplicate, once it was received and its form is
   * valid. Nothing when the bytes are not what the header said, or the duplicate is gone: it is an ordinary upload then.
   */
  async answerReceivedDuplicate(
    auth: AuthDto,
    dto: AssetMediaCreateDto,
    file: UploadFile,
    header: string,
    sidecarFile?: UploadFile,
  ): Promise<AssetMediaResponseDto | undefined> {
    const named = fromChecksum(header);
    const checksums = [file.checksum, ...(file.legacyChecksum ? [file.legacyChecksum] : [])];
    if (checksums.every((checksum) => !checksum.equals(named))) {
      return;
    }
    try {
      // before the lock, after which a session that has not unlocked could no longer be told the id it may see now
      const answer = await this.getUploadAssetIdByChecksum(auth, header);
      if (!answer) {
        return;
      }
      await this.lockUploadedDuplicates(auth, dto, checksums);
      await this.discardUpload(file, sidecarFile);
      return answer;
    } catch (error) {
      await this.discardUpload(file, sidecarFile);
      throw error;
    }
  }

  private async discardUpload(file: UploadFile, sidecarFile?: UploadFile) {
    await this.jobRepository.queue({
      name: JobName.FileDelete,
      data: { files: [file.originalPath, sidecarFile?.originalPath] },
    });
  }

  /**
   * FL-1852: refuses an upload into Locked whose key may not lock the photo it matches, before anything is put back
   * or changed: a copy in the library, or one these bytes would bring back from the Trash or restore.
   */
  async requireMayLockDuplicates(auth: AuthDto, dto: UploadDestination, checksums: Buffer[]): Promise<void> {
    if (auth.sharedLink || dto.visibility !== AssetVisibility.Locked || this.mayLockExisting(auth, dto)) {
      return;
    }
    const trashed = await this.trashedMatches(auth, checksums);
    const repaired = await this.repairedPhotoFor(auth.user.id, checksums);
    if (trashed.length > 0) {
      throw this.mayNotLock();
    }
    for (const id of [...(await this.findUploadedCopies(auth, dto, checksums)), ...(repaired ? [repaired.id] : [])]) {
      await this.mustLockCopy(auth, dto, id);
    }
  }

  /** What `x-frameleaf-checksum` names: the digest sent, and the SHA-256 recorded for it when it is a SHA-1. */
  private async uploadChecksums(auth: AuthDto, header: string): Promise<Buffer[]> {
    const submitted = fromChecksum(header);
    const translations = await this.forkSchemaRepository.getChecksumTranslations(auth.user.id, [submitted]);
    return [submitted, ...translations.map(({ checksum }) => checksum)];
  }

  /** The size in bytes of the owner's copy a checksum header names, if it is known. */
  async getUploadDuplicateSize(auth: AuthDto, header: string): Promise<number | undefined> {
    const [copy] = await this.assetRepository.getByChecksums(auth.user.id, await this.uploadChecksums(auth, header), {
      lockedOwnerId: auth.user.id,
    });
    const asset = copy && (await this.assetRepository.getById(copy.id, { exifInfo: true }));
    return Number(asset?.exifInfo?.fileSizeInByte) || undefined;
  }

  private async findUploadedCopies(auth: AuthDto, dto: UploadDestination, checksums: Buffer[]): Promise<string[]> {
    if (auth.sharedLink || dto.visibility !== AssetVisibility.Locked) {
      return [];
    }
    const copies = await this.assetRepository.getByChecksums(auth.user.id, checksums, { lockedOwnerId: auth.user.id });
    return copies.filter(({ deletedAt }) => !deletedAt).map(({ id }) => id);
  }

  private mayNotLock() {
    return new ForbiddenException(`Missing required permission: ${Permission.AssetUpdate}`);
  }

  /** The upload's own route asks for asset.upload only; locking a photo already in the library needs asset.update. */
  mayLockExisting(auth: AuthDto, dto: UploadDestination): boolean {
    return (
      dto.mayLockExisting !== false &&
      (!auth.apiKey || isGranted({ requested: [Permission.AssetUpdate], current: auth.apiKey.permissions }))
    );
  }

  /** Whether this upload locks the copy; refused for a key that may upload but not change what is in the library. */
  private async mustLockCopy(auth: AuthDto, dto: UploadDestination, assetId: string): Promise<boolean> {
    if (auth.sharedLink || dto.visibility !== AssetVisibility.Locked) {
      return false;
    }
    const asset = await this.assetRepository.getById(assetId);
    if (!asset || asset.ownerId !== auth.user.id || asset.deletedAt) {
      return false;
    }
    if (!this.mayLockExisting(auth, dto)) {
      if (isLockedRow(asset)) {
        return false;
      }
      throw this.mayNotLock();
    }
    return true;
  }

  private activeDocumentReviews = 0;

  private async reviewDocument(
    auth: AuthDto,
    id: string,
    ownerId: string,
    originalPath: string,
    originalFileName: string,
    signal?: AbortSignal,
  ): Promise<FileDownloadResponse> {
    if (!originalPath || !isOfficePreviewFile(originalFileName)) {
      throw new NotFoundException('Document preview is unavailable');
    }
    if (
      getOriginalLocationPolicies({ auth, assets: [{ id, ownerId }], purpose: 'download' })({ id, ownerId }) !==
      OriginalLocationPolicy.Serve
    ) {
      throw new ForbiddenException('Downloads are turned off while metadata is hidden');
    }
    if (this.activeDocumentReviews >= 2) {
      throw new ServiceUnavailableException('Document previews are busy. Try again shortly.');
    }

    // A slot is held until the PDF is released after delivery. Delivery ends after DOCUMENT_REVIEW_HOLD,
    // so a stalled download cannot keep a slot, or its PDF in temporary storage, indefinitely.
    this.activeDocumentReviews++;
    let directory: string | undefined;
    let released = false;
    const release = async () => {
      if (released) {
        return;
      }
      released = true;
      this.activeDocumentReviews--;
      if (directory) {
        await rm(directory, { recursive: true, force: true });
      }
    };
    try {
      directory = await makeWorkDir('document-review', await isLockedPath(originalPath));
      const output = path.join(directory, 'review.pdf');
      const rendered = await withPlainCopy(
        originalPath,
        (source) =>
          withOfficePreview(
            source,
            originalFileName,
            async (pdf) => {
              await copyFile(pdf, output);
              return true;
            },
            { allPages: true, signal },
          ),
        { viewerId: lockedViewerOf(auth) },
      );
      if (!rendered) {
        throw new NotFoundException('Document preview is unavailable');
      }
      signal?.throwIfAborted();
      await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: [id] });
      const current = await this.assetRepository.getForOriginal(id, false);
      if (current.ownerId !== ownerId || current.originalPath !== originalPath) {
        throw new ConflictException('This document changed during preview');
      }
      return new FileDownloadResponse({
        path: output,
        release,
        deliveryTimeout: DOCUMENT_REVIEW_HOLD,
        contentType: 'application/pdf',
        fileName: `${getFileNameWithoutExtension(originalFileName)}.pdf`,
        cacheControl: CacheControl.PrivateWithoutCache,
      });
    } catch (error) {
      await release();
      throw error;
    }
  }

  /**
   * FL-915: `visitor` is given when the file is being saved, not shown; through a shared link that is one
   * download of the link.
   */
  /** Hashes what the export worker will read; a file over the worker's input limit is refused before it is read. */
  private async contentChecksumForExport(input: string, signal?: AbortSignal) {
    if ((await this.storageRepository.stat(input)).size > HDR_ENCODED_INPUT_LIMIT)
      throw new SharpResourceLimitError('HDR encoded input is too large');
    return this.cryptoRepository.hashFile(input, 'sha256', signal);
  }

  async downloadOriginal(
    auth: AuthDto,
    id: string,
    dto: AssetDownloadOriginalDto,
    signal?: AbortSignal,
    visitor?: SharedLinkVisitor,
  ): Promise<FileDownloadResponse> {
    const file = await this.getOriginalDownload(auth, id, dto, signal);
    if (visitor) {
      // not waited for
      void this.recordSharedLinkActivity(auth, 'download', visitor);
    }
    return file;
  }

  private async getOriginalDownload(
    auth: AuthDto,
    id: string,
    dto: AssetDownloadOriginalDto,
    signal?: AbortSignal,
  ): Promise<FileDownloadResponse> {
    signal?.throwIfAborted();
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: [id] });

    const useEdited = auth.sharedLink ? true : (dto.edited ?? false);
    if (auth.sharedLink) {
      dto.edited = true;
    }

    const originalMeta = await this.assetRepository.getForOriginal(id, useEdited);
    const { ownerId, originalPath, originalFileName, editedPath } = originalMeta;
    if (auth.desktopOfflineGrant) {
      if (dto.format) {
        throw new ForbiddenException('Offline grants only download original or edited files');
      }
      if (ownerId !== auth.user.id) {
        throw new NotFoundException('Asset not found');
      }
    }

    const requestedDownloadFormat = (DOWNLOAD_FORMATS as readonly string[]).includes(dto.format ?? '')
      ? (dto.format as DownloadFormat)
      : undefined;
    const effectiveFormat = downloadFormatFor(auth, requestedDownloadFormat);
    if (effectiveFormat !== 'original') {
      const convertedResponse = await this.downloadConverted(
        auth,
        { id, ownerId, originalPath: originalPath!, originalFileName, editedPath },
        useEdited,
        effectiveFormat,
        signal,
      );
      if (convertedResponse) {
        return convertedResponse;
      }
    }

    const specialFormat = requestedDownloadFormat
      ? undefined
      : (dto.format as Exclude<AssetDownloadOriginalDto['format'], DownloadFormat> | undefined);
    if (specialFormat === 'document-pdf') {
      return this.reviewDocument(auth, id, ownerId, originalPath!, originalFileName, signal);
    }

    const preferShownVersion = useEdited || Boolean(auth.sharedLink) || auth.user.id !== ownerId;
    const developedMasterPath =
      preferShownVersion && !specialFormat ? await this.getShownDevelopMaster(auth, id, ownerId) : undefined;
    const resolvedPath = developedMasterPath ?? editedPath ?? originalPath!;
    if (auth.desktopOfflineGrant && ((await isLockedPath(resolvedPath)) || isPlainCopyPath(resolvedPath))) {
      throw new NotFoundException('Asset not found');
    }

    if (specialFormat) {
      return this.exportStillFormat(auth, id, originalFileName, resolvedPath, specialFormat, signal);
    }

    const isBoardOriginal = !developedMasterPath && !editedPath && mimeTypes.isBoardOriginal(originalFileName);
    const downloadFileName = isBoardOriginal
      ? originalFileName
      : `${getFileNameWithoutExtension(originalFileName)}${getFilenameExtension(resolvedPath)}`;
    const contentType = isBoardOriginal
      ? (mimeTypes.boardAudioType(originalFileName) ?? 'application/octet-stream')
      : mimeTypes.lookup(resolvedPath);

    return this.withOriginalLocationPolicy(auth, { id, ownerId }, 'download', {
      path: resolvedPath,
      fileName: downloadFileName,
      contentType,
      ...(isBoardOriginal && { attachment: true }),
      cacheControl:
        auth.desktopOfflineGrant || developedMasterPath
          ? CacheControl.PrivateWithoutCache
          : CacheControl.PrivateWithCache,
    });
  }

  private async exportStillFormat(
    auth: AuthDto,
    id: string,
    originalFileName: string,
    filePath: string,
    format: Exclude<AssetDownloadOriginalDto['format'], DownloadFormat | 'document-pdf' | undefined>,
    signal?: AbortSignal,
  ): Promise<FileDownloadResponse> {
    const source = await this.assetRepository.getById(id);
    if (!source || source.type !== AssetType.Image || source.originalPath !== filePath) {
      throw new BadRequestException('Still exports require an unedited photo; export a saved edit from its version');
    }

    const locationPolicy = getOriginalLocationPolicies({ auth, assets: [source], purpose: 'download' });
    if (locationPolicy(source) !== OriginalLocationPolicy.Serve) {
      throw new ForbiddenException('Downloads are turned off while metadata is hidden');
    }

    if (format === 'hdr-heic' && !(await this.mediaRepository.getHdrCodecCapabilities())?.heicPqEncoder) {
      throw new BadRequestException({
        code: 'hdr_heic_export_unavailable',
        message: 'HDR HEIC export is unavailable',
      });
    }

    const sourceChecksum = Buffer.from(source.checksum);
    const workDirectory = await makeWorkDir('photo-export', await isLockedPath(filePath));
    const isHeic = format === 'hdr-heic';
    const outputPath = path.join(workDirectory, isHeic ? 'still_hdr.heic' : 'still.jpg');
    const cleanup = () => {
      void rm(workDirectory, { recursive: true, force: true }).catch(() => {
        this.logger.warn('Unable to remove a temporary still export');
      });
    };

    try {
      await withPlainCopy(
        filePath,
        async (plainInput) => {
          const expectedDigest =
            source.checksumAlgorithm === ChecksumAlgorithm.sha1Path
              ? await this.contentChecksumForExport(plainInput, signal)
              : sourceChecksum;
          return this.mediaRepository.exportPhotoStill(plainInput, outputPath, format, expectedDigest, signal);
        },
        { viewerId: lockedViewerOf(auth) },
      );

      signal?.throwIfAborted();
      await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: [id] });
      const latest = await this.assetRepository.getById(id);
      const changedDuringExport =
        !latest ||
        latest.deletedAt ||
        latest.ownerId !== source.ownerId ||
        latest.originalPath !== filePath ||
        !latest.checksum.equals(sourceChecksum);
      if (changedDuringExport) {
        throw new ConflictException('This photo changed during export; try again');
      }

      const suffix = format === 'sdr-jpeg' ? '' : '-HDR';
      return new FileDownloadResponse({
        path: outputPath,
        release: cleanup,
        contentType: isHeic ? 'image/heic' : 'image/jpeg',
        fileName: `${getFileNameWithoutExtension(originalFileName)}${suffix}.${isHeic ? 'heic' : 'jpg'}`,
        cacheControl: CacheControl.PrivateWithoutCache,
      });
    } catch (error) {
      await rm(workDirectory, { recursive: true, force: true });
      if (error instanceof Error && error.message.includes('IMAGE_SOURCE_CHANGED')) {
        throw new ConflictException('This photo changed during export; try again');
      }
      if (error instanceof SharpResourceLimitError) {
        throw new BadRequestException({
          code: 'photo_export_resource_limit',
          message: 'This photo exceeds the export processing limit',
        });
      }
      if (error instanceof Error && error.message.includes('HDR_RECONSTRUCTION_UNAVAILABLE')) {
        throw new BadRequestException({
          code: 'hdr_reconstruction_unavailable',
          message: 'HDR reconstruction is unavailable for this photo; choose SDR JPEG',
        });
      }
      throw error;
    }
  }

  /**
   * FL-826: a photo downloaded as a high-quality JPEG (full size) or a web-size JPEG, rendered from the
   * version shown (`edited`) with the original's metadata copied in, without location for a shared link
   * that hides metadata. Undefined when the file goes as it is: a video, or a JPEG that already is what
   * was asked for.
   */
  private async downloadConverted(
    auth: AuthDto,
    asset: { id: string; ownerId: string; originalPath: string; originalFileName: string; editedPath?: string | null },
    edited: boolean,
    format: 'jpeg' | 'web',
    signal?: AbortSignal,
  ): Promise<FileDownloadResponse | undefined> {
    const [source] = await this.downloadRepository.getConversionSources([asset.id]);
    const shownEditedPath =
      (edited || !!auth.sharedLink || auth.user.id !== asset.ownerId
        ? await this.getShownDevelopMaster(auth, asset.id, asset.ownerId)
        : undefined) ??
      asset.editedPath ??
      null;
    const conversion = source && downloadConversionFor(source, shownEditedPath ?? asset.originalPath, format);
    if (!conversion) {
      return;
    }
    const rendered = await renderDownloadFile(this.mediaRepository, {
      sources: conversionSourcesOf({ ...source, originalPath: asset.originalPath, shownEditedPath }),
      metadataSource: asset.originalPath,
      maxEdge: conversion.maxEdge,
      removeLocation: !!auth.sharedLink && !auth.sharedLink.showExif,
      viewerId: lockedViewerOf(auth),
      signal,
      asIs: shownEditedPath ?? asset.originalPath,
    });
    return new FileDownloadResponse({
      path: rendered.path,
      release: () => rendered.release(),
      fileName: convertedFileName(asset.originalFileName),
      contentType: 'image/jpeg',
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  /**
   * The rendered master of the owner's current develop version: the picture their viewer shows
   * (`viewThumbnail` serves it for an edited preview or full-size request), so a download of the asset
   * as it is shown is that file. Everyone else is given the saved version, as they are shown it (FL-2099).
   */
  private async getShownDevelopMaster(auth: AuthDto, id: string, ownerId: string): Promise<string | undefined> {
    const current =
      !auth.sharedLink && auth.user.id === ownerId
        ? await this.assetRepository.getCurrentDevelop(id)
        : (await this.assetRepository.getSavedDevelops([id]))[0];
    if (!current || current.ownerId !== ownerId || !current.masterPath || !hasPublishedDevelopRendition(current)) {
      return;
    }
    return current.masterPath;
  }

  /**
   * FL-54: a file served as-is carries its embedded EXIF/XMP/QuickTime location. For playback through a
   * link that hides metadata serve a verified location-free copy instead; when none can be made, refuse
   * rather than send the original bytes. A link that hides metadata never downloads (AL-27). Every other
   * case is the untouched original (FL-326: partners always see locations).
   */
  private async withOriginalLocationPolicy(
    auth: AuthDto,
    asset: OriginalAsset,
    purpose: OriginalPurpose,
    response: FileDownloadResponse,
  ): Promise<FileDownloadResponse> {
    const policyFor = getOriginalLocationPolicies({ auth, assets: [asset], purpose });

    switch (policyFor(asset)) {
      case OriginalLocationPolicy.Serve: {
        // FL-721: an encrypted Locked file is decrypted for this viewer (`sendFile`)
        return new FileDownloadResponse({ ...response, viewerId: response.viewerId ?? lockedViewerOf(auth) });
      }

      case OriginalLocationPolicy.Refuse: {
        throw new ForbiddenException('Downloads are turned off while metadata is hidden');
      }

      case OriginalLocationPolicy.RemoveLocation: {
        const lease = await this.metadataRepository.acquireLocationFreeOriginal(response.path).catch(() => {
          throw new ForbiddenException('The location of this file could not be removed');
        });
        return new FileDownloadResponse({ ...response, path: lease.path, release: lease.release });
      }
    }
  }

  /**
   * FL-161: whether full-resolution files may go to a request that arrived this way: always, except
   * through the relay while an administrator has not allowed originals there.
   */
  async fullSizeAllowed(via: FrameleafVia | null): Promise<boolean> {
    if (via !== 'relay') {
      return true;
    }
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    return frameleafCloud.remoteAccess.allowOriginalsOverRelay;
  }

  /**
   * FL-980: the missing thumbnail or preview of a photo in an on-demand library, made now. A plain still is made
   * through the image worker within `ON_DEMAND_BUDGET_MS`, at most `ON_DEMAND_CONCURRENCY` at once; anything else
   * (a video, RAW, an edited or Locked photo, or one that took too long) is left to its thumbnail job. That job is
   * queued either way: it makes what a single size lacks (the thumbhash, the other sizes, the HDR copies).
   * Nothing (undefined) for a photo of any other library.
   */
  private async makeThumbnailOnDemand(
    id: string,
    type: AssetFileType.Thumbnail | AssetFileType.Preview,
  ): Promise<string | ThumbnailPendingResponse | undefined> {
    const asset = await this.assetRepository.getForOnDemandThumbnail(id);
    if (!asset) {
      return;
    }

    const plainStill =
      asset.type === AssetType.Image &&
      !asset.isEdited &&
      !asset.isLocked &&
      mimeTypes.isWebSupportedImage(asset.originalPath);
    const { image } = await this.getConfig({ withCache: true });
    let made: string | undefined;
    if (plainStill && onDemandRenders < ON_DEMAND_CONCURRENCY) {
      onDemandRenders++;
      const options = type === AssetFileType.Preview ? image.preview : image.thumbnail;
      const isProgressive = !!options.progressive && options.format !== ImageFormat.Webp;
      const path = StorageCore.getImagePath(asset, { fileType: type, format: options.format, isEdited: false });
      // written beside and moved into place, so a render cut short never leaves half a file where one is looked for
      const staged = `${path}.${randomUUID()}.part`;
      try {
        this.storageCore.ensureFolders(path);
        await this.mediaRepository.generateThumbnail(
          asset.originalPath,
          {
            colorspace: image.colorspace,
            processInvalidImages: false,
            size: options.size,
            format: options.format,
            quality: options.quality,
            progressive: isProgressive,
          },
          staged,
          AbortSignal.timeout(ON_DEMAND_BUDGET_MS),
        );
        await this.storageRepository.rename(staged, path);
        made = await this.assetRepository.addMissingFile({
          assetId: id,
          type,
          path,
          isEdited: false,
          isProgressive,
          isTransparent: false,
        });
        if (made !== path) {
          // the thumbnail job saved its own meanwhile
          await this.storageRepository.unlinkIfExists(path);
        }
      } catch (error) {
        this.logger.debug(`On-demand ${type} for asset ${id} is left to its job: ${error}`);
        await this.storageRepository.unlink(staged).catch(() => {});
      } finally {
        onDemandRenders--;
      }
    }

    await this.jobRepository.queue({ name: JobName.AssetGenerateThumbnails, data: { id, onDemand: true } });
    return made ?? new ThumbnailPendingResponse();
  }

  private async isJustAdded(id: string): Promise<boolean> {
    const asset = await this.assetRepository.getById(id);
    return !!asset && Date.now() - asset.createdAt.getTime() < JUST_ADDED_MS;
  }

  async viewThumbnail(
    auth: AuthDto,
    id: string,
    dto: AssetMediaOptionsDto,
    via: FrameleafVia | null = null,
    negotiation?: { acceptsJxl?: boolean },
  ): Promise<FileDownloadResponse | AssetMediaRedirectResponse | ThumbnailPendingResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [id] });

    if (dto.size === AssetMediaSize.Original) {
      throw new BadRequestException('May not request original file');
    }

    if (auth.sharedLink) {
      dto.edited = true;
      if (auth.sharedLink.webSizeOnly && dto.size === AssetMediaSize.FULLSIZE) {
        return { targetSize: AssetMediaSize.PREVIEW };
      }
    }

    const requestedType = (dto.size ?? AssetMediaSize.THUMBNAIL) as unknown as AssetFileType;
    const thumbnailInfo = await this.assetRepository.getForThumbnail(id, requestedType, dto.edited ?? false);
    const { ownerId, originalPath, originalFileName, imageEncoding, isEdited, thumbhash, libraryThumbnailMode } =
      thumbnailInfo;
    const trackOnDemandView =
      libraryThumbnailMode === LibraryThumbnailMode.OnDemand &&
      (requestedType === AssetFileType.Thumbnail || requestedType === AssetFileType.Preview);
    let resolvedPath = thumbnailInfo.path;

    const isOwner = !auth.sharedLink && auth.user.id === ownerId;
    if (!isOwner && !dto.edited && !dto.faceSource && requestedType === AssetFileType.Thumbnail) {
      resolvedPath = (await this.assetRepository.getForThumbnail(id, requestedType, true)).path ?? resolvedPath;
    }

    const baseFileName =
      auth.sharedLink && !auth.sharedLink.showExif ? id : getFileNameWithoutExtension(originalFileName);
    const isFocusedStill = requestedType === AssetFileType.Preview || requestedType === AssetFileType.FullSize;

    if ((dto.edited === true || !isOwner) && !dto.faceSource && isFocusedStill) {
      const developResponse = await this.tryServeDevelopedStill(
        auth,
        id,
        ownerId,
        baseFileName,
        requestedType,
        dto,
        via,
        isOwner,
      );
      if (developResponse) {
        if (trackOnDemandView) {
          this.recordOnDemandPreviewView(id);
        }
        return developResponse;
      }
    }

    if (dto.dynamicRange === 'hdr' && (!isFocusedStill || dto.faceSource)) {
      throw new BadRequestException('HDR is available for focused previews and full-size stills only');
    }

    if (isFocusedStill && !dto.faceSource && (dto.dynamicRange === 'auto' || dto.dynamicRange === 'hdr')) {
      if (requestedType === AssetFileType.FullSize && !(await this.fullSizeAllowed(via))) {
        return { targetSize: AssetMediaSize.PREVIEW };
      }

      const hdrType = requestedType === AssetFileType.FullSize ? AssetFileType.HdrFullSize : AssetFileType.HdrPreview;
      const hdrRecord = await this.assetRepository.getForThumbnail(id, hdrType, dto.edited ?? false);
      if (hdrRecord.path && hdrRecord.renditionIdentity && /^[a-f0-9]{64}$/.test(hdrRecord.renditionIdentity)) {
        if (trackOnDemandView) {
          this.recordOnDemandPreviewView(id);
        }
        return new FileDownloadResponse({
          path: hdrRecord.path,
          fileName: `${baseFileName}_${hdrType}.jpg`,
          contentType: 'image/jpeg',
          cacheControl: CacheControl.PrivateWithoutCache,
          viewerId: lockedViewerOf(auth),
        });
      }
      if (dto.dynamicRange === 'hdr') {
        throw new NotFoundException('HDR rendition is unavailable for this still');
      }
    }

    const canRedirectToOriginal =
      requestedType === AssetFileType.FullSize &&
      mimeTypes.isWebSupportedImage(originalPath) &&
      (!dto.edited || (dto.dynamicRange && dto.dynamicRange !== 'hdr' && isEdited === false && !dto.faceSource)) &&
      imageEncoding?.dynamicRange === 'sdr';

    if (canRedirectToOriginal) {
      if (!(await this.fullSizeAllowed(via))) {
        return { targetSize: AssetMediaSize.PREVIEW };
      }
      if (dto.edited) {
        const permitted = await this.checkAccess({ auth, permission: Permission.AssetDownload, ids: [id] });
        if (!permitted.has(id) || (auth.sharedLink && !auth.sharedLink.showExif)) {
          return { targetSize: AssetMediaSize.PREVIEW };
        }
      }
      return { targetSize: 'original' };
    }

    if (dto.size === AssetMediaSize.FULLSIZE && !resolvedPath) {
      return { targetSize: AssetMediaSize.PREVIEW };
    }

    if (!resolvedPath && (requestedType === AssetFileType.Thumbnail || requestedType === AssetFileType.Preview)) {
      const rendered = await this.makeThumbnailOnDemand(id, requestedType);
      if (rendered instanceof ThumbnailPendingResponse) {
        if (trackOnDemandView) {
          this.recordOnDemandPreviewView(id);
        }
        return rendered;
      }
      resolvedPath = rendered ?? null;
      if (!resolvedPath && auth.sharedLink && !thumbhash && (await this.isJustAdded(id))) {
        return new ThumbnailPendingResponse();
      }
    }

    if (!resolvedPath) {
      throw new NotFoundException('Asset media not found');
    }

    if (trackOnDemandView) {
      this.recordOnDemandPreviewView(id);
    }

    const awaitingHdr =
      isFocusedStill &&
      dto.dynamicRange === 'auto' &&
      imageEncoding?.dynamicRange === 'hdr' &&
      imageEncoding.reconstructionAvailable;

    const isImmutableThumb =
      requestedType === AssetFileType.Thumbnail && Boolean(thumbhash) && dto.c === hexOrBufferToBase64(thumbhash!);
    const cacheControl = isImmutableThumb
      ? CacheControl.PrivateImmutable
      : awaitingHdr
        ? CacheControl.PrivateWithoutCache
        : CacheControl.PrivateWithCache;

    let servePath = resolvedPath;
    let serveContentType = mimeTypes.lookup(resolvedPath);
    let serveExtension = getFilenameExtension(resolvedPath);
    const isNegotiableVariant =
      requestedType === AssetFileType.Preview || requestedType === AssetFileType.Thumbnail;

    if (negotiation?.acceptsJxl && isNegotiableVariant) {
      const config = await this.getConfig({ withCache: true });
      const jxlEnabled =
        requestedType === AssetFileType.Preview
          ? Boolean(config.image.preview.jxlVariant)
          : Boolean(config.image.thumbnail.jxlVariant);
      if (jxlEnabled) {
        const variant = await this.assetFileRepository.getVariantByAssetFilePath(resolvedPath, JXL_VARIANT_FORMAT);
        if (variant?.path && (await this.storageRepository.checkFileExists(variant.path))) {
          servePath = variant.path;
          serveContentType = JXL_MIME_TYPE;
          serveExtension = '.jxl';
        }
      }
    }

    const download = new FileDownloadResponse({
      fileName: `${baseFileName}_${requestedType}${serveExtension}`,
      path: servePath,
      contentType: serveContentType,
      cacheControl,
      viewerId: lockedViewerOf(auth),
      vary: isNegotiableVariant ? 'Accept' : undefined,
    });

    if (requestedType === AssetFileType.FullSize) {
      return this.withOriginalLocationPolicy(auth, { id, ownerId }, 'playback', download);
    }

    return download;
  }

  private async tryServeDevelopedStill(
    auth: AuthDto,
    id: string,
    ownerId: string,
    baseFileName: string,
    requestedType: AssetFileType.Preview | AssetFileType.FullSize,
    dto: AssetMediaOptionsDto,
    via: FrameleafVia | null,
    isOwner: boolean,
  ): Promise<FileDownloadResponse | undefined> {
    const revision = isOwner
      ? await this.assetRepository.getCurrentDevelop(id)
      : (await this.assetRepository.getSavedDevelops([id]))[0];
    if (!revision || revision.ownerId !== ownerId) {
      return undefined;
    }

    if (!hasPublishedDevelopRendition(revision)) {
      throw new NotFoundException('Current developed preview is unavailable');
    }

    const allowFullSize = requestedType !== AssetFileType.FullSize || (await this.fullSizeAllowed(via));
    const useFullMaster = requestedType === AssetFileType.FullSize && allowFullSize;
    const hdrCandidate = useFullMaster ? revision.hdrMasterPath : revision.hdrPreviewPath;
    if (dto.dynamicRange === 'hdr' && !hdrCandidate) {
      throw new NotFoundException('Current developed HDR rendition is unavailable');
    }

    const selectedPath =
      dto.dynamicRange && dto.dynamicRange !== 'sdr' && hdrCandidate
        ? hdrCandidate
        : useFullMaster
          ? revision.masterPath
          : revision.previewPath;
    if (!selectedPath) {
      throw new NotFoundException('Current developed preview is unavailable');
    }

    return new FileDownloadResponse({
      fileName: `${baseFileName}_develop_${requestedType}${getFilenameExtension(selectedPath)}`,
      path: selectedPath,
      contentType: mimeTypes.lookup(selectedPath),
      cacheControl: CacheControl.PrivateWithoutCache,
      viewerId: lockedViewerOf(auth),
    });
  }

  async downloadVideoEditVersion(auth: AuthDto, id: string, versionId: string): Promise<FileDownloadResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: [id] });
    const version = await this.assetEditRepository.getVideoVersion(id, versionId);
    if (!version || version.ownerId !== auth.user.id || version.status !== 'ready' || !version.masterPath) {
      throw new NotFoundException('Video version is unavailable');
    }
    return new FileDownloadResponse({
      path: version.masterPath,
      fileName: `${id}-${version.id}.mp4`,
      contentType: 'video/mp4',
      cacheControl: CacheControl.PrivateWithCache,
      viewerId: lockedViewerOf(auth),
    });
  }

  async playbackVideo(auth: AuthDto, id: string, edited = true): Promise<FileDownloadResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [id] });

    const videoRecord = await this.assetRepository.getForVideo(id);
    if (!videoRecord) {
      throw new NotFoundException('Asset not found or asset is not a video');
    }

    const requestRawWorkingCopy = !edited && auth.user?.id === videoRecord.ownerId && !auth.sharedLink;
    const targetPath =
      (requestRawWorkingCopy ? null : videoRecord.editedVideoPath) ||
      videoRecord.encodedVideoPath ||
      videoRecord.originalPath;

    return this.withOriginalLocationPolicy(auth, { id, ownerId: videoRecord.ownerId }, 'playback', {
      path: targetPath,
      contentType: mimeTypes.lookup(targetPath),
      cacheControl: CacheControl.PrivateWithCache,
    });
  }

  /**
   * FL-97: the Studio HDR intermediate, under exactly the access and location rules of playback
   * (`playbackVideo`), and never through a shared link. It carries no metadata, but the location
   * policy is applied as for any file served for playback. It exists only while no edit is
   * published over the original and the original is the one it was made from.
   */
  async playbackStudioHdrVideo(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [id] });
    if (auth.sharedLink) {
      throw new NotFoundException('Asset not found');
    }
    const asset = await this.assetRepository.getForVideo(id);
    const path = asset ? (await this.assetRepository.getCurrentStudioHdrIntermediates([id])).get(id) : undefined;
    if (!asset || !path) {
      throw new NotFoundException('No Studio HDR intermediate for this asset yet');
    }
    return this.withOriginalLocationPolicy(auth, { id, ownerId: asset.ownerId }, 'playback', {
      path,
      contentType: 'video/mp4',
      cacheControl: CacheControl.PrivateWithCache,
    });
  }

  async bulkUploadCheck(auth: AuthDto, dto: AssetBulkUploadCheckDto): Promise<AssetBulkUploadCheckResponseDto> {
    const requestedDigests = dto.assets.map((entry) => fromChecksum(entry.checksum));
    const aliasRecords = await this.forkSchemaRepository.getChecksumTranslations(auth.user.id, requestedDigests);
    const lookupDigests = [...requestedDigests, ...aliasRecords.map((entry) => entry.checksum)];
    // an app leaves out what the library already holds, so this is all that says the owner has these files too
    await this.partnerOriginRepository.markAddedByOwner(auth.user.id, lookupDigests);

    const filterOptions = this.getDuplicateCheckOptions(auth);
    const matchedAssets = filterOptions
      ? await this.assetRepository.getByChecksums(auth.user.id, lookupDigests, filterOptions)
      : await this.assetRepository.getByChecksums(auth.user.id, lookupDigests);

    const allowTrashReupload = isTrashReuploadOpen(getPreferences(await this.userRepository.getMetadata(auth.user.id)));
    const managedActive = matchedAssets.filter((item) => !item.deletedAt && !item.libraryId && !item.isExternal);
    const fileStatuses = await this.originalFiles(managedActive);
    const healthyMap = new Map(managedActive.map((item, index) => [item.id, fileStatuses[index] === 'good'] as const));

    const duplicateByHex = new Map<string, { id: string; isTrashed: boolean }>();
    for (const item of matchedAssets) {
      const stillPresent =
        Boolean(item.libraryId || item.isExternal) ||
        (item.deletedAt
          ? !(allowTrashReupload && item.status === AssetStatus.Trashed)
          : (healthyMap.get(item.id) ?? true));
      if (stillPresent) {
        duplicateByHex.set(item.checksum.toString('hex'), { id: item.id, isTrashed: Boolean(item.deletedAt) });
      }
    }

    const unmatchedDigests = lookupDigests.filter((digest) =>
      matchedAssets.every((match) => !match.checksum.equals(digest)),
    );
    const withheldSet = await this.withheldDuplicates(auth, unmatchedDigests);
    const ownerDeletedSet = new Set(
      (await this.deletedByOwner(auth, lookupDigests)).map((digest) => digest.toString('hex')),
    );

    for (const { sha1, checksum } of aliasRecords) {
      const targetHex = checksum.toString('hex');
      const aliasHex = sha1.toString('hex');
      const matched = duplicateByHex.get(targetHex);
      if (matched) {
        duplicateByHex.set(aliasHex, matched);
      }
      if (ownerDeletedSet.has(targetHex)) {
        ownerDeletedSet.add(aliasHex);
      }
      if (withheldSet.has(targetHex)) {
        withheldSet.add(aliasHex);
      }
    }

    return {
      results: dto.assets.map(({ id }, index) => {
        const hexDigest = requestedDigests[index].toString('hex');
        const duplicate = duplicateByHex.get(hexDigest);
        if (duplicate) {
          return {
            id,
            action: AssetUploadAction.REJECT,
            reason: AssetRejectReason.DUPLICATE,
            assetId: duplicate.id,
            isTrashed: duplicate.isTrashed,
          };
        }
        if (withheldSet.has(hexDigest)) {
          return { id, action: AssetUploadAction.REJECT, reason: AssetRejectReason.DUPLICATE };
        }
        if (ownerDeletedSet.has(hexDigest)) {
          return { id, action: AssetUploadAction.REJECT, deletedByOwner: true };
        }
        return { id, action: AssetUploadAction.ACCEPT };
      }),
    };
  }

  /**
   * An upload went straight into an album: the copies owed to members syncing a space that holds it. None for a
   * new file: those are queued once its metadata is read (`PartnerCopyService.onAssetMetadataExtracted`).
   */
  async uploadSpaceCopyJobs(assetId: string): Promise<JobItem[]> {
    if (!(await this.assetRepository.isMetadataExtracted(assetId))) {
      return [];
    }
    return spaceCopyJobs(this.partnerOriginRepository, assetId);
  }

  private async addToSharedLink(sharedLink: AuthSharedLink, assetId: string, uploaderName?: string): Promise<void> {
    const normalizedUploader = (sharedLink.askUploaderName && uploaderName?.trim()) || null;
    if (sharedLink.uploadLimit !== null && sharedLink.uploadLimit !== undefined) {
      const accepted = await this.sharedLinkRepository.recordUploadWithinLimit(
        sharedLink.id,
        assetId,
        normalizedUploader,
        sharedLink.uploadLimit,
      );
      if (!accepted) {
        throw new ForbiddenException({
          message: SHARED_LINK_FULL_MESSAGE,
          error: 'Forbidden',
          statusCode: 403,
          reason: 'upload_limit',
        });
      }
    } else {
      await this.sharedLinkRepository.recordUpload(sharedLink.id, assetId, normalizedUploader);
    }

    if (!sharedLink.albumId) {
      await this.sharedLinkRepository.addAssets(sharedLink.id, [assetId]);
      return;
    }

    const targetAlbum = await this.albumRepository.getById(sharedLink.albumId, { withAssets: false });
    if (!targetAlbum) {
      return;
    }

    await this.albumRepository.addAssetIds(targetAlbum.id, [assetId]);
    await this.albumRepository.updateThumbnails([targetAlbum.id]);
    const copies = await this.uploadSpaceCopyJobs(assetId);
    if (copies.length > 0) {
      await this.jobRepository.queueAll(copies);
    }
    const memberIds = targetAlbum.albumUsers.map((entry) => entry.user.id);
    await this.eventRepository.emit('AlbumUpdate', {
      id: targetAlbum.id,
      userIds: memberIds,
      recipientIds: memberIds,
    });
  }

  /**
   * A duplicate lookup names only what this session may see: the caller's hidden-content settings
   * apply, and a Locked match is named only for the owner's elevated session (FL-34). Left out, the
   * repository withholds Locked matches.
   */
  /**
   * Whether the owner's copy of this checksum is Locked media the session may not name. Checked
   * server side only, after the named lookup came back empty; its id never leaves this method.
   */
  private async isWithheldLockedDuplicate(auth: AuthDto, checksum: Buffer) {
    if (getLockedOwnerId(auth)) {
      return false;
    }

    const lockedId = await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, checksum, {
      lockedOwnerId: auth.user.id,
    });
    return !!lockedId;
  }

  /**
   * Of these bytes (ones the named lookup found nothing for), those an upload would answer as a hidden
   * duplicate: the owner's copy is Locked media this session has not unlocked, or hidden by NSFW privacy
   * mode, and its file is good or it is in the Trash. Telling the client before it sends the file names
   * nothing the upload's own answer does not; it only spares the transfer. A lost or damaged original is
   * left out: the upload repairs it. Never for a shared link, which must send the file first.
   */
  private async withheldDuplicates(auth: AuthDto, checksums: Buffer[]): Promise<Set<string>> {
    if (auth.sharedLink || checksums.length === 0 || (getLockedOwnerId(auth) && !auth.hideNsfwAssets)) {
      return new Set();
    }
    const matches = (
      await this.assetRepository.getByChecksums(auth.user.id, checksums, { lockedOwnerId: auth.user.id })
    ).filter(({ libraryId, isExternal }) => !libraryId && !isExternal);
    const files = await this.originalFiles(matches);
    return new Set(
      matches
        .filter(({ deletedAt }, index) => deletedAt || files[index] === 'good')
        .map(({ checksum }) => checksum.toString('hex')),
    );
  }

  private getDuplicateCheckOptions(auth: AuthDto) {
    const options = {
      ...(auth.hideNsfwAssets && getHiddenContentQueryOptions(auth)),
      ...getLockedVisibilityOptions(auth),
    };
    return Object.keys(options).length > 0 ? options : undefined;
  }

  /** FL-887: a link with an item limit takes no more once that many items have come in through it. */
  private async requireUploadLimit(auth: AuthDto) {
    const limit = auth.sharedLink?.uploadLimit;
    if (!auth.sharedLink || limit === null || limit === undefined) {
      return;
    }
    if ((await this.sharedLinkRepository.countUploads(auth.sharedLink.id)) >= limit) {
      throw new ForbiddenException({
        message: SHARED_LINK_FULL_MESSAGE,
        error: 'Forbidden',
        statusCode: 403,
        reason: 'upload_limit',
      });
    }
  }

  private requireQuota(auth: AuthDto, incomingBytes: number): void {
    const quotaLimit = auth.user.quotaSizeInBytes;
    if (quotaLimit !== null && auth.user.quotaUsageInBytes + incomingBytes > quotaLimit) {
      throw new BadRequestException('Quota has been exceeded!');
    }
  }
}
