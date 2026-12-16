import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isNumber, isUndefined, omitBy } from 'lodash-es';
import { DateTime, Duration } from 'luxon';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ProcessingFailureActionDto, ProcessingFailureQueryDto } from 'src/dtos/processing-failure.dto.js';
import type { HealedDateAfter, HealedDateBefore } from 'src/repositories/album-suggestion.repository.js';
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
  AssetStatsDto,
  UpdateAssetDto,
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
import {
  ContentCredentialRepository,
  mapContentCredentialsDetail,
  mapContentCredentialsSummary,
} from 'src/repositories/content-credential.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { PartnerCopyService, getAssetEditFields, recordAssetEdit } from 'src/services/partner-copy.service.js';
import { requireAccess, requireElevatedPermission } from 'src/utils/access.js';
import { collectAllMetadata } from 'src/utils/all-metadata.js';
import { getAssetFiles, getDimensions, getLivePhotoMotion, isPanorama } from 'src/utils/asset.util.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY } from 'src/utils/capture-details.js';
import { updateLockedColumns } from 'src/utils/database.js';
import { extractTimeZone, getAssetDateTimeUpdates, withApproximateDate, withDateTimeOffset } from 'src/utils/date.js';
import { EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { EditOperationEdit } from 'src/utils/edit-operation.js';
import { fontFactsFromName, isBrowserFont } from 'src/utils/font-file.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { iCloudAddedBy, iCloudContributors } from 'src/utils/icloud-records.js';
import { withPlainCopy } from 'src/utils/locked-read.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { getLockedOwnerId, isLockedRow } from 'src/utils/locked.js';
import { DecodeSupport, qualifySourceDecode } from 'src/utils/media-decode.js';
import { EditedMasterColorPolicy, MediaPolicyError, resolveEditedMasterColorPolicy } from 'src/utils/media-policy.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { batched, findOrFail, isNsfwHidingEnabled } from 'src/utils/misc.js';
import { deriveIsNsfwFromMetadata } from 'src/utils/nsfw.js';
import { OriginalLocationPolicy, getOriginalLocationPolicy } from 'src/utils/partner-location.js';
import { transformOcrBoundingBox } from 'src/utils/transform.js';
import { TrashReviewAction, bookmarksHeldUntil } from 'src/utils/trash-review.js';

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

    const stats = await this.assetRepository.getStatistics(auth.user.id, {
      ...dto,
      ...getHiddenContentQueryOptions(auth),
    });
    return mapStats(stats);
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

    const data = await this.readAsset(auth, id);
    if (!data) {
      throw new BadRequestException('Asset not found');
    }
    // FL-1957: who added the owner's iCloud Shared Library photo; only the connected account can be named. Here only,
    // not in the batch read: one indexed lookup for the photo being viewed.
    if (!auth.sharedLink && 'ownerId' in data && data.ownerId === auth.user.id) {
      const shared = await this.assetRepository.getICloudContributors(id, auth.user.id);
      if (shared) {
        // the CPLAsset's list first, else the CPLMaster's, each through the parser so only well-formed ids count
        const lists = [{ value: shared.parsed }, shared.asset, shared.master].map((contributors) =>
          iCloudContributors({ contributors }),
        );
        const addedBy = iCloudAddedBy(lists.find((list) => list.length > 0) ?? [], shared.account ?? undefined);
        if (addedBy) {
          data.icloudAddedBy = addedBy;
        }
      }
    }
    return data;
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
    const asset = await this.assetRepository.getById(id, {
      exifInfo: true,
      owner: true,
      faces: { person: true, viewingUserId: auth.user.id },
      // a stack led by Locked media stays off the asset unless it is the viewer's own and unlocked
      stack: { assets: true, ...getLockedVisibilityOptions(auth) },
      edits: true,
      tags: true,
      // FL-630: the viewer offers "Play optimized" only when the video has a playback copy
      files: true,
    });

    if (!asset) {
      return undefined;
    }

    if (auth.hideNsfwAssets && asset.livePhotoVideoId) {
      const nsfwMotionAssetIds = await this.assetRepository.getHiddenContentAssetIds(
        [asset.livePhotoVideoId],
        getHiddenContentQueryOptions(auth),
      );
      if (nsfwMotionAssetIds.has(asset.livePhotoVideoId)) {
        asset.livePhotoVideoId = null;
      }
    }

    if (auth.sharedLink && !auth.sharedLink.showExif) {
      return mapAsset(asset, { stripMetadata: true, withStack: true, auth });
    }

    // FL-786: on an item someone else owns, the heart shown is the viewer's own
    const sharedFavorite =
      asset.ownerId !== auth.user.id && (await this.assetRepository.getSharedFavoriteIds(auth.user.id, [id])).size > 0;
    const data = mapAsset(asset, { withStack: true, auth, sharedFavorite });

    if (auth.sharedLink) {
      delete data.owner;
    }

    if (auth.sharedLink) {
      data.people = [];
    }

    await this.withLandmarks(data);
    // FL-949: the viewer's own name for the spot; never through a shared link
    await this.withNamedPlace(data, auth.sharedLink ? undefined : auth.user.id);
    await this.localizeAssetPlaces(auth, [data]);

    data.fileProblem = await this.fileProblemFor(auth, asset);

    // FL-804: validated C2PA content credentials summary (hidden on shared links that hide metadata via the early return above)
    if (this.contentCredentialRepository) {
      const credential = await this.contentCredentialRepository.getByAssetId(asset.id);
      if (credential) {
        data.contentCredentials = mapContentCredentialsSummary(credential);
      }
    }

    // FL-326: the viewer's own copy from a partner names the library it came from (info panel)
    if (!auth.sharedLink && asset.ownerId === auth.user.id) {
      const labels = await this.partnerOriginRepository.getOriginLabels('asset', [asset.id], auth.user.id);
      const origin = labels.get(asset.id);
      if (origin) {
        data.origin = origin;
        // FL-721 (spec §6.2): a Locked copy whose file the partner encrypted says whether it opens
        if (asset.isLocked) {
          const lockedEncryption = await this.lockedEncryption.getPartnerItemView(
            auth.user.id,
            origin.rootOwnerId,
            origin.rootOwnerName,
            asset.originalPath,
          );
          if (lockedEncryption) {
            data.lockedEncryption = lockedEncryption;
          }
        }
      }
    }

    return data;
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
   */
  async update(
    auth: AuthDto,
    id: string,
    dto: UpdateAssetDto,
    { dateIsInstant = false }: { dateIsInstant?: boolean } = {},
  ): Promise<AssetResponseDto> {
    // FL-786: a heart on an item shared with the caller is theirs alone and changes nothing of the owner's
    if (isFavoriteOnly(dto) && (await this.setSharedFavorites(auth, [id], dto.isFavorite!)).length === 0) {
      const data = await this.readAsset(auth, id);
      if (!data) {
        throw new BadRequestException('Asset not found');
      }
      return data as AssetResponseDto;
    }
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (dto.visibility) {
      await this.assertNoPrintBack([id]);
    }

    // FL-936: a year or a decade is stored as the day it starts; `dateAccuracy` goes to the asset row with `rest`
    const { libraryScope, ...editDto } = withApproximateDate(dto);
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
    } = editDto;
    const locking = visibility === AssetVisibility.Locked;
    const originIds = locking
      ? await this.assetRepository.findLockGroupIds([id, ...(rest.livePhotoVideoId ? [rest.livePhotoVideoId] : [])])
      : [id];
    const admitted = new Set(originIds);
    const newlyFavorite = dto.isFavorite === true ? await this.notYetFavorite([id]) : [];
    const result = await this.partnerOriginRepository.withOriginEdit('asset', originIds, [], async () => {
      let result: Awaited<ReturnType<AssetService['updateLivePhoto']>>;
      if (rest.livePhotoVideoId !== undefined) {
        result = await this.updateLivePhoto(auth, id, { ...editDto, livePhotoVideoId: rest.livePhotoVideoId });
      } else {
        const sidecarIds = await this.updateExif({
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
        });
        const locked =
          visibility === AssetVisibility.Locked
            ? await this.assetRepository.lock([id], AssetLockReason.Marked, auth.user.id)
            : [];
        const asset = await this.assetRepository.update({
          id,
          ...getAssetDateTimeUpdates(dateTimeOriginal),
          ...rest,
          ...(visibility && visibility !== AssetVisibility.Locked && { visibility }),
        });
        if (!asset) throw new BadRequestException('Asset not found');
        result = { asset, sidecarIds, locked, hiddenId: undefined, shownId: undefined, lockIds: locking ? [id] : [] };
      }
      const visibilityIds = locking ? await this.assetRepository.findLockGroupIds(result.lockIds) : [];
      if (visibilityIds.some((id) => !admitted.has(id)))
        throw new ConflictException('Lock group changed; retry the update');
      await this.partnerOriginRepository.markOverridden('asset', [id], getAssetEditFields(dto), auth.user.id);
      if (visibilityIds.length > 0)
        await this.partnerOriginRepository.markOverridden(
          'asset',
          visibilityIds,
          [AssetOriginField.Visibility],
          auth.user.id,
        );
      const scopeIds =
        libraryScope === undefined ? [] : await this.assetRepository.setLibraryScope([id], auth.user.id, libraryScope);
      if (libraryScope !== undefined) result.asset.libraryScope = libraryScope;
      return { ...result, visibilityIds, scopeIds };
    });
    const { asset } = result;
    const release = dateIsInstant ? { releaseDateLock: ['timeZone' as const] } : {};
    for (const id of result.sidecarIds)
      await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id, ...release } });
    if (result.locked.length > 0) {
      await this.afterAssetsLocked(result.locked);
      await this.notifyAssetsUpdated(
        result.locked.filter((assetId) => assetId !== id),
        auth.user.id,
      );
    }
    if (result.hiddenId)
      await this.eventRepository.emit('AssetHide', { assetId: result.hiddenId, userId: auth.user.id });
    if (result.shownId) await this.eventRepository.emit('AssetShow', { assetId: result.shownId, userId: auth.user.id });
    // FL-326: an edited field of a partner copy is the owner's from now on; copies of this item follow it
    await recordAssetEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      [id],
      getAssetEditFields(dto),
    );

    const siblingVisibilityIds = result.visibilityIds.filter((assetId) => assetId !== id);
    if (siblingVisibilityIds.length > 0)
      await recordAssetEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        auth.user.id,
        siblingVisibilityIds,
        [AssetOriginField.Visibility],
      );

    // A visibility change that locks or unlocks a whole stack also changes the siblings `id` never
    // mentions (FL-34, FL-53); push the same real-time update to `id` and to every one of them, so every
    // open session reflects the move at once.
    if (visibility !== undefined) {
      const siblingIds = asset.stackId ? ((await this.assetRepository.getStackSiblingIds([id])) ?? []) : [];
      await this.notifyAssetsUpdated([id, ...siblingIds], auth.user.id);
    }

    if (libraryScope !== undefined) await this.afterLibraryScopeChange(result.scopeIds, auth.user.id);
    await this.eventRepository.emit('AssetChanged', { assetId: id });
    // FL-1974: an automation can start when a photo is marked favourite
    if (newlyFavorite.length > 0) {
      await this.eventRepository.emit('AssetsFavorited', { assetIds: newlyFavorite, userId: auth.user.id });
    }

    // Locking needs no PIN, but a session without it can no longer read what it just locked (FL-34):
    // answer from the updated row instead of refusing a change that was made.
    if (visibility === AssetVisibility.Locked && !auth.session?.hasElevatedPermission) {
      return mapAsset({ ...asset, isLocked: true }, { auth });
    }

    return this.get(auth, id) as Promise<AssetResponseDto>;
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
      timeZone: givenTimeZone,
      dateAccuracy,
      dateDetail,
    } = withApproximateDate(dto);
    // FL-936: a year or a decade starts at midnight UTC, whatever zone came with it
    const timeZone = dateAccuracy ? undefined : givenTimeZone;
    // FL-786: hearts on items shared with the caller are theirs; their own items keep the owner's mark
    if (!sharedFavoritesSet && isFavoriteOnly(dto)) {
      const owned = await this.setSharedFavorites(auth, ids, isFavorite!);
      return owned.length === 0 ? undefined : this.updateAll(auth, { ids: owned, isFavorite }, true);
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

  private async afterLibraryScopeChange(ids: string[], ownerId: string): Promise<void> {
    await this.notifyAssetsUpdated(ids, ownerId);
    const thumbnailJobs: { name: JobName.AssetGenerateThumbnails; data: { id: string; notify: true } }[] = [];
    for (const { id, libraryScope } of await this.assetRepository.getByIds(ids)) {
      if (libraryScope === LibraryScope.Design) this.websocketRepository.clientSend('on_asset_delete', ownerId, id);
      else thumbnailJobs.push({ name: JobName.AssetGenerateThumbnails, data: { id, notify: true } });
    }
    if (thumbnailJobs.length > 0) {
      await this.jobRepository.queueAll(thumbnailJobs);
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

  /**
   * A sensitive verdict written through the metadata API locks the asset like the detector's own
   * (FL-34): an owner's review marking it sensitive is their lock (`marked`); a detection result locks
   * it as `detected` when "hide sensitive detections" is on. Nothing is ever unlocked here.
   */
  private async lockSensitiveMetadata<T>(
    auth: AuthDto,
    items: { assetId: string; key: string; value: unknown }[],
    write: () => Promise<T>,
  ): Promise<T> {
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
    if (lockIds.length === 0) return write();
    const originIds = [
      ...new Set([...items.map(({ assetId }) => assetId), ...(await this.assetRepository.findLockGroupIds(lockIds))]),
    ];
    const admitted = new Set(originIds);
    const { result, markedLocked, detectedLocked, visibilityIds } = await this.partnerOriginRepository.withOriginEdit(
      'asset',
      originIds,
      [],
      () =>
        this.databaseRepository.withAssetMetadataLocks(originIds, async (trx) => {
          await this.assetRepository.lockGroupRows(lockIds, trx);
          const currentGroup = await this.assetRepository.findLockGroupIds(lockIds);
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

  async copy(
    auth: AuthDto,
    {
      sourceId,
      targetId,
      albums = true,
      sidecar = true,
      sharedLinks = true,
      stack = true,
      favorite = true,
    }: AssetCopyDto,
  ) {
    await this.requireAccess({ auth, permission: Permission.AssetCopy, ids: [sourceId, targetId] });
    const sourceAsset = await this.assetRepository.getForCopy(sourceId);
    const targetAsset = await this.assetRepository.getForCopy(targetId);

    if (!sourceAsset || !targetAsset) {
      throw new BadRequestException('Both assets must exist');
    }

    if (sourceId === targetId) {
      throw new BadRequestException('Source and target id must be distinct');
    }

    if (albums) {
      await this.albumRepository.copyAlbums({ sourceAssetId: sourceId, targetAssetId: targetId });
    }

    if (sharedLinks) {
      await this.sharedLinkAssetRepository.copySharedLinks({ sourceAssetId: sourceId, targetAssetId: targetId });
    }

    if (stack) {
      await this.copyStack(auth, { sourceAsset, targetAsset });
    }

    if (favorite) {
      await this.assetRepository.update({ id: targetId, isFavorite: sourceAsset.isFavorite });
    }

    if (sidecar) {
      await this.copySidecar({ sourceAsset, targetAsset });
    }
  }

  private async copyStack(
    auth: AuthDto,
    {
      sourceAsset,
      targetAsset,
    }: {
      sourceAsset: { id: string; stackId: string | null };
      targetAsset: { id: string; stackId: string | null };
    },
  ) {
    if (!sourceAsset.stackId) {
      return;
    }

    let sequenced = false;
    await this.stackRepository.copyMembership(sourceAsset.id, targetAsset.id, auth, (value) => {
      sequenced = value;
    });
    if (sequenced) await this.stackRepository.enqueueLocalEffects();
  }

  private async copySidecar({
    sourceAsset,
    targetAsset,
  }: {
    sourceAsset: { files: AssetFile[] };
    targetAsset: {
      id: string;
      ownerId: string;
      files: AssetFile[];
      originalPath: string;
      physicalOriginalFileId?: string | null;
      libraryReadOnly: boolean | null;
    };
  }) {
    const { sidecarFile: sourceFile } = getAssetFiles(sourceAsset.files);
    if (!sourceFile?.path) {
      return;
    }

    // universal storage: beside a shared original lives the primary owner's sidecar, so a non-primary
    // target writes its own, in its owner's upload folder (as metadata extraction does)
    const isSharedNonCanonical =
      !!targetAsset.physicalOriginalFileId &&
      !(await this.physicalFileRepository.isOriginalCanonical(targetAsset.id, targetAsset.physicalOriginalFileId));
    const targetPath =
      targetAsset.libraryReadOnly || isSharedNonCanonical
        ? StorageCore.getNestedPath(StorageFolder.Upload, targetAsset.ownerId, `${targetAsset.id}.xmp`)
        : `${targetAsset.originalPath}.xmp`;

    const { sidecarFile: targetFile } = getAssetFiles(targetAsset.files ?? []);

    if (targetAsset.libraryReadOnly || isSharedNonCanonical) {
      this.storageCore.ensureFolders(targetPath);
    }
    await this.storageRepository.copyFile(sourceFile.path, targetPath);
    await this.assetRepository.upsertFile({
      assetId: targetAsset.id,
      path: targetPath,
      type: AssetFileType.Sidecar,
    });
    // the replaced sidecar is released through the reference-counted FileDelete, never unlinked here
    if (targetFile?.path && targetFile.path !== targetPath && !targetAsset.libraryReadOnly) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [targetFile.path] } });
    }
    await this.assetRepository.unlockProperties(targetAsset.id, ['dateTimeOriginal']);
    await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: targetAsset.id } });
  }

  @OnJob({ name: JobName.AssetDeleteCheck, queue: QueueName.BackgroundTask })
  async handleAssetDeletionCheck(): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    const trashedDays = config.trash.enabled ? config.trash.days : 0;
    const trashedBefore = DateTime.now()
      .minus(Duration.fromObject({ days: trashedDays }))
      .toJSDate();

    // an external original the library scan found missing is active with a deletion date; the scan,
    // not this check, decides its fate, and `streamForDeletedJob` leaves it out
    for await (const assets of batched(this.assetJobRepository.streamForDeletedJob(trashedBefore))) {
      await this.jobRepository.queueAll(
        assets.map(({ id, isOffline }) => ({ name: JobName.AssetDelete, data: { id, deleteOnDisk: !isOffline } })),
      );
      advanceJobProgress(assets.length);
    }

    // FL-2026: saved links wait in the trash for the same number of days. With the Trash off that is none,
    // so links trashed before this release first get time to be seen.
    const linksHeldUntil = bookmarksHeldUntil(await this.trashRepository.startBookmarkClock());
    if (config.trash.enabled || linksHeldUntil.getTime() <= Date.now()) {
      const links = await this.trashRepository.deleteExpiredBookmarks(trashedBefore);
      if (links > 0) {
        this.logger.log(`Permanently deleted ${links} saved link(s) from the trash`);
        advanceJobProgress(links);
      }
    }

    // FL-39: video versions whose asset is gone (left behind while fork writes were disabled, or
    // archived by a handoff return) release their files here.
    const orphanedVersionPaths = await this.assetEditRepository.releaseOrphanedVideoVersions();
    if (orphanedVersionPaths.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: orphanedVersionPaths } });
    }
    // FL-97: Studio HDR intermediates whose asset is gone, whose original changed, that an edit now
    // covers or that no project used for 30 days.
    const orphanedHdrPaths = await this.assetRepository.releaseStudioHdrIntermediates();
    if (orphanedHdrPaths.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: orphanedHdrPaths } });
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDelete, queue: QueueName.BackgroundTask })
  async handleAssetDeletion(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    // Take publication admission and the queue catalogue before any asset or file-path locks.
    if (
      deferJobAdoption(async () => {
        if ((await this.deleteAsset(job)) === JobStatus.Failed) {
          throw new Error('Asset deletion could not publish');
        }
      })
    ) {
      return JobStatus.Success;
    }
    return this.deleteAsset(job);
  }

  private async deleteAsset(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    const { id, deleteOnDisk } = job;
    const queued = !!queueExecution.getStore();

    const asset = await this.assetJobRepository.getForAssetDeletion(id);

    // Already removed, e.g. by its account's purge racing a library deletion: whoever removed it
    // released its files, so there is nothing left to do or to retry.
    if (!asset) {
      this.logger.debug(`Skipped deleting asset ${id}: it is already gone`);
      return JobStatus.Skipped;
    }

    // FL-71: a failed deletion can be retried long after it was queued. Only an asset that is still in
    // the trash (or force-deleted) goes, or a live photo's hidden motion part that no photo uses any
    // more; one restored since is kept.
    if (!asset.deletedAt && !(await this.isOrphanedMotionPart(asset))) {
      this.logger.warn(`Skipped deleting asset ${id}: it is no longer in the trash`);
      return JobStatus.Skipped;
    }

    // FL-179: the removal also dissolves the asset's stack, or promotes a new primary, in its own
    // transaction, so a removal that rolls back leaves the stack as it was.
    // FL-169: the file cleanup is queued inside the removal's transaction, from the files read there
    // under the asset's row lock. If it cannot be queued the row stays and a retry runs the whole
    // deletion again; once the row is gone, its files are queued. The job names the asset, so a job
    // whose removal rolled back after it was queued deletes nothing; FileDelete also keeps any file
    // another asset references (a deduplicated original).
    let removedOriginalPath: string | undefined;
    let additionalOriginals: JobOf<JobName.FileDelete>['additionalOriginals'];
    // FL-412: read before the row goes. A shared original's file is the other assets' too.
    const sharedOriginal = await this.physicalFileRepository.isOriginalShared(id);
    const removedAsset = await this.assetRepository.remove(asset, {
      files: (removed) => {
        const assetFiles = getAssetFiles(removed.files);
        const files = [
          assetFiles.thumbnailFile?.path,
          assetFiles.previewFile?.path,
          assetFiles.fullsizeFile?.path,
          assetFiles.editedFullsizeFile?.path,
          assetFiles.editedPreviewFile?.path,
          assetFiles.editedThumbnailFile?.path,
          assetFiles.encodedVideoFile?.path,
          // FL-651: the CLIP frames of the retired video duplicate check, which may still be on disk
          ...(asset.type === AssetType.Video
            ? StorageCore.getLegacyVideoDuplicateFramePaths(asset.ownerId, asset.id)
            : []),
          ...(removed.videoEditPaths ?? []),
          // restoration and develop outputs; never the original they were made from
          ...removed.derivedPaths,
        ];

        // FL-78: an external library item only references its original, which stays in the library's
        // folder whatever happens to the item; its sidecar there is the owner's too. Generated files
        // above are Frameleaf's own and go either way.
        const ownsOriginal = deleteOnDisk && !asset.isOffline && !asset.libraryId;
        if (
          asset.libraryId &&
          assetFiles.sidecarFile &&
          assetFiles.sidecarFile.path ===
            StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`)
        ) {
          files.push(assetFiles.sidecarFile.path);
        }
        if (ownsOriginal) {
          additionalOriginals = removed.additionalOriginals.map((original) => ({
            ...original,
            checksum: original.checksum.toString('hex'),
            ownerId: asset.ownerId,
            assetId: id,
          }));
          files.push(
            ...additionalOriginals.map((original) => original.path),
            assetFiles.sidecarFile?.path,
            removed.originalPath,
            removed.reservationTemporaryPath ?? undefined,
          );
          removedOriginalPath = removed.originalPath;
        }

        // FL-179: a storage move that never committed can have left the file at either of its paths,
        // and a copy across filesystems staged beside the new one (always Frameleaf's own)
        for (const move of removed.pendingMoves) {
          const isOwnersFile = move.pathType === AssetPathType.Original || move.pathType === AssetFileType.Sidecar;
          // FL-412: a shared original's unfinished move can have left the only copy at either path, and the
          // assets that keep the file still need it: both stay on disk (Library Care's missing-file check
          // finds the copy if it is at the new path)
          const keepsSharedOriginal = sharedOriginal && move.pathType === AssetPathType.Original;
          if ((ownsOriginal || !isOwnersFile) && !keepsSharedOriginal) {
            files.push(move.oldPath, move.newPath);
          }
          files.push(move.stagedPath);
        }

        // a path can be named twice (a version file that is also a generated file); delete it once
        return [...new Set(files.filter((file): file is string => !!file))];
      },
      // the row must still be the one judged above: restored (or restored and trashed again) since, it stays
      deletedAt: asset.deletedAt,
      queue: (files) =>
        this.jobRepository.queue({
          name: JobName.FileDelete,
          data: {
            files,
            removedAssetId: id,
            ...(queued && { removedAssetOwnerId: asset.ownerId }),
            ...(additionalOriginals?.length && { additionalOriginals }),
            // universal storage: once nothing references it, the original goes to the file trash with who held it
            ...(removedOriginalPath && {
              original: {
                path: removedOriginalPath,
                ownerId: asset.ownerId,
                assetId: id,
                originalFileName: asset.originalFileName,
                checksum: Buffer.from(asset.checksum).toString('hex'),
                sizeInBytes: asset.exifInfo?.fileSizeInByte ?? 0,
              },
            }),
          },
        }),
    });
    if (!removedAsset) {
      this.logger.debug(`Skipped deleting asset ${id}: it was removed meanwhile`);
      return JobStatus.Skipped;
    }

    // FL-169: the row is gone from here on, so a retry could not repeat or repair any of the steps
    // below. Each runs even when another fails, and a failure is logged rather than failing the job.
    await this.afterAssetRemoval(id, 'update the storage usage', async () => {
      if (!asset.libraryId) {
        const originalBytes = removedAsset.additionalOriginals.reduce(
          (total, original) => total + original.sizeInBytes,
          0,
        );
        await this.userRepository.updateUsage(asset.ownerId, -((asset.exifInfo?.fileSizeInByte || 0) + originalBytes));
      }
    });

    // FL-2057: a removed library's last item finishes the library, rather than waiting for a night that may not check
    if (asset.libraryId) {
      const libraryId = asset.libraryId;
      await this.afterAssetRemoval(id, 'finish removing its library', async () => {
        if (await this.libraryRepository.deleteIfRemovedAndEmpty(libraryId)) {
          this.logger.log(`Deleted library ${libraryId}: its last item is gone`);
        }
      });
    }

    if (!queued) {
      await this.afterAssetRemoval(id, 'announce the deletion', () =>
        this.eventRepository.emit('AssetDelete', { assetId: id, userId: asset.ownerId }),
      );
    }

    // Queued removal, primary election and its migration intent must commit together.
    const handoff = async () => {
      if (!asset.physicalOriginalFileId) {
        return;
      }
      const next = await this.physicalFileRepository.electNextCanonical(asset.physicalOriginalFileId);
      if (next) {
        await this.jobRepository.queue({ name: JobName.StorageTemplateMigrationSingle, data: { id: next.assetId } });
      }
    };
    if (queued) await handoff();
    else await this.afterAssetRemoval(id, 'hand its shared file to another asset', handoff);

    // delete the motion if it is not used by another asset
    await this.afterAssetRemoval(id, 'queue the deletion of its motion part', async () => {
      if (!asset.livePhotoVideoId) {
        return;
      }
      const count = await this.assetRepository.getLivePhotoCount(asset.livePhotoVideoId);
      if (count === 0) {
        await this.jobRepository.queue({
          name: JobName.AssetDelete,
          data: { id: asset.livePhotoVideoId, deleteOnDisk },
        });
      }
    });

    return JobStatus.Success;
  }

  private async afterAssetRemoval(id: string, action: string, step: () => Promise<void>) {
    try {
      await step();
    } catch (error: any) {
      this.logger.error(`Deleted asset ${id} but could not ${action}: ${error}`, error?.stack);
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
    const { ids, force } = dto;

    await this.requireAccess({ auth, permission: Permission.AssetDelete, ids });
    await this.assertNoPrintBack(ids);
    // FL-1986: nothing done in Photos removes an item from Boards. Trashed from Photos, an item that also
    // shows in Boards goes back to Boards only; it is trashed for real from Boards. An item already
    // Boards-only is left alone, so the same request sent again (a retry, a lost answer) trashes nothing more.
    if (!force && dto.libraryScope === LibraryScope.Personal) {
      const own = (await this.assetRepository.getByIds(ids)).filter((asset) => asset.ownerId === auth.user.id);
      // a Live Photo video follows its still: named on its own it is left where it is, never split from the still
      const paired = new Set(await this.assetRepository.getLivePhotoVideoIds(ids));
      const follows = (asset: { id: string }) => paired.has(asset.id);
      const shared = own
        .filter((asset) => asset.libraryScope === LibraryScope.Both && !follows(asset))
        .map(({ id }) => id);
      const boardsOnly = own
        .filter(
          (asset) =>
            asset.libraryScope === LibraryScope.Design || (asset.libraryScope === LibraryScope.Both && follows(asset)),
        )
        .map(({ id }) => id);
      // `setLibraryScope` also answers with the Live Photo videos it moved: a still and its video stay together
      const moved =
        shared.length > 0 ? await this.assetRepository.setLibraryScope(shared, auth.user.id, LibraryScope.Design) : [];
      if (moved.length > 0) await this.afterLibraryScopeChange(moved, auth.user.id);
      const keep = new Set([...shared, ...boardsOnly, ...moved]);
      const rest = ids.filter((id) => !keep.has(id));
      // the trash checks again, under its own locks, that each item is still only in Photos: one that a
      // download put into Boards a moment ago is left where it is
      if (rest.length > 0) await this.deleteAll(auth, { ids: rest }, true);
      // and that one leaves Photos as the others did, so the answer and what Photos shows agree
      const late =
        rest.length > 0
          ? (await this.assetRepository.getByIds(rest))
              .filter(
                (asset) =>
                  asset.ownerId === auth.user.id &&
                  asset.libraryScope === LibraryScope.Both &&
                  !asset.deletedAt &&
                  !follows(asset),
              )
              .map(({ id }) => id)
          : [];
      const movedLate =
        late.length > 0 ? await this.assetRepository.setLibraryScope(late, auth.user.id, LibraryScope.Design) : [];
      if (movedLate.length > 0) await this.afterLibraryScopeChange(movedLate, auth.user.id);
      // only what this request took out of Photos: Undo puts these back, and must not pull a Boards-only item in.
      // A video that another still keeps in Photos was covered by the move but did not leave, so it is not listed.
      const covered = [...new Set([...shared, ...moved, ...late, ...movedLate])];
      const taken = new Set(
        (covered.length > 0 ? await this.assetRepository.getByIds(covered) : [])
          .filter((asset) => asset.libraryScope === LibraryScope.Design)
          .map(({ id }) => id),
      );
      return { keptInBoards: ids.filter((id) => taken.has(id)) };
    }
    if (force) {
      await this.assetRepository.updateAll(ids, { deletedAt: new Date(), status: AssetStatus.Deleted });
      await this.eventRepository.emit('AssetDeleteAll', { assetIds: ids, userId: auth.user.id });
      return;
    }
    let sequenced: string[] = [];
    const changed = await this.trashRepository.applyReviewed(
      auth.user.id,
      TrashReviewAction.Trash,
      ids,
      {
        lockedOwnerId: getLockedOwnerId(auth),
        privacy: getHiddenContentQueryOptions(auth),
        ...(onlyPhotosItems && { libraryScope: LibraryScope.Personal }),
      },
      () => true,
      auth,
      (value) => {
        sequenced = value;
      },
    );
    if (sequenced.length > 0) await this.trashRepository.enqueueLocalEffects();
    const sequencedIds = new Set(sequenced);
    const ordinary = (changed ?? []).filter((id) => !sequencedIds.has(id));
    if (ordinary.length > 0)
      await this.eventRepository.emit('AssetTrashAll', { assetIds: ordinary, userId: auth.user.id });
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
    return (await this.assetRepository.getMetadata(id)).filter((item) => item.key !== PHOTOGRAPHY_INTAKE_CREDITS_KEY);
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
    const ocr = await this.ocrRepository.getByAssetId(id);
    const asset = await this.assetRepository.getForOcr(id);

    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    const dimensions = getDimensions({
      exifImageHeight: asset.exifImageHeight,
      exifImageWidth: asset.exifImageWidth,
      orientation: asset.orientation,
    });

    return ocr.map((item) => transformOcrBoundingBox(item, asset.edits, dimensions));
  }

  async upsertBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkUpsertDto): Promise<AssetMetadataBulkResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.items.map((item) => item.assetId) });

    const uniqueKeys = new Set<string>();
    for (const item of dto.items) {
      const key = `(${item.assetId}, ${item.key})`;
      if (uniqueKeys.has(key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${key}"`);
      }

      uniqueKeys.add(key);
    }

    // The repository centralizes the asset.is_nsfw denormalization sync for
    // 'ml-enrichment' items, so a malicious or curious user who writes
    // 'ml-enrichment' here cannot leave the boolean column out of sync with
    // the JSONB. See AssetRepository.syncIsNsfwForItems.
    return this.lockSensitiveMetadata(auth, dto.items, () => this.assetRepository.upsertBulkMetadata(dto.items));
  }

  async upsertMetadata(auth: AuthDto, id: string, dto: AssetMetadataUpsertDto): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    const uniqueKeys = new Set<string>();
    for (const { key } of dto.items) {
      if (uniqueKeys.has(key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${key}"`);
      }

      uniqueKeys.add(key);
    }

    // See `upsertBulkMetadata` — the repository handles the asset.is_nsfw
    // sync for any 'ml-enrichment' items in the payload.
    return this.lockSensitiveMetadata(
      auth,
      dto.items.map((item) => ({ assetId: id, ...item })),
      () => this.assetRepository.upsertMetadata(id, dto.items),
    );
  }

  async getMetadataByKey(auth: AuthDto, id: string, key: string): Promise<AssetMetadataResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const item =
      key === PHOTOGRAPHY_INTAKE_CREDITS_KEY ? undefined : await this.assetRepository.getMetadataByKey(id, key);
    if (!item) {
      throw new BadRequestException(`Metadata with key "${key}" not found for asset with id "${id}"`);
    }
    return item;
  }

  async deleteMetadataByKey(auth: AuthDto, id: string, key: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (key === PHOTOGRAPHY_INTAKE_CREDITS_KEY) throw new BadRequestException('Metadata key is reserved');
    await this.assetRepository.deleteMetadataByKey(id, key);
  }

  async deleteBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkDeleteDto) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.items.map((item) => item.assetId) });
    await this.assetRepository.deleteBulkMetadata(dto.items);
  }

  async run(auth: AuthDto, dto: AssetJobsDto) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    const jobs: JobItem[] = [];

    for (const id of dto.assetIds) {
      // FL-1744: a person asking for this file again overrides "set aside after repeated failures";
      // without it the queue drops the request silently and the refresh does nothing.
      const data = { id, includeSetAside: true };
      switch (dto.name) {
        case AssetJobName.REFRESH_FACES: {
          jobs.push({ name: JobName.AssetDetectFaces, data });
          break;
        }

        case AssetJobName.REFRESH_METADATA: {
          jobs.push({ name: JobName.AssetExtractMetadata, data });
          break;
        }

        case AssetJobName.REFRESH_OCR: {
          // FL-63: the same text recognition job the library runs; it admits the request only against
          // the destination routed for text recognition (FL-110) and never picks another one
          jobs.push({ name: JobName.Ocr, data });
          break;
        }

        case AssetJobName.REGENERATE_THUMBNAIL: {
          jobs.push({ name: JobName.AssetGenerateThumbnails, data });
          break;
        }

        case AssetJobName.TRANSCODE_VIDEO: {
          jobs.push({ name: JobName.AssetEncodeVideo, data });
          break;
        }
      }
    }

    await this.jobRepository.queueAll(jobs);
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
      /** FL-1299: this date was estimated, and is marked so. Any later date change ends the estimate. */
      dateEstimated?: boolean;
      /** FL-794: with dateTimeOriginal, its zone by name; otherwise the zone is read from the date's offset. */
      timeZone?: string | null;
    },
    assets = this.assetRepository,
    motionIds?: string[],
  ) {
    const sidecarIds: string[] = [];
    const { id, description, dateTimeOriginal, latitude, longitude, rating } = dto;
    // FL-51: null coordinates remove the location, and with it any typed place names
    const clearLocation = latitude === null && longitude === null;
    // FL-36 (V-24): a typed place name is stored as typed (an empty one clears it) and locked, so
    // reverse geocoding keeps it; moving the item without naming its place lets geocoding name it again.
    const place = clearLocation
      ? {}
      : omitBy(
          {
            city: this.placeName(dto.city),
            state: this.placeName(dto.state),
            country: this.placeName(dto.country),
          },
          isUndefined,
        );
    const writes = omitBy(
      {
        description,
        title: dto.title,
        artist: dto.artist,
        copyright: dto.copyright,
        dateTimeOriginal: withDateTimeOffset(dateTimeOriginal),
        estimatedDateTimeOriginal: dto.dateEstimated ? withDateTimeOffset(dateTimeOriginal) : undefined,
        timeZone: dateTimeOriginal ? (dto.timeZone ?? extractTimeZone(dateTimeOriginal)?.name) : undefined,
        latitude: clearLocation ? undefined : (latitude ?? undefined),
        longitude: clearLocation ? undefined : (longitude ?? undefined),
        rating,
        ...place,
      },
      isUndefined,
    );

    const moved = !clearLocation && (isNumber(latitude) || isNumber(longitude));
    if (moved && Object.keys(place).length === 0) {
      await assets.unlockProperties(id, [...placeProperties]);
    }

    if (clearLocation) {
      // FL-51: the Live Photo's paired video loses its location with the photo
      const videoIds = motionIds ?? (await this.getLivePhotoVideoIds([id]));
      await assets.clearLocation([id, ...videoIds]);
      if (Object.keys(writes).length === 0) {
        sidecarIds.push(id);
      }
      for (const videoId of videoIds) {
        sidecarIds.push(videoId);
      }
    }

    if (Object.keys(writes).length > 0) {
      await assets.upsertExif({
        exif: updateLockedColumns({
          assetId: id,
          ...writes,
        }),
        lockedPropertiesBehavior: 'append',
      });
      sidecarIds.push(id);
    }
    return sidecarIds;
  }

  private placeName(value: string | null | undefined): string | null | undefined {
    if (value === undefined) {
      return undefined;
    }
    return value?.trim() || null;
  }

  async getAssetEdits(auth: AuthDto, id: string): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const asset = await this.assetRepository.getById(id);
    if (!asset) throw new BadRequestException('Asset not found');
    // Best effort: clients that only list edits must not fail because the original cannot be probed.
    // Saving still requires the original's bounds (see editAsset).
    let originalVideo: AssetEditsResponseDto['originalVideo'];
    if (asset.type === AssetType.Video) {
      try {
        originalVideo = await this.getOriginalVideoMetadata(asset.originalPath);
      } catch (error: any) {
        this.logger.warn(`Original video metadata is unavailable for asset ${id}: ${error?.message ?? error}`);
      }
    }
    const edits = await this.assetEditRepository.getAll(id);

    return { assetId: id, edits, ...(originalVideo && { originalVideo }) };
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

    const asset = await this.assetRepository.getForEdit(id);
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    const edits =
      asset.type === AssetType.Video && !exact
        ? await this.withDefaultTrimMode(dto.edits as AssetEditActionItem[])
        : (dto.edits as AssetEditActionItem[]);
    const supportedActions = asset.type === AssetType.Video ? videoEditActions : imageEditActions;
    const unsupportedAction = edits.find((edit) => !supportedActions.has(edit.action));
    if (unsupportedAction) {
      throw new BadRequestException(
        `Edit action '${unsupportedAction.action}' is not supported for ${asset.type} assets`,
      );
    }

    if (![AssetType.Image, AssetType.Video].includes(asset.type)) {
      throw new BadRequestException('Only images and videos can be edited');
    }

    if (asset.livePhotoVideoId) {
      throw new BadRequestException('Editing live photos is not supported');
    }

    if (isPanorama(asset)) {
      throw new BadRequestException('Editing panorama media is not supported');
    }

    if (asset.type === AssetType.Image && asset.originalPath?.toLowerCase().endsWith('.gif')) {
      throw new BadRequestException('Editing GIF images is not supported');
    }

    if (asset.type === AssetType.Image && asset.originalPath?.toLowerCase().endsWith('.svg')) {
      throw new BadRequestException('Editing SVG images is not supported');
    }

    const originalVideo =
      asset.type === AssetType.Video ? await this.getOriginalVideoMetadata(asset.originalPath) : undefined;
    const { width: assetWidth, height: assetHeight } = originalVideo ?? getDimensions(asset);
    if (!assetWidth || !assetHeight) {
      throw new BadRequestException('Asset dimensions are not available for editing');
    }

    const originalDurationMs = originalVideo?.durationMs ?? null;

    // FL-113/FL-101: an edited version that cannot be decoded or rendered honestly is refused here, before
    // anything is queued, with the reason; the original is never touched. Reverting to the original stays allowed.
    if (originalVideo?.colorPolicy === 'unsupported' && purpose === 'save' && edits.length > 0) {
      throw new BadRequestException(originalVideo.colorReason ?? 'This video cannot be edited on this server');
    }

    const crop = edits.find((e) => e.action === AssetEditAction.Crop);
    if (crop) {
      if (edits[0].action !== AssetEditAction.Crop) {
        throw new BadRequestException('Crop action must be the first edit action');
      }

      const { x, y, width, height } = crop.parameters;
      if (x + width > assetWidth || y + height > assetHeight) {
        throw new BadRequestException('Crop parameters are out of bounds');
      }
    }

    if (asset.type === AssetType.Video) {
      const durationMs = originalDurationMs!;
      const trimEdit = edits.find(
        (edit): edit is Extract<AssetEditActionItem, { action: AssetEditAction.Trim }> =>
          edit.action === AssetEditAction.Trim,
      );
      const trimStartMs = trimEdit?.parameters.startMs ?? 0;
      const trimEndMs = trimEdit?.parameters.endMs ?? durationMs;
      const speedEdits = edits.filter((edit) => edit.action === AssetEditAction.Speed);
      const globalSpeedEdits = speedEdits.filter(
        (edit) => edit.parameters.startMs === undefined && edit.parameters.endMs === undefined,
      );
      const speedSegments = speedEdits
        .filter((edit) => edit.parameters.startMs !== undefined && edit.parameters.endMs !== undefined)
        .sort((a, b) => a.parameters.startMs! - b.parameters.startMs!);

      // FL-113: a whole-clip speed and speed ranges combine. The ranges override it and it plays in
      // the gaps between them (`MediaService.getVideoEditTimeline`, `develop.mjs` speedAt).
      if (globalSpeedEdits.length > 1) {
        throw new BadRequestException('Only one whole-clip speed edit is allowed');
      }

      for (let index = 1; index < speedSegments.length; index++) {
        if (speedSegments[index].parameters.startMs! < speedSegments[index - 1].parameters.endMs!) {
          throw new BadRequestException('Speed segments cannot overlap');
        }
      }

      for (const edit of edits) {
        if (edit.action === AssetEditAction.Trim && edit.parameters.endMs > durationMs) {
          throw new BadRequestException('Trim parameters are out of bounds');
        }

        if (edit.action === AssetEditAction.Speed || edit.action === AssetEditAction.TextOverlay) {
          const { startMs, endMs } = edit.parameters;
          if ((startMs !== undefined && startMs > durationMs) || (endMs !== undefined && endMs > durationMs)) {
            throw new BadRequestException(`${edit.action} parameters are out of bounds`);
          }

          if (
            trimEdit &&
            ((startMs !== undefined && startMs < trimStartMs) || (endMs !== undefined && endMs > trimEndMs))
          ) {
            throw new BadRequestException(`${edit.action} parameters must be within the trimmed video range`);
          }
        }
      }
    }

    const newEdits = await withVideoVersionErrors(() => this.assetEditRepository.replaceAll(id, edits, purpose));
    await this.queueEditRender({ id, ownerId: auth.user.id, type: asset.type, label: asset.originalFileName });

    // Return the asset and its applied edits
    return {
      assetId: id,
      edits: newEdits,
    };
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

  /** Restoring a version with an empty recipe is an edit, not a deletion; callers check access. */
  private async clearAssetEdits(id: string, purpose: 'save' | 'revert'): Promise<void> {
    const asset = await this.assetRepository.getById(id, { files: true });
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    await withVideoVersionErrors(() => this.assetEditRepository.replaceAll(id, [], purpose));

    const requested =
      asset.type === AssetType.Video
        ? await withVideoVersionErrors(() => this.assetEditRepository.getRequestedVideoVersion(id))
        : undefined;
    // A retained version owns its files; only legacy (history-less) edits are deleted here.
    if (asset.type === AssetType.Video && !requested) {
      const editedFiles = asset.files?.filter((file) => file.isEdited) ?? [];
      if (editedFiles.length > 0) {
        await this.jobRepository.queue({
          name: JobName.FileDelete,
          data: { files: editedFiles.map((file) => file.path) },
        });
        await this.assetRepository.deleteFiles(editedFiles);
      }
    }

    await this.queueEditRender({ id, ownerId: asset.ownerId, type: asset.type, label: asset.originalFileName });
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
