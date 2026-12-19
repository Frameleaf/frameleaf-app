import { Injectable } from '@nestjs/common';
import { Kysely, NotNull, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentFilter, HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { ChunkedSet, DummyValue, GenerateSql } from 'src/decorators.js';
import { AlbumUserRole, AssetVisibility } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { linkIncludesSubAlbums, sharedAlbumIds } from 'src/utils/album-subtree.js';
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
const privacyOptions = (privacy: AccessPrivacy): HiddenContentQueryOptions => {
  return typeof privacy === 'object' ? { hiddenContent: privacy } : privacy ? { excludeNsfw: true } : {};
};
/**
 * FL-37 / FL-46: the people or tags a session that is not unlocked suppresses. Only a real
 * hidden-content filter carries them; the NSFW-only form (`true`) suppresses no entity.
 */
const suppressedEntityIds = (privacy: AccessPrivacy, entity: 'personIds' | 'tagIds'): string[] =>
  typeof privacy === 'object' ? privacy[entity] : [];
class ActivityAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, activityIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (activityIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('activity')
      .leftJoin('asset', (join) => join.onRef('asset.id', '=', 'activity.assetId').on('asset.deletedAt', 'is', null))
      .select('activity.id')
      .where('activity.id', 'in', [...activityIds])
      .where('activity.userId', '=', userId)
      .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets)))
      .execute()
      .then((activities) => new Set(activities.map((activity) => activity.id)));
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkAlbumOwnerAccess(userId: string, activityIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (activityIds.size === 0) {
      return new Set<string>();
    }
    return this.db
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
      .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets)))
      .execute()
      .then((activities) => new Set(activities.map((activity) => activity.id)));
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkCreateAccess(userId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('album')
      .select('album.id')
      .innerJoin('album_user as albumUsers', 'albumUsers.albumId', 'album.id')
      .innerJoin('user', (join) => join.onRef('user.id', '=', 'albumUsers.userId').on('user.deletedAt', 'is', null))
      .where('album.id', 'in', [...albumIds])
      .where('album.isActivityEnabled', '=', true)
      .where((eb) => eb('user.id', '=', userId))
      .where('album.deletedAt', 'is', null)
      .execute()
      .then((albums) => new Set(albums.map((album) => album.id)));
  }
}
class AlbumAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    return this.db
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
      .execute()
      .then((albums) => new Set(albums.map((album) => album.id)));
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkSharedAlbumAccess(userId: string, albumIds: Set<string>, access: AlbumUserRole) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    const accessRole =
      access === AlbumUserRole.Editor ? [AlbumUserRole.Editor] : [AlbumUserRole.Editor, AlbumUserRole.Viewer];
    return this.db
      .selectFrom('album')
      .select('album.id')
      .innerJoin('album_user', 'album_user.albumId', 'album.id')
      .innerJoin('user', (join) => join.onRef('user.id', '=', 'album_user.userId').on('user.deletedAt', 'is', null))
      .where('album.id', 'in', [...albumIds])
      .where('album.deletedAt', 'is', null)
      .where('user.id', '=', userId)
      .where('album_user.role', 'in', [...accessRole])
      .execute()
      .then((albums) => new Set(albums.map((album) => album.id)));
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkSharedLinkAccess(sharedLinkId: string, albumIds: Set<string>) {
    if (albumIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('shared_link')
      .innerJoin('album', (join) =>
        join
          .on('album.deletedAt', 'is', null)
          .on(
            'album.id',
            'in',
            sharedAlbumIds(sql.ref('shared_link.albumId'), sql.ref('shared_link.userId'), linkIncludesSubAlbums()),
          ),
      )
      .select('album.id as albumId')
      .where('shared_link.id', '=', sharedLinkId)
      .where('album.id', 'in', [...albumIds])
      .execute()
      .then((rows) => new Set(rows.map((row) => row.albumId)));
  }
}
class AssetAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkAlbumAccess(userId: string, assetIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const options = privacyOptions(hideNsfwAssets);
    const hiddenContent = getHiddenContentFilter(options);
    return (
      this.db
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
        // Locked media stays a member of an album but is never reachable through the album: only its
        // owner's elevated session sees it, via checkOwnerAccess (owner decision, September 22, 2026).
        .where(isNotLocked('asset'))
        // FL-446: another member's item that matches its owner's Locked rules reaches partners only
        .where(sql<boolean>`not ${hiddenFromOthers(userId, 'asset')}`)
        // FL-967: the back of a print is its owner's alone, even if it was added to an album afterwards
        .where(sql<boolean>`not ${isPrintBack('asset')}`)
        .$call((qb) => withHiddenContentFilter(qb, options))
        .execute()
        .then((assets) => {
          const allowedIds = new Set<string>();
          for (const asset of assets) {
            if (asset.id && assetIds.has(asset.id)) {
              allowedIds.add(asset.id);
            }
            if (
              asset.livePhotoVideoId &&
              assetIds.has(asset.livePhotoVideoId) &&
              !(hiddenContent && asset.isLivePhotoVideoNsfw)
            ) {
              allowedIds.add(asset.livePhotoVideoId);
            }
          }
          return allowedIds;
        })
    );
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
    return (
      this.db
        .selectFrom('asset')
        .select('asset.id')
        .where('asset.id', 'in', [...assetIds])
        .where('asset.ownerId', '=', userId)
        .$if(!hasElevatedPermission, (eb) => eb.where(isNotLocked('asset')))
        // the motion part of a Locked live photo is as private as the still (FL-34)
        .$if(!hasElevatedPermission, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
        .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets)))
        .execute()
        .then((assets) => new Set(assets.map((asset) => asset.id)))
    );
  }
  /** FL-967: which of these are the paired back of a print, which is never shared by any path. */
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
    return new Set(rows.map(({ backAssetId }) => backAssetId));
  }
  /**
   * FL-83 (AL-30b): items the owner shared with this person (`public.asset_user_share`). A
   * shared item is never reachable while it is Hidden or locked, whoever locked it and whenever, and
   * never once it is trashed or its owner is gone; the motion part of a shared live photo comes with it.
   */
  @ChunkedSet({ paramIndex: 1 })
  async checkItemShareAccess(userId: string, assetIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const options = privacyOptions(hideNsfwAssets);
    const hiddenContent = getHiddenContentFilter(options);
    const ids = [...assetIds];
    return (
      this.db
        .selectFrom(sql.table('public.asset_user_share').as('share'))
        .innerJoin('asset', (join) =>
          join.on(sql<boolean>`"asset"."id" = "share"."assetId"`).on('asset.deletedAt', 'is', null),
        )
        // the row's owner still owns the item, and their account is not deleted
        .innerJoin('user as owner', (join) =>
          join
            .onRef('owner.id', '=', 'asset.ownerId')
            .on(sql<boolean>`"owner"."id" = "share"."ownerId"`)
            .on('owner.deletedAt', 'is', null),
        )
        // The still grants only its owner's live, unlocked motion file.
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
        .$call((qb) => withHiddenContentFilter(qb, options))
        .execute()
        .then(async (assets) => {
          const hidden = await getOwnerHiddenShareIds(
            this.db,
            assets.flatMap((asset) => [
              asset,
              ...(asset.livePhotoVideoId ? [{ id: asset.livePhotoVideoId, ownerId: asset.ownerId }] : []),
            ]),
          );
          const allowedIds = new Set<string>();
          for (const asset of assets) {
            if (hidden.has(asset.id)) {
              continue;
            }
            if (assetIds.has(asset.id)) {
              allowedIds.add(asset.id);
            }
            const motion = asset.livePhotoVideoId;
            const motionHidden =
              !!hiddenContent &&
              (
                asset as {
                  isLivePhotoVideoNsfw?: boolean;
                }
              ).isLivePhotoVideoNsfw;
            if (motion && assetIds.has(motion) && !motionHidden && !hidden.has(motion)) {
              allowedIds.add(motion);
            }
          }
          return allowedIds;
        })
    );
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkSharedLinkAccess(sharedLinkId: string, assetIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (assetIds.size === 0) {
      return new Set<string>();
    }
    const options = privacyOptions(hideNsfwAssets);
    const hiddenContent = getHiddenContentFilter(options);
    return (
      this.db
        .selectFrom('shared_link')
        .leftJoin('album', (join) =>
          join.onRef('album.id', '=', 'shared_link.albumId').on('album.deletedAt', 'is', null),
        )
        .leftJoin('shared_link_asset', 'shared_link_asset.sharedLinkId', 'shared_link.id')
        // A shared link never reaches Locked media, whether the link names the asset or its album
        // (owner decision, September 22, 2026), nor an item matching its owner's Locked rules,
        // whichever member added it (FL-446).
        .leftJoin('asset', (join) =>
          join
            .onRef('asset.id', '=', 'shared_link_asset.assetId')
            .on('asset.deletedAt', 'is', null)
            .on(isNotLocked('asset'))
            .on(sql<boolean>`not ${isPrintBack('asset')}`)
            .on(sql<boolean>`not ${hiddenByOwnerRules('asset')}`),
        )
        .leftJoinLateral(
          sql<{ id: string }>`${sharedAlbumIds(
            sql.ref('album.id'),
            sql.ref('shared_link.userId'),
            linkIncludesSubAlbums(),
          )}`.as('link_album'),
          (join) => join.onTrue(),
        )
        .leftJoin('album_asset', 'album_asset.albumId', 'link_album.id')
        .leftJoin('asset as albumAssets', (join) =>
          join
            .onRef('albumAssets.id', '=', 'album_asset.assetId')
            .on('albumAssets.deletedAt', 'is', null)
            .on(isNotLocked('albumAssets'))
            .on(sql<boolean>`not ${isPrintBack('albumAssets')}`)
            .on(sql<boolean>`not ${hiddenByOwnerRules('albumAssets')}`),
        )
        .select([
          'asset.id as assetId',
          'asset.livePhotoVideoId as assetLivePhotoVideoId',
          'albumAssets.id as albumAssetId',
          'albumAssets.livePhotoVideoId as albumAssetLivePhotoVideoId',
        ])
        .$if(!!hiddenContent, (qb) =>
          qb.select([
            hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent!).as(
              'isAssetLivePhotoVideoNsfw',
            ),
            hiddenContentAssetIdExists(sql.ref('albumAssets.livePhotoVideoId'), hiddenContent!).as(
              'isAlbumAssetLivePhotoVideoNsfw',
            ),
          ]),
        )
        .where('shared_link.id', '=', sharedLinkId)
        .where(
          sql`array["asset"."id", "asset"."livePhotoVideoId", "albumAssets"."id", "albumAssets"."livePhotoVideoId"]`,
          '&&',
          sql`array[${sql.join([...assetIds])}]::uuid[] `,
        )
        .$call((qb) => withHiddenContentFilter(qb, options, 'asset'))
        .$call((qb) => withHiddenContentFilter(qb, options, 'albumAssets'))
        .execute()
        .then((rows) => {
          const allowedIds = new Set<string>();
          for (const row of rows) {
            if (row.assetId && assetIds.has(row.assetId)) {
              allowedIds.add(row.assetId);
            }
            if (
              row.assetLivePhotoVideoId &&
              assetIds.has(row.assetLivePhotoVideoId) &&
              !(hiddenContent && row.isAssetLivePhotoVideoNsfw)
            ) {
              allowedIds.add(row.assetLivePhotoVideoId);
            }
            if (row.albumAssetId && assetIds.has(row.albumAssetId)) {
              allowedIds.add(row.albumAssetId);
            }
            if (
              row.albumAssetLivePhotoVideoId &&
              assetIds.has(row.albumAssetLivePhotoVideoId) &&
              !(hiddenContent && row.isAlbumAssetLivePhotoVideoNsfw)
            ) {
              allowedIds.add(row.albumAssetLivePhotoVideoId);
            }
          }
          return allowedIds;
        })
    );
  }
}
class AssetFileAccess {
  constructor(private db: Kysely<DB>) {}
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
    return (
      this.db
        .selectFrom('asset_file')
        .select('asset_file.id')
        .innerJoin('asset', 'asset.id', 'asset_file.assetId')
        .$if(!hasElevatedPermission, (eb) => eb.where(isNotLocked('asset')))
        .$if(!hasElevatedPermission, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
        .where('asset.ownerId', '=', userId)
        .where('asset_file.id', 'in', [...fileIds])
        // FL-34: a derivative file is as private as its source asset, so the caller's hidden-content
        // filter applies to it exactly as it does to the asset itself (`AssetAccess.checkOwnerAccess`)
        .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets)))
        .execute()
        .then((files) => new Set(files.map(({ id }) => id)))
    );
  }
}
class AuthDeviceAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, deviceIds: Set<string>) {
    if (deviceIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('session')
      .select('session.id')
      .where('session.userId', '=', userId)
      .where('session.id', 'in', [...deviceIds])
      .execute()
      .then((tokens) => new Set(tokens.map((token) => token.id)));
  }
}
class DuplicateAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, duplicateIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (duplicateIds.size === 0) {
      return new Set<string>();
    }
    const options = privacyOptions(hideNsfwAssets);
    const hasHiddenContent = !!getHiddenContentFilter(options);
    return this.db
      .selectFrom('asset')
      .select('asset.duplicateId')
      .where('asset.duplicateId', 'in', [...duplicateIds])
      .where('asset.ownerId', '=', userId)
      .where('asset.deletedAt', 'is', null)
      .$if(hasHiddenContent, (qb) => qb.$call(withDefaultVisibility).where('asset.stackId', 'is', null))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .$narrowType<{
        duplicateId: NotNull;
      }>()
      .$if(hasHiddenContent, (qb) => qb.groupBy('asset.duplicateId').having((eb) => eb.fn.count('asset.id'), '>', 1))
      .execute()
      .then((assets) => new Set(assets.map((asset) => asset.duplicateId)));
  }
}
class NotificationAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, notificationIds: Set<string>) {
    if (notificationIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('notification')
      .select('notification.id')
      .where('notification.id', 'in', [...notificationIds])
      .where('notification.userId', '=', userId)
      .execute()
      .then((stacks) => new Set(stacks.map((stack) => stack.id)));
  }
}
class SessionAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, sessionIds: Set<string>) {
    if (sessionIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('session')
      .select('session.id')
      .where('session.id', 'in', [...sessionIds])
      .where('session.userId', '=', userId)
      .execute()
      .then((sessions) => new Set(sessions.map((session) => session.id)));
  }
}
class StackAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, stackIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (stackIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('stack')
      .select('stack.id')
      .where('stack.id', 'in', [...stackIds])
      .where('stack.ownerId', '=', userId)
      .$if(!!getHiddenContentFilter(privacyOptions(hideNsfwAssets)), (qb) =>
        qb
          .innerJoin('asset as primaryAsset', 'primaryAsset.id', 'stack.primaryAssetId')
          .where('primaryAsset.deletedAt', 'is', null)
          .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets), 'primaryAsset')),
      )
      .execute()
      .then((stacks) => new Set(stacks.map((stack) => stack.id)));
  }
}
class MemoryAccess {
  constructor(private db: Kysely<DB>) {}
  /**
   * The owner's memories this session may reach. FL-195 follow-up (owner decision, September 27,
   * 2026): a memory with even one item hidden from the session — locked and not revealed to it
   * (`revealLockedOwnerId`, the owner's unlocked session only), or matched by the Locked rules — is
   * out of reach entirely, like one that does not exist.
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
    const options: HiddenContentQueryOptions = {
      ...privacyOptions(hideNsfwAssets),
      ...(revealLockedOwnerId && { revealLockedOwnerId }),
    };
    // FL-829: a memory made from a shared space only while its owner is still in the space
    return this.db
      .selectFrom('memory')
      .select('memory.id')
      .where('memory.id', 'in', [...memoryIds])
      .where('memory.ownerId', '=', userId)
      .where('memory.deletedAt', 'is', null)
      .where(memoryHasNoHiddenItem(sql.ref('memory.id'), options))
      .where(memoryInCurrentSpace())
      .$if(!!getHiddenContentFilter(privacyOptions(hideNsfwAssets)), (qb) =>
        qb.where((eb) =>
          eb.or([
            eb.not((eb) =>
              eb.exists(
                eb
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
                .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets))),
            ),
          ]),
        ),
      )
      .execute()
      .then((memories) => new Set(memories.map((memory) => memory.id)));
  }
}
class ClusterGroupAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  checkInviteAccess(userId: string, clusterGroupIds: Set<string>) {
    if (clusterGroupIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('cluster_group_request')
      .select('cluster_group_request.clusterGroupId')
      .where('cluster_group_request.clusterGroupId', 'in', [...clusterGroupIds])
      .where('cluster_group_request.userId', '=', userId)
      .execute()
      .then((requests) => new Set(requests.map((request) => request.clusterGroupId)));
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, clusterGroupIds: Set<string>) {
    if (clusterGroupIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('user')
      .select('user.clusterGroupId')
      .where('user.clusterGroupId', 'in', [...clusterGroupIds])
      .where('user.id', '=', userId)
      .execute()
      .then((users) => new Set(users.map((user) => user.clusterGroupId)));
  }
}
class ClusterGroupRequestAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  checkOwnerAccess(userId: string, clusterGroupRequestIds: Set<string>) {
    if (clusterGroupRequestIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('cluster_group_request')
      .select('cluster_group_request.id')
      .where('cluster_group_request.id', 'in', [...clusterGroupRequestIds])
      .where('cluster_group_request.userId', '=', userId)
      .execute()
      .then((requests) => new Set(requests.map(({ id }) => id)));
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  checkGroupAccess(userId: string, clusterGroupRequestIds: Set<string>) {
    if (clusterGroupRequestIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('cluster_group_request')
      .select('cluster_group_request.id')
      .where('cluster_group_request.id', 'in', [...clusterGroupRequestIds])
      .where('cluster_group_request.clusterGroupId', '=', (eb) =>
        eb.selectFrom('user').select('user.clusterGroupId').where('user.id', '=', userId),
      )
      .execute()
      .then((requests) => new Set(requests.map(({ id }) => id)));
  }
}
class PersonAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, personGroupIds: Set<string>, hideNsfwAssets?: AccessPrivacy) {
    if (personGroupIds.size === 0) {
      return new Set<string>();
    }
    const suppressedIds = suppressedEntityIds(hideNsfwAssets, 'personIds');
    return (
      this.db
        .selectFrom('person')
        .select('person.personGroupId')
        .where('person.personGroupId', 'in', [...personGroupIds])
        .where('person.ownerId', '=', userId)
        // FL-37: while the session is not unlocked a suppressed person is not there at all, even one
        // with no photo yet; the service answers it exactly like a missing id
        .$if(suppressedIds.length > 0, (qb) =>
          qb.where((eb) => eb.not(eb('person.personGroupId', '=', anyUuid(suppressedIds)))),
        )
        .$if(!!getHiddenContentFilter(privacyOptions(hideNsfwAssets)), (qb) =>
          qb.where((eb) =>
            eb.or([
              eb.not((eb) =>
                eb.exists(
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
                    .where('asset_face.isVisible', 'is', true),
                ),
              ),
              eb.exists(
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
                  .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets))),
              ),
            ]),
          ),
        )
        .execute()
        .then((persons) => new Set(persons.map((person) => person.personGroupId)))
    );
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
    return (
      this.db
        .selectFrom('asset_face')
        .select('asset_face.id')
        .leftJoin('asset', (join) =>
          join.onRef('asset.id', '=', 'asset_face.assetId').on('asset.deletedAt', 'is', null),
        )
        .where('asset_face.id', 'in', [...assetFaceIds])
        .where('asset.ownerId', '=', userId)
        // a face on Locked media is reachable only from its owner's elevated session (FL-34); left out,
        // the session counts as ordinary
        .$if(!hasElevatedPermission, (qb) => qb.where((eb) => isNotLockedAsset(eb)))
        .$call((qb) => withHiddenContentFilter(qb, privacyOptions(hideNsfwAssets)))
        .execute()
        .then((faces) => new Set(faces.map((face) => face.id)))
    );
  }
}
class PartnerAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkUpdateAccess(userId: string, partnerIds: Set<string>) {
    if (partnerIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('partner')
      .select('partner.sharedById')
      .where('partner.sharedById', 'in', [...partnerIds])
      .where('partner.sharedWithId', '=', userId)
      .execute()
      .then((partners) => new Set(partners.map((partner) => partner.sharedById)));
  }
}
class TagAccess {
  constructor(private db: Kysely<DB>) {}
  /**
   * `hideLocked`: the session is not unlocked, so a tag carried only by locked items is not there
   * either (owner decision, September 27, 2026).
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET, true, true] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, tagIds: Set<string>, hideNsfwAssets?: AccessPrivacy, hideLocked = false) {
    if (tagIds.size === 0) {
      return new Set<string>();
    }
    const suppressedIds = suppressedEntityIds(hideNsfwAssets, 'tagIds');
    return (
      this.db
        .selectFrom('tag')
        .select('tag.id')
        .where('tag.id', 'in', [...tagIds])
        .where('tag.userId', '=', userId)
        // FL-46: while the session is not unlocked a suppressed tag, and every tag nested under one,
        // is not there at all, even an empty one; the service answers it exactly like a missing id
        .$if(suppressedIds.length > 0, (qb) =>
          qb.where(sql<boolean>`not ${tagIsSuppressed(sql.ref('tag.id'), suppressedIds)}`),
        )
        .where(
          tagHasVisibleAssetOrNoAssets(sql.ref('tag.id'), getHiddenContentFilter(privacyOptions(hideNsfwAssets)), {
            hideLocked,
          }),
        )
        .execute()
        .then((tags) => new Set(tags.map((tag) => tag.id)))
    );
  }
}
class WorkflowAccess {
  constructor(private db: Kysely<DB>) {}
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID_SET] })
  @ChunkedSet({ paramIndex: 1 })
  async checkOwnerAccess(userId: string, workflowIds: Set<string>) {
    if (workflowIds.size === 0) {
      return new Set<string>();
    }
    return this.db
      .selectFrom('workflow')
      .select('workflow.id')
      .where('workflow.id', 'in', [...workflowIds])
      .where('workflow.ownerId', '=', userId)
      .execute()
      .then((workflows) => new Set(workflows.map((workflow) => workflow.id)));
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
    // a check inside a publication transaction sees what that transaction has written, such as a tag it just made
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
