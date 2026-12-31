import { BadRequestException, Injectable } from '@nestjs/common';
import { chunk } from 'lodash-es';
import type { Kysely, Transaction } from 'kysely';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { DB } from 'src/schema/index.js';
import type { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import type {
  IPartnerBackfillJob,
  IPartnerCopyAlbumJob,
  IPartnerCopyAssetJob,
  IPartnerPropagateJob,
  IPartnerRemoveCopiesJob,
  ISharedSpaceCopyAlbumJob,
  ISharedSpaceCopyAssetJob,
  ISharedSpaceRemoveCopiesJob,
  ISharedSpaceSyncBackfillJob,
  JobItem,
} from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetFileType,
  AssetLockReason,
  AssetStatus,
  AssetVisibility,
  FrameleafWorker,
  JobName,
  JobStatus,
  LibraryScope,
  QueueName,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import {
  AlbumOriginField,
  AssetOriginField,
  CopyCleanupState,
  PartnerBackfillState,
  PartnerOriginRepository,
} from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { type MirroredLock, PartnerLockService } from 'src/services/partner-lock.service.js';
import { type PartnerFaceCopyInput, PartnerPeopleService } from 'src/services/partner-people.service.js';
import { upsertTags } from 'src/utils/tag.js';

/** Assets copied per backfill batch before the job re-queues itself (and records its cursor). */
export const PARTNER_BACKFILL_BATCH_SIZE = 100;

/** Items the repair of shared space copies looks up or queues at a time. */
const SPACE_REPAIR_PAGE_SIZE = 1000;

/** Ends a removal of copies where it is. */
const SETTLED = { cursor: null, processed: 0, state: CopyCleanupState.Done };

/** How long a copy waits before it looks again whether the copy removed before is deleted. */
export const COPY_AFTER_DELETION_MS = 5 * 60_000;

type BackfillRepositories = { partnerOrigin: PartnerOriginRepository; job: JobRepository };

/** Start copying a new partnership's library (spec §4.7). */
export const startPartnerBackfill = async (
  { partnerOrigin, job }: BackfillRepositories,
  sharedById: string,
  sharedWithId: string,
) => {
  // FL-774: a scoped partnership counts (and copies) only what its scope sends
  const total = await partnerOrigin.countOwnerAssets(sharedById, sharedWithId);
  // a removal left over from before must not go on to delete what is copied now, nor start again after a later stop
  await partnerOrigin.advancePartnerCopyCleanup(sharedWithId, sharedById, SETTLED);
  await partnerOrigin.startBackfill(sharedById, sharedWithId, total);
  await job.queue({ name: JobName.PartnerBackfill, data: { sharedById, sharedWithId } });
};

/** A partnership ended (spec §4.7): no more copies, and everything received stops following. */
export const stopPartnerSharing = async (
  { partnerOrigin }: Pick<BackfillRepositories, 'partnerOrigin'>,
  sharedById: string,
  sharedWithId: string,
) => {
  await partnerOrigin.stopBackfill(sharedById, sharedWithId);
  await partnerOrigin.stopFollowing(sharedById, sharedWithId);
};

/** Start copying eligible assets (and optionally linked albums) from a shared space into a member's library. */
export const startSharedSpaceSync = async (
  { partnerOrigin, job }: BackfillRepositories,
  spaceId: string,
  userId: string,
  syncAlbums: boolean,
) => {
  const total = await partnerOrigin.countSpaceEligibleAssets(spaceId, userId);
  // as in `startPartnerBackfill`: a removal left over from before ends here
  await partnerOrigin.advanceSpaceCopyCleanup(userId, spaceId, SETTLED);
  await partnerOrigin.startSpaceSync(spaceId, userId, syncAlbums, total);
  await job.queue({ name: JobName.SharedSpaceSyncBackfill, data: { spaceId, userId } });
};

/** Stop syncing a shared space for one member (or every member when `userId` is omitted). Existing copies stay. */
export const stopSharedSpaceSync = async (
  { partnerOrigin }: Pick<BackfillRepositories, 'partnerOrigin'>,
  spaceId: string,
  userId?: string,
) => {
  await partnerOrigin.deleteSpaceSync(spaceId, userId);
  await partnerOrigin.stopSpaceFollowing(spaceId, userId);
};

/** Who syncs a space and who shares Locked items in it. Read it before a membership goes: these rows go with it. */
export const getSpaceSyncMembers = async (partnerOrigin: PartnerOriginRepository, spaceId: string) => {
  const [lockedOwners, syncedUsers] = await Promise.all([
    partnerOrigin.getSpaceLockedSyncUserIds(spaceId),
    partnerOrigin.getSyncedSpaceUserIds(spaceId),
  ]);
  return { lockedOwners, syncedUsers };
};

/** Somebody left a space, by hand or through a group: their sync stops and Locked access given through it ends. */
export const endSpaceMemberSync = async (
  {
    partnerOrigin,
    lockedEncryption,
  }: { partnerOrigin: PartnerOriginRepository; lockedEncryption?: LockedEncryptionService },
  spaceId: string,
  userId: string,
  before: { lockedOwners: string[]; syncedUsers: string[]; memberIds?: string[] },
) => {
  // their sync and Locked choice went with the membership; rows found now are from joining again, and stay
  await partnerOrigin.stopSpaceFollowing(spaceId, userId);
  // the albums they linked left with them: the other members' copies of those stop too
  await stopRemovedSpaceContentFollowing({ partnerOrigin }, spaceId);
  for (const ownerId of before.lockedOwners) {
    if (ownerId !== userId) {
      await lockedEncryption?.onPartnershipEnded(ownerId, userId);
    }
  }
  if (before.lockedOwners.includes(userId)) {
    const recipients = [...new Set([...before.syncedUsers, ...(before.memberIds ?? [])])];
    for (const recipientId of recipients) {
      if (recipientId !== userId) {
        await lockedEncryption?.onPartnershipEnded(userId, recipientId);
      }
    }
  }
};

/** The copies of one item owed to members syncing a space that holds it. */
export const spaceCopyJobs = async (
  partnerOrigin: PartnerOriginRepository,
  sourceAssetId: string,
): Promise<JobItem[]> =>
  (await partnerOrigin.getSpaceSyncsForAsset(sourceAssetId)).map(({ spaceId, userId }) => ({
    name: JobName.SharedSpaceCopyAsset as const,
    data: { spaceId, sourceAssetId, targetOwnerId: userId },
  }));

/** New items added to a shared space are copied to every member syncing that space. */
export const queueSharedSpaceAssetCopies = async (
  { partnerOrigin, job }: BackfillRepositories,
  spaceId: string,
  assetIds: string[],
) => {
  if (assetIds.length === 0) {
    return;
  }
  const userIds = await partnerOrigin.getSyncedSpaceUserIds(spaceId);
  if (userIds.length === 0) {
    return;
  }
  const jobs: JobItem[] = userIds.flatMap((targetOwnerId) =>
    assetIds.map((sourceAssetId) => ({
      name: JobName.SharedSpaceCopyAsset as const,
      data: { spaceId, sourceAssetId, targetOwnerId },
    })),
  );
  if (jobs.length > 0) {
    await job.queueAll(jobs);
  }
};

/** Items removed from a shared space stop following and leave following copies of linked albums. */
export const onSharedSpaceAssetsRemoved = async (
  { partnerOrigin, job }: BackfillRepositories,
  spaceId: string,
  assetIds: string[],
) => {
  if (assetIds.length === 0) {
    return;
  }
  await partnerOrigin.stopSpaceAssetFollowing(spaceId, assetIds);
  const linkedAlbumIds = await partnerOrigin.getSpaceLinkedAlbumIdsHolding(spaceId, assetIds);
  if (linkedAlbumIds.length > 0) {
    await propagateAlbumFields({ partnerOrigin, job }, linkedAlbumIds, [AlbumOriginField.Membership]);
  }
};

/** Items taken out of a space, or out of an album linked into synced spaces, leave each of those spaces. */
export const onAlbumAssetsRemoved = async (
  { partnerOrigin, job }: BackfillRepositories,
  albumId: string,
  assetIds: string[],
) => {
  if (assetIds.length === 0) {
    return;
  }
  for (const spaceId of await partnerOrigin.getSyncedSpaceIdsForAlbum(albumId)) {
    await onSharedSpaceAssetsRemoved({ partnerOrigin, job }, spaceId, assetIds);
  }
};

/** A linked album added to a shared space syncs its eligible assets and copies the album (and sub-albums) to synced members. */
export const queueSharedSpaceAlbumCopies = async (
  { partnerOrigin, job }: BackfillRepositories,
  spaceId: string,
  albumId: string,
) => {
  const syncedUserIds = await partnerOrigin.getSyncedSpaceUserIds(spaceId);
  if (syncedUserIds.length === 0) {
    return;
  }
  // Re-run backfill for synced members so newly linked FL-2070 album assets and sub-albums are picked up cleanly.
  for (const userId of syncedUserIds) {
    const sync = await partnerOrigin.getSpaceSync(spaceId, userId);
    if (!sync || sync.state === PartnerBackfillState.Stopped) {
      continue;
    }
    const total = await partnerOrigin.countSpaceEligibleAssets(spaceId, userId);
    await partnerOrigin.startSpaceSync(spaceId, userId, sync.syncAlbums, total);
    await job.queue({ name: JobName.SharedSpaceSyncBackfill, data: { spaceId, userId } });
  }
  const albumUserIds = await partnerOrigin.getSyncedSpaceUserIds(spaceId, { albumsOnly: true });
  if (albumUserIds.length > 0) {
    await job.queueAll(
      albumUserIds.map((targetOwnerId) => ({
        name: JobName.SharedSpaceCopyAlbum as const,
        data: { spaceId, sourceAlbumId: albumId, targetOwnerId },
      })),
    );
  }
};

/** New items added to a space or any FL-2070 album linked into synced spaces are copied to synced members. */
export const queueSharedSpaceCopiesForAlbumAssets = async (
  { partnerOrigin, job }: BackfillRepositories,
  albumId: string,
  assetIds: string[],
) => {
  if (assetIds.length === 0) {
    return;
  }
  const spaceIds = await partnerOrigin.getSyncedSpaceIdsForAlbum(albumId);
  for (const spaceId of spaceIds) {
    await queueSharedSpaceAssetCopies({ partnerOrigin, job }, spaceId, assetIds);
  }
};

/** Albums (with their sub-albums) and items a space no longer holds stop following; members keep copies already made. */
export const stopRemovedSpaceContentFollowing = async (
  { partnerOrigin }: Pick<BackfillRepositories, 'partnerOrigin'>,
  spaceId: string,
) => {
  await partnerOrigin.stopUnlinkedSpaceAlbumFollowing(spaceId);
  await partnerOrigin.stopSpaceAssetFollowing(spaceId);
};

const TRACKED_ASSET_FIELDS = new Set<string>(Object.values(AssetOriginField));

/** Edits that can lock or unlock an item: its lock itself, and the tags and faces Locked rules match. */
const LOCK_RELEVANT_FIELDS: string[] = [
  AssetOriginField.Visibility,
  AssetOriginField.Sensitive,
  AssetOriginField.Tags,
  AssetOriginField.Faces,
];

/** What a copy catches up on once its source may be shown again. Sensitive never reaches a copy that is not Locked. */
const CATCH_UP_FIELDS: string[] = Object.values(AssetOriginField).filter(
  (field) => field !== AssetOriginField.Sensitive,
);

/** The followed fields an asset edit touches (spec §4.2). Favorites and trash are never among them. */
export const getAssetEditFields = (dto: {
  description?: unknown;
  title?: unknown;
  artist?: unknown;
  copyright?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  city?: unknown;
  state?: unknown;
  country?: unknown;
  dateTimeOriginal?: unknown;
  dateAccuracy?: unknown;
  dateTimeRelative?: unknown;
  timeZone?: unknown;
  rating?: unknown;
  visibility?: unknown;
}): AssetOriginField[] => {
  const touched = (...values: unknown[]) => values.some((value) => value !== undefined);
  return [
    ...(touched(dto.description) ? [AssetOriginField.Description] : []),
    ...(touched(dto.title) ? [AssetOriginField.Title] : []),
    ...(touched(dto.artist) ? [AssetOriginField.Artist] : []),
    ...(touched(dto.copyright) ? [AssetOriginField.Copyright] : []),
    ...(touched(dto.latitude, dto.longitude, dto.city, dto.state, dto.country) ? [AssetOriginField.Location] : []),
    ...(touched(dto.dateTimeOriginal, dto.dateAccuracy, dto.dateTimeRelative, dto.timeZone)
      ? [AssetOriginField.DateTimeOriginal]
      : []),
    ...(touched(dto.rating) ? [AssetOriginField.Rating] : []),
    ...(touched(dto.visibility) ? [AssetOriginField.Visibility] : []),
  ];
};

/**
 * Every copy that follows one of these items receives these fields of it. Not an edit by anyone: nothing is overridden.
 * With `tx`, the jobs commit with the change they pass on. A job that is
 * publishing its result already commits its follow-ups with it.
 */
export const propagateAssetFields = async (
  { partnerOrigin, job }: BackfillRepositories,
  assetIds: string[],
  fields: string[],
  tx?: Kysely<DB>,
) => {
  const sources = await partnerOrigin.getIdsWithFollowers('asset', assetIds);
  if (sources.length > 0) {
    const jobs = sources.map((sourceId) => ({
      name: JobName.PartnerPropagate as const,
      data: { kind: 'asset' as const, sourceId, fields },
    }));
    if (!tx || queueExecution.getStore()?.buffering) {
      return job.queueAll(jobs);
    }
    for (const item of jobs) {
      await job.queueInTransaction(tx as Transaction<DB>, item);
    }
  }
};

/**
 * An owner edited these fields of their items (spec §4.6): on their copies the fields become theirs
 * (no longer followed), and every copy that follows one of the items receives the change.
 */
export const recordAssetEdit = async (
  { partnerOrigin, job }: BackfillRepositories,
  ownerId: string,
  assetIds: string[],
  fields: string[],
  tx?: Kysely<DB>,
) => {
  const tracked = fields.filter((field) => TRACKED_ASSET_FIELDS.has(field));
  if (tracked.length === 0 || assetIds.length === 0) {
    return;
  }
  await (tx
    ? partnerOrigin.markOverridden('asset', assetIds, tracked, ownerId, tx)
    : partnerOrigin.markOverridden('asset', assetIds, tracked, ownerId));
  await propagateAssetFields({ partnerOrigin, job }, assetIds, tracked, tx);
};

const TRACKED_ALBUM_FIELDS = new Set<string>(Object.values(AlbumOriginField));

/** The followed fields an album edit touches (spec §4.4). */
export const getAlbumEditFields = (dto: {
  albumName?: unknown;
  description?: unknown;
  albumThumbnailAssetId?: unknown;
  icon?: unknown;
  color?: unknown;
}): AlbumOriginField[] => [
  ...(dto.albumName === undefined ? [] : [AlbumOriginField.Title]),
  ...(dto.description === undefined ? [] : [AlbumOriginField.Description]),
  ...(dto.albumThumbnailAssetId === undefined ? [] : [AlbumOriginField.Cover]),
  ...(dto.icon === undefined ? [] : [AlbumOriginField.Icon]),
  ...(dto.color === undefined ? [] : [AlbumOriginField.Color]),
];

/**
 * Every album copy that follows one of these albums receives these fields of it. A place goes to the albums inside
 * them too: an album whose parent was not sent sits in the nearest one above that was.
 */
export const propagateAlbumFields = async (
  { partnerOrigin, job }: BackfillRepositories,
  albumIds: string[],
  fields: string[],
) => {
  const sources = await partnerOrigin.getIdsWithFollowers('album', albumIds, {
    withSubAlbums: fields.includes(AlbumOriginField.Parent),
  });
  if (sources.length > 0) {
    await job.queueAll(
      sources.map((sourceId) => ({
        name: JobName.PartnerPropagate as const,
        data: { kind: 'album' as const, sourceId, fields },
      })),
    );
  }
};

/**
 * These fields of these albums were edited (spec §4.4, §4.6): on album copies the fields become the
 * copy's own, and every album copy that follows one of these albums receives the change.
 */
export const recordAlbumEdit = async (
  { partnerOrigin, job }: BackfillRepositories,
  albumIds: string[],
  fields: string[],
) => {
  const tracked = fields.filter((field) => TRACKED_ALBUM_FIELDS.has(field));
  if (tracked.length === 0 || albumIds.length === 0) {
    return;
  }
  // any member's edit of an album copy makes that field the copy's own (an album may have editors)
  await partnerOrigin.markOverridden('album', albumIds, tracked);
  await propagateAlbumFields({ partnerOrigin, job }, albumIds, tracked);
};

/**
 * Items placed in an album (`placed`), or taken out of it, by something other than the album service: a rule, a smart
 * album, a merge of duplicates or iCloud. Copies of the album, and members syncing a space that holds it, follow.
 */
export const recordAlbumContents = async (
  repositories: BackfillRepositories,
  albumId: string,
  placed: string[],
  removed = false,
) => {
  if (placed.length === 0 && !removed) {
    return;
  }
  await queueSharedSpaceCopiesForAlbumAssets(repositories, albumId, placed);
  await recordAlbumEdit(repositories, [albumId], [AlbumOriginField.Membership]);
};

/**
 * FL-774 / FL-2508: an edit or a move from Boards into the Library brought these items into a partnership's scope
 * (whether the partnership shares Everything or chosen items): copy them to those partners that do not already have
 * them.
 */
export const queueScopedCopies = async ({ partnerOrigin, job }: BackfillRepositories, assetIds: string[]) => {
  const entries = await partnerOrigin.getScopedRecipients(assetIds);
  if (entries.length > 0) {
    await job.queueAll(
      entries.map(({ assetId, sharedById, sharedWithId }) => ({
        name: JobName.PartnerCopyAsset as const,
        data: { sourceAssetId: assetId, targetOwnerId: sharedWithId, partnerSharedById: sharedById },
      })),
    );
  }
};

/** A new album of `ownerId`'s goes to everyone they share with (spec §4.4, §4.6). */
export const queueAlbumCopies = async (
  { partner, job }: { partner: PartnerRepository; job: JobRepository },
  ownerId: string,
  albumId: string,
) => {
  const partners = await partner.getAll(ownerId);
  const recipients = partners
    .filter((row) => row.sharedById === ownerId && row.sharedWithId !== ownerId)
    .map((row) => row.sharedWithId);
  if (recipients.length > 0) {
    await job.queueAll(
      recipients.map((targetOwnerId) => ({
        name: JobName.PartnerCopyAlbum as const,
        data: { sourceAlbumId: albumId, targetOwnerId, partnerSharedById: ownerId },
      })),
    );
  }
};

/**
 * Partner sharing v2 (FL-326, spec §4.3, §4.7): a partner receives their own copy of every item the
 * sharing user holds. A copy is an ordinary row of the recipient's, linked to the same stored file,
 * with the source's metadata, search embedding, OCR and tags, so nothing is uploaded or analysed again.
 * Its `asset_origin` row records where it came from, for propagation and the "from partner" label.
 */
@Injectable()
export class PartnerCopyService extends BaseService {
  protected backfillBatchSize = PARTNER_BACKFILL_BATCH_SIZE;

  /** Queue unfinished batched work again: older versions dropped every batch after the first, leaving it stuck. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrapResumeCopyWork(): Promise<void> {
    const { backfills, removals, spaceSyncs, spaceRemovals } =
      await this.partnerOriginRepository.listUnfinishedCopyWork();
    const jobs: JobItem[] = [
      ...removals.map((data) => ({ name: JobName.PartnerRemoveCopies as const, data })),
      ...spaceRemovals.map((data) => ({ name: JobName.SharedSpaceRemoveCopies as const, data })),
      ...backfills.map((data) => ({ name: JobName.PartnerBackfill as const, data })),
      ...spaceSyncs.map((data) => ({ name: JobName.SharedSpaceSyncBackfill as const, data })),
    ];
    if (jobs.length > 0) {
      await this.jobRepository.queueAll(jobs);
    }
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrapRepairSpaceCopies(): Promise<void> {
    await this.repairSpaceCopies();
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyRepairSpaceCopies(): Promise<void> {
    await this.repairSpaceCopies();
  }

  /**
   * FL-2442: whatever adds an item to an album saves that first and queues the copies for members syncing a space
   * after, so a queue failure or a stop in between loses them. The album itself says what is owed: queue what a member
   * never got, and bring the album copies in line. Never fails the start or the nightly run.
   */
  private async repairSpaceCopies(): Promise<void> {
    try {
      for (const sync of await this.partnerOriginRepository.getDoneSpaceSyncs()) {
        try {
          await this.repairSpaceSync(sync);
        } catch (error) {
          this.logger.error(`Could not repair the sync of shared space ${sync.spaceId} for ${sync.userId}: ${error}`);
        }
      }
      // items a member already had need no copy, only their place in the album copy
      await propagateAlbumFields(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        await this.partnerOriginRepository.getSpaceSyncedAlbumIds(),
        [AlbumOriginField.Membership],
      );
    } catch (error) {
      this.logger.error(`Could not check for missing shared space copies: ${error}`);
    }
  }

  private async repairSpaceSync({
    spaceId,
    userId,
    syncAlbums,
  }: {
    spaceId: string;
    userId: string;
    syncAlbums: boolean;
  }): Promise<void> {
    let queued = 0;
    let cursor: string | null = null;
    for (;;) {
      const missing = await this.partnerOriginRepository.getMissingSpaceCopies(
        spaceId,
        userId,
        cursor,
        SPACE_REPAIR_PAGE_SIZE,
      );
      const hidden = await this.getHiddenFromSpace(missing);
      const jobs = missing
        .filter(({ id }) => !hidden.has(id))
        .map(({ id }) => ({
          name: JobName.SharedSpaceCopyAsset as const,
          data: { spaceId, sourceAssetId: id, targetOwnerId: userId },
        }));
      if (jobs.length > 0) {
        await this.jobRepository.queueAll(jobs);
        queued += jobs.length;
      }
      if (missing.length < SPACE_REPAIR_PAGE_SIZE) {
        break;
      }
      cursor = missing.at(-1)!.id;
    }
    if (queued > 0) {
      this.logger.log(`Queued ${queued} copies from shared space ${spaceId} that ${userId} had not received`);
    }
    // the job skips an album they were ever given, so one they deleted does not come back
    const albumIds = syncAlbums ? await this.partnerOriginRepository.getSpaceLinkedAlbumIds(spaceId) : [];
    if (albumIds.length > 0) {
      await this.jobRepository.queueAll(
        albumIds.map((sourceAlbumId) => ({
          name: JobName.SharedSpaceCopyAlbum as const,
          data: { spaceId, sourceAlbumId, targetOwnerId: userId },
        })),
      );
    }
  }

  /** Items their owner's Locked rules hide, where that owner does not share Locked items with the space. */
  private async getHiddenFromSpace(
    items: { id: string; ownerId: string; sharesLocked: boolean }[],
  ): Promise<Set<string>> {
    const locks = BaseService.create(PartnerLockService, this);
    const hidden = new Set<string>();
    const byOwner = Map.groupBy(
      items.filter(({ sharesLocked }) => !sharesLocked),
      ({ ownerId }) => ownerId,
    );
    for (const [ownerId, owned] of byOwner) {
      for (const id of await locks.getHiddenByRules(
        ownerId,
        owned.map(({ id }) => id),
      )) {
        hidden.add(id);
      }
    }
    return hidden;
  }

  /**
   * Copy one source asset into `targetOwnerId`'s library. Returns the copy's id, or undefined when it
   * is skipped: the one-copy rule (the library already holds this content, live or trashed), a target
   * that is the item's own or original owner, or an external-library or Hidden item. A Locked item is
   * copied locked, so only the recipient's own PIN shows it (spec §4.9, `PartnerLockService`); a child's guardian
   * gets no copy of it at all (FL-2023).
   */
  /** FL-2023: the original item a copy chain starts from (the copy itself when it has no origin). */
  private async rootAssetId(assetId: string): Promise<string> {
    let id = assetId;
    // ponytail: one origin read per hop; chains are a few partners long
    for (let hop = 0; hop < 16; hop++) {
      const origin = await this.partnerOriginRepository.getOrigin('asset', id);
      if (!origin?.sourceId) {
        break;
      }
      id = origin.sourceId;
    }
    return id;
  }

  async copyAsset(
    sourceAssetId: string,
    targetOwnerId: string,
    partnerSharedById: string,
  ): Promise<string | undefined> {
    const source = await this.assetRepository.getById(sourceAssetId);
    if (
      !source ||
      source.libraryScope === LibraryScope.Design ||
      source.deletedAt ||
      source.status !== AssetStatus.Active ||
      source.ownerId === targetOwnerId
    ) {
      return;
    }
    // external-library files are never linked (spec §3.2); the motion part of a Live Photo is Hidden
    // and is copied with its still, never on its own
    if (source.libraryId || source.isExternal || source.isOffline || source.visibility === AssetVisibility.Hidden) {
      return;
    }

    const origin = await this.partnerOriginRepository.getOrigin('asset', source.id);
    const rootOwnerId = origin?.rootOwnerId ?? source.ownerId;
    if (rootOwnerId === targetOwnerId) {
      return;
    }
    // FL-774: every copy (backfill, a new upload, an edit, the next hop of A→B→C) passes this partnership's scope
    if (!(await this.partnerOriginRepository.isInPartnerScope(source.id, partnerSharedById, targetOwnerId))) {
      return;
    }

    const locks = BaseService.create(PartnerLockService, this);
    const lockInput = { sourceAssetId: source.id, sourceOwnerId: source.ownerId };
    // FL-2023: a child's guardians see what the child adds, never its Locked or rule-hidden items, whether it
    // comes from the child or onward from someone holding a copy (child → one guardian → the other)
    const fromChild =
      (await this.userRepository.isGuardian(targetOwnerId, partnerSharedById)) ||
      (rootOwnerId !== partnerSharedById && (await this.userRepository.isGuardian(targetOwnerId, rootOwnerId)));
    // onward from someone holding a copy: copies don't follow the child's Locked rules at once, so read the child's own item
    const childItem =
      fromChild && rootOwnerId !== partnerSharedById
        ? { sourceAssetId: await this.rootAssetId(source.id), sourceOwnerId: rootOwnerId }
        : undefined;
    const guardianVeto = async () =>
      fromChild &&
      !!((await locks.getCopyLockReason(lockInput)) || (childItem && (await locks.getCopyLockReason(childItem))));
    if (await guardianVeto()) {
      return;
    }
    if (await this.partnerOriginRepository.libraryHasChecksum(targetOwnerId, source.checksum)) {
      const copyId = await this.partnerOriginRepository.getCopyId('asset', source.id, targetOwnerId);
      const copyOrigin = copyId ? await this.partnerOriginRepository.getOrigin('asset', copyId) : undefined;
      if (!copyId || !copyOrigin?.following) {
        return;
      }
      const copy = await this.assetRepository.getById(copyId);
      if (!copy || copy.deletedAt || copy.status !== AssetStatus.Active) {
        return;
      }
      await this.completeAssetCopy(source, copyId, targetOwnerId, partnerSharedById, copyOrigin.overriddenFields);
      return copyId;
    }

    // a copy the recipient deleted is never made again (its origin row outlives it)
    if (await this.partnerOriginRepository.hasEverCopied(source.id, targetOwnerId)) {
      return;
    }

    const original = await this.resolvePhysicalOriginal(source.id);
    if (!original) {
      this.logger.warn(`Partner copy of ${source.id} skipped: its original has no stored file to link`);
      return;
    }

    // spec §4.9: decided before the copy exists, so a Locked item's copy is never visible unlocked
    const lockReason = await locks.getCopyLockReason(lockInput);
    // the child may have locked or hidden it since the check above: a guardian still gets no copy (FL-2023)
    if (fromChild && (lockReason || (await guardianVeto()))) {
      return;
    }
    const copyId = await this.partnerOriginRepository.insertAssetCopy({
      sourceAssetId: source.id,
      ownerId: targetOwnerId,
      rootOwnerId,
      partnerSharedById,
      original: { id: original.id, path: original.path },
      lockReason,
    });
    if (!copyId) {
      return;
    }
    if (lockReason) {
      await locks.noteLockedCopy(targetOwnerId);
    }

    await this.completeAssetCopy(source, copyId, targetOwnerId, partnerSharedById);
    return copyId;
  }

  /**
   * FL-837 ("Add to my library"): `ownerId`'s own copy of an item they can see, linked to the same stored file, with
   * its metadata and its faces belonging to nobody yet (recognition places them among the owner's own people). It is
   * not a partner copy: nothing follows the source afterwards. Locked items and items the source owner's Locked rules
   * hide are refused: they only ever reach partners. Access is the caller's to check.
   */
  async copyToLibrary(
    sourceAssetId: string,
    ownerId: string,
  ): Promise<{ status: 'added'; copyId: string } | { status: 'exists' | 'refused' }> {
    const source = await this.assetRepository.getById(sourceAssetId);
    if (
      !source ||
      source.libraryScope === LibraryScope.Design ||
      source.deletedAt ||
      source.status !== AssetStatus.Active ||
      source.libraryId ||
      source.isExternal ||
      source.isOffline ||
      source.visibility === AssetVisibility.Hidden
    ) {
      return { status: 'refused' };
    }
    if (
      source.ownerId === ownerId ||
      (await this.partnerOriginRepository.libraryHasChecksum(ownerId, source.checksum))
    ) {
      return { status: 'exists' };
    }
    const locks = BaseService.create(PartnerLockService, this);
    if (await locks.getCopyLockReason({ sourceAssetId: source.id, sourceOwnerId: source.ownerId })) {
      return { status: 'refused' };
    }
    const original = await this.resolvePhysicalOriginal(source.id);
    if (!original) {
      return { status: 'refused' };
    }
    const copyId = await this.partnerOriginRepository.insertAssetCopy({
      sourceAssetId: source.id,
      ownerId,
      rootOwnerId: source.ownerId,
      partnerSharedById: null,
      standalone: true,
      original: { id: original.id, path: original.path },
    });
    if (!copyId) {
      // another request added the same content first
      return { status: 'exists' };
    }
    const faceIds = await this.partnerOriginRepository.copyFacesUnassigned(source.id, copyId);
    if (faceIds.length > 0) {
      await this.jobRepository.queueAll(
        faceIds.map((id) => ({ name: JobName.FacialRecognition as const, data: { id } })),
      );
    }
    await this.ensureCopyThumbnails(source.id, copyId);
    await this.queueDuplicateCheck(copyId);
    return { status: 'added', copyId };
  }

  /** Replay every post-insert step; recipient overrides and trash still win. */
  private async completeAssetCopy(
    source: {
      id: string;
      ownerId: string;
      livePhotoVideoId: string | null;
    },
    copyId: string,
    targetOwnerId: string,
    partnerSharedById: string | null,
    overriddenFields: string[] = [],
    sharedSpaceId: string | null = null,
  ) {
    const rootOwnerId =
      (await this.partnerOriginRepository.getOrigin('asset', source.id))?.rootOwnerId ?? source.ownerId;
    const locks = BaseService.create(PartnerLockService, this);
    const lockInput = { sourceAssetId: source.id, sourceOwnerId: source.ownerId, lockSensitive: !partnerSharedById };
    const lockReason = await locks.getCopyLockReason(lockInput);
    if (source.livePhotoVideoId) {
      const motionId = await this.copyMotionPart(
        source.livePhotoVideoId,
        targetOwnerId,
        rootOwnerId,
        partnerSharedById,
        lockReason,
        sharedSpaceId,
      );
      if (motionId) {
        await this.assetRepository.update({ id: copyId, livePhotoVideoId: motionId });
      }
    }
    const maxDistance = !overriddenFields.includes(AssetOriginField.Faces)
      ? (await this.getConfig({ withCache: true })).machineLearning.facialRecognition.maxDistance
      : undefined;
    let mirrored: MirroredLock | undefined;
    const detectCopyFaces = await this.partnerOriginRepository.withFollowingOrigin(
      'asset',
      source.id,
      copyId,
      async (origin) => {
        if (!origin.overriddenFields.includes(AssetOriginField.Tags)) {
          await this.copyTags(source.id, copyId, targetOwnerId);
        }
        let detectOwnFaces = false;
        if (!origin.overriddenFields.includes(AssetOriginField.Faces)) {
          // FL-934: no faces come across when either owner left that photo's folder out of face recognition.
          // Decided under the copy owner's face-write lock, which leaving a folder out holds while it removes the
          // folder's faces, so an exclusion committed meanwhile is seen here.
          await this.personRepository.lockOwnerFaceWrites(targetOwnerId);
          const excluded = await this.personRepository.getFaceFolderExcludedAssetIds([source.id, copyId]);
          if (excluded.size === 0) {
            await this.copyFaces({
              sourceAssetId: source.id,
              targetAssetId: copyId,
              targetOwnerId,
              partnerSharedById,
              sharedSpaceId,
              sourceOwnerId: source.ownerId,
              maxDistance,
            });
          }
          // a copy whose own owner did not leave the folder out finds its own faces
          detectOwnFaces = excluded.has(source.id) && !excluded.has(copyId);
        }
        // also in a space the owner does not share Locked items with: it may have become Locked since the check
        if (!origin.overriddenFields.includes(AssetOriginField.Visibility)) {
          mirrored = await locks.mirrorLockedState({ ...lockInput, targetAssetId: copyId, targetOwnerId });
        }
        return detectOwnFaces;
      },
    );
    await this.announceMirroredLock(mirrored);
    // FL-934: queued once the copy is committed, so the job finds it
    if (detectCopyFaces) {
      await this.jobRepository.queue({ name: JobName.AssetDetectFaces, data: { id: copyId } });
    }
    // spec §4.4: an album copy whose membership still follows its source gains the new copy
    for (const albumId of await this.partnerOriginRepository.getFollowingAlbumCopiesHolding(source.id, targetOwnerId)) {
      await this.albumRepository.addAssetIds(albumId, [copyId]);
    }
    await this.ensureCopyThumbnails(source.id, copyId);
    await this.queueDuplicateCheck(copyId);
  }

  /**
   * FL-2506: a copy is compared once with the library it joined. One made before its source was read for Visual
   * search has nothing to compare yet: it is checked when it takes the source's embedding (`SmartInfoService`).
   */
  private async queueDuplicateCheck(copyId: string) {
    if (
      (await this.partnerOriginRepository.needsDuplicateCheck(copyId)) &&
      (await this.searchRepository.getEmbedding(copyId))
    ) {
      await this.jobRepository.queue({ name: JobName.AssetDetectDuplicates, data: { id: copyId } });
    }
  }

  /**
   * Metadata can admit a copy before the source's derivatives have been published. The copy never renders
   * its own (FL-1287): it takes the source's files if they exist by now, else the source's thumbnail job
   * hands them over when it finishes. ponytail: a handover racing this check is caught by the "Missing"
   * thumbnail scan, whose job for the copy links the source's files.
   */
  private async ensureCopyThumbnails(sourceAssetId: string, copyId: string) {
    const copy = await this.assetRepository.getById(copyId, { files: true });
    if (!copy || copy.deletedAt || copy.status !== AssetStatus.Active || copy.visibility === AssetVisibility.Hidden) {
      return;
    }
    if (
      [AssetFileType.Preview, AssetFileType.Thumbnail].some(
        (type) => !copy.files?.some((file) => file.type === type && !file.isEdited),
      )
    ) {
      const files = await this.partnerOriginRepository.shareGeneratedFiles(sourceAssetId);
      if (files.length > 0) {
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files } });
      }
      await this.eventRepository?.emit('PartnerCopyPreviewsLinked', { sourceAssetId });
    }
  }

  /**
   * The stored original a copy links to: the source's own `physical_file`, registered now if it has
   * none yet. ponytail: no file-trash lookup here, a copy's source is an active asset that still
   * references its original, so that original can never be in the file trash.
   */
  private resolvePhysicalOriginal(sourceAssetId: string) {
    return this.physicalFileRepository.ensureOriginalPhysicalFile(sourceAssetId);
  }

  /** A Live Photo's Hidden motion part, linked to the same stored file, for the still's copy to pair with. */
  private async copyMotionPart(
    motionAssetId: string,
    targetOwnerId: string,
    rootOwnerId: string,
    partnerSharedById: string | null,
    lockReason?: AssetLockReason,
    sharedSpaceId: string | null = null,
  ): Promise<string | undefined> {
    const existing = await this.partnerOriginRepository.getCopyId('asset', motionAssetId, targetOwnerId);
    if (existing) {
      const motion = await this.assetRepository.getById(existing);
      return motion && !motion.deletedAt && motion.status === AssetStatus.Active ? existing : undefined;
    }
    const original = await this.resolvePhysicalOriginal(motionAssetId);
    if (!original) {
      return;
    }
    // both parts of a Live Photo lock as one
    return this.partnerOriginRepository.insertAssetCopy({
      sourceAssetId: motionAssetId,
      ownerId: targetOwnerId,
      rootOwnerId,
      partnerSharedById,
      sharedSpaceId,
      original: { id: original.id, path: original.path },
      lockReason,
    });
  }

  /** Tags by name, reusing the library's own tag of that name (owner decision 2026-09-27). */
  private async copyTags(sourceAssetId: string, copyId: string, targetOwnerId: string) {
    const values = await this.getTagValues(sourceAssetId);
    const tags = values.length > 0 ? await upsertTags(this.tagRepository, { userId: targetOwnerId, tags: values }) : [];
    await this.tagRepository.replaceAssetTags(
      copyId,
      tags.map(({ id }) => id),
    );
  }

  protected async getTagValues(assetId: string): Promise<string[]> {
    const asset = await this.assetRepository.getById(assetId, { tags: true });
    return (asset?.tags ?? []).map(({ value }) => value);
  }

  /**
   * Spec §4.5: the source's faces (exact boxes, `face_search` embeddings, no ML re-run), mapped to the
   * target library's people: auto-merged into a matching person of theirs, or a new person that follows.
   */
  protected async copyFaces(input: PartnerFaceCopyInput): Promise<void> {
    await BaseService.create(PartnerPeopleService, this).copyFaces(input);
  }

  /**
   * Copy an album `partnerSharedById` shares into `targetOwnerId`'s library (spec §4.4): only an
   * album or collection its owner owns (shared spaces are not copied), never one the target already
   * sees as a member, never back to its original owner, and once per library per root album. The copy
   * holds the target's copies of the album's items and follows the source's title, description, cover,
   * membership, icon, colour and place (FL-2203). It starts at the top level; `placeAlbumCopy` nests it.
   */
  async copyAlbum(
    sourceAlbumId: string,
    targetOwnerId: string,
    partnerSharedById: string,
  ): Promise<string | undefined> {
    const album = await this.partnerOriginRepository.getAlbumForCopy(sourceAlbumId);
    if (!album || album.deletedAt || album.kind === AlbumKind.Space || album.ownerId === targetOwnerId) {
      return;
    }
    const origin = await this.partnerOriginRepository.getOrigin('album', album.id);
    const rootOwnerId = origin?.rootOwnerId ?? album.ownerId;
    if (rootOwnerId === targetOwnerId) {
      return;
    }
    if (await this.partnerOriginRepository.isAlbumMember(album.id, targetOwnerId)) {
      return;
    }
    if (await this.partnerOriginRepository.getCopyId('album', album.id, targetOwnerId)) {
      return;
    }
    // one copy per library per root album: another partner may already have passed this one on, or the
    // recipient deleted theirs
    if (await this.partnerOriginRepository.hasAlbumCopyOfRoot(album.id, targetOwnerId)) {
      return;
    }
    if (!(await this.partnerRepository.get({ sharedById: partnerSharedById, sharedWithId: targetOwnerId }))) {
      return;
    }
    // FL-774: a scoped partnership receives only the albums chosen, never another album's name or cover
    if (
      !(await this.partnerRepository.isAlbumInScope(
        { sharedById: partnerSharedById, sharedWithId: targetOwnerId },
        album.id,
      ))
    ) {
      return;
    }

    const assetIds = await this.partnerOriginRepository.getAlbumAssetCopyIds(album.id, targetOwnerId);
    const cover = album.albumThumbnailAssetId
      ? await this.partnerOriginRepository.getCopyId('asset', album.albumThumbnailAssetId, targetOwnerId)
      : undefined;
    return this.partnerOriginRepository.createAlbumCopy(
      { sourceId: album.id, ownerId: targetOwnerId, rootOwnerId, partnerSharedById },
      async (trx) => {
        return new AlbumRepository(trx).create(
          {
            albumName: album.albumName,
            description: album.description,
            order: album.order,
            albumThumbnailAssetId: cover ?? assetIds[0] ?? null,
            icon: album.icon,
            color: album.color,
            kind: album.kind,
          },
          assetIds,
          [{ userId: targetOwnerId, role: AlbumUserRole.Owner }],
          targetOwnerId,
        );
      },
    );
  }

  @OnJob({ name: JobName.PartnerCopyAlbum, queue: QueueName.BackgroundTask })
  async handleCopyAlbum({ sourceAlbumId, targetOwnerId, partnerSharedById }: IPartnerCopyAlbumJob): Promise<JobStatus> {
    const partner = await this.partnerRepository.get({ sharedById: partnerSharedById, sharedWithId: targetOwnerId });
    if (!partner) {
      return JobStatus.Skipped;
    }
    // a retried job finds the album already copied, and still has to place it and pass it on
    const copyId =
      (await this.copyAlbum(sourceAlbumId, targetOwnerId, partnerSharedById)) ??
      (await this.partnerOriginRepository.getCopyId('album', sourceAlbumId, targetOwnerId));
    if (!copyId) {
      return JobStatus.Skipped;
    }
    // the copy goes into its parent's copy, and copies made before it of the albums inside it go into it
    await propagateAlbumFields(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      [sourceAlbumId],
      [AlbumOriginField.Parent],
    );
    // A→B→C: B's copy goes on to everyone B shares with
    await queueAlbumCopies({ partner: this.partnerRepository, job: this.jobRepository }, targetOwnerId, copyId);
    return JobStatus.Success;
  }

  /** FL-2203: nest an album copy as its source is, unless the recipient arranged it. Returns whether it is in place. */
  private async placeAlbumCopy(sourceAlbumId: string, copyId: string, ownerId: string): Promise<boolean> {
    try {
      const placed = await this.albumRepository.followParent(copyId, (tx) =>
        this.partnerOriginRepository.getParentCopyId(sourceAlbumId, ownerId, tx),
      );
      if (!placed) {
        return false;
      }
      if (placed.parentIds.length > 0) {
        await this.albumRepository.updateThumbnails(placed.parentIds);
        await this.announceSubAlbumAccess({ user: { id: ownerId } }, placed.access);
        const members = await this.albumChangeRunRepository.getAlbumMembers([copyId]);
        const userIds = members.map(({ userId }) => userId);
        await this.eventRepository.emit('AlbumUpdate', { id: copyId, userIds, recipientIds: [] });
      }
      return true;
    } catch (error) {
      // the recipient put the parent's copy inside this one, or nested it too deep: their arrangement stays
      if (error instanceof BadRequestException) {
        this.logger.debug(`Album copy ${copyId} stays where it is: ${error.message}`);
        return false;
      }
      throw error;
    }
  }

  /** Bring one album copy's items in line with its source's (only while membership is followed). */
  private async syncAlbumMembership(
    sourceAlbumId: string,
    copyAlbumId: string,
    ownerId: string,
    sharedSpaceId: string | null = null,
  ) {
    const desired = new Set(
      sharedSpaceId
        ? await this.partnerOriginRepository.getSpaceAlbumAssetCopyIds(sharedSpaceId, sourceAlbumId, ownerId)
        : await this.partnerOriginRepository.getAlbumAssetCopyIds(sourceAlbumId, ownerId),
    );
    const current = new Set(await this.partnerOriginRepository.getAlbumAssetIds(copyAlbumId));
    const added = [...desired.difference(current)];
    const removed = [...current.difference(desired)];
    if (added.length > 0) {
      await this.albumRepository.addAssetIds(copyAlbumId, added);
    }
    if (removed.length > 0) {
      await this.albumRepository.removeAssetIds(copyAlbumId, removed);
    }
  }

  /** The partners `ownerId` shares their library with. */
  private async getRecipients(ownerId: string): Promise<string[]> {
    const partners = await this.partnerRepository.getAll(ownerId);
    return partners
      .filter((partner) => partner.sharedById === ownerId && partner.sharedWithId !== ownerId)
      .map((partner) => partner.sharedWithId);
  }

  /** Queue copies of these assets of `ownerId`'s to everyone `ownerId` shares with. */
  private async queueOnward(ownerId: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }
    const recipients = await this.getRecipients(ownerId);
    const jobs: JobItem[] = recipients.flatMap((targetOwnerId) =>
      assetIds.map((sourceAssetId) => ({
        name: JobName.PartnerCopyAsset as const,
        data: { sourceAssetId, targetOwnerId, partnerSharedById: ownerId },
      })),
    );
    if (jobs.length > 0) {
      await this.jobRepository.queueAll(jobs);
    }
  }

  @OnJob({ name: JobName.PartnerCopyAsset, queue: QueueName.BackgroundTask })
  async handleCopyAsset({ sourceAssetId, targetOwnerId, partnerSharedById }: IPartnerCopyAssetJob): Promise<JobStatus> {
    // the partnership may have ended since the job was queued
    const partner = await this.partnerRepository.get({ sharedById: partnerSharedById, sharedWithId: targetOwnerId });
    if (!partner) {
      return JobStatus.Skipped;
    }
    const copyId = await this.copyAsset(sourceAssetId, targetOwnerId, partnerSharedById);
    if (!copyId) {
      await this.copyAfterDeletion({
        name: JobName.PartnerCopyAsset,
        data: { sourceAssetId, targetOwnerId, partnerSharedById },
      });
      return JobStatus.Skipped;
    }
    // A→B→C (spec §1): what B receives goes on to everyone B shares with
    await this.queueOnward(targetOwnerId, [copyId]);
    return JobStatus.Success;
  }

  /** The copy removed before is not deleted yet and keeps the new one out: try again until it is gone. */
  private async copyAfterDeletion(
    job: Extract<JobItem, { name: JobName.PartnerCopyAsset | JobName.SharedSpaceCopyAsset }>,
  ): Promise<void> {
    const { sourceAssetId, targetOwnerId } = job.data;
    const waiting = await this.partnerOriginRepository.getSourceIdsAwaitingDeletion([sourceAssetId], targetOwnerId);
    if (waiting.length > 0) {
      await this.jobRepository.queue({ ...job, data: { ...job.data, delay: COPY_AFTER_DELETION_MS } } as JobItem);
    }
  }

  /**
   * Spec §4.9: a lock made anywhere (the owner, a sensitive detection, a stack or iCloud) reaches the
   * copies that still follow the item's visibility. Only propagated, never recorded as the owner's edit.
   */
  @OnEvent({ name: 'AssetLocked' })
  async onAssetLocked({ assetIds }: ArgOf<'AssetLocked'>) {
    await propagateAssetFields({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, assetIds, [
      AssetOriginField.Visibility,
    ]);
  }

  /** FL-2445: copies in a synced space from before they were locked with their item are locked at the next start. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrapLockSpaceCopies() {
    try {
      const sourceIds = await this.partnerOriginRepository.getSourceIdsOfUnlockedSpaceCopies();
      for (const ids of chunk(sourceIds, SPACE_REPAIR_PAGE_SIZE)) {
        await propagateAssetFields({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, ids, [
          AssetOriginField.Visibility,
        ]);
      }
    } catch (error) {
      this.logger.error(`Could not lock shared space copies of Locked items: ${error}`);
    }
  }

  /** FL-774 / FL-2508 / FL-2516: an edit or Boards/Library move can bring items into a partnership or take them back. */
  @OnEvent({ name: 'AssetsChanged' })
  async onAssetsChanged({ assetIds }: ArgOf<'AssetsChanged'>) {
    await queueScopedCopies({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, assetIds);
    await this.removePartnerCopiesForBoardsAssets(assetIds);
  }

  @OnEvent({ name: 'AssetChanged' })
  async onAssetChanged({ assetId }: ArgOf<'AssetChanged'>) {
    await queueScopedCopies({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, [assetId]);
    await this.removePartnerCopiesForBoardsAssets([assetId]);
  }

  /**
   * FL-2516: when an owner moves an item back to Boards (`LibraryScope.Design`), take away live following partner
   * copies (and clear their origin rows so a later move back to the Library can send the item again).
   */
  private async removePartnerCopiesForBoardsAssets(assetIds: string[]): Promise<void> {
    const copies = await this.partnerOriginRepository.getLivePartnerCopiesForBoardsSources(assetIds);
    if (copies.length === 0) {
      return;
    }
    const copyIds = copies.map(({ id }) => id);
    await this.assetRepository.updateAll(copyIds, { deletedAt: new Date(), status: AssetStatus.Deleted });
    const byPair = new Map<string, { ownerId: string; partnerSharedById: string; ids: string[] }>();
    for (const { id, ownerId, partnerSharedById } of copies) {
      const key = `${ownerId}:${partnerSharedById}`;
      const group = byPair.get(key) ?? { ownerId, partnerSharedById, ids: [] };
      group.ids.push(id);
      byPair.set(key, group);
    }
    for (const { ownerId, partnerSharedById, ids } of byPair.values()) {
      await this.partnerOriginRepository.clearPartnerAssetOrigins(ownerId, partnerSharedById, ids);
    }
    await this.jobRepository.queueAll(
      copyIds.map((id) => ({ name: JobName.AssetDelete as const, data: { id, deleteOnDisk: true } })),
    );
    for (const { id, ownerId } of copies) {
      this.websocketRepository.clientSend('on_asset_delete', ownerId, id);
    }
  }

  /**
   * Spec §4.6: a new item of a sharing user's is copied to every partner, once its metadata is read. So is one
   * uploaded straight into an album of a synced space.
   */
  @OnEvent({ name: 'AssetMetadataExtracted', workers: [FrameleafWorker.Microservices] })
  async onAssetMetadataExtracted({ assetId, userId, firstExtraction }: ArgOf<'AssetMetadataExtracted'>) {
    await this.queueOnward(userId, [assetId]);
    if (firstExtraction) {
      const jobs = await spaceCopyJobs(this.partnerOriginRepository, assetId);
      if (jobs.length > 0) {
        await this.jobRepository.queueAll(jobs);
      }
    }
  }

  /**
   * What follows any lock or unlock, once a mirrored one is committed: open sessions and Studio previews stop (or
   * start) showing the items, covers and sealing catch up, and the items' own copies follow. The lock already holds,
   * so a failure here is only logged.
   */
  private async announceMirroredLock(mirrored: MirroredLock | undefined) {
    if (!mirrored || mirrored.assetIds.length === 0) {
      return;
    }
    const { state, assetIds, ownerId } = mirrored;
    const finish = async () => {
      if (state === 'locked') {
        await this.afterAssetsLocked(assetIds);
        return;
      }
      await this.afterAssetsUnlocked(assetIds, ownerId);
      await propagateAssetFields({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, assetIds, [
        AssetOriginField.Visibility,
      ]);
    };
    for (const result of await Promise.allSettled([finish(), this.notifyAssetsUpdated(assetIds, ownerId)])) {
      if (result.status === 'rejected') {
        this.logger.error(`Could not announce that copies ${assetIds.join(', ')} were ${state}: ${result.reason}`);
      }
    }
  }

  /**
   * Push a source's changed fields into each copy that still follows it, skipping every field the
   * copy's owner has changed, then on to the copies of those copies (A→B→C). Copies form a tree (each
   * has one source and the one-copy rule never revisits a library), so this always ends.
   */
  @OnJob({ name: JobName.PartnerPropagate, queue: QueueName.BackgroundTask })
  async handlePropagate({ kind, sourceId, fields }: IPartnerPropagateJob): Promise<JobStatus> {
    if (kind === 'album') {
      return this.propagateAlbum(sourceId, fields);
    }
    const sourceAsset = await this.assetRepository.getById(sourceId);
    const followers = await this.partnerOriginRepository.getFollowers('asset', sourceId);
    // edits held back while the source was Locked or sensitive go out with whatever may have ended that
    const mayUnlock = LOCK_RELEVANT_FIELDS.some((field) => fields.includes(field));
    const maxDistance = followers.some(
      (follower) =>
        (fields.includes(AssetOriginField.Faces) || (mayUnlock && !follower.partnerSharedById)) &&
        !follower.overriddenFields.includes(AssetOriginField.Faces),
    )
      ? (await this.getConfig({ withCache: true })).machineLearning.facialRecognition.maxDistance
      : undefined;
    const onward: JobItem[] = [];
    for (const selected of followers) {
      let mirrored: MirroredLock | undefined;
      await this.partnerOriginRepository.withFollowingOrigin('asset', sourceId, selected.id, async (follower) => {
        const isPartnerCopy = Boolean(follower.partnerSharedById);
        const allowLocked =
          isPartnerCopy ||
          (Boolean(follower.sharedSpaceId) &&
            Boolean(sourceAsset) &&
            (await this.partnerOriginRepository.isSpaceLockedSyncEnabled(
              follower.sharedSpaceId!,
              sourceAsset!.ownerId,
            )));
        // Nothing about a source that is Locked or sensitive now may reach the copies in a space its owner does not
        // share those with. A copy already there is only locked too (FL-2445), and so are its own copies.
        if (!allowLocked && (!sourceAsset || (await this.getSpaceLockReason(sourceAsset)))) {
          if (sourceAsset && !follower.overriddenFields.includes(AssetOriginField.Visibility)) {
            mirrored = await BaseService.create(PartnerLockService, this).mirrorLockedState({
              sourceAssetId: sourceId,
              sourceOwnerId: sourceAsset.ownerId,
              targetAssetId: follower.id,
              targetOwnerId: follower.ownerId,
              // a member who reviewed their copy decides what its sensitive flag is
              lockSensitive: !follower.overriddenFields.includes(AssetOriginField.Sensitive),
            });
            onward.push({
              name: JobName.PartnerPropagate,
              data: { kind, sourceId: follower.id, fields: [AssetOriginField.Visibility] },
            });
          }
          return;
        }
        let apply = (!allowLocked && mayUnlock ? CATCH_UP_FIELDS : fields).filter(
          (field) =>
            !follower.overriddenFields.includes(field) &&
            // whoever set the copy's own visibility may have reviewed it: their verdict stays
            (field !== AssetOriginField.Sensitive ||
              (allowLocked && !follower.overriddenFields.includes(AssetOriginField.Visibility))),
        );
        if (apply.length === 0) {
          return;
        }
        await this.partnerOriginRepository.applyAssetFields(sourceId, follower.id, apply, {
          allowLockedVisibility: allowLocked,
        });
        if (apply.includes(AssetOriginField.Tags)) {
          await this.copyTags(sourceId, follower.id, follower.ownerId);
        }
        if (apply.includes(AssetOriginField.Faces)) {
          // FL-934: faces do not follow out of, or into, a folder its owner left out of face recognition. Decided
          // under the copy owner's face-write lock, which leaving a folder out holds while it removes the folder's
          // faces (as `publishDetectedFaces` does), so an exclusion committed meanwhile is seen here.
          await this.personRepository.lockOwnerFaceWrites(follower.ownerId);
          const excluded = await this.personRepository.getFaceFolderExcludedAssetIds([sourceId, follower.id]);
          if (excluded.size > 0) {
            // faces are not applied, nor passed on to the copy's own copies
            apply = apply.filter((field) => field !== AssetOriginField.Faces);
          } else {
            await this.personRepository.withMergeWrite(async () => {
              await this.personRepository.deleteFacesOfAsset(follower.id);
              await this.copyFaces({
                sourceAssetId: sourceId,
                targetAssetId: follower.id,
                targetOwnerId: follower.ownerId,
                partnerSharedById: follower.partnerSharedById,
                sharedSpaceId: follower.sharedSpaceId,
                sourceOwnerId: sourceAsset?.ownerId ?? follower.partnerSharedById ?? undefined,
                maxDistance,
              });
            }, follower.ownerId);
            // the copy's faces are found: the overnight check queues no detection for it
            await this.assetRepository.upsertJobStatus({ assetId: follower.id, facesRecognizedAt: new Date() });
          }
        }
        // spec §4.9: a lock or unlock carries over while the copy's visibility is followed, including one a
        // tag or face edit causes by bringing the source under (or out of) the sharer's Locked rules.
        const lockSourceOwnerId = follower.partnerSharedById ?? sourceAsset?.ownerId;
        if (
          lockSourceOwnerId &&
          !follower.overriddenFields.includes(AssetOriginField.Visibility) &&
          LOCK_RELEVANT_FIELDS.some((field) => apply.includes(field))
        ) {
          mirrored = await BaseService.create(PartnerLockService, this).mirrorLockedState({
            sourceAssetId: sourceId,
            sourceOwnerId: lockSourceOwnerId,
            targetAssetId: follower.id,
            targetOwnerId: follower.ownerId,
            // a member who reviewed their copy decides what its sensitive flag is
            lockSensitive: !isPartnerCopy && !follower.overriddenFields.includes(AssetOriginField.Sensitive),
          });
        }
        if (apply.length > 0) {
          onward.push({ name: JobName.PartnerPropagate, data: { kind, sourceId: follower.id, fields: apply } });
        }
      });
      await this.announceMirroredLock(mirrored);
    }
    if (onward.length > 0) {
      await this.jobRepository.queueAll(onward);
    }
    return followers.length > 0 ? JobStatus.Success : JobStatus.Skipped;
  }

  /** Album propagation (spec §4.4): title, description, cover, membership, icon, colour and place, each until changed. */
  private async propagateAlbum(sourceId: string, fields: string[]): Promise<JobStatus> {
    const followers = await this.partnerOriginRepository.getFollowers('album', sourceId);
    if (followers.length === 0) {
      return JobStatus.Skipped;
    }
    const source = await this.partnerOriginRepository.getAlbumForCopy(sourceId);
    if (!source) {
      return JobStatus.Skipped;
    }
    const onward: JobItem[] = [];
    for (const selected of followers) {
      await this.partnerOriginRepository.withFollowingOrigin('album', sourceId, selected.id, async (follower) => {
        // Locked, trashed or taken out of the space: the space shows none of its items, which must not empty the copy
        if (
          follower.sharedSpaceId &&
          !(await this.partnerOriginRepository.isAlbumLinkedInSpace(follower.sharedSpaceId, sourceId))
        ) {
          return;
        }
        const apply = fields.filter(
          (field) => field !== AlbumOriginField.Parent && !follower.overriddenFields.includes(field),
        );
        if (apply.length === 0) {
          return;
        }
        if (apply.includes(AlbumOriginField.Membership)) {
          await this.syncAlbumMembership(sourceId, follower.id, follower.ownerId, follower.sharedSpaceId);
        }
        // FL-2203: a folder's collection becomes an album once it holds photos, and back
        const kinds = new Set([AlbumKind.Album, AlbumKind.Collection]);
        const copyKind =
          apply.includes(AlbumOriginField.Membership) && kinds.has(source.kind)
            ? (await this.partnerOriginRepository.getAlbumForCopy(follower.id))?.kind
            : undefined;
        let cover: string | undefined;
        if (apply.includes(AlbumOriginField.Cover) && source.albumThumbnailAssetId) {
          if (follower.sharedSpaceId) {
            if (
              await this.partnerOriginRepository.isAssetInSpace(follower.sharedSpaceId, source.albumThumbnailAssetId)
            ) {
              const allowed = new Set(
                await this.partnerOriginRepository.getSpaceAlbumAssetCopyIds(
                  follower.sharedSpaceId,
                  sourceId,
                  follower.ownerId,
                ),
              );
              const candidate = await this.partnerOriginRepository.getCopyId(
                'asset',
                source.albumThumbnailAssetId,
                follower.ownerId,
              );
              if (candidate && allowed.has(candidate)) {
                cover = candidate;
              }
            }
          } else {
            cover = await this.partnerOriginRepository.getCopyId(
              'asset',
              source.albumThumbnailAssetId,
              follower.ownerId,
            );
          }
        }
        const update = {
          ...(apply.includes(AlbumOriginField.Title) && { albumName: source.albumName }),
          ...(apply.includes(AlbumOriginField.Description) && { description: source.description }),
          ...(apply.includes(AlbumOriginField.Icon) && { icon: source.icon }),
          ...(apply.includes(AlbumOriginField.Color) && { color: source.color }),
          ...(cover && { albumThumbnailAssetId: cover }),
          ...(copyKind && kinds.has(copyKind) && copyKind !== source.kind && { kind: source.kind }),
        };
        if (Object.keys(update).length > 0) {
          await this.albumRepository.update(follower.id, { id: follower.id, ...update }, follower.ownerId);
        }
        onward.push({ name: JobName.PartnerPropagate, data: { kind: 'album', sourceId: follower.id, fields: apply } });
      });
      // on its own: a move takes the album hierarchy lock before the origin row (partner albums only)
      if (
        !selected.sharedSpaceId &&
        fields.includes(AlbumOriginField.Parent) &&
        (await this.placeAlbumCopy(sourceId, selected.id, selected.ownerId))
      ) {
        // also when it was there already: a retry may follow a move whose onward jobs were never queued
        await propagateAlbumFields(
          { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
          [selected.id],
          [AlbumOriginField.Parent],
        );
      }
    }
    if (onward.length > 0) {
      await this.jobRepository.queueAll(onward);
    }
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.PartnerBackfill, queue: QueueName.BackgroundTask })
  async handleBackfill({ sharedById, sharedWithId }: IPartnerBackfillJob): Promise<JobStatus> {
    const backfill = await this.partnerOriginRepository.getBackfill(sharedById, sharedWithId);
    if (!backfill || backfill.state === PartnerBackfillState.Done || backfill.state === PartnerBackfillState.Stopped) {
      return JobStatus.Skipped;
    }
    const partner = await this.partnerRepository.get({ sharedById, sharedWithId });
    if (!partner) {
      await this.partnerOriginRepository.stopBackfill(sharedById, sharedWithId);
      return JobStatus.Skipped;
    }

    const ids = await this.partnerOriginRepository.getOwnerAssetIdsAfter(
      sharedById,
      backfill.cursor,
      this.backfillBatchSize,
      sharedWithId,
    );
    const copies: string[] = [];
    for (const id of ids) {
      const copyId = await this.copyAsset(id, sharedWithId, sharedById);
      if (copyId) {
        copies.push(copyId);
      }
    }
    await this.queueOnward(sharedWithId, copies);
    // copies removed just before sharing started again: their deletion is queued already, so these run after it
    const waiting = await this.partnerOriginRepository.getSourceIdsAwaitingDeletion(ids, sharedWithId);
    if (waiting.length > 0) {
      await this.jobRepository.queueAll(
        waiting.map((sourceAssetId) => ({
          name: JobName.PartnerCopyAsset as const,
          data: { sourceAssetId, targetOwnerId: sharedWithId, partnerSharedById: sharedById },
        })),
      );
    }

    const finished = ids.length < this.backfillBatchSize;
    if (finished) {
      await this.onAssetsBackfilled(sharedById, sharedWithId);
    }
    const advanced = await this.partnerOriginRepository.advanceBackfill(sharedById, sharedWithId, {
      version: backfill.version,
      cursor: ids.at(-1) ?? null,
      processed: ids.length,
      state: finished ? PartnerBackfillState.Done : PartnerBackfillState.Running,
    });
    // not advanced: the scope changed while this batch ran, so the backfill goes on from its new start
    if (!finished || !advanced) {
      await this.jobRepository.queue({ name: JobName.PartnerBackfill, data: { sharedById, sharedWithId } });
    }
    return JobStatus.Success;
  }

  /**
   * After the assets: albums (spec §4.7). People need no step of their own: each copied face was mapped to
   * the recipient's people as it was copied (`copyFaces`, spec §4.5).
   */
  protected async onAssetsBackfilled(sharedById: string, sharedWithId: string): Promise<void> {
    const albumIds = await this.partnerOriginRepository.getOwnedAlbumIds(sharedById);
    for (const albumId of albumIds) {
      // a retried batch finds the album already copied: pass that copy on again, or a stop between the
      // copy and its fan-out would leave downstream partners without it (both steps are idempotent)
      const copyId =
        (await this.copyAlbum(albumId, sharedWithId, sharedById)) ??
        (await this.partnerOriginRepository.getCopyId('album', albumId, sharedWithId));
      if (copyId) {
        await queueAlbumCopies({ partner: this.partnerRepository, job: this.jobRepository }, sharedWithId, copyId);
      }
    }
    // FL-2203: nested once every album is there; copies made before copies had an icon, colour or place get them now
    await propagateAlbumFields({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, albumIds, [
      AlbumOriginField.Icon,
      AlbumOriginField.Color,
      AlbumOriginField.Parent,
    ]);
  }

  /* ------------------------------------------------------------------------ */
  /* Partner copy removal (recipient cleanup)                                 */
  /* ------------------------------------------------------------------------ */

  /** Sharing started again: what is copied now is live, so a removal from before ends where it is. */
  private async settleReshared({ ownerId, partnerSharedById }: IPartnerRemoveCopiesJob): Promise<boolean> {
    if (!(await this.partnerRepository.get({ sharedById: partnerSharedById, sharedWithId: ownerId }))) {
      return false;
    }
    await this.partnerOriginRepository.advancePartnerCopyCleanup(ownerId, partnerSharedById, SETTLED);
    return true;
  }

  @OnJob({ name: JobName.PartnerRemoveCopies, queue: QueueName.BackgroundTask })
  async handleRemovePartnerCopies({ ownerId, partnerSharedById }: IPartnerRemoveCopiesJob): Promise<JobStatus> {
    const cleanup = await this.partnerOriginRepository.getPartnerCopyCleanup(ownerId, partnerSharedById);
    if (!cleanup || cleanup.state === CopyCleanupState.Done) {
      return JobStatus.Skipped;
    }
    if (await this.settleReshared({ ownerId, partnerSharedById })) {
      return JobStatus.Skipped;
    }
    const ids = await this.partnerOriginRepository.getPartnerCopyAssetBatch(
      ownerId,
      partnerSharedById,
      cleanup.cursor,
      this.backfillBatchSize,
    );
    if (ids.length > 0) {
      await this.assetRepository.updateAll(ids, { deletedAt: new Date(), status: AssetStatus.Deleted });
      await this.partnerOriginRepository.clearPartnerAssetOrigins(ownerId, partnerSharedById, ids);
      await this.jobRepository.queueAll(
        ids.map((id) => ({ name: JobName.AssetDelete as const, data: { id, deleteOnDisk: true } })),
      );
    }

    const finished = ids.length < this.backfillBatchSize;
    if (finished) {
      if (await this.settleReshared({ ownerId, partnerSharedById })) {
        return JobStatus.Skipped;
      }
      // Clear any remaining tombstones (e.g., individually deleted prior copies) so resharing works cleanly.
      await this.partnerOriginRepository.clearPartnerAssetOrigins(ownerId, partnerSharedById);
      const albumIds = await this.partnerOriginRepository.getPartnerCopiedAlbumIds(ownerId, partnerSharedById);
      for (const albumId of albumIds) {
        await this.albumRepository.delete(albumId);
      }
      await this.partnerOriginRepository.clearPartnerAlbumOrigins(ownerId, partnerSharedById);
      await this.partnerOriginRepository.cleanupPartnerPeople(ownerId, partnerSharedById);
    }

    await this.partnerOriginRepository.advancePartnerCopyCleanup(ownerId, partnerSharedById, {
      cursor: ids.at(-1) ?? null,
      processed: ids.length,
      state: finished ? CopyCleanupState.Done : CopyCleanupState.Running,
    });
    if (!finished) {
      await this.jobRepository.queue({ name: JobName.PartnerRemoveCopies, data: { ownerId, partnerSharedById } });
    }
    return JobStatus.Success;
  }

  /* ------------------------------------------------------------------------ */
  /* Shared Space library sync                                                */
  /* ------------------------------------------------------------------------ */

  /** Why an item may reach only members its owner shares Locked items with: Locked, sensitive or hidden by a rule. */
  private getSpaceLockReason(source: { id: string; ownerId: string }): Promise<AssetLockReason | undefined> {
    return BaseService.create(PartnerLockService, this).getCopyLockReason({
      sourceAssetId: source.id,
      sourceOwnerId: source.ownerId,
      lockSensitive: true,
    });
  }

  /**
   * Copy one eligible asset from `spaceId` into `targetOwnerId`'s library as a native asset row linked
   * to the same stored file. Excludes Locked, sensitive/NSFW, and rule-hidden items unless the item's
   * owner opted into sharing their Locked items for `spaceId` (in which case copies arrive already
   * Locked behind `targetOwnerId`'s own PIN, never visible unlocked).
   */
  async copySpaceAsset(spaceId: string, sourceAssetId: string, targetOwnerId: string): Promise<string | undefined> {
    const sync = await this.partnerOriginRepository.getSpaceSync(spaceId, targetOwnerId);
    if (!sync || sync.state === PartnerBackfillState.Stopped) {
      return;
    }
    if (!(await this.partnerOriginRepository.isAssetInSpace(spaceId, sourceAssetId))) {
      return;
    }
    const source = await this.assetRepository.getById(sourceAssetId);
    if (
      !source ||
      source.libraryScope === LibraryScope.Design ||
      source.deletedAt ||
      source.status !== AssetStatus.Active ||
      source.ownerId === targetOwnerId ||
      source.libraryId ||
      source.isExternal ||
      source.isOffline ||
      source.visibility === AssetVisibility.Hidden
    ) {
      return;
    }

    const origin = await this.partnerOriginRepository.getOrigin('asset', source.id);
    const rootOwnerId = origin?.rootOwnerId ?? source.ownerId;
    if (rootOwnerId === targetOwnerId) {
      return;
    }

    const lockReason = await this.getSpaceLockReason(source);
    if (lockReason) {
      const ownerAllowsLocked = await this.partnerOriginRepository.isSpaceLockedSyncEnabled(spaceId, source.ownerId);
      if (!ownerAllowsLocked) {
        return;
      }
      // FL-2023: a child's guardians never receive the child's Locked or sensitive items.
      const fromChild =
        (await this.userRepository.isGuardian(targetOwnerId, source.ownerId)) ||
        (rootOwnerId !== source.ownerId && (await this.userRepository.isGuardian(targetOwnerId, rootOwnerId)));
      if (fromChild) {
        return;
      }
    }

    if (await this.partnerOriginRepository.libraryHasChecksum(targetOwnerId, source.checksum)) {
      const copyId = await this.partnerOriginRepository.getCopyId('asset', source.id, targetOwnerId);
      const copyOrigin = copyId ? await this.partnerOriginRepository.getOrigin('asset', copyId) : undefined;
      if (!copyId || !copyOrigin?.following) {
        return;
      }
      const copy = await this.assetRepository.getById(copyId);
      if (!copy || copy.deletedAt || copy.status !== AssetStatus.Active) {
        return;
      }
      await this.completeAssetCopy(
        source,
        copyId,
        targetOwnerId,
        copyOrigin.partnerSharedById,
        copyOrigin.overriddenFields,
        copyOrigin.sharedSpaceId,
      );
      return copyId;
    }

    if (await this.partnerOriginRepository.hasEverCopied(source.id, targetOwnerId)) {
      return;
    }

    const original = await this.resolvePhysicalOriginal(source.id);
    if (!original) {
      this.logger.warn(`Shared space copy of ${source.id} skipped: its original has no stored file to link`);
      return;
    }

    const copyId = await this.partnerOriginRepository.insertAssetCopy({
      sourceAssetId: source.id,
      ownerId: targetOwnerId,
      rootOwnerId,
      partnerSharedById: null,
      sharedSpaceId: spaceId,
      original: { id: original.id, path: original.path },
      lockReason,
    });
    if (!copyId) {
      return;
    }
    if (lockReason) {
      await BaseService.create(PartnerLockService, this).noteLockedCopy(targetOwnerId);
    }

    await this.completeAssetCopy(source, copyId, targetOwnerId, null, [], spaceId);
    return copyId;
  }

  /**
   * Copy one linked album from `spaceId` into `targetOwnerId`'s library. Only items in BOTH `spaceId`
   * and `sourceAlbumId` (and visible in the space) are included; the copy follows title, description,
   * icon, colour, cover (when in-space), and membership until the recipient edits those fields.
   */
  async copySpaceAlbum(spaceId: string, sourceAlbumId: string, targetOwnerId: string): Promise<string | undefined> {
    const sync = await this.partnerOriginRepository.getSpaceSync(spaceId, targetOwnerId);
    if (!sync || !sync.syncAlbums || sync.state === PartnerBackfillState.Stopped) {
      return;
    }
    if (!(await this.partnerOriginRepository.isAlbumLinkedInSpace(spaceId, sourceAlbumId))) {
      return;
    }
    const album = await this.partnerOriginRepository.getAlbumForCopy(sourceAlbumId);
    if (!album || album.deletedAt || album.kind !== AlbumKind.Album || album.ownerId === targetOwnerId) {
      return;
    }
    const origin = await this.partnerOriginRepository.getOrigin('album', album.id);
    const rootOwnerId = origin?.rootOwnerId ?? album.ownerId;
    if (rootOwnerId === targetOwnerId) {
      return;
    }
    if (await this.partnerOriginRepository.isDirectAlbumMember(album.id, targetOwnerId)) {
      return;
    }
    if (await this.partnerOriginRepository.getCopyId('album', album.id, targetOwnerId)) {
      return;
    }
    if (await this.partnerOriginRepository.hasAlbumCopyOfRoot(album.id, targetOwnerId)) {
      return;
    }

    const assetIds = await this.partnerOriginRepository.getSpaceAlbumAssetCopyIds(spaceId, album.id, targetOwnerId);
    const allowed = new Set(assetIds);
    let cover: string | undefined;
    if (
      album.albumThumbnailAssetId &&
      (await this.partnerOriginRepository.isAssetInSpace(spaceId, album.albumThumbnailAssetId))
    ) {
      const candidate = await this.partnerOriginRepository.getCopyId(
        'asset',
        album.albumThumbnailAssetId,
        targetOwnerId,
      );
      if (candidate && allowed.has(candidate)) {
        cover = candidate;
      }
    }
    return this.partnerOriginRepository.createAlbumCopy(
      { sourceId: album.id, ownerId: targetOwnerId, rootOwnerId, partnerSharedById: null, sharedSpaceId: spaceId },
      async (trx) => {
        return new AlbumRepository(trx).create(
          {
            albumName: album.albumName,
            description: album.description,
            order: album.order,
            albumThumbnailAssetId: cover ?? assetIds[0] ?? null,
            icon: album.icon,
            color: album.color,
            kind: AlbumKind.Album,
          },
          assetIds,
          [{ userId: targetOwnerId, role: AlbumUserRole.Owner }],
          targetOwnerId,
        );
      },
    );
  }

  @OnJob({ name: JobName.SharedSpaceCopyAsset, queue: QueueName.BackgroundTask })
  async handleSpaceCopyAsset({ spaceId, sourceAssetId, targetOwnerId }: ISharedSpaceCopyAssetJob): Promise<JobStatus> {
    const sync = await this.partnerOriginRepository.getSpaceSync(spaceId, targetOwnerId);
    if (!sync || sync.state === PartnerBackfillState.Stopped) {
      return JobStatus.Skipped;
    }
    const copyId = await this.copySpaceAsset(spaceId, sourceAssetId, targetOwnerId);
    // Even if the member already owned/held this asset (so no copy was created), keep following linked albums up to date.
    if (sync.syncAlbums) {
      const linkedAlbumIds = await this.partnerOriginRepository.getSpaceLinkedAlbumIdsHolding(spaceId, [sourceAssetId]);
      for (const linkedAlbumId of linkedAlbumIds) {
        const albumCopyId = await this.partnerOriginRepository.getCopyId('album', linkedAlbumId, targetOwnerId);
        if (albumCopyId) {
          await this.partnerOriginRepository.withFollowingOrigin(
            'album',
            linkedAlbumId,
            albumCopyId,
            async (follower) => {
              if (
                follower.sharedSpaceId === spaceId &&
                !follower.overriddenFields.includes(AlbumOriginField.Membership) &&
                (await this.partnerOriginRepository.isAlbumLinkedInSpace(spaceId, linkedAlbumId))
              ) {
                await this.syncAlbumMembership(linkedAlbumId, follower.id, follower.ownerId, spaceId);
              }
            },
          );
        }
      }
    }
    if (!copyId) {
      await this.copyAfterDeletion({
        name: JobName.SharedSpaceCopyAsset,
        data: { spaceId, sourceAssetId, targetOwnerId },
      });
      return JobStatus.Skipped;
    }
    await this.queueOnward(targetOwnerId, [copyId]);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.SharedSpaceCopyAlbum, queue: QueueName.BackgroundTask })
  async handleSpaceCopyAlbum({ spaceId, sourceAlbumId, targetOwnerId }: ISharedSpaceCopyAlbumJob): Promise<JobStatus> {
    const sync = await this.partnerOriginRepository.getSpaceSync(spaceId, targetOwnerId);
    if (!sync || !sync.syncAlbums || sync.state === PartnerBackfillState.Stopped) {
      return JobStatus.Skipped;
    }
    const copyId = await this.copySpaceAlbum(spaceId, sourceAlbumId, targetOwnerId);
    return copyId ? JobStatus.Success : JobStatus.Skipped;
  }

  @OnJob({ name: JobName.SharedSpaceSyncBackfill, queue: QueueName.BackgroundTask })
  async handleSpaceSyncBackfill({ spaceId, userId }: ISharedSpaceSyncBackfillJob): Promise<JobStatus> {
    const sync = await this.partnerOriginRepository.getSpaceSync(spaceId, userId);
    if (!sync || sync.state === PartnerBackfillState.Done || sync.state === PartnerBackfillState.Stopped) {
      return JobStatus.Skipped;
    }

    const ids = await this.partnerOriginRepository.getSpaceEligibleAssetIdsAfter(
      spaceId,
      userId,
      sync.cursor,
      this.backfillBatchSize,
    );
    const copies: string[] = [];
    for (const id of ids) {
      const copyId = await this.copySpaceAsset(spaceId, id, userId);
      if (copyId) {
        copies.push(copyId);
      }
    }
    await this.queueOnward(userId, copies);
    // as in `handleBackfill`: copies removed just before the sync was turned on again
    const waiting = await this.partnerOriginRepository.getSourceIdsAwaitingDeletion(ids, userId);
    if (waiting.length > 0) {
      await this.jobRepository.queueAll(
        waiting.map((sourceAssetId) => ({
          name: JobName.SharedSpaceCopyAsset as const,
          data: { spaceId, sourceAssetId, targetOwnerId: userId },
        })),
      );
    }

    const finished = ids.length < this.backfillBatchSize;
    if (finished && sync.syncAlbums) {
      const linkedAlbumIds = await this.partnerOriginRepository.getSpaceLinkedAlbumIds(spaceId);
      for (const linkedAlbumId of linkedAlbumIds) {
        await this.copySpaceAlbum(spaceId, linkedAlbumId, userId);
      }
    }
    const advanced = await this.partnerOriginRepository.advanceSpaceSync(spaceId, userId, {
      version: sync.version,
      cursor: ids.at(-1) ?? null,
      processed: ids.length,
      state: finished ? PartnerBackfillState.Done : PartnerBackfillState.Running,
    });
    // not advanced: the sync was restarted while this batch ran (an album was linked), so it goes on from there
    if (!finished || !advanced) {
      await this.jobRepository.queue({ name: JobName.SharedSpaceSyncBackfill, data: { spaceId, userId } });
    }
    return JobStatus.Success;
  }

  /** As `settleReshared`, for a space whose sync was turned on again. */
  private async settleResynced({ ownerId, sharedSpaceId }: ISharedSpaceRemoveCopiesJob): Promise<boolean> {
    const sync = await this.partnerOriginRepository.getSpaceSync(sharedSpaceId, ownerId);
    if (!sync || sync.state === PartnerBackfillState.Stopped) {
      return false;
    }
    await this.partnerOriginRepository.advanceSpaceCopyCleanup(ownerId, sharedSpaceId, SETTLED);
    return true;
  }

  @OnJob({ name: JobName.SharedSpaceRemoveCopies, queue: QueueName.BackgroundTask })
  async handleRemoveSpaceCopies({ ownerId, sharedSpaceId }: ISharedSpaceRemoveCopiesJob): Promise<JobStatus> {
    const cleanup = await this.partnerOriginRepository.getSpaceCopyCleanup(ownerId, sharedSpaceId);
    if (!cleanup || cleanup.state === CopyCleanupState.Done) {
      return JobStatus.Skipped;
    }
    if (await this.settleResynced({ ownerId, sharedSpaceId })) {
      return JobStatus.Skipped;
    }
    const ids = await this.partnerOriginRepository.getSpaceCopyAssetBatch(
      ownerId,
      sharedSpaceId,
      cleanup.cursor,
      this.backfillBatchSize,
    );
    if (ids.length > 0) {
      await this.assetRepository.updateAll(ids, { deletedAt: new Date(), status: AssetStatus.Deleted });
      await this.partnerOriginRepository.clearSpaceAssetOrigins(ownerId, sharedSpaceId, ids);
      await this.jobRepository.queueAll(
        ids.map((id) => ({ name: JobName.AssetDelete as const, data: { id, deleteOnDisk: true } })),
      );
    }

    const finished = ids.length < this.backfillBatchSize;
    if (finished) {
      if (await this.settleResynced({ ownerId, sharedSpaceId })) {
        return JobStatus.Skipped;
      }
      await this.partnerOriginRepository.clearSpaceAssetOrigins(ownerId, sharedSpaceId);
      const albumIds = await this.partnerOriginRepository.getSpaceCopiedAlbumIds(ownerId, sharedSpaceId);
      for (const albumId of albumIds) {
        await this.albumRepository.delete(albumId);
      }
      await this.partnerOriginRepository.clearSpaceAlbumOrigins(ownerId, sharedSpaceId);
      await this.partnerOriginRepository.cleanupSpacePeople(ownerId, sharedSpaceId);
    }

    await this.partnerOriginRepository.advanceSpaceCopyCleanup(ownerId, sharedSpaceId, {
      cursor: ids.at(-1) ?? null,
      processed: ids.length,
      state: finished ? CopyCleanupState.Done : CopyCleanupState.Running,
    });
    if (!finished) {
      await this.jobRepository.queue({ name: JobName.SharedSpaceRemoveCopies, data: { ownerId, sharedSpaceId } });
    }
    return JobStatus.Success;
  }
}
