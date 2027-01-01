import { Injectable } from '@nestjs/common';
import { ExpressionBuilder, Kysely, NotNull, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentFilter, HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { ChunkedSet, DummyValue, GenerateSql } from 'src/decorators.js';
import { AlbumKind, AlbumUserRole, AssetVisibility } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { linkAlbumIds, linkIncludesSubAlbums } from 'src/utils/album-subtree.js';
import {
  anyUuid,
  asUuid,
  getHiddenContentFilter,
  hiddenByOwnerRules,
  hiddenContentAssetIdExists,
  hiddenFromOthers,
  isMotionOfLockedStill,
  isNotLockedAsset,
  isPrintBack,
  memoryHasNoHiddenItem,
  memoryInCurrentSpace,
  tagHasVisibleAssetOrNoAssets,
  tagIsSuppressed,
  withDefaultVisibility,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { getOwnerHiddenShareIds } from 'src/utils/item-share.js';
import { isNotLocked, isTimelineVisible } from 'src/utils/locked.js';

type AccessPrivacy = boolean | HiddenContentFilter | undefined;

const resolvePrivacyOptions = (privacy: AccessPrivacy): HiddenContentQueryOptions =>
  typeof privacy === 'object' ? { hiddenContent: privacy } : privacy ? { excludeNsfw: true } : {};

/**
 * FL-37 / FL-46: people or tags suppressed in an ordinary (non-elevated) session.
 * Only a full hidden-content filter carries entity suppression; boolean NSFW-only mode suppresses none.
 */
const getSuppressedEntityIds = (privacy: AccessPrivacy, entity: 'personIds' | 'tagIds'): string[] =>
  typeof privacy === 'object' ? privacy[entity] : [];

const toIdSet = <T, K extends keyof T>(rows: readonly T[], key: K): Set<T[K]> => {
  const ids = new Set<T[K]>();
  for (const row of rows) {
    ids.add(row[key]);
  }
  return ids;
};

const addAllowedStillAndMotion = (
  allowedIds: Set<string>,
  requestedIds: ReadonlySet<string>,
  assetId: string | null | undefined,
  motionId: string | null | undefined,
  motionIsHidden: boolean | undefined,
) => {
  if (assetId && requestedIds.has(assetId)) {
    allowedIds.add(assetId);
  }
  if (motionId && requestedIds.has(motionId) && !motionIsHidden) {
    allowedIds.add(motionId);
  }
};

const buildPersonFaceSubquery = (eb: ExpressionBuilder<DB, 'person'>, privacy?: HiddenContentQueryOptions) =>
  eb
    .selectFrom('asset_face')
    .innerJoin('asset', (join) =>
      join
        .onRef('asset.id', '=', 'asset_face.assetId')
        .on(isTimelineVisible('asset'))
        .on('asset.deletedAt', 'is', null),
    )
    .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
    .where('asset_face.deletedAt', 'is', null)
    .where('asset_face.isVisible', 'is', true)
    .$if(!!privacy, (qb) => qb.$call((query) => withHiddenContentFilter(query, privacy!)));

abstract class ScopedAccess {
  constructor(protected readonly db: Kysely<DB>) {}
}

class ActivityAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, activityIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (activityIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('activity')
      .leftJoin('asset', (join) => join.onRef('asset.id', '=', 'activity.assetId').on('asset.deletedAt', 'is', null))
      .select('activity.id')
      .where('activity.id', 'in', [...activityIds])
      .where('activity.userId', '=', userId)
      .$call((qb) => withHiddenContentFilter(qb, resolvePrivacyOptions(hideNsfwAssets)))
      .execute();
    return toIdSet(rows, 'id');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkAlbumOwnerAccess(userId: string, activityIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (activityIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('activity')
      .leftJoin('asset', (join) => join.onRef('asset.id', '=', 'activity.assetId').on('asset.deletedAt', 'is', null))
      .select('activity.id')
      .innerJoin('album', (join) => join.onRef('activity.albumId', '=', 'album.id').on('album.deletedAt', 'is', null))
      .innerJoin('album_user', (join) =>
        join
          .onRef('album.id', '=', 'album_user.albumId')
          .on('album_user.role', '=', sql.lit(AlbumUserRole.Owner))
          .on('album_user.userId', '=', asUuid(userId)),
      )
      .where('activity.id', 'in', [...activityIds])
      .$call((qb) => withHiddenContentFilter(qb, resolvePrivacyOptions(hideNsfwAssets)))
      .execute();
    return toIdSet(rows, 'id');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkCreateAccess(userId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('album')
      .select('album.id')
      .innerJoin('album_user as albumUsers', 'albumUsers.albumId', 'album.id')
      .innerJoin('user', (join) => join.onRef('user.id', '=', 'albumUsers.userId').on('user.deletedAt', 'is', null))
      .where('album.id', 'in', [...albumIds])
      .where('album.isActivityEnabled', '=', true)
      .where((eb) => eb('user.id', '=', userId))
      .where('album.deletedAt', 'is', null)
      .execute();
    return toIdSet(rows, 'id');
  }
}

class AlbumAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('album')
      .select('album.id')
      .where('album.id', 'in', [...albumIds])
      .innerJoin('album_user', (join) =>
        join
          .onRef('album.id', '=', 'album_user.albumId')
          .on('album_user.role', '=', sql.lit(AlbumUserRole.Owner))
          .on('album_user.userId', '=', userId),
      )
      .where('album.deletedAt', 'is', null)
      .execute();
    return toIdSet(rows, 'id');
  }

  /** FL-2038: non-elevatable desktop offline grants may only read owned, unlocked standard albums. */
  @ChunkedSet({ paramIndex: 1 })
  async checkUnlockedOwnerAccess(userId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('album')
      .select('album.id')
      .where('album.id', 'in', [...albumIds])
      .innerJoin('album_user', (join) =>
        join
          .onRef('album.id', '=', 'album_user.albumId')
          .on('album_user.role', '=', sql.lit(AlbumUserRole.Owner))
          .on('album_user.userId', '=', userId),
      )
      .where('album.deletedAt', 'is', null)
      .where('album.isLocked', '=', false)
      .where('album.kind', '=', AlbumKind.Album)
      .execute();
    return toIdSet(rows, 'id');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkSharedAlbumAccess(userId: string, albumIds: Set<string>, access: AlbumUserRole) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    const allowedRoles =
      access === AlbumUserRole.Editor ? [AlbumUserRole.Editor] : [AlbumUserRole.Editor, AlbumUserRole.Viewer];
    const rows = await this.db
      .selectFrom('album')
      .select('album.id')
      .innerJoin('album_user', 'album_user.albumId', 'album.id')
      .innerJoin('user', (join) => join.onRef('user.id', '=', 'album_user.userId').on('user.deletedAt', 'is', null))
      .where('album.id', 'in', [...albumIds])
      .where('album.deletedAt', 'is', null)
      .where('user.id', '=', userId)
      .where('album_user.role', 'in', allowedRoles)
      .execute();
    return toIdSet(rows, 'id');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkSharedLinkAccess(sharedLinkId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('shared_link')
      .innerJoin('album', (join) =>
        join
          .on('album.deletedAt', 'is', null)
          .on(
            'album.id',
            'in',
            linkAlbumIds(sql.ref('shared_link.albumId'), sql.ref('shared_link.userId'), linkIncludesSubAlbums()),
          ),
      )
      .select('album.id as albumId')
      .where('shared_link.id', '=', sharedLinkId)
      .where('album.id', 'in', [...albumIds])
      .execute();
    return toIdSet(rows, 'albumId');
  }
}

class AssetAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkAlbumAccess(
    userId: string,
    assetIds: Set<string>,
    hideNsfwAssets?: AccessPrivacy,
    hasElevatedPermission?: boolean,
  ) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const options = resolvePrivacyOptions(hideNsfwAssets);
    const hiddenContent = getHiddenContentFilter(options);
    const spaceSharedLocked = sql<boolean>`(
      album.kind = ${sql.lit(AlbumKind.Space)}
      and exists (
        select 1 from public.shared_space_locked_sync ssls
        where ssls."spaceId" = album.id and ssls."userId" = asset."ownerId"
      )
      and not exists (
        select 1 from public.user_guardian ug
        where ug."childId" = asset."ownerId" and ug."guardianId" = ${asUuid(userId)}
      )
    )`;
    const assets = await this.db
      .with('target', (qb) => qb.selectNoFrom(sql`array[${sql.join([...assetIds])}]::uuid[]`.as('ids')))
      .selectFrom('album')
      .innerJoin('album_asset as albumAssets', 'album.id', 'albumAssets.albumId')
      .innerJoin('asset', (join) =>
        join.onRef('asset.id', '=', 'albumAssets.assetId').on('asset.deletedAt', 'is', null),
      )
      .leftJoin('album_user as albumUsers', 'albumUsers.albumId', 'album.id')
      .leftJoin('user', (join) => join.onRef('user.id', '=', 'albumUsers.userId').on('user.deletedAt', 'is', null))
      .crossJoin('target')
      .select(['asset.id', 'asset.livePhotoVideoId'])
      .$if(!!hiddenContent, (qb) =>
        qb.select(
          hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent!).as('isLivePhotoVideoNsfw'),
        ),
      )
      .where((eb) =>
        eb.or([
          eb('asset.id', '=', sql<string>`any(target.ids)`),
          eb('asset.livePhotoVideoId', '=', sql<string>`any(target.ids)`),
        ]),
      )
      .where('user.id', '=', userId)
      .where('album.deletedAt', 'is', null)
      // Locked media (and another member's Locked-rule items) stay blocked unless the viewer unlocked their
      // own PIN session AND the owner opted in to sharing Locked items in this shared space.
      .$if(!hasElevatedPermission, (qb) =>
        qb.where(isNotLocked('asset')).where(sql<boolean>`not ${hiddenFromOthers(userId, 'asset')}`),
      )
      .$if(Boolean(hasElevatedPermission), (qb) =>
        qb.where(
          sql<boolean>`((${isNotLocked('asset')} and not ${hiddenFromOthers(userId, 'asset')}) or ${spaceSharedLocked})`,
        ),
      )
      // FL-967: paired print backs remain private to their owner.
      .where(sql<boolean>`not ${isPrintBack('asset')}`)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();

    const allowedIds = new Set<string>();
    for (const asset of assets) {
      addAllowedStillAndMotion(
        allowedIds,
        assetIds,
        asset.id,
        asset.livePhotoVideoId,
        !!hiddenContent && asset.isLivePhotoVideoNsfw,
      );
    }
    return allowedIds;
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(
    userId: string,
    assetIds: Set<string>,
    hasElevatedPermission: boolean | undefined,
    hideNsfwAssets?: AccessPrivacy,
  ) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', 'in', [...assetIds])
      .where('asset.ownerId', '=', userId)
      .$if(!hasElevatedPermission, (eb) => eb.where(isNotLocked('asset')))
      // FL-34: the motion component of a Locked live photo is protected identically to the still.
      .$if(!hasElevatedPermission, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
      .$call((qb) => withHiddenContentFilter(qb, resolvePrivacyOptions(hideNsfwAssets)))
      .execute();
    return toIdSet(rows, 'id');
  }

  /** FL-967: identifies paired print-back assets, which are never shared by any path. */
  @GenerateSql({ params: [DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 0 })
  async checkPrintBacks(assetIds: Set<string>) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('asset_print_back')
      .select('backAssetId')
      .where('backAssetId', 'in', [...assetIds])
      .execute();
    return toIdSet(rows, 'backAssetId');
  }

  /**
   * FL-83: directly shared items (`public.asset_user_share`). Hidden, locked, trashed, or deleted-owner
   * items are unreachable; live, unlocked motion components travel with their shared still.
   */
  @ChunkedSet({ paramIndex: 1 })
  async checkItemShareAccess(userId: string, assetIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const options = resolvePrivacyOptions(hideNsfwAssets);
    const hiddenContent = getHiddenContentFilter(options);
    const ids = [...assetIds];
    const assets = await this.db
      .selectFrom(sql.table('public.asset_user_share').as('share'))
      .innerJoin('asset', (join) =>
        join.on(sql<boolean>`"asset"."id" = "share"."assetId"`).on('asset.deletedAt', 'is', null),
      )
      .innerJoin('user as owner', (join) =>
        join
          .onRef('owner.id', '=', 'asset.ownerId')
          .on(sql<boolean>`"owner"."id" = "share"."ownerId"`)
          .on('owner.deletedAt', 'is', null),
      )
      // The still grants access only to its owner's live, unlocked motion companion.
      .leftJoin('asset as motion', (join) =>
        join
          .onRef('motion.id', '=', 'asset.livePhotoVideoId')
          .onRef('motion.ownerId', '=', 'asset.ownerId')
          .on('motion.deletedAt', 'is', null)
          .on(isNotLocked('motion')),
      )
      .select(['asset.id', 'asset.ownerId', 'motion.id as livePhotoVideoId'])
      .$if(!!hiddenContent, (qb) =>
        qb.select(
          hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent!).as('isLivePhotoVideoNsfw'),
        ),
      )
      .where(sql.ref('share.sharedWithId'), '=', asUuid(userId))
      .where((eb) => eb.or([eb('asset.id', '=', anyUuid(ids)), eb('asset.livePhotoVideoId', '=', anyUuid(ids))]))
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where(isNotLocked('asset'))
      .where(sql<boolean>`not ${isPrintBack('asset')}`)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();

    const ownerHiddenIds = await getOwnerHiddenShareIds(
      this.db,
      assets.flatMap((asset) => [
        asset,
        ...(asset.livePhotoVideoId ? [{ id: asset.livePhotoVideoId, ownerId: asset.ownerId }] : []),
      ]),
    );

    const allowedIds = new Set<string>();
    for (const asset of assets) {
      if (ownerHiddenIds.has(asset.id)) {
        continue;
      }
      const motionId = asset.livePhotoVideoId;
      const motionHidden =
        (!!hiddenContent && Boolean((asset as { isLivePhotoVideoNsfw?: boolean }).isLivePhotoVideoNsfw)) ||
        (!!motionId && ownerHiddenIds.has(motionId));
      addAllowedStillAndMotion(allowedIds, assetIds, asset.id, motionId, motionHidden);
    }
    return allowedIds;
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkSharedLinkAccess(sharedLinkId: string, assetIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const options = resolvePrivacyOptions(hideNsfwAssets);
    const hiddenContent = getHiddenContentFilter(options);
    const requestedIds = [...assetIds];

    const matchingRequestedAsset = (eb: ExpressionBuilder<DB, 'asset'>) =>
      eb.or([eb('asset.id', '=', anyUuid(requestedIds)), eb('asset.livePhotoVideoId', '=', anyUuid(requestedIds))]);

    const directBranch = this.db
      .selectFrom('shared_link')
      .innerJoin('shared_link_asset', 'shared_link_asset.sharedLinkId', 'shared_link.id')
      // Shared links never expose Locked media, print backs, or items suppressed by their owner's Locked rules (FL-446).
      .innerJoin('asset', (join) =>
        join
          .onRef('asset.id', '=', 'shared_link_asset.assetId')
          .on('asset.deletedAt', 'is', null)
          .on(isNotLocked('asset'))
          .on(sql<boolean>`not ${isPrintBack('asset')}`)
          .on(sql<boolean>`not ${hiddenByOwnerRules('asset')}`),
      )
      .select(['asset.id as assetId', 'asset.livePhotoVideoId as livePhotoVideoId'])
      .$if(!!hiddenContent, (qb) =>
        qb.select(
          hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent!).as('isLivePhotoVideoNsfw'),
        ),
      )
      .where('shared_link.id', '=', sharedLinkId)
      .where((eb) => matchingRequestedAsset(eb as unknown as ExpressionBuilder<DB, 'asset'>))
      .$call((qb) => withHiddenContentFilter(qb, options, 'asset'));

    const albumBranch = this.db
      .selectFrom('shared_link')
      .innerJoin('album', (join) =>
        join.onRef('album.id', '=', 'shared_link.albumId').on('album.deletedAt', 'is', null),
      )
      .innerJoinLateral(
        sql<{ id: string }>`${linkAlbumIds(
          sql.ref('album.id'),
          sql.ref('shared_link.userId'),
          linkIncludesSubAlbums(),
        )}`.as('link_album'),
        (join) => join.onTrue(),
      )
      .innerJoin('album_asset', 'album_asset.albumId', 'link_album.id')
      .innerJoin('asset', (join) =>
        join
          .onRef('asset.id', '=', 'album_asset.assetId')
          .on('asset.deletedAt', 'is', null)
          .on(isNotLocked('asset'))
          .on(sql<boolean>`not ${isPrintBack('asset')}`)
          .on(sql<boolean>`not ${hiddenByOwnerRules('asset')}`),
      )
      .select(['asset.id as assetId', 'asset.livePhotoVideoId as livePhotoVideoId'])
      .$if(!!hiddenContent, (qb) =>
        qb.select(
          hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent!).as('isLivePhotoVideoNsfw'),
        ),
      )
      .where('shared_link.id', '=', sharedLinkId)
      .where((eb) => matchingRequestedAsset(eb as unknown as ExpressionBuilder<DB, 'asset'>))
      .$call((qb) => withHiddenContentFilter(qb, options, 'asset'));

    const rows = await directBranch.unionAll(albumBranch).execute();

    const allowedIds = new Set<string>();
    for (const row of rows) {
      addAllowedStillAndMotion(
        allowedIds,
        assetIds,
        row.assetId,
        row.livePhotoVideoId,
        !!hiddenContent && Boolean((row as { isLivePhotoVideoNsfw?: boolean }).isLivePhotoVideoNsfw),
      );
    }
    return allowedIds;
  }
}

class AssetFileAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(
    userId: string,
    fileIds: Set<string>,
    hasElevatedPermission: boolean | undefined,
    hideNsfwAssets?: AccessPrivacy,
  ) {
    if (fileIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('asset_file')
      .select('asset_file.id')
      .innerJoin('asset', 'asset.id', 'asset_file.assetId')
      .$if(!hasElevatedPermission, (eb) => eb.where(isNotLocked('asset')))
      .$if(!hasElevatedPermission, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
      .where('asset.ownerId', '=', userId)
      .where('asset_file.id', 'in', [...fileIds])
      // FL-34: derivative files inherit the exact hidden-content and lock protection of their parent asset.
      .$call((qb) => withHiddenContentFilter(qb, resolvePrivacyOptions(hideNsfwAssets)))
      .execute();
    return toIdSet(rows, 'id');
  }
}

class AuthDeviceAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, deviceIds: Set<string>) {
    if (deviceIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('session')
      .select('session.id')
      .where('session.userId', '=', userId)
      .where('session.id', 'in', [...deviceIds])
      .execute();
    return toIdSet(rows, 'id');
  }
}

class DuplicateAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, duplicateIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (duplicateIds.size === 0) {
      return new Set<string>();
    }
    const options = resolvePrivacyOptions(hideNsfwAssets);
    const hasHiddenContent = !!getHiddenContentFilter(options);
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.duplicateId')
      .where('asset.duplicateId', 'in', [...duplicateIds])
      .where('asset.ownerId', '=', userId)
      .where('asset.deletedAt', 'is', null)
      .$if(hasHiddenContent, (qb) => qb.$call(withDefaultVisibility).where('asset.stackId', 'is', null))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .$narrowType<{ duplicateId: NotNull }>()
      .$if(hasHiddenContent, (qb) => qb.groupBy('asset.duplicateId').having((eb) => eb.fn.count('asset.id'), '>', 1))
      .execute();
    return toIdSet(rows, 'duplicateId');
  }
}

class NotificationAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, notificationIds: Set<string>) {
    if (notificationIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('notification')
      .select('notification.id')
      .where('notification.id', 'in', [...notificationIds])
      .where('notification.userId', '=', userId)
      .execute();
    return toIdSet(rows, 'id');
  }
}

class SessionAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, sessionIds: Set<string>) {
    if (sessionIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('session')
      .select('session.id')
      .where('session.id', 'in', [...sessionIds])
      .where('session.userId', '=', userId)
      .execute();
    return toIdSet(rows, 'id');
  }
}

class StackAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, stackIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (stackIds.size === 0) {
      return new Set<string>();
    }
    const privacy = resolvePrivacyOptions(hideNsfwAssets);
    const rows = await this.db
      .selectFrom('stack')
      .select('stack.id')
      .where('stack.id', 'in', [...stackIds])
      .where('stack.ownerId', '=', userId)
      .$if(!!getHiddenContentFilter(privacy), (qb) =>
        qb
          .innerJoin('asset as primaryAsset', 'primaryAsset.id', 'stack.primaryAssetId')
          .where('primaryAsset.deletedAt', 'is', null)
          .$call((query) => withHiddenContentFilter(query, privacy, 'primaryAsset')),
      )
      .execute();
    return toIdSet(rows, 'id');
  }
}

class MemoryAccess extends ScopedAccess {
  /**
   * Owner memories reachable by the current session. FL-195: any memory containing an item hidden from
   * the session (unrevealed Locked media or Locked-rule match) is completely unreachable.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(
    userId: string,
    memoryIds: Set<string>,
    hideNsfwAssets?: AccessPrivacy,
    revealLockedOwnerId?: string,
  ) {
    if (memoryIds.size === 0) {
      return new Set<string>();
    }
    const basePrivacy = resolvePrivacyOptions(hideNsfwAssets);
    const options: HiddenContentQueryOptions = {
      ...basePrivacy,
      ...(revealLockedOwnerId && { revealLockedOwnerId }),
    };
    // FL-829: shared-space memories remain accessible only while their owner belongs to that space.
    const rows = await this.db
      .selectFrom('memory')
      .select('memory.id')
      .where('memory.id', 'in', [...memoryIds])
      .where('memory.ownerId', '=', userId)
      .where('memory.deletedAt', 'is', null)
      .where(memoryHasNoHiddenItem(sql.ref('memory.id'), options))
      .where(memoryInCurrentSpace())
      .$if(!!getHiddenContentFilter(basePrivacy), (qb) =>
        qb.where((eb) =>
          eb.or([
            eb.not((inner) =>
              inner.exists(
                inner
                  .selectFrom('memory_asset')
                  .select('memory_asset.memoriesId')
                  .whereRef('memory_asset.memoriesId', '=', 'memory.id'),
              ),
            ),
            eb.exists(
              eb
                .selectFrom('memory_asset')
                .innerJoin('asset', 'asset.id', 'memory_asset.assetId')
                .select('memory_asset.memoriesId')
                .whereRef('memory_asset.memoriesId', '=', 'memory.id')
                .where(isTimelineVisible('asset', revealLockedOwnerId))
                .where('asset.deletedAt', 'is', null)
                .$call((query) => withHiddenContentFilter(query, basePrivacy)),
            ),
          ]),
        ),
      )
      .execute();
    return toIdSet(rows, 'id');
  }
}

class ClusterGroupAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkInviteAccess(userId: string, clusterGroupIds: Set<string>) {
    if (clusterGroupIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('cluster_group_request')
      .select('cluster_group_request.clusterGroupId')
      .where('cluster_group_request.clusterGroupId', 'in', [...clusterGroupIds])
      .where('cluster_group_request.userId', '=', userId)
      .execute();
    return toIdSet(rows, 'clusterGroupId');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, clusterGroupIds: Set<string>) {
    if (clusterGroupIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('user')
      .select('user.clusterGroupId')
      .where('user.clusterGroupId', 'in', [...clusterGroupIds])
      .where('user.id', '=', userId)
      .execute();
    return toIdSet(rows, 'clusterGroupId');
  }
}

class ClusterGroupRequestAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, clusterGroupRequestIds: Set<string>) {
    if (clusterGroupRequestIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('cluster_group_request')
      .select('cluster_group_request.id')
      .where('cluster_group_request.id', 'in', [...clusterGroupRequestIds])
      .where('cluster_group_request.userId', '=', userId)
      .execute();
    return toIdSet(rows, 'id');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkGroupAccess(userId: string, clusterGroupRequestIds: Set<string>) {
    if (clusterGroupRequestIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('cluster_group_request')
      .select('cluster_group_request.id')
      .where('cluster_group_request.id', 'in', [...clusterGroupRequestIds])
      .where('cluster_group_request.clusterGroupId', '=', (eb) =>
        eb.selectFrom('user').select('user.clusterGroupId').where('user.id', '=', userId),
      )
      .execute();
    return toIdSet(rows, 'id');
  }
}

class PersonAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, personGroupIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (personGroupIds.size === 0) {
      return new Set<string>();
    }
    const privacy = resolvePrivacyOptions(hideNsfwAssets);
    const suppressedIds = getSuppressedEntityIds(hideNsfwAssets, 'personIds');
    const rows = await this.db
      .selectFrom('person')
      .select('person.personGroupId')
      .where('person.personGroupId', 'in', [...personGroupIds])
      .where('person.ownerId', '=', userId)
      // FL-37: suppressed people are completely hidden in non-elevated sessions, even with zero photos.
      .$if(suppressedIds.length > 0, (qb) =>
        qb.where((eb) => eb.not(eb('person.personGroupId', '=', anyUuid(suppressedIds)))),
      )
      .$if(!!getHiddenContentFilter(privacy), (qb) =>
        qb.where((eb) =>
          eb.or([
            eb.not((inner) => inner.exists(buildPersonFaceSubquery(inner))),
            eb.exists(buildPersonFaceSubquery(eb, privacy)),
          ]),
        ),
      )
      .execute();
    return toIdSet(rows, 'personGroupId');
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkFaceOwnerAccess(
    userId: string,
    assetFaceIds: Set<string>,
    hideNsfwAssets?: AccessPrivacy,
    hasElevatedPermission?: boolean,
  ) {
    if (assetFaceIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('asset_face')
      .select('asset_face.id')
      .leftJoin('asset', (join) => join.onRef('asset.id', '=', 'asset_face.assetId').on('asset.deletedAt', 'is', null))
      .where('asset_face.id', 'in', [...assetFaceIds])
      .where('asset.ownerId', '=', userId)
      // FL-34: faces on Locked media are reachable only from the owner's elevated session.
      .$if(!hasElevatedPermission, (qb) => qb.where((eb) => isNotLockedAsset(eb)))
      .$call((qb) => withHiddenContentFilter(qb, resolvePrivacyOptions(hideNsfwAssets)))
      .execute();
    return toIdSet(rows, 'id');
  }
}

class PartnerAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkUpdateAccess(userId: string, partnerIds: Set<string>) {
    if (partnerIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('partner')
      .select('partner.sharedById')
      .where('partner.sharedById', 'in', [...partnerIds])
      .where('partner.sharedWithId', '=', userId)
      .execute();
    return toIdSet(rows, 'sharedById');
  }
}

class TagAccess extends ScopedAccess {
  /**
   * When `hideLocked` is true (non-elevated session), tags attached exclusively to Locked items are unreachable.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, tagIds: Set<string>, hideNsfwAssets?: AccessPrivacy, hideLocked = false) {
    if (tagIds.size === 0) {
      return new Set<string>();
    }
    const suppressedIds = getSuppressedEntityIds(hideNsfwAssets, 'tagIds');
    const rows = await this.db
      .selectFrom('tag')
      .select('tag.id')
      .where('tag.id', 'in', [...tagIds])
      .where('tag.userId', '=', userId)
      // FL-46: suppressed tags and their descendants are unreachable in non-elevated sessions.
      .$if(suppressedIds.length > 0, (qb) =>
        qb.where(sql<boolean>`not ${tagIsSuppressed(sql.ref('tag.id'), suppressedIds)}`),
      )
      .where(
        tagHasVisibleAssetOrNoAssets(sql.ref('tag.id'), getHiddenContentFilter(resolvePrivacyOptions(hideNsfwAssets)), {
          hideLocked,
        }),
      )
      .execute();
    return toIdSet(rows, 'id');
  }
}

class WorkflowAccess extends ScopedAccess {
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, workflowIds: Set<string>) {
    if (workflowIds.size === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('workflow')
      .select('workflow.id')
      .where('workflow.id', 'in', [...workflowIds])
      .where('workflow.ownerId', '=', userId)
      .execute();
    return toIdSet(rows, 'id');
  }
}

@Injectable()
export class AccessRepository {
  activity: ActivityAccess;
  album: AlbumAccess;
  asset: AssetAccess;
  assetFile: AssetFileAccess;
  authDevice: AuthDeviceAccess;
  duplicate: DuplicateAccess;
  memory: MemoryAccess;
  notification: NotificationAccess;
  clusterGroup: ClusterGroupAccess;
  clusterGroupRequest: ClusterGroupRequestAccess;
  person: PersonAccess;
  partner: PartnerAccess;
  session: SessionAccess;
  stack: StackAccess;
  tag: TagAccess;
  workflow: WorkflowAccess;

  constructor(
    @InjectKysely()
    database: Kysely<DB>,
  ) {
    // Checks executing inside a publication transaction observe uncommitted writes from that transaction.
    const db = publicationDatabase(database);
    this.activity = new ActivityAccess(db);
    this.album = new AlbumAccess(db);
    this.asset = new AssetAccess(db);
    this.assetFile = new AssetFileAccess(db);
    this.authDevice = new AuthDeviceAccess(db);
    this.duplicate = new DuplicateAccess(db);
    this.memory = new MemoryAccess(db);
    this.notification = new NotificationAccess(db);
    this.clusterGroup = new ClusterGroupAccess(db);
    this.clusterGroupRequest = new ClusterGroupRequestAccess(db);
    this.person = new PersonAccess(db);
    this.partner = new PartnerAccess(db);
    this.session = new SessionAccess(db);
    this.stack = new StackAccess(db);
    this.tag = new TagAccess(db);
    this.workflow = new WorkflowAccess(db);
  }
}
