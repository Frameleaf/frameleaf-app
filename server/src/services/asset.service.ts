import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { isNumber, isUndefined, omitBy } from 'lodash-es';
import { DateTime, Duration } from 'luxon';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ProcessingFailureActionDto, ProcessingFailureQueryDto } from 'src/dtos/processing-failure.dto.js';
import type { HealedDateAfter, HealedDateBefore } from 'src/repositories/album-suggestion.repository.js';
import type { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { JobItem, JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetFile, placeProperties } from 'src/database.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { AssetFontResponseDto } from 'src/dtos/asset-font.dto.js';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AssetResponseDto, SanitizedAssetResponseDto, mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  AssetAllMetadataResponseDto,
  AssetBulkDeleteDto,
  AssetBulkDeleteResponseDto,
  AssetBulkUpdateDto,
  AssetCopyDto,
  AssetCopyToLibraryDto,
  AssetCopyToLibraryResponseDto,
  AssetInfoBatchDto,
  AssetInfoBatchResponseDto,
  AssetJobName,
  AssetJobsDto,
  AssetMetadataBulkDeleteDto,
  AssetMetadataBulkResponseDto,
  AssetMetadataBulkUpsertDto,
  AssetMetadataResponseDto,
  AssetMetadataUpsertDto,
  AssetNoteDto,
  AssetNoteUpdateDto,
  AssetStatsDto,
  MAX_NOTE_LENGTH,
  UpdateAssetDto,
  isReservedMetadataKey,
  mapStats,
} from 'src/dtos/asset.dto.js';
import { AssetContentCredentialsDetailDto } from 'src/dtos/content-credentials.dto.js';
import {
  AssetEditAction,
  AssetEditActionItem,
  AssetEditKeyframesResponseDto,
  AssetEditsCreateDto,
  AssetEditsResponseDto,
  VideoEditVersionResponseDto,
  VideoTrimMode,
} from 'src/dtos/editing.dto.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import { SharedFavoriteGroupDto, SharedFavoritesResponseDto } from 'src/dtos/shared-favorite.dto.js';
import {
  AlbumKind,
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  AssetPathType,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  LibraryScope,
  MediaHealthCategory,
  Permission,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import { advanceJobProgress, deferJobAdoption, queueExecution } from 'src/queue/context.js';
import { isProcessingFailureStep } from 'src/queue/processing-failure.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import {
  ContentCredentialRepository,
  mapContentCredentialsDetail,
  mapContentCredentialsSummary,
} from 'src/repositories/content-credential.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import {
  PartnerCopyService,
  getAssetEditFields,
  propagateAssetFields,
  recordAssetEdit,
} from 'src/services/partner-copy.service.js';
import { requireAccess, requireElevatedPermission } from 'src/utils/access.js';
import { collectAllMetadata } from 'src/utils/all-metadata.js';
import { getAssetFiles, getDimensions, getLivePhotoMotion, isPanorama } from 'src/utils/asset.util.js';
import { updateLockedColumns } from 'src/utils/database.js';
import { extractTimeZone, getAssetDateTimeUpdates, withApproximateDate, withDateTimeOffset } from 'src/utils/date.js';
import { LOCKED_NOTE_REASON } from 'src/utils/duplicate.js';
import { EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { EditOperationEdit } from 'src/utils/edit-operation.js';
import { fontFactsFromName, isBrowserFont } from 'src/utils/font-file.js';
import { getHiddenContentQueryOptions, markHiddenByRules } from 'src/utils/hidden-content.js';
import { iCloudAddedBy, iCloudContributors } from 'src/utils/icloud-records.js';
import { withPlainCopy } from 'src/utils/locked-read.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { getLockedOwnerId, isLockedRow } from 'src/utils/locked.js';
import { DecodeSupport, qualifySourceDecode } from 'src/utils/media-decode.js';
import { EditedMasterColorPolicy, MediaPolicyError, resolveEditedMasterColorPolicy } from 'src/utils/media-policy.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import {
  batched,
  findOrFail,
  isImageDescriptionEnabled,
  isNsfwDetectionEnabled,
  isNsfwHidingEnabled,
} from 'src/utils/misc.js';
import { deriveIsNsfwFromMetadata } from 'src/utils/nsfw.js';
import { OriginalLocationPolicy, getOriginalLocationPolicy } from 'src/utils/partner-location.js';
import { transformOcrBoundingBox } from 'src/utils/transform.js';
import { TrashReviewAction, bookmarksHeldUntil } from 'src/utils/trash-review.js';
import { unfinishedProcessing } from 'src/utils/unfinished-processing.js';

/** FL-647: assets a bulk read loads at once, so one request cannot hold every database connection. */
const ASSET_INFO_READ_CONCURRENCY = 8;

const imageEditActions = new Set<AssetEditAction>([
  AssetEditAction.Crop,
  AssetEditAction.Rotate,
  AssetEditAction.Mirror,
]);

const videoEditActions = new Set<AssetEditAction>([
  ...imageEditActions,
  AssetEditAction.Trim,
  AssetEditAction.Straighten,
  AssetEditAction.Adjust,
  AssetEditAction.Filter,
  AssetEditAction.Effect,
  AssetEditAction.AutoEnhance,
  AssetEditAction.Stabilize,
  AssetEditAction.TextOverlay,
  AssetEditAction.Audio,
  AssetEditAction.Speed,
]);

const getDurationMs = (duration: number | null | undefined) => {
  const value = Number(duration);
  return Number.isFinite(value) && value > 0 ? value : null;
};

const videoVersionErrors: Record<string, string> = {
  video_version_inactive: 'Video version history is unavailable while fork writes are disabled',
  video_version_handoff: 'Video version history is locked while a schema handoff is running',
  video_version_not_ready: 'The current video version is not ready to export',
  video_version_selected_or_missing: 'Only an unselected saved video version can be pruned',
  video_version_source_changed: 'The original video changed after this version was saved',
};

/** Repository refusals for retained video versions are client errors, not server faults. */
const withVideoVersionErrors = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'video_version_not_found') {
      throw new NotFoundException('Video version is unavailable');
    }
    if (code in videoVersionErrors) {
      throw new BadRequestException(videoVersionErrors[code]);
    }
    throw error;
  }
};

/** FL-786: an update that only sets or clears a heart. */
const isFavoriteOnly = (dto: object & { isFavorite?: boolean }) =>
  dto.isFavorite !== undefined &&
  Object.entries(dto).every(([key, value]) => key === 'isFavorite' || key === 'ids' || value === undefined);

@Injectable()
export class AssetService extends BaseService {
  /** FL-721 (spec §6.2): whether a partner's encrypted Locked copy opens for the viewer. */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  /**
   * FL-1337: the open file problem of the photo the viewer shows (not a BaseService dependency). Nest sets it on the
   * AssetService the controllers use. One that another service builds with `BaseService.create` (a workflow's write,
   * an album's date healing) has none: those read the photo back for themselves, never for a viewer.
   */
  @Inject(MediaHealthRepository)
  private mediaHealthRepository?: MediaHealthRepository;

  @Inject(ContentCredentialRepository)
  private contentCredentialRepository?: ContentCredentialRepository;

  async getStatistics(auth: AuthDto, dto: AssetStatsDto) {
    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }
    const queryScope = { ...dto, ...getHiddenContentQueryOptions(auth) };
    const rawStats = await this.assetRepository.getStatistics(auth.user.id, queryScope);
    return mapStats(rawStats);
  }

  /**
   * FL-786: the Favourites page's "Shared with you": the caller's own hearts on items someone else owns, by the space
   * or album they see each through. Spaces come first, then albums, each by name; an item in several shows in the first.
   */
  async getSharedFavorites(auth: AuthDto): Promise<SharedFavoritesResponseDto> {
    const rows = await this.assetRepository.getSharedFavoritePlaces(auth.user.id, getHiddenContentQueryOptions(auth));
    const groups = new Map<string, SharedFavoriteGroupDto & { ids: string[] }>();
    for (const row of rows) {
      let group = groups.get(row.albumId);
      if (!group) {
        group = {
          albumId: row.albumId,
          name: row.name,
          isSpace: row.kind === AlbumKind.Space,
          ownerId: row.ownerId,
          ownerName: row.ownerName,
          assetIds: [],
          ids: [],
        };
        groups.set(row.albumId, group);
      }
      group.ids.push(row.assetId);
    }
    const ordered = groups
      .values()
      .toArray()
      .sort(
        (a, b) =>
          Number(b.isSpace) - Number(a.isSpace) ||
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
          a.albumId.localeCompare(b.albumId),
      );
    const listed = new Set<string>();
    const result: SharedFavoriteGroupDto[] = [];
    for (const { ids, ...group } of ordered) {
      for (const id of ids) {
        if (!listed.has(id)) {
          listed.add(id);
          group.assetIds.push(id);
        }
      }
      if (group.assetIds.length > 0) {
        result.push(group);
      }
    }
    return { total: listed.size, groups: result };
  }

  async get(auth: AuthDto, id: string): Promise<AssetResponseDto | SanitizedAssetResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const mapped = await this.readAsset(auth, id);
    if (!mapped) {
      throw new BadRequestException('Asset not found');
    }

    if (!auth.sharedLink && 'ownerId' in mapped && mapped.ownerId === auth.user.id) {
      const contributorRecord = await this.assetRepository.getICloudContributors(id, auth.user.id);
      if (contributorRecord) {
        const candidateLists = [
          { value: contributorRecord.parsed },
          contributorRecord.asset,
          contributorRecord.master,
        ].map((contributors) => iCloudContributors({ contributors }));
        const firstPopulated = candidateLists.find((entries) => entries.length > 0) ?? [];
        const addedBy = iCloudAddedBy(firstPopulated, contributorRecord.account ?? undefined);
        if (addedBy) {
          mapped.icloudAddedBy = addedBy;
        }
      }
    }

    return mapped;
  }

  /**
   * FL-647: several assets in one request (Studio opening a large project). The same access check
   * as `get`, once for the whole list, and each readable asset mapped exactly as `get` maps it.
   * Unreadable or missing ids are left out rather than failing the list.
   */
  async getMany(auth: AuthDto, dto: AssetInfoBatchDto): Promise<AssetInfoBatchResponseDto> {
    // ids compare as stored (lowercase): an uppercase spelling of a readable asset is still read, once
    const ids = [...new Set(dto.ids.map((id) => id.toLowerCase()))];
    const allowed = await this.checkAccess({ auth, permission: Permission.AssetRead, ids });
    const readable = ids.filter((id) => allowed.has(id));
    const assets: AssetResponseDto[] = [];
    for (let at = 0; at < readable.length; at += ASSET_INFO_READ_CONCURRENCY) {
      const batch = await Promise.all(
        readable.slice(at, at + ASSET_INFO_READ_CONCURRENCY).map((id) => this.readAsset(auth, id)),
      );
      for (const asset of batch) {
        if (asset) {
          assets.push(asset as AssetResponseDto);
        }
      }
    }
    return { assets };
  }

  /** What `get` returns for an asset the caller may read, or undefined when it does not exist. */
  private async readAsset(
    auth: AuthDto,
    id: string,
  ): Promise<AssetResponseDto | SanitizedAssetResponseDto | undefined> {
    const record = await this.assetRepository.getById(id, {
      exifInfo: true,
      owner: true,
      faces: { person: true, viewingUserId: auth.user.id },
      stack: { assets: true, ...getLockedVisibilityOptions(auth) },
      edits: true,
      tags: true,
      files: true,
    });

    if (!record) {
      return undefined;
    }

    if (auth.hideNsfwAssets && record.livePhotoVideoId) {
      const hiddenMotionIds = await this.assetRepository.getHiddenContentAssetIds(
        [record.livePhotoVideoId],
        getHiddenContentQueryOptions(auth),
      );
      if (hiddenMotionIds.has(record.livePhotoVideoId)) {
        record.livePhotoVideoId = null;
      }
    }

    if (auth.sharedLink && !auth.sharedLink.showExif) {
      return mapAsset(record, { stripMetadata: true, withStack: true, auth });
    }

    const isSharedFavorite =
      record.ownerId !== auth.user.id && (await this.assetRepository.getSharedFavoriteIds(auth.user.id, [id])).size > 0;
    const response = mapAsset(record, { withStack: true, auth, sharedFavorite: isSharedFavorite });

    if (auth.sharedLink) {
      delete response.owner;
      response.people = [];
    }

    await markHiddenByRules(auth, [response], (ids, query) =>
      this.assetRepository.getHiddenContentAssetIds(ids, query),
    );
    await this.withLandmarks(response);
    await this.withNamedPlace(response, auth.sharedLink ? undefined : auth.user.id);
    await this.localizeAssetPlaces(auth, [response]);
    response.fileProblem = await this.fileProblemFor(auth, record);

    if (this.contentCredentialRepository) {
      const credential = await this.contentCredentialRepository.getByAssetId(record.id);
      if (credential) {
        response.contentCredentials = mapContentCredentialsSummary(credential);
      }
    }

    if (!auth.sharedLink && record.ownerId === auth.user.id) {
      const originLabels = await this.partnerOriginRepository.getOriginLabels('asset', [record.id], auth.user.id);
      const origin = originLabels.get(record.id);
      if (origin) {
        response.origin = origin;
        if (response.visibility === AssetVisibility.Locked && auth.session?.hasElevatedPermission) {
          response.partnerLocked = true;
        }
        if (record.isLocked) {
          const encryptionView = await this.lockedEncryption.getPartnerItemView(
            auth.user.id,
            origin.rootOwnerId,
            origin.rootOwnerName,
            record.originalPath,
          );
          if (encryptionView) {
            response.lockedEncryption = encryptionView;
          }
        }
      }
    }

    return response;
  }

  /**
   * FL-1337: the flag the viewer shows. Only the photo's owner, or an administrator, and never through a shared
   * link, learns of a file problem that needs attention (a fixed one, or one kept as it is, sets nothing); a missing
   * original wins over a damaged one. `readAsset`'s access check has already decided that the caller may open it.
   */
  private async fileProblemFor(auth: AuthDto, asset: { id: string; ownerId: string }) {
    if (!this.mediaHealthRepository || auth.sharedLink || (asset.ownerId !== auth.user.id && !auth.user.isAdmin)) {
      return null;
    }
    const problem = await this.mediaHealthRepository.getOpenFileProblem(asset.id);
    return problem ? { findingId: problem.id, missing: problem.category === MediaHealthCategory.Missing } : null;
  }

  /**
   * `dateIsInstant`: the date says when, not in which zone (FL-2092, Google's). Its zone is let go once the date is
   * in the sidecar, so the metadata read that follows takes the zone of the file or of the place.
   * `timeZone`: the named zone (IANA) of `dto.dateTimeOriginal`, kept instead of the bare offset the date carries
   * (a restored copy's own zone).
   */
  async update(
    auth: AuthDto,
    id: string,
    dto: UpdateAssetDto,
    { dateIsInstant = false, timeZone }: { dateIsInstant?: boolean; timeZone?: string } = {},
  ): Promise<AssetResponseDto> {
    if (isFavoriteOnly(dto) && (await this.setSharedFavorites(auth, [id], dto.isFavorite!)).length === 0) {
      const sharedAsset = await this.readAsset(auth, id);
      if (!sharedAsset) {
        throw new BadRequestException('Asset not found');
      }
      return sharedAsset as AssetResponseDto;
    }

    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (dto.visibility) {
      await this.assertNoPrintBack([id]);
    }

    const { libraryScope, ...editPayload } = withApproximateDate(dto);
    const {
      description,
      title,
      artist,
      copyright,
      dateTimeOriginal,
      latitude,
      longitude,
      rating,
      visibility,
      city,
      state,
      country,
      ...directFields
    } = editPayload;
    const isLocking = visibility === AssetVisibility.Locked;
    const originTargetIds = isLocking
      ? await this.assetRepository.findLockGroupIds([
          id,
          ...(directFields.livePhotoVideoId ? [directFields.livePhotoVideoId] : []),
        ])
      : [id];
    const admittedLockIds = new Set(originTargetIds);
    const newlyFavoritedIds = dto.isFavorite === true ? await this.notYetFavorite([id]) : [];

    const outcome = await this.partnerOriginRepository.withOriginEdit('asset', originTargetIds, [], async () => {
      let stepResult: Awaited<ReturnType<AssetService['updateLivePhoto']>>;
      if (directFields.livePhotoVideoId !== undefined) {
        stepResult = await this.updateLivePhoto(auth, id, {
          ...editPayload,
          livePhotoVideoId: directFields.livePhotoVideoId,
        });
      } else {
        const sidecarIds = await this.updateExif({
          id,
          description,
          title,
          artist,
          copyright,
          dateTimeOriginal,
          timeZone: dateTimeOriginal ? timeZone : undefined,
          latitude,
          longitude,
          rating,
          city,
          state,
          country,
        });
        const locked = isLocking ? await this.assetRepository.lock([id], AssetLockReason.Marked, auth.user.id) : [];
        const updatedAsset = await this.assetRepository.update({
          id,
          ...getAssetDateTimeUpdates(dateTimeOriginal),
          ...directFields,
          ...(visibility && visibility !== AssetVisibility.Locked && { visibility }),
        });
        if (!updatedAsset) {
          throw new BadRequestException('Asset not found');
        }
        stepResult = {
          asset: updatedAsset,
          sidecarIds,
          locked,
          hiddenId: undefined,
          shownId: undefined,
          lockIds: isLocking ? [id] : [],
        };
      }

      const visibilityIds = isLocking ? await this.assetRepository.findLockGroupIds(stepResult.lockIds) : [];
      if (visibilityIds.some((memberId) => !admittedLockIds.has(memberId))) {
        throw new ConflictException('Lock group changed; retry the update');
      }

      await this.partnerOriginRepository.markOverridden('asset', [id], getAssetEditFields(dto), auth.user.id);
      if (visibilityIds.length > 0) {
        await this.partnerOriginRepository.markOverridden(
          'asset',
          visibilityIds,
          [AssetOriginField.Visibility],
          auth.user.id,
        );
      }

      const scopeIds =
        libraryScope === undefined ? [] : await this.assetRepository.setLibraryScope([id], auth.user.id, libraryScope);
      if (libraryScope !== undefined) {
        stepResult.asset.libraryScope = libraryScope;
      }

      return { ...stepResult, visibilityIds, scopeIds };
    });

    const { asset } = outcome;
    const dateLockRelease = dateIsInstant ? { releaseDateLock: ['timeZone' as const] } : {};
    for (const sidecarAssetId of outcome.sidecarIds) {
      await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id: sidecarAssetId, ...dateLockRelease } });
    }

    if (outcome.locked.length > 0) {
      await this.afterAssetsLocked(outcome.locked);
      await this.notifyAssetsUpdated(
        outcome.locked.filter((assetId) => assetId !== id),
        auth.user.id,
      );
    }

    if (outcome.hiddenId) {
      await this.eventRepository.emit('AssetHide', { assetId: outcome.hiddenId, userId: auth.user.id });
    }
    if (outcome.shownId) {
      await this.eventRepository.emit('AssetShow', { assetId: outcome.shownId, userId: auth.user.id });
    }

    await recordAssetEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      [id],
      getAssetEditFields(dto),
    );

    const siblingVisibilityIds = outcome.visibilityIds.filter((assetId) => assetId !== id);
    if (siblingVisibilityIds.length > 0) {
      await recordAssetEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        auth.user.id,
        siblingVisibilityIds,
        [AssetOriginField.Visibility],
      );
    }

    if (visibility !== undefined) {
      const siblingIds = asset.stackId ? ((await this.assetRepository.getStackSiblingIds([id])) ?? []) : [];
      await this.notifyAssetsUpdated([id, ...siblingIds], auth.user.id);
    }

    if (libraryScope !== undefined) {
      await this.afterLibraryScopeChange(outcome.scopeIds, auth.user.id);
    }

    await this.eventRepository.emit('AssetChanged', { assetId: id });
    if (newlyFavoritedIds.length > 0) {
      await this.eventRepository.emit('AssetsFavorited', { assetIds: newlyFavoritedIds, userId: auth.user.id });
    }

    if (visibility === AssetVisibility.Locked && !auth.session?.hasElevatedPermission) {
      return mapAsset({ ...asset, isLocked: true }, { auth });
    }

    return (await this.get(auth, id)) as AssetResponseDto;
  }

  /**
   * FL-794: a shared space's editor changes the date, place or description of an item in the space. The
   * caller has already checked the editor's rights in the space; the change is the owner's item's own,
   * so it is recorded against the owner and partner copies of the item follow it, as for the owner's
   * own edit.
   */
  async updateSpaceDetails(
    ownerId: string,
    id: string,
    dto: {
      dateTimeOriginal?: string;
      timeZone?: string | null;
      description?: string;
      latitude?: number | null;
      longitude?: number | null;
    },
  ): Promise<void> {
    const fields = getAssetEditFields(dto);
    const sidecarIds = await this.partnerOriginRepository.withOriginEdit('asset', [id], [], async () => {
      const sidecarIds = await this.updateExif({ id, ...dto });
      // the edit is the owner's own from now on: a partner copy stops following its source for these fields
      await this.partnerOriginRepository.markOverridden('asset', [id], fields, ownerId);
      await this.assetRepository.update({ id, ...getAssetDateTimeUpdates(dto.dateTimeOriginal) });
      return sidecarIds;
    });
    for (const sidecarId of sidecarIds) {
      await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id: sidecarId } });
    }
    await recordAssetEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      ownerId,
      [id],
      fields,
    );
    await this.eventRepository.emit('AssetChanged', { assetId: id });
  }

  /** Import metadata fills are decided under the write locks, never from an earlier worker snapshot. */
  async fillMissingMetadata(
    auth: AuthDto,
    id: string,
    dto: Pick<UpdateAssetDto, 'description' | 'latitude' | 'longitude' | 'isFavorite' | 'visibility'>,
  ): Promise<boolean> {
    const result = await this.partnerOriginRepository.withOriginEdit('asset', [id], [], () =>
      this.assetRepository.withMetadataUpdate(id, async (assets, access, tx) => {
        const current = await assets.getById(id, { exifInfo: true });
        if (!current || current.ownerId !== auth.user.id || current.deletedAt)
          throw new BadRequestException('Asset not found');
        if (isLockedRow(current)) return false;
        await requireAccess(access, { auth, permission: Permission.AssetUpdate, ids: [id] });
        const update: UpdateAssetDto = {};
        if (dto.description && !current.exifInfo?.description) update.description = dto.description;
        if (
          dto.latitude !== null &&
          dto.latitude !== undefined &&
          dto.longitude !== null &&
          dto.longitude !== undefined &&
          (current.exifInfo?.latitude === null ||
            current.exifInfo?.latitude === undefined ||
            current.exifInfo?.longitude === null ||
            current.exifInfo?.longitude === undefined)
        ) {
          update.latitude = dto.latitude;
          update.longitude = dto.longitude;
        }
        if (dto.isFavorite && !current.isFavorite) update.isFavorite = true;
        if (dto.visibility === AssetVisibility.Archive && current.visibility === AssetVisibility.Timeline)
          update.visibility = AssetVisibility.Archive;
        if (Object.keys(update).length === 0) return true;
        const { isFavorite, visibility, ...exif } = update;
        const sidecarIds = await this.updateExif({ id, ...exif }, assets);
        const asset = await assets.update({ id, ...omitBy({ isFavorite, visibility }, isUndefined) });
        if (!asset) throw new BadRequestException('Asset not found');
        const fields = getAssetEditFields(update);
        if (fields.length > 0) {
          await this.partnerOriginRepository.markOverridden('asset', [id], fields, auth.user.id, tx);
          for (const sourceId of await this.partnerOriginRepository.getIdsWithFollowers('asset', [id])) {
            await this.jobRepository.queueInTransaction(tx, {
              name: JobName.PartnerPropagate,
              data: { kind: 'asset', sourceId, fields },
            });
          }
        }
        for (const id of sidecarIds)
          await this.jobRepository.queueInTransaction(tx, { name: JobName.SidecarWrite, data: { id } });
        return { asset, update };
      }),
    );
    if (typeof result === 'boolean') return result;
    if (result.update.visibility !== undefined) {
      const siblingIds = result.asset.stackId ? ((await this.assetRepository.getStackSiblingIds([id])) ?? []) : [];
      await this.notifyAssetsUpdated([id, ...siblingIds], auth.user.id);
    }
    return true;
  }

  /**
   * FL-1299: a date the person approved but did not type, written the way `update` writes one: the date with
   * its time zone and locks, the sidecar, and partner copies following the photo. Joins the caller's
   * transaction. Nothing happens if the photo is no longer theirs, its date moved since it was read, or
   * someone has since set its date; the row locks are held from that check to the write.
   */
  async writeEstimatedDate(
    auth: AuthDto,
    { id, dateTimeOriginal, expectedTakenAt }: { id: string; dateTimeOriginal: string; expectedTakenAt: Date },
  ): Promise<{ before: HealedDateBefore; after: HealedDateAfter } | undefined> {
    return this.assetRepository.withMetadataUpdate(id, async (assets, access, tx) => {
      const current = await assets.getCaptureDate(id);
      if (
        !current ||
        current.ownerId !== auth.user.id ||
        current.deletedAt ||
        current.fileCreatedAt.getTime() !== expectedTakenAt.getTime() ||
        current.lockedProperties?.some((property) => property === 'dateTimeOriginal' || property === 'timeZone')
      ) {
        return;
      }
      await requireAccess(access, { auth, permission: Permission.AssetUpdate, ids: [id] });
      const sidecarIds = await this.updateExif({ id, dateTimeOriginal, dateEstimated: true }, assets);
      const asset = await assets.update({ id, ...getAssetDateTimeUpdates(dateTimeOriginal) });
      if (!asset) {
        throw new BadRequestException('Asset not found');
      }
      const fields = getAssetEditFields({ dateTimeOriginal });
      await this.partnerOriginRepository.markOverridden('asset', [id], fields, auth.user.id, tx);
      for (const sourceId of await this.partnerOriginRepository.getIdsWithFollowers('asset', [id])) {
        await this.jobRepository.queueInTransaction(tx, {
          name: JobName.PartnerPropagate,
          data: { kind: 'asset', sourceId, fields },
        });
      }
      for (const sidecarId of sidecarIds) {
        await this.jobRepository.queueInTransaction(tx, { name: JobName.SidecarWrite, data: { id: sidecarId } });
      }
      return {
        before: {
          dateTimeOriginal: current.dateTimeOriginal ? new Date(current.dateTimeOriginal).toISOString() : null,
          timeZone: current.timeZone,
          fileCreatedAt: current.fileCreatedAt.toISOString(),
          localDateTime: current.localDateTime.toISOString(),
        },
        after: {
          dateTimeOriginal: asset.fileCreatedAt.toISOString(),
          fileCreatedAt: asset.fileCreatedAt.toISOString(),
        },
      };
    });
  }

  private async updateLivePhoto(auth: AuthDto, id: string, dto: UpdateAssetDto & { livePhotoVideoId: string | null }) {
    const {
      description,
      title,
      artist,
      copyright,
      dateTimeOriginal,
      latitude,
      longitude,
      rating,
      visibility,
      city,
      state,
      country,
      ...rest
    } = dto;
    const result = await this.assetRepository.withLivePhotoUpdate(id, dto.livePhotoVideoId, async (assets, access) => {
      await requireAccess(access, { auth, permission: Permission.AssetUpdate, ids: [id] });
      const photo = await assets.getById(id);
      if (!photo || photo.ownerId !== auth.user.id) throw new BadRequestException('Asset not found');
      const locking = visibility === AssetVisibility.Locked;
      const motion = dto.livePhotoVideoId
        ? await getLivePhotoMotion(assets, auth.user.id, dto.livePhotoVideoId)
        : undefined;
      if (motion) {
        if (photo.type !== AssetType.Image || photo.deletedAt || motion.deletedAt) {
          throw new BadRequestException('A live photo must be an existing image paired with a video');
        }
        if (
          !locking &&
          ((isLockedRow(motion) && getLockedOwnerId(auth) !== auth.user.id) ||
            isLockedRow(photo) !== isLockedRow(motion))
        ) {
          throw new BadRequestException(
            'A Locked item can only be paired with another Locked item in an elevated session',
          );
        }
      }
      const previous = photo.livePhotoVideoId ? await assets.getById(photo.livePhotoVideoId) : undefined;
      const ownedPrevious =
        previous?.ownerId === auth.user.id && previous.type === AssetType.Video ? previous : undefined;
      if (ownedPrevious && ownedPrevious.id !== dto.livePhotoVideoId) {
        if (StorageCore.isAndroidMotionPath(ownedPrevious.originalPath))
          throw new BadRequestException('Cannot unlink Android motion photos');
        if (!locking && isLockedRow(ownedPrevious) && getLockedOwnerId(auth) !== auth.user.id) {
          throw new BadRequestException('Live photo video not found');
        }
      }
      const motionIds = [...new Set([ownedPrevious?.id, motion?.id].filter((id): id is string => !!id))];
      if (locking) {
        const group = await assets.getByIds(await assets.findLockGroupIds([id, ...motionIds]));
        if (group.some((asset) => asset.ownerId !== auth.user.id)) throw new BadRequestException('Asset not found');
      }
      const sidecarIds = await this.updateExif(
        {
          id,
          description,
          title,
          artist,
          copyright,
          dateTimeOriginal,
          latitude,
          longitude,
          rating,
          city,
          state,
          country,
        },
        assets,
        motionIds,
      );
      const asset = await assets.update({
        id,
        ...getAssetDateTimeUpdates(dateTimeOriginal),
        ...rest,
        ...(visibility && !locking && { visibility }),
      });
      if (!asset) throw new BadRequestException('Asset not found');
      const hiddenId = motion?.visibility === AssetVisibility.Timeline ? motion.id : undefined;
      if (hiddenId) await assets.update({ id: hiddenId, visibility: AssetVisibility.Hidden });
      let shownId: string | undefined;
      if (
        ownedPrevious &&
        ownedPrevious.id !== dto.livePhotoVideoId &&
        (await assets.getLivePhotoCount(ownedPrevious.id)) < 1
      ) {
        await assets.update({ id: ownedPrevious.id, visibility: asset.visibility });
        shownId = ownedPrevious.id;
      }
      const locked = locking ? await assets.lock([id, ...motionIds], AssetLockReason.Marked, auth.user.id) : [];
      return { asset, sidecarIds, hiddenId, shownId, locked, lockIds: locking ? [id, ...motionIds] : [] };
    });
    return result;
  }

  /**
   * FL-786: set the caller's own heart on the items they can see but do not own (a shared album or space), and answer
   * the ids they own, which keep the owner's mark. A shared link's visitor has no hearts; an item the caller can
   * neither change nor see is refused as before.
   */
  private async setSharedFavorites(auth: AuthDto, ids: string[], isFavorite: boolean): Promise<string[]> {
    if (auth.sharedLink) {
      throw new ForbiddenException('Favourites are only for signed-in people');
    }
    const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
    const owned = await this.checkAccess({ auth, permission: Permission.AssetUpdate, ids: unique });
    const others = unique.filter((id) => !owned.has(id));
    if (others.length > 0) {
      await this.requireAccess({ auth, permission: Permission.AssetRead, ids: others });
      await this.assetRepository.setSharedFavorites(auth.user.id, others, isFavorite);
    }
    return unique.filter((id) => owned.has(id));
  }

  /**
   * FL-837: add items the caller can see through a shared album, space or link to their own library, as their own
   * copies of the same stored files. Only a signed-in person can; a link must allow downloads. Every item is checked
   * first and the space they need is checked once, so either the copies are made or nothing is.
   */
  async copyToLibrary(auth: AuthDto, dto: AssetCopyToLibraryDto): Promise<AssetCopyToLibraryResponseDto> {
    if (auth.sharedLink) {
      throw new ForbiddenException('Sign in to add items to your library');
    }
    const ids = [...new Set(dto.assetIds.map((id) => id.toLowerCase()))];
    let allowed: Set<string>;
    if (dto.sharedLinkKey || dto.sharedLinkSlug) {
      const link = dto.sharedLinkKey
        ? await this.sharedLinkRepository.getByKey(
            Buffer.from(dto.sharedLinkKey, dto.sharedLinkKey.length === 100 ? 'hex' : 'base64url'),
          )
        : await this.sharedLinkRepository.getBySlug(dto.sharedLinkSlug!);
      const live = !!link && (!link.expiresAt || new Date(link.expiresAt) > new Date());
      if (!live) {
        throw new BadRequestException('This link is no longer shared');
      }
      // a link with a password proves it through its own session, never by its key alone
      // FL-826: the copy shares the stored original, which a link limited to web size never hands out
      if (!link.allowDownload || link.password || link.webSizeOnly) {
        throw new ForbiddenException('This link does not allow saving its items');
      }
      allowed = await this.accessRepository.asset.checkSharedLinkAccess(link.id, new Set(ids));
    } else {
      allowed = await this.checkAccess({ auth, permission: Permission.AssetDownload, ids });
    }
    if (ids.some((id) => !allowed.has(id))) {
      throw new BadRequestException('Not found or no access');
    }
    const needed = await this.assetRepository.getOriginalBytes(ids, auth.user.id);
    if (auth.user.quotaSizeInBytes !== null && auth.user.quotaSizeInBytes < auth.user.quotaUsageInBytes + needed) {
      throw new BadRequestException('There is not enough space in your library for these items');
    }

    const copies = BaseService.create(PartnerCopyService, this);
    const response: AssetCopyToLibraryResponseDto = { added: [], alreadyInLibrary: [], notAdded: [] };
    for (const id of ids) {
      const result = await copies.copyToLibrary(id, auth.user.id);
      if (result.status === 'added') {
        response.added.push({ sourceId: id, assetId: result.copyId });
      } else if (result.status === 'exists') {
        response.alreadyInLibrary.push(id);
      } else {
        response.notAdded.push(id);
      }
    }
    return response;
  }

  async updateAll(auth: AuthDto, dto: AssetBulkUpdateDto, sharedFavoritesSet = false): Promise<void> {
    const normalized = withApproximateDate(dto);
    const {
      ids,
      isFavorite,
      libraryScope,
      visibility,
      dateTimeOriginal,
      latitude,
      longitude,
      rating,
      description,
      title,
      artist,
      copyright,
      duplicateId,
      dateTimeRelative,
      dateAccuracy,
      dateDetail,
    } = normalized;
    const timeZone = dateAccuracy ? undefined : normalized.timeZone;

    if (!sharedFavoritesSet && isFavoriteOnly(dto)) {
      const ownedIds = await this.setSharedFavorites(auth, ids, isFavorite!);
      if (ownedIds.length === 0) {
        return;
      }
      await this.updateAll(auth, { ids: ownedIds, isFavorite }, true);
      return;
    }

    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids });
    if (visibility) {
      await this.assertNoPrintBack(ids);
    }

    const newlyFavorite = isFavorite === true ? await this.notYetFavorite(ids) : [];
    const originIds = visibility === AssetVisibility.Locked ? await this.assetRepository.findLockGroupIds(ids) : ids;
    const admitted = new Set(originIds);
    const { locationVideoIds, locked, visibilityIds, scopeIds } = await this.partnerOriginRepository.withOriginEdit(
      'asset',
      originIds,
      [],
      async () => {
        const locked =
          visibility === AssetVisibility.Locked
            ? await this.assetRepository.lock(ids, AssetLockReason.Marked, auth.user.id)
            : [];
        const visibilityIds =
          visibility === AssetVisibility.Locked ? await this.assetRepository.findLockGroupIds(ids) : [];
        if (visibilityIds.some((id) => !admitted.has(id)))
          throw new ConflictException('Lock group changed; retry the update');
        const storedVisibility = visibility === AssetVisibility.Locked ? undefined : visibility;
        const assetDto = omitBy(
          {
            isFavorite,
            visibility: storedVisibility,
            duplicateId,
            dateAccuracy,
            dateDetail,
            ...getAssetDateTimeUpdates(dateTimeOriginal, timeZone),
          },
          isUndefined,
        );
        // FL-51: null coordinates remove the location (the geolocation utility's "Remove location")
        const clearLocation = latitude === null && longitude === null;
        const exifDto = omitBy(
          {
            latitude: clearLocation ? undefined : (latitude ?? undefined),
            longitude: clearLocation ? undefined : (longitude ?? undefined),
            rating,
            description,
            title,
            artist,
            copyright,
            dateTimeOriginal: withDateTimeOffset(dateTimeOriginal),
          },
          isUndefined,
        );

        // FL-36 (V-24): moving items releases their typed place names, as a single edit does
        // (`updateExif`), so reverse geocoding names the new spot instead of keeping the old place.
        const moved = !clearLocation && (isNumber(latitude) || isNumber(longitude));
        if (Object.keys(exifDto).length > 0) {
          await this.assetRepository.updateAllExif(ids, exifDto, moved ? [...placeProperties] : []);
        }

        // FL-51: a Live Photo's paired video carries the same location, so it goes with the photo's
        const locationVideoIds = clearLocation ? await this.getLivePhotoVideoIds(ids) : [];
        if (clearLocation) {
          await this.assetRepository.clearLocation([...ids, ...locationVideoIds]);
        }

        const extractedTimeZone = extractTimeZone(dateTimeOriginal);

        const updatedDateTimes =
          (dateTimeRelative !== undefined && dateTimeRelative !== 0) ||
          timeZone !== undefined ||
          extractedTimeZone !== undefined
            ? await this.assetRepository.updateDateTimeOriginal(
                ids,
                dateTimeRelative,
                timeZone ?? extractedTimeZone?.name,
                // FL-936: a shift or a zone alone leaves a photo dated to a year or a decade as it is
                dateTimeOriginal === undefined,
              )
            : [];

        if (Object.keys(assetDto).length > 0) {
          await this.assetRepository.updateAll(ids, assetDto);
        }
        const unknownZoneIds = updatedDateTimes.filter(({ timeZone }) => !timeZone).map(({ assetId }) => assetId);
        const previousClocks = new Map(
          (unknownZoneIds.length > 0 ? await this.assetRepository.getByIds(unknownZoneIds) : []).map((asset) => [
            asset.id,
            asset,
          ]),
        );
        const dateTimeUpdates = new Map<string, { id: string; fileCreatedAt: Date; localDateTime: Date }>();
        for (const { assetId, dateTimeOriginal, timeZone } of updatedDateTimes) {
          const update = getAssetDateTimeUpdates(
            dateTimeOriginal?.toISOString(),
            timeZone,
            previousClocks.get(assetId),
          );
          if (update.fileCreatedAt && update.localDateTime) {
            dateTimeUpdates.set(assetId, {
              id: assetId,
              fileCreatedAt: update.fileCreatedAt,
              localDateTime: update.localDateTime,
            });
          }
        }
        if (dateTimeUpdates.size > 0) {
          await this.assetRepository.updateDateTimes(dateTimeUpdates.values().toArray());
        }

        await this.partnerOriginRepository.markOverridden('asset', ids, getAssetEditFields(dto), auth.user.id);
        if (visibilityIds.length > 0)
          await this.partnerOriginRepository.markOverridden(
            'asset',
            visibilityIds,
            [AssetOriginField.Visibility],
            auth.user.id,
          );
        const scopeIds =
          libraryScope === undefined ? [] : await this.assetRepository.setLibraryScope(ids, auth.user.id, libraryScope);
        return { locationVideoIds, locked, visibilityIds, scopeIds };
      },
    );
    if (locked.length > 0) {
      await this.afterAssetsLocked(locked);
      const pushed = new Set(ids);
      await this.notifyAssetsUpdated(
        locked.filter((id) => !pushed.has(id)),
        auth.user.id,
      );
    }

    // FL-326: edited fields of partner copies are the owner's from now on; copies of these items follow
    await recordAssetEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      ids,
      getAssetEditFields(dto),
    );

    const requested = new Set(ids);
    const siblingVisibilityIds = visibilityIds.filter((id) => !requested.has(id));
    if (siblingVisibilityIds.length > 0)
      await recordAssetEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        auth.user.id,
        siblingVisibilityIds,
        [AssetOriginField.Visibility],
      );

    // A lock or unlock carries whole stacks along (FL-34, FL-53), including siblings `ids` never names;
    // push the same real-time update to `ids` and to every one of them, so every open session reflects
    // the change at once.
    if (visibility !== undefined) {
      const siblingIds = (await this.assetRepository.getStackSiblingIds(ids)) ?? [];
      await this.notifyAssetsUpdated([...ids, ...siblingIds], auth.user.id);
    }

    if (libraryScope !== undefined) await this.afterLibraryScopeChange(scopeIds, auth.user.id);

    // Locking keeps album membership (owner decision, September 22, 2026): the asset stays in its albums
    // and every album read hides it from everyone but its owner's elevated session, so it is back in
    // place once unlocked. Upstream removed it from all albums when it moved into the Locked folder.

    await this.emitAssetsChanged(ids);
    if (newlyFavorite.length > 0) {
      await this.eventRepository.emit('AssetsFavorited', { assetIds: newlyFavorite, userId: auth.user.id });
    }
    const sidecarFields = [
      dateTimeOriginal,
      latitude,
      longitude,
      rating,
      description,
      title,
      artist,
      copyright,
      dateTimeRelative,
      timeZone,
    ];
    if (sidecarFields.some((value) => value !== undefined)) {
      await this.jobRepository.queueAll(
        [...ids, ...locationVideoIds].map((id) => ({ name: JobName.SidecarWrite, data: { id } })),
      );
    }
  }

  /** FL-1974: read before the write, so a photo that already was a favourite does not start an automation again. */
  private notYetFavorite(ids: string[]): Promise<string[]> {
    return this.assetRepository.getNotFavoriteIds(ids);
  }

  /** Tells the owner's open pages, and makes what a Library item needs. Boards items skip some of that work. */
  async afterLibraryScopeChange(ids: string[], ownerId: string): Promise<void> {
    await this.notifyAssetsUpdated(ids, ownerId);
    const libraryIds: string[] = [];
    for (const { id, libraryScope } of await this.assetRepository.getByIds(ids)) {
      if (libraryScope === LibraryScope.Design) this.websocketRepository.clientSend('on_asset_delete', ownerId, id);
      else libraryIds.push(id);
    }
    if (libraryIds.length > 0) {
      await this.queueMissingLibraryWork(libraryIds);
    }
  }

  /**
   * FL-2493: only what is missing, so an item that goes in and out of the Library is not read from disk again. The
   * jobs wait in their own queues, which quiet hours and pauses hold like any other.
   *
   * Everything `JobService` starts after a thumbnail job with `notify` has to be here too, for an item that has its
   * pictures already.
   */
  private async queueMissingLibraryWork(ids: string[]): Promise<void> {
    const config = await this.getConfig({ withCache: true });
    const { machineLearning } = config;
    const { selections, options } = unfinishedProcessing(config);
    const missing = (name: Parameters<AssetJobRepository['getUnfinishedIds']>[0]) =>
      this.assetJobRepository.getUnfinishedIds(name, { ...options, queue: this.jobRepository.getQueueName(name) }, ids);
    const withoutThumbnails = new Set(await missing(JobName.AssetGenerateThumbnails));
    const jobs: JobItem[] = [...withoutThumbnails].map((id) => ({
      name: JobName.AssetGenerateThumbnails,
      data: { id, notify: true },
    }));
    const add = (found: string[], job: (id: string) => JobItem) => {
      jobs.push(...found.filter((id) => !withoutThumbnails.has(id)).map((id) => job(id)));
    };

    const { video, search, faces, text } = selections;
    const unsearched = new Set<string>();
    for (const [name, enabled] of [video, search, faces, text]) {
      if (!enabled) continue;
      const found = await missing(name);
      if (name === JobName.SmartSearch) for (const id of found) unsearched.add(id);
      add(found, (id) => ({ name, data: { id } }));
    }

    const describes = isImageDescriptionEnabled(machineLearning);
    if (describes || isNsfwDetectionEnabled(machineLearning)) {
      const name = describes ? JobName.ImageDescription : JobName.NsfwDetection;
      add(await this.assetJobRepository.getUncheckedIds(name, ids), (id) => ({ name, data: { id } }));
    }

    // Album rules and pets leave Boards items out, so what follows a search or a description runs once more, without
    // the model. An item that still waits for its search gets it then.
    if (search[1] || describes) {
      const fresh = (await this.assetJobRepository.getNewToLibraryIds(ids)).filter((id) => !unsearched.has(id));
      add(fresh, (id) =>
        search[1]
          ? { name: JobName.SmartSearchPostprocess, data: { id } }
          : { name: JobName.ImageEnrichmentPostprocess, data: { id, description: true } },
      );
    }
    if (jobs.length > 0) {
      await this.jobRepository.queueAll(jobs);
    }
  }

  /** FL-51: the paired videos of these Live Photos that are not already among them. */
  private async getLivePhotoVideoIds(ids: string[]): Promise<string[]> {
    const assets = await this.assetRepository.getByIds(ids);
    const named = new Set(ids);
    return [
      ...new Set(
        assets.map(({ livePhotoVideoId }) => livePhotoVideoId).filter((id): id is string => !!id && !named.has(id)),
      ),
    ];
  }

  /**
   * Assets locked outside this service (FL-34: the iCloud reconciler locking Apple Hidden photos) get
   * the same follow-up as a lock made here, once that lock has committed.
   */
  @OnEvent({ name: 'AssetLockAll' })
  async onAssetLockAll({ assetIds, userId }: ArgOf<'AssetLockAll'>): Promise<void> {
    await this.afterAssetsLocked(assetIds);
    await this.notifyAssetsUpdated(assetIds, userId);
  }

  @OnEvent({ name: 'AssetLocalEffects', priority: -1 })
  async onAssetLocalEffects({ lockedCascade, ownerId }: ArgOf<'AssetLocalEffects'>): Promise<void> {
    if (!lockedCascade) return;
    await this.afterAssetsLocked(lockedCascade.assetIds, true);
    await this.notifyAssetsUpdated(lockedCascade.assetIds, ownerId);
  }

  /**
   * Push assets whose visibility a transactional archive changed outside `updateAll` (FL-32), with
   * their stack siblings, to the owner's open sessions, the same real-time update `updateAll` sends.
   */
  /**
   * A visibility change written outside `updateAll` (the transactional archive and its undo, FL-32):
   * the same FL-326 bookkeeping — the visibility is the owner's on partner copies, copies that follow
   * these items receive it — then the real-time update.
   */
  async recordVisibilityEdit(ids: string[], ownerId: string): Promise<void> {
    await recordAssetEdit({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, ownerId, ids, [
      AssetOriginField.Visibility,
    ]);
    await this.notifyVisibilityChanged(ids, ownerId);
  }

  async notifyVisibilityChanged(ids: string[], ownerId: string): Promise<void> {
    const siblingIds = (await this.assetRepository.getStackSiblingIds(ids)) ?? [];
    await this.notifyAssetsUpdated([...new Set([...ids, ...siblingIds])], ownerId);
  }

  /**
   * Lock (FL-34): the owner's own lock, recorded as `marked`. A lock is metadata: the assets keep their
   * albums, favourites, tags, faces and stored visibility, and every read except the owner's elevated
   * session stops showing them. Stacks and live photos lock as a whole. No elevated session is needed
   * to lock: it only hides.
   */
  async lock(auth: AuthDto, dto: BulkIdsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.ids });
    // FL-326: locking a partner copy makes its visibility the owner's; copies of these items follow it
    await this.lockAssetsAs(auth.user.id, dto.ids, (visibilityIds) =>
      recordAssetEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        auth.user.id,
        visibilityIds,
        [AssetOriginField.Visibility],
      ),
    );
  }

  /** A sensitive verdict nobody reviewed was written or removed: the copies of these items follow it. */
  private propagateSensitive(assetIds: string[], tx?: Kysely<DB>) {
    return propagateAssetFields(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      assetIds,
      [AssetOriginField.Sensitive],
      tx,
    );
  }

  /** Removes metadata; the copies of items that lose a sensitive verdict follow, committed together. */
  private async deleteSensitiveMetadata(items: { assetId: string; key: string }[], remove: () => Promise<void>) {
    const ids = [
      ...new Set(items.filter(({ key }) => key === AssetMetadataKey.MlEnrichment).map(({ assetId }) => assetId)),
    ];
    if (ids.length === 0) return remove();
    await this.partnerOriginRepository.withOriginEdit('asset', ids, [], async (tx) => {
      await remove();
      await this.propagateSensitive(ids, tx);
    });
  }

  /**
   * A sensitive verdict written through the metadata API locks the asset like the detector's own
   * (FL-34): an owner's review marking it sensitive is their lock (`marked`); a detection result locks
   * it as `detected` when "hide sensitive detections" is on. Nothing is ever unlocked here.
   *
   * FL-2444: a verdict also goes to the item's copies when it makes no lock, and only a review is the owner's own
   * edit. That commits with the verdict, so no update from the source comes in between.
   */
  private async writeSensitiveMetadata<T>(
    auth: AuthDto,
    items: { assetId: string; key: string; value: unknown }[],
    write: () => Promise<T>,
  ): Promise<T> {
    const verdicts = items.filter(({ key }) => key === AssetMetadataKey.MlEnrichment);
    if (verdicts.length === 0) return write();
    const isReview = ({ value }: { value: unknown }) =>
      typeof (value as { nsfwDetection?: { review?: { isNsfw?: unknown } } } | null)?.nsfwDetection?.review?.isNsfw ===
      'boolean';
    const reviewedIds = verdicts.filter((item) => isReview(item)).map(({ assetId }) => assetId);
    const unreviewedIds = verdicts.filter((item) => !isReview(item)).map(({ assetId }) => assetId);
    const marked: string[] = [];
    const detected: string[] = [];
    for (const { assetId, key, value } of items) {
      if (key !== AssetMetadataKey.MlEnrichment || deriveIsNsfwFromMetadata(value) !== true) {
        continue;
      }

      const review = (value as { nsfwDetection?: { review?: { isNsfw?: unknown } } }).nsfwDetection?.review;
      if (review?.isNsfw === true) {
        marked.push(assetId);
      } else {
        detected.push(assetId);
      }
    }

    const hideDetections =
      detected.length > 0 && isNsfwHidingEnabled((await this.getConfig({ withCache: true })).machineLearning);
    const lockIds = [...marked, ...(hideDetections ? detected : [])];
    const originIds = [
      ...new Set([
        ...items.map(({ assetId }) => assetId),
        ...(lockIds.length > 0 ? await this.assetRepository.findLockGroupIds(lockIds) : []),
      ]),
    ];
    const admitted = new Set(originIds);
    const { result, markedLocked, detectedLocked, visibilityIds } = await this.partnerOriginRepository.withOriginEdit(
      'asset',
      originIds,
      [],
      () =>
        this.databaseRepository.withAssetMetadataLocks(originIds, async (trx) => {
          if (lockIds.length > 0) await this.assetRepository.lockGroupRows(lockIds, trx);
          const currentGroup = lockIds.length > 0 ? await this.assetRepository.findLockGroupIds(lockIds) : [];
          if (currentGroup.some((id) => !admitted.has(id)))
            throw new ConflictException('Lock group changed; retry the update');
          const visibilityIds = marked.length > 0 ? await this.assetRepository.findLockGroupIds(marked) : [];
          const result = await write();
          const markedLocked =
            marked.length > 0 ? await this.assetRepository.lock(marked, AssetLockReason.Marked, auth.user.id) : [];
          const detectedLocked = hideDetections
            ? await this.assetRepository.lock(detected, AssetLockReason.Detected, null)
            : [];
          if (visibilityIds.length > 0)
            await this.partnerOriginRepository.markOverridden(
              'asset',
              visibilityIds,
              [AssetOriginField.Visibility],
              auth.user.id,
              trx,
            );
          await recordAssetEdit(
            { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
            auth.user.id,
            reviewedIds,
            [AssetOriginField.Sensitive],
            trx,
          );
          if (unreviewedIds.length > 0) await this.propagateSensitive(unreviewedIds, trx);
          return { result, markedLocked, detectedLocked, visibilityIds };
        }),
    );
    if (markedLocked.length > 0) {
      await this.afterAssetsLocked(markedLocked);
      await this.notifyAssetsUpdated(markedLocked, auth.user.id);
    }
    if (detectedLocked.length > 0) await this.afterAssetsLocked(detectedLocked);
    if (visibilityIds.length > 0)
      await recordAssetEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        auth.user.id,
        visibilityIds,
        [AssetOriginField.Visibility],
      );
    return result;
  }

  /**
   * Shift capture dates by a number of minutes from recorded starting dates (FL-32).
   *
   * `updateAll` with `dateTimeRelative` adds to whatever the date is now, so sending it twice moves
   * an item twice. This sets each item to `from + minutes` instead and otherwise follows the same
   * steps — the capture date and its lock, then the asset's own dates, then the sidecar — so it ends
   * in the same place, and sending it again changes nothing. The durable bulk runner records `from`
   * before a batch is first sent, which is what makes an interrupted or retried shift safe.
   */
  async shiftDateTimeOriginalFrom(auth: AuthDto, items: { id: string; from: Date }[], minutes: number): Promise<void> {
    const ids = items.map(({ id }) => id);
    if (ids.length === 0) {
      return;
    }

    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids });

    const fields = [AssetOriginField.DateTimeOriginal];
    await this.partnerOriginRepository.withOriginEdit('asset', ids, [], async () => {
      const previousClocks = new Map((await this.assetRepository.getByIds(ids)).map((asset) => [asset.id, asset]));
      const shiftById = new Map<string, { assetId: string; dateTimeOriginal: Date }>();
      for (const { id, from } of items) {
        // FL-936: a year or a decade has no clock to shift
        if (previousClocks.get(id)?.dateAccuracy) {
          continue;
        }
        shiftById.set(id, { assetId: id, dateTimeOriginal: new Date(from.getTime() + minutes * 60_000) });
      }
      if (shiftById.size > 0) {
        const updatedRows = await this.assetRepository.setDateTimeOriginals(shiftById.values().toArray());
        const dateTimeUpdates: Array<{ id: string; fileCreatedAt: Date; localDateTime: Date }> = [];
        for (const updated of updatedRows) {
          const update = getAssetDateTimeUpdates(
            updated.dateTimeOriginal?.toISOString(),
            updated.timeZone,
            previousClocks.get(updated.assetId),
          );
          if (update.fileCreatedAt && update.localDateTime) {
            dateTimeUpdates.push({
              id: updated.assetId,
              fileCreatedAt: update.fileCreatedAt,
              localDateTime: update.localDateTime,
            });
          }
        }
        if (dateTimeUpdates.length > 0) {
          await this.assetRepository.updateDateTimes(dateTimeUpdates);
        }
      }
      await this.partnerOriginRepository.markOverridden('asset', ids, fields, auth.user.id);
    });

    // FL-326: as `updateAll` does, the shifted date is the owner's on partner copies, and copies follow it
    await recordAssetEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      ids,
      fields,
    );
    await this.jobRepository.queueAll(ids.map((id) => ({ name: JobName.SidecarWrite, data: { id } })));
  }

  /** FL-2490: the owner's private note. Update access is the owner's alone, and needs the PIN for a Locked item. */
  async getNote(auth: AuthDto, id: string): Promise<AssetNoteDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    return { note: await this.assetRepository.getNote(id) };
  }

  async updateNote(auth: AuthDto, id: string, { note, from }: AssetNoteUpdateDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (note.length > MAX_NOTE_LENGTH && note.length >= (await this.assetRepository.getNote(id)).length) {
      throw new BadRequestException(`A note can have at most ${MAX_NOTE_LENGTH} characters`);
    }
    if (from === undefined) {
      await this.assetRepository.setNote(id, note);
    } else if (!(await this.assetRepository.replaceNote(id, note, from))) {
      throw new ConflictException('The note was changed in the meantime');
    }
  }

  async copy(auth: AuthDto, dto: AssetCopyDto): Promise<void> {
    const {
      sourceId,
      targetId,
      albums = true,
      sidecar = true,
      sharedLinks = true,
      stack = true,
      favorite = true,
    } = dto;

    await this.requireAccess({ auth, permission: Permission.AssetCopy, ids: [sourceId, targetId] });
    const [source, target] = await Promise.all([
      this.assetRepository.getForCopy(sourceId),
      this.assetRepository.getForCopy(targetId),
    ]);

    if (!source || !target) {
      throw new BadRequestException('Both assets must exist');
    }
    if (sourceId === targetId) {
      throw new BadRequestException('Source and target id must be distinct');
    }

    // first: a note with nowhere to go refuses the whole copy, since the source may be deleted after it
    if (!(await this.assetRepository.carryNotes([sourceId], [targetId]))) {
      throw new BadRequestException(LOCKED_NOTE_REASON);
    }
    if (albums) {
      await this.albumRepository.copyAlbums({ sourceAssetId: sourceId, targetAssetId: targetId });
    }
    if (sharedLinks) {
      await this.sharedLinkAssetRepository.copySharedLinks({ sourceAssetId: sourceId, targetAssetId: targetId });
    }
    if (stack) {
      await this.copyStack(auth, { sourceAsset: source, targetAsset: target });
    }
    if (favorite) {
      await this.assetRepository.update({ id: targetId, isFavorite: source.isFavorite });
    }
    if (sidecar) {
      await this.copySidecar({ sourceAsset: source, targetAsset: target });
    }
  }

  private async copyStack(
    auth: AuthDto,
    pair: {
      sourceAsset: { id: string; stackId: string | null };
      targetAsset: { id: string; stackId: string | null };
    },
  ): Promise<void> {
    if (!pair.sourceAsset.stackId) {
      return;
    }

    let sequenced = false;
    await this.stackRepository.copyMembership(pair.sourceAsset.id, pair.targetAsset.id, auth, (flag) => {
      sequenced = flag;
    });
    if (sequenced) {
      await this.stackRepository.enqueueLocalEffects();
    }
  }

  private async copySidecar(pair: {
    sourceAsset: { files: AssetFile[] };
    targetAsset: {
      id: string;
      ownerId: string;
      files: AssetFile[];
      originalPath: string;
      physicalOriginalFileId?: string | null;
      libraryReadOnly: boolean | null;
    };
  }): Promise<void> {
    const { sourceAsset, targetAsset } = pair;
    const sourceSidecar = getAssetFiles(sourceAsset.files).sidecarFile;
    if (!sourceSidecar?.path) {
      return;
    }

    const isNonCanonicalShared =
      Boolean(targetAsset.physicalOriginalFileId) &&
      !(await this.physicalFileRepository.isOriginalCanonical(targetAsset.id, targetAsset.physicalOriginalFileId!));
    const useUploadSidecarPath = Boolean(targetAsset.libraryReadOnly) || isNonCanonicalShared;
    const destinationPath = useUploadSidecarPath
      ? StorageCore.getNestedPath(StorageFolder.Upload, targetAsset.ownerId, `${targetAsset.id}.xmp`)
      : `${targetAsset.originalPath}.xmp`;

    const existingSidecar = getAssetFiles(targetAsset.files ?? []).sidecarFile;

    if (useUploadSidecarPath) {
      this.storageCore.ensureFolders(destinationPath);
    }

    await this.storageRepository.copyFile(sourceSidecar.path, destinationPath);
    await this.assetRepository.upsertFile({
      assetId: targetAsset.id,
      path: destinationPath,
      type: AssetFileType.Sidecar,
    });

    if (existingSidecar?.path && existingSidecar.path !== destinationPath && !targetAsset.libraryReadOnly) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [existingSidecar.path] } });
    }
    await this.assetRepository.unlockProperties(targetAsset.id, ['dateTimeOriginal']);
    await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: targetAsset.id } });
  }

  @OnJob({ name: JobName.AssetDeleteCheck, queue: QueueName.BackgroundTask })
  async handleAssetDeletionCheck(): Promise<JobStatus> {
    const settings = await this.getConfig({ withCache: false });
    const retentionDays = settings.trash.enabled ? settings.trash.days : 0;
    const expirationCutoff = DateTime.now()
      .minus(Duration.fromObject({ days: retentionDays }))
      .toJSDate();

    for await (const batch of batched(this.assetJobRepository.streamForDeletedJob(expirationCutoff))) {
      await this.jobRepository.queueAll(
        batch.map(({ id, isOffline }) => ({ name: JobName.AssetDelete, data: { id, deleteOnDisk: !isOffline } })),
      );
      advanceJobProgress(batch.length);
    }

    const bookmarkHoldUntil = bookmarksHeldUntil(await this.trashRepository.startBookmarkClock());
    if (settings.trash.enabled || bookmarkHoldUntil.getTime() <= Date.now()) {
      const purgedBookmarks = await this.trashRepository.deleteExpiredBookmarks(expirationCutoff);
      if (purgedBookmarks > 0) {
        this.logger.log(`Permanently deleted ${purgedBookmarks} saved link(s) from the trash`);
        advanceJobProgress(purgedBookmarks);
      }
    }

    const orphanedVersions = await this.assetEditRepository.releaseOrphanedVideoVersions();
    if (orphanedVersions.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: orphanedVersions } });
    }

    const orphanedHdr = await this.assetRepository.releaseStudioHdrIntermediates();
    if (orphanedHdr.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: orphanedHdr } });
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDelete, queue: QueueName.BackgroundTask })
  async handleAssetDeletion(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    const deferred = deferJobAdoption(async () => {
      const status = await this.deleteAsset(job);
      if (status === JobStatus.Failed) {
        throw new Error('Asset deletion could not publish');
      }
    });
    if (deferred) {
      return JobStatus.Success;
    }
    return this.deleteAsset(job);
  }

  private async deleteAsset(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    const { id, deleteOnDisk } = job;
    const isQueuedExecution = Boolean(queueExecution.getStore());

    const record = await this.assetJobRepository.getForAssetDeletion(id);
    if (!record) {
      this.logger.debug(`Skipped deleting asset ${id}: it is already gone`);
      return JobStatus.Skipped;
    }

    if (!record.deletedAt && !(await this.isOrphanedMotionPart(record))) {
      this.logger.warn(`Skipped deleting asset ${id}: it is no longer in the trash`);
      return JobStatus.Skipped;
    }

    let removedOriginalPath: string | undefined;
    let additionalOriginals: JobOf<JobName.FileDelete>['additionalOriginals'];
    const isSharedOriginal = await this.physicalFileRepository.isOriginalShared(id);

    const removed = await this.assetRepository.remove(record, {
      files: (snapshot) => {
        const mappedFiles = getAssetFiles(snapshot.files);
        const pathsToDelete: (string | null | undefined)[] = [
          mappedFiles.thumbnailFile?.path,
          mappedFiles.previewFile?.path,
          mappedFiles.fullsizeFile?.path,
          mappedFiles.editedFullsizeFile?.path,
          mappedFiles.editedPreviewFile?.path,
          mappedFiles.editedThumbnailFile?.path,
          mappedFiles.encodedVideoFile?.path,
          ...(record.type === AssetType.Video
            ? StorageCore.getLegacyVideoDuplicateFramePaths(record.ownerId, record.id)
            : []),
          ...(snapshot.videoEditPaths ?? []),
          ...snapshot.derivedPaths,
        ];

        const ownsOriginalFile = deleteOnDisk && !record.isOffline && !record.libraryId;
        if (
          record.libraryId &&
          mappedFiles.sidecarFile &&
          mappedFiles.sidecarFile.path ===
            StorageCore.getNestedPath(StorageFolder.Upload, record.ownerId, `${record.id}.xmp`)
        ) {
          pathsToDelete.push(mappedFiles.sidecarFile.path);
        }

        if (ownsOriginalFile) {
          additionalOriginals = snapshot.additionalOriginals.map((extra) => ({
            ...extra,
            checksum: extra.checksum.toString('hex'),
            ownerId: record.ownerId,
            assetId: id,
          }));
          pathsToDelete.push(
            ...additionalOriginals.map((extra) => extra.path),
            mappedFiles.sidecarFile?.path,
            snapshot.originalPath,
            snapshot.reservationTemporaryPath ?? undefined,
          );
          removedOriginalPath = snapshot.originalPath;
        }

        for (const pendingMove of snapshot.pendingMoves) {
          const isOwnerOwnedPath =
            pendingMove.pathType === AssetPathType.Original || pendingMove.pathType === AssetFileType.Sidecar;
          const preserveSharedOriginal = isSharedOriginal && pendingMove.pathType === AssetPathType.Original;
          if ((ownsOriginalFile || !isOwnerOwnedPath) && !preserveSharedOriginal) {
            pathsToDelete.push(pendingMove.oldPath, pendingMove.newPath);
            if (pendingMove.pathType === AssetPathType.Original) {
              additionalOriginals ??= [];
              for (const pendingPath of [pendingMove.oldPath, pendingMove.newPath]) {
                if (
                  pendingPath &&
                  pendingPath !== removedOriginalPath &&
                  additionalOriginals.every((extra) => extra.path !== pendingPath)
                ) {
                  additionalOriginals.push({
                    path: pendingPath,
                    ownerId: record.ownerId,
                    assetId: id,
                    originalFileName: record.originalFileName,
                    checksum: Buffer.from(record.checksum).toString('hex'),
                    sizeInBytes: record.exifInfo?.fileSizeInByte ?? 0,
                  });
                }
              }
            }
          }
          pathsToDelete.push(pendingMove.stagedPath);
        }

        return [...new Set(pathsToDelete.filter((filePath): filePath is string => Boolean(filePath)))];
      },
      deletedAt: record.deletedAt,
      queue: (files) =>
        this.jobRepository.queue({
          name: JobName.FileDelete,
          data: {
            files,
            removedAssetId: id,
            ...(isQueuedExecution && { removedAssetOwnerId: record.ownerId }),
            ...(additionalOriginals?.length && { additionalOriginals }),
            ...(removedOriginalPath && {
              original: {
                path: removedOriginalPath,
                ownerId: record.ownerId,
                assetId: id,
                originalFileName: record.originalFileName,
                checksum: Buffer.from(record.checksum).toString('hex'),
                sizeInBytes: record.exifInfo?.fileSizeInByte ?? 0,
              },
            }),
          },
        }),
    });

    if (!removed) {
      this.logger.debug(`Skipped deleting asset ${id}: it was removed meanwhile`);
      return JobStatus.Skipped;
    }

    await this.afterAssetRemoval(id, 'update the storage usage', async () => {
      if (!record.libraryId) {
        const extraBytes = removed.additionalOriginals.reduce((sum, item) => sum + item.sizeInBytes, 0);
        await this.userRepository.updateUsage(record.ownerId, -((record.exifInfo?.fileSizeInByte || 0) + extraBytes));
      }
    });

    if (record.libraryId) {
      const targetLibraryId = record.libraryId;
      await this.afterAssetRemoval(id, 'finish removing its library', async () => {
        if (await this.libraryRepository.deleteIfRemovedAndEmpty(targetLibraryId)) {
          this.logger.log(`Deleted library ${targetLibraryId}: its last item is gone`);
        }
      });
    }

    if (!isQueuedExecution) {
      await this.afterAssetRemoval(id, 'announce the deletion', () =>
        this.eventRepository.emit('AssetDelete', { assetId: id, userId: record.ownerId }),
      );
    }

    const electNextOwner = async () => {
      if (!record.physicalOriginalFileId) {
        return;
      }
      const nextCanonical = await this.physicalFileRepository.electNextCanonical(record.physicalOriginalFileId);
      if (nextCanonical) {
        await this.jobRepository.queue({
          name: JobName.StorageTemplateMigrationSingle,
          data: { id: nextCanonical.assetId },
        });
      }
    };
    if (isQueuedExecution) {
      await electNextOwner();
    } else {
      await this.afterAssetRemoval(id, 'hand its shared file to another asset', electNextOwner);
    }

    await this.afterAssetRemoval(id, 'queue the deletion of its motion part', async () => {
      if (!record.livePhotoVideoId) {
        return;
      }
      const remainingRefs = await this.assetRepository.getLivePhotoCount(record.livePhotoVideoId);
      if (remainingRefs === 0) {
        await this.jobRepository.queue({
          name: JobName.AssetDelete,
          data: { id: record.livePhotoVideoId, deleteOnDisk },
        });
      }
    });

    return JobStatus.Success;
  }

  private async afterAssetRemoval(id: string, actionLabel: string, operation: () => Promise<void>): Promise<void> {
    const tx = publicationTransaction.getStore();
    const hasSql = typeof (tx as { executeQuery?: unknown } | undefined)?.executeQuery === 'function';
    if (tx && hasSql) {
      await sql`SAVEPOINT asset_after_removal`.execute(tx);
    }
    try {
      await operation();
      if (tx && hasSql) {
        await sql`RELEASE SAVEPOINT asset_after_removal`.execute(tx);
      }
    } catch (error: any) {
      if (tx && hasSql) {
        const pgCode = (error as { code?: string })?.code;
        if (pgCode === '40P01' || pgCode === '40001') {
          throw error;
        }
        await sql`ROLLBACK TO SAVEPOINT asset_after_removal`.execute(tx);
        await sql`RELEASE SAVEPOINT asset_after_removal`.execute(tx);
      }
      this.logger.error(`Deleted asset ${id} but could not ${actionLabel}: ${error}`, error?.stack);
    }
  }

  /** FL-967: a back leaves through its front's Remove back, which puts it back where it was. */
  private async assertNoPrintBack(ids: string[]) {
    if ((await this.assetRepository.getPrintBackIds(ids)).length > 0) {
      throw new BadRequestException('This scan is the back of a print. Remove it from the print first');
    }
  }

  private async isOrphanedMotionPart(asset: { id: string; visibility: AssetVisibility }) {
    // FL-967: the back of a print is hidden too, and is nobody's leftover
    return (
      asset.visibility === AssetVisibility.Hidden &&
      (await this.assetRepository.getLivePhotoCount(asset.id)) === 0 &&
      (await this.assetRepository.getPrintBackIds([asset.id])).length === 0
    );
  }

  async deleteAll(
    auth: AuthDto,
    dto: AssetBulkDeleteDto,
    onlyPhotosItems = false,
  ): Promise<AssetBulkDeleteResponseDto | void> {
    const targetIds = dto.ids;
    const forceDelete = dto.force;

    await this.requireAccess({ auth, permission: Permission.AssetDelete, ids: targetIds });
    await this.assertNoPrintBack(targetIds);

    if (!forceDelete && dto.libraryScope === LibraryScope.Personal) {
      const ownAssets = (await this.assetRepository.getByIds(targetIds)).filter(
        (asset) => asset.ownerId === auth.user.id,
      );
      const pairedVideoIds = new Set(await this.assetRepository.getLivePhotoVideoIds(targetIds));
      const isPairedMotion = (asset: { id: string }) => pairedVideoIds.has(asset.id);

      const sharedScopeIds = ownAssets
        .filter((asset) => asset.libraryScope === LibraryScope.Both && !isPairedMotion(asset))
        .map((asset) => asset.id);
      const boardsOnlyIds = ownAssets
        .filter(
          (asset) =>
            asset.libraryScope === LibraryScope.Design ||
            (asset.libraryScope === LibraryScope.Both && isPairedMotion(asset)),
        )
        .map((asset) => asset.id);

      const movedToBoardsIds =
        sharedScopeIds.length > 0
          ? await this.assetRepository.setLibraryScope(sharedScopeIds, auth.user.id, LibraryScope.Design)
          : [];
      if (movedToBoardsIds.length > 0) {
        await this.afterLibraryScopeChange(movedToBoardsIds, auth.user.id);
        await this.emitAssetsChanged(movedToBoardsIds);
      }

      const retainedSet = new Set([...sharedScopeIds, ...boardsOnlyIds, ...movedToBoardsIds]);
      const trashCandidateIds = targetIds.filter((id) => !retainedSet.has(id));
      if (trashCandidateIds.length > 0) {
        await this.deleteAll(auth, { ids: trashCandidateIds }, true);
      }

      const newlySharedIds =
        trashCandidateIds.length > 0
          ? (await this.assetRepository.getByIds(trashCandidateIds))
              .filter(
                (asset) =>
                  asset.ownerId === auth.user.id &&
                  asset.libraryScope === LibraryScope.Both &&
                  !asset.deletedAt &&
                  !isPairedMotion(asset),
              )
              .map((asset) => asset.id)
          : [];
      const movedLateIds =
        newlySharedIds.length > 0
          ? await this.assetRepository.setLibraryScope(newlySharedIds, auth.user.id, LibraryScope.Design)
          : [];
      if (movedLateIds.length > 0) {
        await this.afterLibraryScopeChange(movedLateIds, auth.user.id);
        await this.emitAssetsChanged(movedLateIds);
      }

      const allCoveredIds = [...new Set([...sharedScopeIds, ...movedToBoardsIds, ...newlySharedIds, ...movedLateIds])];
      const keptSet = new Set(
        (allCoveredIds.length > 0 ? await this.assetRepository.getByIds(allCoveredIds) : [])
          .filter((asset) => asset.libraryScope === LibraryScope.Design)
          .map((asset) => asset.id),
      );
      return { keptInBoards: targetIds.filter((id) => keptSet.has(id)) };
    }

    if (forceDelete) {
      await this.assetRepository.updateAll(targetIds, { deletedAt: new Date(), status: AssetStatus.Deleted });
      await this.eventRepository.emit('AssetDeleteAll', { assetIds: targetIds, userId: auth.user.id });
      return;
    }

    let sequencedIds: string[] = [];
    const trashedIds = await this.trashRepository.applyReviewed(
      auth.user.id,
      TrashReviewAction.Trash,
      targetIds,
      {
        lockedOwnerId: getLockedOwnerId(auth),
        privacy: getHiddenContentQueryOptions(auth),
        ...(onlyPhotosItems && { libraryScope: LibraryScope.Personal }),
      },
      () => true,
      auth,
      (captured) => {
        sequencedIds = captured;
      },
    );

    if (sequencedIds.length > 0) {
      await this.trashRepository.enqueueLocalEffects();
    }
    const sequencedSet = new Set(sequencedIds);
    const unsequencedIds = (trashedIds ?? []).filter((id) => !sequencedSet.has(id));
    if (unsequencedIds.length > 0) {
      await this.eventRepository.emit('AssetTrashAll', { assetIds: unsequencedIds, userId: auth.user.id });
    }
  }

  async getProcessingFailures(auth: AuthDto, query: ProcessingFailureQueryDto) {
    const failures = await this.assetJobRepository.getProcessingFailures(auth, query);
    return failures.flatMap(({ lastFailedAt, quarantinedAt, step, ...failure }) =>
      isProcessingFailureStep(step)
        ? [
            {
              ...failure,
              step,
              lastFailedAt: new Date(lastFailedAt).toISOString(),
              quarantinedAt: quarantinedAt ? new Date(quarantinedAt).toISOString() : null,
            },
          ]
        : [],
    );
  }

  retryProcessingFailures(auth: AuthDto, dto: ProcessingFailureActionDto) {
    return this.assetJobRepository.updateProcessingFailures(auth, dto, {
      queueName: (name) => this.jobRepository.getQueueName(name),
      enqueue: (tx, name, id) => this.jobRepository.queueInTransaction(tx, { name, data: { id } }),
    });
  }

  dismissProcessingFailures(auth: AuthDto, dto: ProcessingFailureActionDto) {
    return this.assetJobRepository.updateProcessingFailures(auth, dto);
  }

  private readonly allMetadataCache = new Map<string, { expiresAt: number; data: AssetAllMetadataResponseDto }>();

  async getContentCredentials(auth: AuthDto, id: string): Promise<AssetContentCredentialsDetailDto> {
    if (auth.sharedLink && !auth.sharedLink.showExif) {
      throw new ForbiddenException('This shared link hides metadata');
    }
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const asset = await this.assetRepository.getById(id);
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }
    if (isLockedRow(asset) && getLockedOwnerId(auth) !== asset.ownerId) {
      throw new ForbiddenException('Asset metadata is unavailable');
    }

    const row = await this.contentCredentialRepository?.getByAssetId(id);
    if (!row) {
      throw new NotFoundException('Content credentials not found');
    }

    return mapContentCredentialsDetail(row);
  }

  async getAllMetadata(auth: AuthDto, id: string): Promise<AssetAllMetadataResponseDto> {
    if (getOriginalLocationPolicy({ auth, purpose: 'download' }) !== OriginalLocationPolicy.Serve) {
      throw new ForbiddenException('This shared link hides metadata');
    }
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const asset = await this.assetRepository.getById(id, { files: true });
    if (!asset || (isLockedRow(asset) && getLockedOwnerId(auth) !== asset.ownerId)) {
      throw new ForbiddenException('Asset metadata is unavailable');
    }

    const { sidecarFile } = getAssetFiles(asset.files ?? []);
    const paths = [{ name: 'Original', path: asset.originalPath }];
    if (sidecarFile) paths.push({ name: 'Sidecar', path: sidecarFile.path });

    const stamps = await Promise.all(paths.map(({ path }) => this.storageRepository.stat(path)));
    const key = JSON.stringify([
      asset.checksum,
      !!auth.sharedLink,
      paths.map(({ path }, index) => [path, stamps[index].ino, stamps[index].size, stamps[index].ctimeMs]),
    ]);
    const now = Date.now();
    const cached = this.allMetadataCache.get(key);
    if (cached && cached.expiresAt > now) return cached.data;

    const sources = await Promise.all(
      paths.map(async ({ name, path }) => ({
        name,
        values: await withPlainCopy(path, (plain) => this.metadataRepository.readAllTags(plain), {
          viewerId: auth.sharedLink ? undefined : auth.user.id,
        }),
      })),
    );
    const data = collectAllMetadata(sources, !!auth.sharedLink);
    this.allMetadataCache.delete(key);
    this.allMetadataCache.set(key, { expiresAt: now + 60 * 60 * 1000, data });
    if (this.allMetadataCache.size > 16) {
      this.allMetadataCache.delete(this.allMetadataCache.keys().next().value!);
    }
    return data;
  }

  async getMetadata(auth: AuthDto, id: string): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const entries = await this.assetRepository.getMetadata(id);
    return entries.filter((entry) => !isReservedMetadataKey(entry.key));
  }

  /** FL-1359: what a font in Boards says about itself. Until the file has been read, its name stands in. */
  async getFont(auth: AuthDto, id: string): Promise<AssetFontResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const row = await this.assetRepository.getFont(id);
    if (!row || !mimeTypes.isFont(row.originalFileName)) {
      throw new NotFoundException('This item is not a font');
    }
    const from = row.font ?? fontFactsFromName(row.originalFileName);
    const facts = {
      family: from.family,
      style: from.style,
      weight: from.weight,
      italic: from.italic,
      glyphCount: from.glyphCount,
      axes: from.axes,
      instances: from.instances,
      features: from.features,
      scripts: from.scripts,
      license: from.license,
      licenseUrl: from.licenseUrl,
      faces: from.faces,
    };
    return { ...facts, browserLoadable: isBrowserFont(row.originalFileName), ready: !!row.font };
  }

  /** Year in Review groundwork: the viewer opened this asset. Shared-link visitors are not counted. */
  async recordView(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    await this.assetRepository.recordView(auth.user.id, id);
  }

  async getOcr(auth: AuthDto, id: string): Promise<AssetOcrResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const [ocrEntries, assetRecord] = await Promise.all([
      this.ocrRepository.getByAssetId(id),
      this.assetRepository.getForOcr(id),
    ]);

    if (!assetRecord) {
      throw new BadRequestException('Asset not found');
    }

    const imageDimensions = getDimensions({
      exifImageHeight: assetRecord.exifImageHeight,
      exifImageWidth: assetRecord.exifImageWidth,
      orientation: assetRecord.orientation,
    });

    return ocrEntries.map((entry) => transformOcrBoundingBox(entry, assetRecord.edits, imageDimensions));
  }

  async upsertBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkUpsertDto): Promise<AssetMetadataBulkResponseDto[]> {
    const assetIds = dto.items.map((entry) => entry.assetId);
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: assetIds });

    const seenKeys = new Set<string>();
    for (const entry of dto.items) {
      const compositeKey = `(${entry.assetId}, ${entry.key})`;
      if (seenKeys.has(compositeKey)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${compositeKey}"`);
      }
      seenKeys.add(compositeKey);
    }

    return this.writeSensitiveMetadata(auth, dto.items, () => this.assetRepository.upsertBulkMetadata(dto.items));
  }

  async upsertMetadata(auth: AuthDto, id: string, dto: AssetMetadataUpsertDto): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    const seenKeys = new Set<string>();
    for (const entry of dto.items) {
      if (seenKeys.has(entry.key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${entry.key}"`);
      }
      seenKeys.add(entry.key);
    }

    const scopedItems = dto.items.map((entry) => ({ assetId: id, ...entry }));
    return this.writeSensitiveMetadata(auth, scopedItems, () => this.assetRepository.upsertMetadata(id, dto.items));
  }

  async getMetadataByKey(auth: AuthDto, id: string, key: string): Promise<AssetMetadataResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const entry = isReservedMetadataKey(key) ? undefined : await this.assetRepository.getMetadataByKey(id, key);
    if (!entry) {
      throw new BadRequestException(`Metadata with key "${key}" not found for asset with id "${id}"`);
    }
    return entry;
  }

  async deleteMetadataByKey(auth: AuthDto, id: string, key: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (isReservedMetadataKey(key)) {
      throw new BadRequestException('Metadata key is reserved');
    }
    await this.deleteSensitiveMetadata([{ assetId: id, key }], () => this.assetRepository.deleteMetadataByKey(id, key));
  }

  async deleteBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkDeleteDto): Promise<void> {
    const targetIds = dto.items.map((entry) => entry.assetId);
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: targetIds });
    await this.deleteSensitiveMetadata(dto.items, () => this.assetRepository.deleteBulkMetadata(dto.items));
  }

  async run(auth: AuthDto, dto: AssetJobsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    const jobNameByAction = {
      [AssetJobName.REFRESH_FACES]: JobName.AssetDetectFaces,
      [AssetJobName.REFRESH_METADATA]: JobName.AssetExtractMetadata,
      [AssetJobName.REFRESH_OCR]: JobName.Ocr,
      [AssetJobName.REGENERATE_THUMBNAIL]: JobName.AssetGenerateThumbnails,
      [AssetJobName.TRANSCODE_VIDEO]: JobName.AssetEncodeVideo,
    } as const;

    const targetJobName = jobNameByAction[dto.name];
    const queuedJobs: JobItem[] = targetJobName
      ? dto.assetIds.map((id) => ({ name: targetJobName, data: { id, includeSetAside: true } }))
      : [];

    await this.jobRepository.queueAll(queuedJobs);
  }

  private findOrFail(id: string) {
    return findOrFail(() => this.assetRepository.getById(id), 'Asset');
  }

  private async updateExif(
    dto: {
      id: string;
      description?: string;
      title?: string | null;
      artist?: string | null;
      copyright?: string | null;
      dateTimeOriginal?: string;
      latitude?: number | null;
      longitude?: number | null;
      rating?: number | null;
      city?: string | null;
      state?: string | null;
      country?: string | null;
      dateEstimated?: boolean;
      timeZone?: string | null;
    },
    assets = this.assetRepository,
    motionIds?: string[],
  ): Promise<string[]> {
    const affectedSidecarIds: string[] = [];
    const assetId = dto.id;
    const isClearingLocation = dto.latitude === null && dto.longitude === null;

    const placeUpdates = isClearingLocation
      ? {}
      : omitBy(
          {
            city: this.placeName(dto.city),
            state: this.placeName(dto.state),
            country: this.placeName(dto.country),
          },
          isUndefined,
        );

    const exifPatch = omitBy(
      {
        description: dto.description,
        title: dto.title,
        artist: dto.artist,
        copyright: dto.copyright,
        dateTimeOriginal: withDateTimeOffset(dto.dateTimeOriginal),
        estimatedDateTimeOriginal: dto.dateEstimated ? withDateTimeOffset(dto.dateTimeOriginal) : undefined,
        timeZone: dto.dateTimeOriginal ? (dto.timeZone ?? extractTimeZone(dto.dateTimeOriginal)?.name) : undefined,
        latitude: isClearingLocation ? undefined : (dto.latitude ?? undefined),
        longitude: isClearingLocation ? undefined : (dto.longitude ?? undefined),
        rating: dto.rating,
        ...placeUpdates,
      },
      isUndefined,
    );

    const coordinatesMoved = !isClearingLocation && (isNumber(dto.latitude) || isNumber(dto.longitude));
    if (coordinatesMoved && Object.keys(placeUpdates).length === 0) {
      await assets.unlockProperties(assetId, [...placeProperties]);
    }

    const hasExifPatch = Object.keys(exifPatch).length > 0;
    if (isClearingLocation) {
      const pairedVideoIds = motionIds ?? (await this.getLivePhotoVideoIds([assetId]));
      await assets.clearLocation([assetId, ...pairedVideoIds]);
      if (!hasExifPatch) {
        affectedSidecarIds.push(assetId);
      }
      affectedSidecarIds.push(...pairedVideoIds);
    }

    if (hasExifPatch) {
      await assets.upsertExif({
        exif: updateLockedColumns({ assetId, ...exifPatch }),
        lockedPropertiesBehavior: 'append',
      });
      affectedSidecarIds.push(assetId);
    }

    return affectedSidecarIds;
  }

  private placeName(value: string | null | undefined): string | null | undefined {
    if (value === undefined) {
      return undefined;
    }
    return value?.trim() || null;
  }

  async getAssetEdits(auth: AuthDto, id: string): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const record = await this.assetRepository.getById(id);
    if (!record) {
      throw new BadRequestException('Asset not found');
    }

    let originalVideo: AssetEditsResponseDto['originalVideo'];
    if (record.type === AssetType.Video) {
      try {
        originalVideo = await this.getOriginalVideoMetadata(record.originalPath);
      } catch (error: any) {
        this.logger.warn(`Original video metadata is unavailable for asset ${id}: ${error?.message ?? error}`);
      }
    }

    const savedEdits = await this.assetEditRepository.getAll(id);
    return { assetId: id, edits: savedEdits, ...(originalVideo && { originalVideo }) };
  }

  /**
   * FL-113 (VID-105, "exact versus fast trim shows actual boundaries"): the original's keyframes,
   * read from its packets without decoding, so the editor can show where a fast trim cuts.
   */
  async getAssetEditKeyframes(auth: AuthDto, id: string): Promise<AssetEditKeyframesResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetEditGet, ids: [id] });
    const asset = await this.assetRepository.getById(id);
    if (!asset || asset.type !== AssetType.Video) {
      throw new BadRequestException('Asset not found or asset is not a video');
    }
    const { videoStreams } = await this.mediaRepository.probe(asset.originalPath);
    const video = videoStreams[0];
    const ticks = video?.timeBaseRational ?? (video?.timeBase ? { num: 1, den: video.timeBase } : null);
    if (!video || !ticks) {
      throw new BadRequestException('Original video keyframes are not available');
    }
    const packets = await this.mediaRepository.probePackets(asset.originalPath, video.index);
    const start = packets?.startPts ?? 0;
    const keyframesMs = [
      ...new Set(
        (packets?.keyframePts ?? []).map((pts) =>
          Math.max(0, Math.round(((pts - start) * Number(ticks.num) * 1000) / Number(ticks.den))),
        ),
      ),
    ].sort((a, b) => a - b);
    return { keyframesMs };
  }

  private async getOriginalVideoMetadata(path: string): Promise<NonNullable<AssetEditsResponseDto['originalVideo']>> {
    const source = await this.mediaRepository.probe(path);
    const video = source.videoStreams[0];
    const durationMs = getDurationMs(Math.round(source.format.duration * 1000));
    if (
      !video ||
      !Number.isSafeInteger(video.width) ||
      video.width <= 0 ||
      !Number.isSafeInteger(video.height) ||
      video.height <= 0 ||
      !durationMs ||
      !Number.isFinite(video.rotation)
    ) {
      throw new BadRequestException('Original video metadata is not available for editing');
    }
    const rotated = Math.abs(video.rotation) % 180 === 90;
    const width = rotated ? video.height : video.width;
    const height = rotated ? video.width : video.height;
    const { ffmpeg } = await this.getConfig({ withCache: true });
    // FL-101: a source the renderer cannot decode (a Dolby Vision profile outside the qualified matrix,
    // more than 12 bits per component, an undescribable pixel format) is refused here, before any editing,
    // by the same qualification the render runs. Unusable geometry has already been refused above.
    const decode = qualifySourceDecode(video, ffmpeg);
    if (decode.support === DecodeSupport.Refused) {
      return {
        width,
        height,
        durationMs,
        colorPolicy: 'unsupported',
        colorReason: decode.reason,
        ...(decode.refusal && { decodeRefusal: decode.refusal }),
      };
    }
    // FL-113: the editor says up front what an edited version will do with HDR and Dolby Vision
    // sources, from the same decision the render makes (media-policy rule 7).
    let colorPolicy: 'preserve' | 'tone-map' | 'unsupported';
    let colorReason: string;
    try {
      const decision = resolveEditedMasterColorPolicy(video, ffmpeg);
      colorPolicy = decision.policy === EditedMasterColorPolicy.ToneMap ? 'tone-map' : 'preserve';
      colorReason = decision.reason;
    } catch (error) {
      if (!(error instanceof MediaPolicyError)) {
        throw error;
      }
      colorPolicy = 'unsupported';
      colorReason = error.message;
    }
    return { width, height, durationMs, colorPolicy, colorReason };
  }

  async editAsset(
    auth: AuthDto,
    id: string,
    dto: AssetEditsCreateDto,
    purpose: 'save' | 'revert' = 'save',
    /** Store the recipe exactly as given: a revert, or a preserved recipe being put back. */
    { exact = purpose === 'revert' }: { exact?: boolean } = {},
  ): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });

    const editableAsset = await this.assetRepository.getForEdit(id);
    if (!editableAsset) {
      throw new BadRequestException('Asset not found');
    }

    const editItems =
      editableAsset.type === AssetType.Video && !exact
        ? await this.withDefaultTrimMode(dto.edits as AssetEditActionItem[])
        : (dto.edits as AssetEditActionItem[]);
    const allowedActions = editableAsset.type === AssetType.Video ? videoEditActions : imageEditActions;
    const invalidAction = editItems.find((entry) => !allowedActions.has(entry.action));
    if (invalidAction) {
      throw new BadRequestException(
        `Edit action '${invalidAction.action}' is not supported for ${editableAsset.type} assets`,
      );
    }

    if (editableAsset.type !== AssetType.Image && editableAsset.type !== AssetType.Video) {
      throw new BadRequestException('Only images and videos can be edited');
    }
    if (editableAsset.livePhotoVideoId) {
      throw new BadRequestException('Editing live photos is not supported');
    }
    if (isPanorama(editableAsset)) {
      throw new BadRequestException('Editing panorama media is not supported');
    }

    const lowercasePath = editableAsset.originalPath?.toLowerCase();
    if (editableAsset.type === AssetType.Image && lowercasePath?.endsWith('.gif')) {
      throw new BadRequestException('Editing GIF images is not supported');
    }
    if (editableAsset.type === AssetType.Image && lowercasePath?.endsWith('.svg')) {
      throw new BadRequestException('Editing SVG images is not supported');
    }

    const videoProbe =
      editableAsset.type === AssetType.Video
        ? await this.getOriginalVideoMetadata(editableAsset.originalPath)
        : undefined;
    const { width: mediaWidth, height: mediaHeight } = videoProbe ?? getDimensions(editableAsset);
    if (!mediaWidth || !mediaHeight) {
      throw new BadRequestException('Asset dimensions are not available for editing');
    }

    if (videoProbe?.colorPolicy === 'unsupported' && purpose === 'save' && editItems.length > 0) {
      throw new BadRequestException(videoProbe.colorReason ?? 'This video cannot be edited on this server');
    }

    const cropAction = editItems.find((entry) => entry.action === AssetEditAction.Crop);
    if (cropAction) {
      if (editItems[0].action !== AssetEditAction.Crop) {
        throw new BadRequestException('Crop action must be the first edit action');
      }
      const { x, y, width, height } = cropAction.parameters;
      if (x + width > mediaWidth || y + height > mediaHeight) {
        throw new BadRequestException('Crop parameters are out of bounds');
      }
    }

    if (editableAsset.type === AssetType.Video) {
      this.validateVideoEditBounds(editItems, videoProbe!.durationMs);
    }

    const persistedEdits = await withVideoVersionErrors(() =>
      this.assetEditRepository.replaceAll(id, editItems, purpose),
    );
    await this.queueEditRender({
      id,
      ownerId: auth.user.id,
      type: editableAsset.type,
      label: editableAsset.originalFileName,
    });

    return { assetId: id, edits: persistedEdits };
  }

  private validateVideoEditBounds(editItems: AssetEditActionItem[], durationMs: number): void {
    const trimAction = editItems.find(
      (entry): entry is Extract<AssetEditActionItem, { action: AssetEditAction.Trim }> =>
        entry.action === AssetEditAction.Trim,
    );
    const trimStartMs = trimAction?.parameters.startMs ?? 0;
    const trimEndMs = trimAction?.parameters.endMs ?? durationMs;

    const speedActions = editItems.filter((entry) => entry.action === AssetEditAction.Speed);
    const wholeClipSpeeds = speedActions.filter(
      (entry) => entry.parameters.startMs === undefined && entry.parameters.endMs === undefined,
    );
    if (wholeClipSpeeds.length > 1) {
      throw new BadRequestException('Only one whole-clip speed edit is allowed');
    }

    const rangedSpeeds = speedActions
      .filter((entry) => entry.parameters.startMs !== undefined && entry.parameters.endMs !== undefined)
      .sort((left, right) => left.parameters.startMs! - right.parameters.startMs!);
    for (let index = 1; index < rangedSpeeds.length; index++) {
      if (rangedSpeeds[index].parameters.startMs! < rangedSpeeds[index - 1].parameters.endMs!) {
        throw new BadRequestException('Speed segments cannot overlap');
      }
    }

    for (const entry of editItems) {
      if (entry.action === AssetEditAction.Trim && entry.parameters.endMs > durationMs) {
        throw new BadRequestException('Trim parameters are out of bounds');
      }
      if (entry.action === AssetEditAction.Speed || entry.action === AssetEditAction.TextOverlay) {
        const { startMs, endMs } = entry.parameters;
        if ((startMs !== undefined && startMs > durationMs) || (endMs !== undefined && endMs > durationMs)) {
          throw new BadRequestException(`${entry.action} parameters are out of bounds`);
        }
        if (
          trimAction &&
          ((startMs !== undefined && startMs < trimStartMs) || (endMs !== undefined && endMs > trimEndMs))
        ) {
          throw new BadRequestException(`${entry.action} parameters must be within the trimmed video range`);
        }
      }
    }
  }

  /**
   * FL-422: a trim that names no mode is cut the way Settings › Edited masters says ("How trims are
   * cut"). A missing mode already renders precisely, so only a Fast default is written into the
   * recipe; a saved version is never re-cut by a later change of the setting.
   */
  private async withDefaultTrimMode(edits: AssetEditActionItem[]): Promise<AssetEditActionItem[]> {
    if (edits.every((edit) => edit.action !== AssetEditAction.Trim || edit.parameters.mode)) {
      return edits;
    }
    const { editing } = await this.getConfig({ withCache: true });
    if (editing.trimMode !== VideoTrimMode.Fast) {
      return edits;
    }
    return edits.map((edit) =>
      edit.action === AssetEditAction.Trim && !edit.parameters.mode
        ? { ...edit, parameters: { ...edit.parameters, mode: VideoTrimMode.Fast } }
        : edit,
    );
  }

  async getVideoEditVersions(auth: AuthDto, id: string): Promise<VideoEditVersionResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetEditGet, ids: [id] });
    const versions = await this.assetEditRepository.listVideoVersions(id, auth.user.id);
    return versions.map((version) => ({
      id: version.id,
      assetId: version.assetId,
      purpose: version.purpose,
      status: version.status,
      createdAt: new Date(version.createdAt).toISOString(),
      edits: version.recipe,
      isCurrent: version.isCurrent,
      isRequested: version.isRequested,
    }));
  }

  async restoreVideoEditVersion(auth: AuthDto, id: string, versionId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });
    const version = await this.assetEditRepository.getVideoVersion(id, versionId);
    if (!version || version.ownerId !== auth.user.id || version.status !== 'ready')
      throw new BadRequestException('Video version is unavailable');
    if (version.recipe.length === 0) await this.clearAssetEdits(id, 'revert');
    else await this.editAsset(auth, id, { edits: version.recipe }, 'revert');
  }

  async exportVideoEditVersion(auth: AuthDto, id: string): Promise<VideoEditVersionResponseDto> {
    // An export renders a new master, so it needs the same permission as saving an edit.
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });
    const version = await withVideoVersionErrors(() => this.assetEditRepository.createVideoExport(id, auth.user.id));
    // FL-43: the export is a job in Activity, named by the video it renders.
    const asset = await this.assetRepository.getById(id);
    await this.editOperations.queue({
      ownerId: auth.user.id,
      edit: EditOperationEdit.VideoExport,
      assetId: id,
      label: asset?.originalFileName ?? '',
      revisionId: version.id,
      job: { name: JobName.AssetVideoEditGeneration, data: { id, versionId: version.id } },
    });
    return {
      id: version.id,
      assetId: id,
      purpose: version.purpose,
      status: version.status,
      createdAt: new Date(version.createdAt).toISOString(),
      edits: version.recipe,
      isCurrent: false,
      isRequested: false,
    };
  }

  async pruneVideoEditVersion(auth: AuthDto, id: string, versionId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetEditDelete, ids: [id] });
    const paths = await withVideoVersionErrors(() =>
      this.assetEditRepository.pruneVideoVersion(id, versionId, auth.user.id),
    );
    if (paths.length > 0) await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: paths } });
  }

  async removeAssetEdits(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetEditDelete, ids: [id] });
    await this.clearAssetEdits(id, 'save');
  }

  private async clearAssetEdits(id: string, purpose: 'save' | 'revert'): Promise<void> {
    const record = await this.assetRepository.getById(id, { files: true });
    if (!record) {
      throw new BadRequestException('Asset not found');
    }

    await withVideoVersionErrors(() => this.assetEditRepository.replaceAll(id, [], purpose));

    const requestedVersion =
      record.type === AssetType.Video
        ? await withVideoVersionErrors(() => this.assetEditRepository.getRequestedVideoVersion(id))
        : undefined;

    if (record.type === AssetType.Video && !requestedVersion) {
      const legacyEditedFiles = record.files?.filter((entry) => entry.isEdited) ?? [];
      if (legacyEditedFiles.length > 0) {
        // rows first: FileDelete keeps any file a row still names
        await this.assetRepository.deleteFiles(legacyEditedFiles, (tx) =>
          this.jobRepository.queueAllInTransaction(tx, [
            { name: JobName.FileDelete, data: { files: legacyEditedFiles.map((entry) => entry.path) } },
          ]),
        );
      }
    }

    await this.queueEditRender({ id, ownerId: record.ownerId, type: record.type, label: record.originalFileName });
  }

  private editTracker?: EditOperationTracker;

  private get editOperations() {
    return (this.editTracker ??= new EditOperationTracker(
      this.mediaOperationRepository,
      this.jobRepository,
      this.logger,
    ));
  }

  /**
   * Queue the render of a saved, cleared or restored edit as a job in Activity (FL-43). The render is
   * the same job as always; the row names the photo or video and, for a video, the version the job
   * will render, so a reload or a restart finds exactly this job again.
   */
  private async queueEditRender(asset: { id: string; ownerId: string; type: AssetType; label: string }) {
    if (asset.type === AssetType.Video) {
      // Without retained versions (fork writes off) the job renders the saved edits directly.
      let requestedId: string | null = null;
      try {
        requestedId = (await this.assetEditRepository.getRequestedVideoVersion(asset.id))?.id ?? null;
      } catch {
        // the job reports a version it cannot render; the row just does not name one
      }
      await this.editOperations.queue({
        ownerId: asset.ownerId,
        edit: EditOperationEdit.VideoEdit,
        assetId: asset.id,
        label: asset.label,
        revisionId: requestedId,
        job: { name: JobName.AssetVideoEditGeneration, data: { id: asset.id } },
      });
      return;
    }

    await this.editOperations.queue({
      ownerId: asset.ownerId,
      edit: EditOperationEdit.PhotoEdit,
      assetId: asset.id,
      label: asset.label,
      job: { name: JobName.AssetEditThumbnailGeneration, data: { id: asset.id } },
    });
  }
}
