import { BadRequestException, Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, type Selectable, type Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { AlbumGroupResponseDto } from 'src/dtos/user-group.dto.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AlbumKind, AlbumUserRole, AssetOrder, SharedSpaceEventType } from 'src/enum.js';
import { AlbumRepository, lockAlbumHierarchy } from 'src/repositories/album.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumUserTable } from 'src/schema/tables/album-user.table.js';
import { SharedSpaceChangeTable } from 'src/schema/tables/shared-space-change.table.js';
import { SharedSpaceCommentThreadTable } from 'src/schema/tables/shared-space-comment-thread.table.js';
import { SharedSpaceEventTable } from 'src/schema/tables/shared-space-event.table.js';
import { SharedSpaceInviteTable } from 'src/schema/tables/shared-space-invite.table.js';
import { SharedSpacePersonTable } from 'src/schema/tables/shared-space-person.table.js';
import {
  AlbumGroupGrantTable,
  AlbumUserSourceTable,
  UserGroupMemberTable,
  UserGroupTable,
} from 'src/schema/tables/user-group.table.js';
import { type SubAlbumAccessChange, reconcileSubAlbumAccess, sharedAlbumIds } from 'src/utils/album-subtree.js';
import {
  asUuid,
  hiddenContentOrOthersRules,
  withDefaultVisibility,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { type HiddenContentQueryOptions, everyOwnersRules } from 'src/utils/hidden-content.js';
import { isDefaultVisible } from 'src/utils/locked.js';

type UserGroupDB = Pick<
  DB,
  'album' | 'album_user' | 'shared_link' | 'shared_space_event' | 'shared_space_invite' | 'user'
> & {
  user_group: UserGroupTable;
  user_group_member: UserGroupMemberTable;
  album_group_grant: AlbumGroupGrantTable;
  album_user_source: AlbumUserSourceTable;
};

export type UserGroup = {
  id: string;
  name: string;
  color: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type UserGroupGrant = {
  albumId: string;
  groupId: string;
  groupName: string;
  groupColor: string | null;
  role: AlbumUserRole;
  albumName?: string;
  albumKind?: string;
  albumThumbnailAssetId?: string | null;
  sharedByName?: string | null;
};

export type GroupAccessChange = {
  added: { userId: string; role: AlbumUserRole }[];
  removed: string[];
  changed: { userId: string; role: AlbumUserRole }[];
};

export type AlbumPermissionId = {
  albumId: string;
  userId: string;
};

export const RECIPIENT_GROUP_LIMIT = 100;

export type RecipientGroup = {
  id: string;
  ownerId: string;
  name: string;
  userIds: string[];
  createdAt: Date;
  updatedAt: Date;
};

export type SharedSpaceInvite = {
  albumId: string;
  userId: string;
  role: AlbumUserRole;
  invitedById: string | null;
  createdAt: Date;
};

export type SharedSpaceAlbumLink = {
  albumId: string;
  linkedAlbumId: string;
  linkedAlbumName: string;
  linkedAlbumIcon: string | null;
  linkedById: string | null;
  includeSubAlbums: boolean | null;
  createdAt: Date;
};

export type SharedSpaceLinkedAlbumCount = {
  albumId: string;
  assetCount: number;
  thumbnailAssetId: string | null;
};

export type SharedSpacePersonLink = {
  id: string;
  albumId: string;
  personOwnerId: string;
  personGroupId: string;
  name: string;
  coverAssetId: string | null;
  createdAt: Date;
};

export type SharedSpacePersonCandidate = {
  personGroupId: string;
  name: string;
  thumbnailPath: string;
  isHidden: boolean;
  isFavorite: boolean;
  color: string | null;
  birthDate: Date | null;
  updatedAt: Date;
  assetCount: number;
};

export type SharedSpaceVisit = {
  albumId: string;
  userId: string;
  lastSeenAt: Date;
};

export type SharedSpaceEvent = {
  id: string;
  albumId: string;
  actorId: string | null;
  type: SharedSpaceEventType;
  targetUserId: string | null;
  activityId: string | null;
  assetIds: string[];
  subject: string | null;
  createdAt: Date;
  activityAssetId: string | null;
  activityComment: string | null;
  remoteAuthorId?: string | null;
  remoteAuthorName?: string | null;
};

export type SharedSpaceMention = {
  activityId: string;
  userId: string;
};

export type SharedSpaceCommentThread = {
  activityId: string;
  parentActivityId: string;
};

type SpaceChangeRow = Selectable<SharedSpaceChangeTable>;

const INVITE_COLUMNS = ['albumId', 'userId', 'role', 'invitedById', 'createdAt'] as const;
const USER_GROUP_COLUMNS = ['id', 'name', 'color', 'createdAt', 'updatedAt'] as const;
const LINKED_ALBUM_COLUMNS = [
  'link.albumId as albumId',
  'link.linkedAlbumId as linkedAlbumId',
  'album.albumName as linkedAlbumName',
  'album.icon as linkedAlbumIcon',
  'link.linkedById as linkedById',
  'link.includeSubAlbums as includeSubAlbums',
  'link.createdAt as createdAt',
] as const;

const contributedBySomeoneElse = (viewerId: string) =>
  sql<boolean>`(asset."ownerId" <> ${asUuid(viewerId)} or exists (
    select 1 from household_origin origin
    where origin."localId" = asset.id and origin.kind = 'asset' and origin."userId" = ${asUuid(viewerId)} and origin."isCopy"
  ))`;

@Injectable()
export class AlbumUserRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  async getRecipientGroups(ownerId: string): Promise<RecipientGroup[]> {
    const { rows } = await sql<RecipientGroup>`
      SELECT id::text AS id, "ownerId"::text AS "ownerId", name, "userIds"::text[] AS "userIds", "createdAt", "updatedAt"
      FROM public.recipient_group
      WHERE "ownerId" = ${ownerId}::uuid
      ORDER BY lower(name), id
    `.execute(this.db);
    return rows;
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getRecipientGroup(ownerId: string, id: string): Promise<RecipientGroup | undefined> {
    const { rows } = await sql<RecipientGroup>`
      SELECT id::text AS id, "ownerId"::text AS "ownerId", name, "userIds"::text[] AS "userIds", "createdAt", "updatedAt"
      FROM public.recipient_group
      WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async createRecipientGroup(ownerId: string, name: string, userIds: string[]): Promise<RecipientGroup> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`recipient_group:${ownerId}`}, 0))`.execute(tx);
      const { rows: countRows } = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM public.recipient_group WHERE "ownerId" = ${ownerId}::uuid
      `.execute(tx);

      if ((countRows[0]?.count ?? 0) >= RECIPIENT_GROUP_LIMIT) {
        throw new BadRequestException(`You can keep up to ${RECIPIENT_GROUP_LIMIT} recipient groups`);
      }

      const { rows } = await sql<RecipientGroup>`
        INSERT INTO public.recipient_group ("ownerId", name, "userIds")
        VALUES (${ownerId}::uuid, ${name}, ${userIds}::uuid[])
        RETURNING id::text AS id, "ownerId"::text AS "ownerId", name, "userIds"::text[] AS "userIds", "createdAt", "updatedAt"
      `.execute(tx);
      return rows[0];
    });
  }

  async updateRecipientGroup(
    ownerId: string,
    id: string,
    patch: { name?: string; userIds?: string[] },
  ): Promise<RecipientGroup | undefined> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<RecipientGroup>`
        UPDATE public.recipient_group
        SET name = coalesce(${patch.name ?? null}::text, name),
            "userIds" = coalesce(${patch.userIds ?? null}::uuid[], "userIds"),
            "updatedAt" = clock_timestamp()
        WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid
        RETURNING id::text AS id, "ownerId"::text AS "ownerId", name, "userIds"::text[] AS "userIds", "createdAt", "updatedAt"
      `.execute(tx);
      return rows[0];
    });
  }

  async forgetRecipient(userId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM public.recipient_group WHERE "ownerId" = ${userId}::uuid`.execute(tx);
      await sql`
        UPDATE public.recipient_group
        SET "userIds" = array_remove("userIds", ${userId}::uuid), "updatedAt" = clock_timestamp()
        WHERE ${userId}::uuid = ANY("userIds")
      `.execute(tx);
    });
  }

  async deleteRecipientGroup(ownerId: string, id: string): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const { numAffectedRows } = await sql`
        DELETE FROM public.recipient_group WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid
      `.execute(tx);
      return (numAffectedRows ?? 0n) > 0n;
    });
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, albumId: DummyValue.UUID }] })
  create(albumUser: Insertable<AlbumUserTable>) {
    return this.db
      .insertInto('album_user')
      .values(albumUser)
      .returning(['userId', 'albumId', 'role'])
      .executeTakeFirstOrThrow();
  }

  async update(
    { userId, albumId }: AlbumPermissionId,
    { role, includeSubAlbums }: { role: AlbumUserRole; includeSubAlbums?: boolean },
  ): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx
        .updateTable('album_user')
        .set({ role })
        .where('userId', '=', userId)
        .where('albumId', '=', albumId)
        .execute();
      await this.clearInheritedFlag(tx, { userId, albumId });
      await this.updateSubtreeFlag(tx, { userId, albumId }, includeSubAlbums);
      return reconcileSubAlbumAccess(tx, albumId);
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getSubtreeUserIds(albumId: string): Promise<string[]> {
    const { rows } = await sql<{ userId: string }>`
      SELECT "userId" FROM album_user_subtree WHERE "albumId" = ${albumId}::uuid ORDER BY "userId"
    `.execute(this.db);
    return rows.map(({ userId }) => userId);
  }

  async setIncludeInMemories({ userId, albumId }: AlbumPermissionId, includeInMemories: boolean): Promise<void> {
    await this.db
      .updateTable('album_user')
      .set({ includeInMemories })
      .where('userId', '=', userId)
      .where('albumId', '=', albumId)
      .execute();
  }

  async getIncludeInMemories(albumId: string, userId: string): Promise<boolean | undefined> {
    const row = await this.db
      .selectFrom('album_user')
      .select('includeInMemories')
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
    return row?.includeInMemories;
  }

  async transferOwnership(albumId: string, fromUserId: string, toUserId: string): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const albumRow = await tx
        .selectFrom('album')
        .select('id')
        .where('id', '=', albumId)
        .where('deletedAt', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();

      if (!albumRow) {
        return false;
      }

      const previousOwner = await tx
        .updateTable('album_user')
        .set({ role: AlbumUserRole.Editor })
        .where('albumId', '=', albumId)
        .where('userId', '=', fromUserId)
        .where('role', '=', AlbumUserRole.Owner)
        .returning('userId')
        .executeTakeFirst();

      if (!previousOwner) {
        return false;
      }

      await tx
        .insertInto('album_user')
        .values({ albumId, userId: toUserId, role: AlbumUserRole.Owner })
        .onConflict((conflict) => conflict.columns(['albumId', 'userId']).doUpdateSet({ role: AlbumUserRole.Owner }))
        .execute();

      for (const participantId of [fromUserId, toUserId]) {
        await this.clearInheritedFlag(tx, { userId: participantId, albumId });
      }
      await this.updateSubtreeFlag(tx, { userId: toUserId, albumId }, false);
      await reconcileSubAlbumAccess(tx, albumId);
      return true;
    });
  }

  async delete({ userId, albumId }: AlbumPermissionId): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx.deleteFrom('album_user').where('userId', '=', userId).where('albumId', '=', albumId).execute();
      await this.updateSubtreeFlag(tx, { userId, albumId }, false);
      return reconcileSubAlbumAccess(tx, albumId);
    });
  }

  async createInvite(invite: Insertable<SharedSpaceInviteTable>): Promise<SharedSpaceInvite> {
    return this.db
      .insertInto('shared_space_invite')
      .values(invite)
      .onConflict((conflict) =>
        conflict.columns(['albumId', 'userId']).doUpdateSet({
          role: invite.role ?? AlbumUserRole.Editor,
          invitedById: invite.invitedById ?? null,
        }),
      )
      .returning(INVITE_COLUMNS)
      .executeTakeFirstOrThrow();
  }

  async getInvite({ albumId, userId }: AlbumPermissionId): Promise<SharedSpaceInvite | undefined> {
    return this.db
      .selectFrom('shared_space_invite')
      .select(INVITE_COLUMNS)
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
  }

  async getInvitesForUser(userId: string): Promise<SharedSpaceInvite[]> {
    return this.db
      .selectFrom('shared_space_invite')
      .select(INVITE_COLUMNS)
      .where('userId', '=', userId)
      .orderBy('createdAt', 'desc')
      .execute();
  }

  async getInvitesForAlbum(albumId: string): Promise<SharedSpaceInvite[]> {
    return this.db
      .selectFrom('shared_space_invite')
      .select(INVITE_COLUMNS)
      .where('albumId', '=', albumId)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  async acceptInvite({ albumId, userId }: AlbumPermissionId): Promise<SubAlbumAccessChange[] | undefined> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx.selectFrom('album').select('id').where('id', '=', albumId).forUpdate().execute();

      const pending = await tx
        .deleteFrom('shared_space_invite')
        .where('albumId', '=', albumId)
        .where('userId', '=', userId)
        .returning(['role'])
        .executeTakeFirst();

      if (!pending) {
        return;
      }

      const inserted = await tx
        .insertInto('album_user')
        .values({ albumId, userId, role: pending.role })
        .onConflict((conflict) => conflict.columns(['albumId', 'userId']).doNothing())
        .returning('userId')
        .executeTakeFirst();

      if (inserted) {
        await tx
          .insertInto('shared_space_event')
          .values({ albumId, actorId: userId, type: SharedSpaceEventType.MemberJoined, targetUserId: userId })
          .execute();
      }

      return reconcileSubAlbumAccess(tx, albumId);
    });
  }

  async deleteInvite({ albumId, userId }: AlbumPermissionId): Promise<void> {
    await this.db
      .deleteFrom('shared_space_invite')
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .execute();
  }

  async getLinkedAlbums(spaceId: string, forSync = false): Promise<SharedSpaceAlbumLink[]> {
    return this.getLinkedAlbumsForSpaces([spaceId], forSync);
  }

  async getLinkedAlbumsForSpaces(spaceIds: string[], forSync = false): Promise<SharedSpaceAlbumLink[]> {
    if (spaceIds.length === 0) {
      return [];
    }
    return this.db
      .selectFrom('shared_space_album as link')
      .innerJoin('album', 'album.id', 'link.linkedAlbumId')
      .$if(forSync, (qb) =>
        qb
          .innerJoin('album_user as targetOwner', 'targetOwner.albumId', 'album.id')
          .innerJoin('user as targetUser', 'targetUser.id', 'targetOwner.userId')
          .where('targetOwner.role', '=', AlbumUserRole.Owner)
          .where('targetUser.deletedAt', 'is', null),
      )
      .where('link.albumId', 'in', spaceIds)
      .where('album.deletedAt', 'is', null)
      .where('album.isLocked', '=', false)
      .where((eb) =>
        eb.or([
          eb('link.includeSubAlbums', 'is', null),
          eb.exists(
            eb
              .selectFrom('album_user as adder')
              .whereRef('adder.albumId', '=', 'link.linkedAlbumId')
              .whereRef('adder.userId', '=', 'link.linkedById')
              .where('adder.role', '=', AlbumUserRole.Owner),
          ),
        ]),
      )
      .select(LINKED_ALBUM_COLUMNS)
      .orderBy('album.albumName', 'asc')
      .execute();
  }

  async getLinkedAlbum(albumId: string, linkedAlbumId: string): Promise<SharedSpaceAlbumLink | undefined> {
    return this.db
      .selectFrom('shared_space_album as link')
      .innerJoin('album', 'album.id', 'link.linkedAlbumId')
      .where('link.albumId', '=', albumId)
      .where('link.linkedAlbumId', '=', linkedAlbumId)
      .select(LINKED_ALBUM_COLUMNS)
      .executeTakeFirst();
  }

  async createLinkedAlbum(
    link: AlbumPermissionId & { linkedAlbumId: string; includeSubAlbums: boolean | null },
  ): Promise<SubAlbumAccessChange[]> {
    const { albumId, linkedAlbumId, userId: linkedById, includeSubAlbums } = link;
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx
        .insertInto('shared_space_album')
        .values({ albumId, linkedAlbumId, linkedById, includeSubAlbums })
        .onConflict((conflict) => {
          const target = conflict.columns(['albumId', 'linkedAlbumId']);
          return includeSubAlbums === null ? target.doNothing() : target.doUpdateSet({ linkedById, includeSubAlbums });
        })
        .execute();
      return reconcileSubAlbumAccess(tx, linkedAlbumId);
    });
  }

  /**
   * FL-2485: a space with these albums (and their sub-albums) in it and its invitations, in one transaction. Ownership
   * and Locked are checked again under the hierarchy lock, so an album that changed hands meanwhile makes nothing.
   */
  async createSpaceWithAlbums(space: {
    name: string;
    ownerId: string;
    order: AssetOrder;
    albums: { id: string; albumName: string }[];
    invites: { userId: string; role: AlbumUserRole }[];
  }) {
    const { ownerId, albums } = space;
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const shareable = await tx
        .selectFrom('album')
        .innerJoin('album_user', 'album_user.albumId', 'album.id')
        .select('album.id')
        .where(
          'album.id',
          'in',
          albums.map(({ id }) => id),
        )
        .where('album.deletedAt', 'is', null)
        .where('album.isLocked', '=', false)
        .where('album_user.userId', '=', ownerId)
        .where('album_user.role', '=', AlbumUserRole.Owner)
        .execute();
      if (shareable.length !== albums.length) {
        throw new BadRequestException('One of these albums can no longer be shared');
      }

      const created = await new AlbumRepository(tx).create(
        { albumName: space.name, kind: AlbumKind.Space, order: space.order },
        [],
        [{ userId: ownerId, role: AlbumUserRole.Owner }],
        ownerId,
      );
      const { id: albumId } = created;
      await tx
        .insertInto('shared_space_album')
        .values(albums.map(({ id }) => ({ albumId, linkedAlbumId: id, linkedById: ownerId, includeSubAlbums: true })))
        .execute();
      await tx
        .insertInto('shared_space_event')
        .values(
          albums.map(({ albumName }) => ({
            albumId,
            actorId: ownerId,
            type: SharedSpaceEventType.AlbumLinked,
            subject: albumName,
          })),
        )
        .execute();
      if (space.invites.length > 0) {
        await tx
          .insertInto('shared_space_invite')
          .values(space.invites.map((invite) => ({ ...invite, albumId, invitedById: ownerId })))
          .execute();
      }
      return created;
    });
  }

  async deleteLinkedAlbum(albumId: string, linkedAlbumId: string): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx
        .deleteFrom('shared_space_album')
        .where('albumId', '=', albumId)
        .where('linkedAlbumId', '=', linkedAlbumId)
        .execute();
      return reconcileSubAlbumAccess(tx, linkedAlbumId);
    });
  }

  async getLinkedAlbumCountsForSpaces(
    spaceIds: string[],
    linkedAlbumIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<Array<SharedSpaceLinkedAlbumCount & { spaceId: string }>> {
    if (spaceIds.length === 0 || linkedAlbumIds.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset as linked_asset', 'linked_asset.assetId', 'asset.id')
      .innerJoin('shared_space_album as link', (join) =>
        join.on(
          sql<boolean>`linked_asset."albumId" in ${sharedAlbumIds(
            sql.ref('link.linkedAlbumId'),
            sql.ref('link.linkedById'),
            sql<boolean>`coalesce(link."includeSubAlbums", false)`,
          )}`,
        ),
      )
      .where('link.albumId', 'in', spaceIds)
      .where('link.linkedAlbumId', 'in', linkedAlbumIds)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('link.includeSubAlbums', 'is not', null),
            eb.exists(
              eb
                .selectFrom('album as root')
                .innerJoin('album_user as root_owner', 'root_owner.albumId', 'root.id')
                .whereRef('root.id', '=', 'link.linkedAlbumId')
                .whereRef('root_owner.userId', '=', 'link.linkedById')
                .where('root_owner.role', '=', AlbumUserRole.Owner)
                .where('root.deletedAt', 'is', null)
                .where('root.isLocked', '=', false),
            ),
          ]),
          eb.exists(
            eb
              .selectFrom('album_asset as space_asset')
              .whereRef('space_asset.assetId', '=', 'asset.id')
              .whereRef('space_asset.albumId', '=', 'link.albumId'),
          ),
        ]),
      )
      .where('asset.deletedAt', 'is', null)
      .select(['link.albumId as spaceId', 'link.linkedAlbumId as albumId'])
      .select(sql<number>`count(distinct asset.id)::int`.as('assetCount'))
      .select(
        sql<
          string | null
        >`encode(substring(max(set_byte(timestamptz_send("asset"."fileCreatedAt"), 0, get_byte(timestamptz_send("asset"."fileCreatedAt"), 0) # 128) || uuid_send("asset"."id")) from 9 for 16), 'hex')::uuid`.as(
          'thumbnailAssetId',
        ),
      )
      .groupBy(['link.albumId', 'link.linkedAlbumId'])
      .execute();
  }

  async getLinkedAlbumCounts(
    spaceId: string,
    linkedAlbumIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<SharedSpaceLinkedAlbumCount[]> {
    if (linkedAlbumIds.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset as linked_asset', 'linked_asset.assetId', 'asset.id')
      .innerJoin('shared_space_album as link', (join) =>
        join.on(
          sql<boolean>`linked_asset."albumId" in ${sharedAlbumIds(
            sql.ref('link.linkedAlbumId'),
            sql.ref('link.linkedById'),
            sql<boolean>`coalesce(link."includeSubAlbums", false)`,
          )}`,
        ),
      )
      .where('link.albumId', '=', spaceId)
      .where('link.linkedAlbumId', 'in', linkedAlbumIds)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('link.includeSubAlbums', 'is not', null),
            eb.exists(
              eb
                .selectFrom('album as root')
                .innerJoin('album_user as root_owner', 'root_owner.albumId', 'root.id')
                .whereRef('root.id', '=', 'link.linkedAlbumId')
                .whereRef('root_owner.userId', '=', 'link.linkedById')
                .where('root_owner.role', '=', AlbumUserRole.Owner)
                .where('root.deletedAt', 'is', null)
                .where('root.isLocked', '=', false),
            ),
          ]),
          eb.exists(
            eb
              .selectFrom('album_asset as space_asset')
              .whereRef('space_asset.assetId', '=', 'asset.id')
              .where('space_asset.albumId', '=', spaceId),
          ),
        ]),
      )
      .where('asset.deletedAt', 'is', null)
      .select('link.linkedAlbumId as albumId')
      .select(sql<number>`count(distinct asset.id)::int`.as('assetCount'))
      .select(
        sql<
          string | null
        >`encode(substring(max(set_byte(timestamptz_send("asset"."fileCreatedAt"), 0, get_byte(timestamptz_send("asset"."fileCreatedAt"), 0) # 128) || uuid_send("asset"."id")) from 9 for 16), 'hex')::uuid`.as(
          'thumbnailAssetId',
        ),
      )
      .groupBy('link.linkedAlbumId')
      .execute();
  }

  async getLinkedPeople(spaceId: string, forSync = false): Promise<SharedSpacePersonLink[]> {
    return this.db
      .selectFrom('shared_space_person as link')
      .innerJoin('person', (join) =>
        join
          .onRef('person.ownerId', '=', 'link.personOwnerId')
          .onRef('person.personGroupId', '=', 'link.personGroupId'),
      )
      .where('link.albumId', '=', spaceId)
      .$if(forSync, (qb) =>
        qb
          .innerJoin('user as publisher', 'publisher.id', 'link.personOwnerId')
          .where('publisher.deletedAt', 'is', null),
      )
      .select([
        'link.id as id',
        'link.albumId as albumId',
        'link.personOwnerId as personOwnerId',
        'link.personGroupId as personGroupId',
        'link.name as name',
        'link.createdAt as createdAt',
      ])
      .select((eb) =>
        eb
          .selectFrom('asset')
          .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
          .whereRef('asset.id', '=', 'link.coverAssetId')
          .whereRef('album_asset.albumId', '=', 'link.albumId')
          .where('asset.deletedAt', 'is', null)
          .$call(withDefaultVisibility)
          .$call((inner) => withHiddenContentFilter(inner, { excludeNsfw: true, ...everyOwnersRules }))
          .select('asset.id')
          .as('coverAssetId'),
      )
      .orderBy('link.name', 'asc')
      .orderBy('link.createdAt', 'asc')
      .execute();
  }

  async getLinkedPerson(id: string): Promise<SharedSpacePersonLink | undefined> {
    return this.db
      .selectFrom('shared_space_person')
      .select(['id', 'albumId', 'personOwnerId', 'personGroupId', 'name', 'coverAssetId', 'createdAt'])
      .where('id', '=', id)
      .executeTakeFirst();
  }

  async createLinkedPerson(link: Insertable<SharedSpacePersonTable>): Promise<SharedSpacePersonLink> {
    return this.db
      .insertInto('shared_space_person')
      .values(link)
      .onConflict((conflict) =>
        conflict.columns(['albumId', 'personOwnerId', 'personGroupId']).doUpdateSet({
          name: link.name ?? '',
          coverAssetId: link.coverAssetId ?? null,
        }),
      )
      .returning(['id', 'albumId', 'personOwnerId', 'personGroupId', 'name', 'coverAssetId', 'createdAt'])
      .executeTakeFirstOrThrow();
  }

  async deleteLinkedPerson(id: string): Promise<void> {
    await this.db.deleteFrom('shared_space_person').where('id', '=', id).execute();
  }

  async renameLinkedPerson(id: string, name: string): Promise<void> {
    await this.db.updateTable('shared_space_person').set({ name }).where('id', '=', id).execute();
  }

  async createSpaceChange(change: Insertable<SharedSpaceChangeTable>): Promise<SpaceChangeRow> {
    const { rows } = await sql<SpaceChangeRow>`
      insert into shared_space_change ("albumId", "actorId", "assetId", "personLinkId", before, after, "undoOfId")
      values (${change.albumId}, ${change.actorId ?? null}, ${change.assetId ?? null}, ${change.personLinkId ?? null},
        ${JSON.stringify(change.before)}::text::jsonb, ${JSON.stringify(change.after)}::text::jsonb, ${change.undoOfId ?? null})
      returning *
    `.execute(this.db);
    return rows[0];
  }

  async getSpaceChange(id: string): Promise<SpaceChangeRow | undefined> {
    const { rows } = await sql<SpaceChangeRow>`
      select * from shared_space_change where id = ${id}
    `.execute(this.db);
    return rows[0];
  }

  async getSpaceChanges(spaceId: string, { assetId, take }: { assetId?: string; take: number }) {
    const assetClause = assetId === undefined ? sql`` : sql`and "assetId" = ${assetId}`;
    const { rows } = await sql<SpaceChangeRow>`
      select * from shared_space_change
      where "albumId" = ${spaceId} ${assetClause}
      order by "createdAt" desc, id desc
      limit ${take}
    `.execute(this.db);
    return rows;
  }

  async getUndoneChangeIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ undoOfId: string }>`
      select "undoOfId" from shared_space_change where "undoOfId" = any(${ids}::uuid[])
    `.execute(this.db);
    return new Set(rows.map(({ undoOfId }) => undoOfId));
  }

  async getLinkedPersonCounts(
    spaceId: string,
    personGroupIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<{ personGroupId: string; assetCount: number }[]> {
    if (personGroupIds.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('asset_face', 'asset_face.assetId', 'asset.id')
      .where('album_asset.albumId', '=', spaceId)
      .where('asset.deletedAt', 'is', null)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset_face.personGroupId', 'in', personGroupIds)
      .select((eb) => sql<string>`${eb.ref('asset_face.personGroupId')}`.as('personGroupId'))
      .select((eb) => sql<number>`count(distinct ${eb.ref('asset.id')})::int`.as('assetCount'))
      .groupBy('asset_face.personGroupId')
      .execute();
  }

  async getLinkedPersonCoverAssetId(
    spaceId: string,
    personGroupId: string,
    options: HiddenContentQueryOptions = {},
  ): Promise<string | null> {
    const match = await this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('asset_face', 'asset_face.assetId', 'asset.id')
      .where('album_asset.albumId', '=', spaceId)
      .where('asset.deletedAt', 'is', null)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset_face.personGroupId', '=', personGroupId)
      .select('asset.id as id')
      .orderBy('asset.fileCreatedAt', 'desc')
      .limit(1)
      .executeTakeFirst();

    return match?.id ?? null;
  }

  async getSpacePersonCandidates(
    spaceId: string,
    ownerId: string,
    options: HiddenContentQueryOptions = {},
  ): Promise<SharedSpacePersonCandidate[]> {
    return this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('asset_face', 'asset_face.assetId', 'asset.id')
      .innerJoin('person', (join) =>
        join.onRef('person.personGroupId', '=', 'asset_face.personGroupId').on('person.ownerId', '=', ownerId),
      )
      .where('album_asset.albumId', '=', spaceId)
      .where('asset.deletedAt', 'is', null)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('person.isHidden', '=', false)
      .select([
        'person.personGroupId as personGroupId',
        'person.name as name',
        'person.thumbnailPath as thumbnailPath',
        'person.isHidden as isHidden',
        'person.isFavorite as isFavorite',
        'person.color as color',
        'person.birthDate as birthDate',
        'person.updatedAt as updatedAt',
      ])
      .select((eb) => sql<number>`count(distinct ${eb.ref('asset.id')})::int`.as('assetCount'))
      .groupBy([
        'person.personGroupId',
        'person.name',
        'person.thumbnailPath',
        'person.isHidden',
        'person.isFavorite',
        'person.color',
        'person.birthDate',
        'person.updatedAt',
      ])
      .orderBy('assetCount', 'desc')
      .orderBy('person.name', 'asc')
      .execute() as Promise<SharedSpacePersonCandidate[]>;
  }

  async getSpaceVisit({ albumId, userId }: AlbumPermissionId): Promise<SharedSpaceVisit | undefined> {
    return this.db
      .selectFrom('shared_space_visit')
      .select(['albumId', 'userId', 'lastSeenAt'])
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
  }

  async setSpaceVisit({ albumId, userId }: AlbumPermissionId, lastSeenAt: Date): Promise<void> {
    await this.db
      .insertInto('shared_space_visit')
      .values({ albumId, userId, lastSeenAt })
      .onConflict((conflict) =>
        conflict.columns(['albumId', 'userId']).doUpdateSet({
          lastSeenAt: sql<Date>`greatest(shared_space_visit."lastSeenAt", excluded."lastSeenAt")`,
        }),
      )
      .execute();
  }

  async getSpaceNewAssetCount(
    spaceId: string,
    args: { since?: Date; viewerId: string },
    options: HiddenContentQueryOptions = {},
  ): Promise<number> {
    const row = await this.selectSpaceNewAssets(spaceId, args, options)
      .select((eb) => sql<number>`count(distinct ${eb.ref('asset.id')})::int`.as('assetCount'))
      .executeTakeFirst();
    return row?.assetCount ?? 0;
  }

  async getSpaceNewAssetIds(
    spaceId: string,
    args: { since?: Date; viewerId: string; take: number },
    options: HiddenContentQueryOptions = {},
  ): Promise<string[]> {
    const rows = await this.selectSpaceNewAssets(spaceId, args, options)
      .select('asset.id as id')
      .distinct()
      .orderBy('asset.id', 'asc')
      .limit(args.take)
      .execute();
    return rows.map(({ id }) => id);
  }

  async getUnseenCount(viewerId: string, options: HiddenContentQueryOptions): Promise<number> {
    const unseenAssets = this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album_asset.albumId').on('album_user.userId', '=', viewerId),
      )
      .innerJoin('album', 'album.id', 'album_asset.albumId')
      .leftJoin('shared_space_visit as visit', (join) =>
        join.onRef('visit.albumId', '=', 'album_asset.albumId').on('visit.userId', '=', viewerId),
      )
      .where('album.kind', '=', AlbumKind.Space)
      .where('album.deletedAt', 'is', null)
      .where('asset.deletedAt', 'is', null)
      .where(contributedBySomeoneElse(viewerId))
      .where(sql<boolean>`(visit."lastSeenAt" is null or album_asset."createdAt" > visit."lastSeenAt")`)
      .select(sql<number>`count(*)`.as('count'));

    const hiddenPredicate = hiddenContentOrOthersRules(options, 'asset');
    const unseenComments = this.db
      .selectFrom('shared_space_event as event')
      .innerJoin('activity', 'activity.id', 'event.activityId')
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'event.albumId').on('album_user.userId', '=', viewerId),
      )
      .innerJoin('album', 'album.id', 'event.albumId')
      .leftJoin('shared_space_visit as visit', (join) =>
        join.onRef('visit.albumId', '=', 'event.albumId').on('visit.userId', '=', viewerId),
      )
      .leftJoin('asset', 'asset.id', 'activity.assetId')
      .where('album.kind', '=', AlbumKind.Space)
      .where('album.deletedAt', 'is', null)
      .where('event.type', 'in', [SharedSpaceEventType.Comment, SharedSpaceEventType.Reply])
      .where(sql<boolean>`event."actorId" is distinct from ${asUuid(viewerId)}`)
      .where(sql<boolean>`(visit."lastSeenAt" is null or event."createdAt" > visit."lastSeenAt")`)
      .where(
        sql<boolean>`(activity."assetId" is null or (
          asset."deletedAt" is null
          and ${isDefaultVisible('asset')}
          ${hiddenPredicate ? sql`and not ${hiddenPredicate}` : sql``}
        ))`,
      )
      .select(sql<number>`count(*)`.as('count'));

    const { rows } = await sql<{ count: number }>`
      select (${unseenAssets})::int + (${unseenComments})::int as count
    `.execute(this.db);

    return rows[0]?.count ?? 0;
  }

  async createSpaceEvent(event: Insertable<SharedSpaceEventTable>): Promise<void> {
    await this.db.insertInto('shared_space_event').values(event).execute();
  }

  async getSpaceEvents(
    spaceId: string,
    bounds: { before?: Date; since?: Date; from?: Date; take: number },
  ): Promise<SharedSpaceEvent[]> {
    const { before, since, from, take } = bounds;
    return this.db
      .selectFrom('shared_space_event as event')
      .leftJoin('activity', 'activity.id', 'event.activityId')
      .leftJoin('household_remote_author as remote_author', 'remote_author.id', 'activity.remoteAuthorId')
      .select([
        'event.id',
        'event.albumId',
        'event.actorId',
        'event.type',
        'event.targetUserId',
        'event.activityId',
        'event.assetIds',
        'event.subject',
        'event.createdAt',
        'activity.assetId as activityAssetId',
        'activity.comment as activityComment',
        'remote_author.id as remoteAuthorId',
        'remote_author.displayName as remoteAuthorName',
      ])
      .where('event.albumId', '=', spaceId)
      .$if(before !== undefined, (qb) => qb.where('event.createdAt', '<', before!))
      .$if(since !== undefined, (qb) => qb.where('event.createdAt', '>', since!))
      .$if(from !== undefined, (qb) => qb.where('event.createdAt', '>=', from!))
      .orderBy('event.createdAt', 'desc')
      .orderBy('event.id', 'desc')
      .limit(take)
      .execute();
  }

  async filterVisibleSpaceAssetIds(
    spaceId: string,
    assetIds: string[],
    options: HiddenContentQueryOptions,
    { inSpace }: { inSpace: boolean },
  ): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }

    const rows = await this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .select('asset.id')
      .where('asset.id', 'in', assetIds)
      .where('asset.deletedAt', 'is', null)
      .$if(inSpace, (qb) =>
        qb.where((eb) =>
          eb.exists(
            eb
              .selectFrom('album_asset')
              .select('album_asset.assetId')
              .whereRef('album_asset.assetId', '=', 'asset.id')
              .where('album_asset.albumId', '=', spaceId),
          ),
        ),
      )
      .execute();

    return new Set(rows.map(({ id }) => id));
  }

  async createMentions(activityId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.db
      .insertInto('shared_space_mention')
      .values(userIds.map((userId) => ({ activityId, userId })))
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  async deleteMentions(activityId: string): Promise<void> {
    await this.db.deleteFrom('shared_space_mention').where('activityId', '=', activityId).execute();
  }

  async getMentions(activityIds: string[]): Promise<SharedSpaceMention[]> {
    if (activityIds.length === 0) {
      return [];
    }
    return this.db
      .selectFrom('shared_space_mention')
      .select(['activityId', 'userId'])
      .where('activityId', 'in', activityIds)
      .execute();
  }

  async createCommentThread(thread: Insertable<SharedSpaceCommentThreadTable>): Promise<void> {
    await this.db.insertInto('shared_space_comment_thread').values(thread).execute();
  }

  async getCommentParents(activityIds: string[]): Promise<SharedSpaceCommentThread[]> {
    if (activityIds.length === 0) {
      return [];
    }
    return this.db
      .selectFrom('shared_space_comment_thread')
      .select(['activityId', 'parentActivityId'])
      .where('activityId', 'in', activityIds)
      .execute();
  }

  async getCommentReplies(parentActivityIds: string[]): Promise<SharedSpaceCommentThread[]> {
    if (parentActivityIds.length === 0) {
      return [];
    }
    return this.db
      .selectFrom('shared_space_comment_thread')
      .select(['activityId', 'parentActivityId'])
      .where('parentActivityId', 'in', parentActivityIds)
      .execute();
  }

  async deleteCommentWithReplies(activityId: string): Promise<string[]> {
    const deleted = await this.db
      .deleteFrom('activity')
      .where((eb) =>
        eb.or([
          eb('activity.id', '=', activityId),
          eb(
            'activity.id',
            'in',
            eb
              .selectFrom('shared_space_comment_thread')
              .select('shared_space_comment_thread.activityId')
              .where('shared_space_comment_thread.parentActivityId', '=', activityId),
          ),
        ]),
      )
      .returning('activity.id')
      .execute();
    return deleted.map(({ id }) => id);
  }

  getUserGroups(memberId?: string): Promise<UserGroup[]> {
    return this.groupDb
      .selectFrom('user_group')
      .select(USER_GROUP_COLUMNS)
      .$if(Boolean(memberId), (qb) =>
        qb.where((eb) =>
          eb.exists(
            eb
              .selectFrom('user_group_member')
              .whereRef('user_group_member.groupId', '=', 'user_group.id')
              .where('user_group_member.userId', '=', asUuid(memberId!)),
          ),
        ),
      )
      .orderBy('name')
      .execute() as Promise<UserGroup[]>;
  }

  getUserGroup(id: string): Promise<UserGroup | undefined> {
    return this.groupDb
      .selectFrom('user_group')
      .select(USER_GROUP_COLUMNS)
      .where('id', '=', asUuid(id))
      .executeTakeFirst() as Promise<UserGroup | undefined>;
  }

  createUserGroup(group: Insertable<UserGroupTable>, userIds: string[] = []): Promise<UserGroup> {
    return this.groupDb.transaction().execute(async (tx) => {
      const inserted = (await tx
        .insertInto('user_group')
        .values(group)
        .returning(USER_GROUP_COLUMNS)
        .executeTakeFirstOrThrow()) as UserGroup;

      if (userIds.length > 0) {
        await tx
          .insertInto('user_group_member')
          .values([...new Set(userIds)].map((userId) => ({ groupId: inserted.id, userId })))
          .execute();
      }
      return inserted;
    });
  }

  updateUserGroup(id: string, group: Updateable<UserGroupTable>): Promise<UserGroup | undefined> {
    return this.groupDb
      .updateTable('user_group')
      .set({ ...group, updatedAt: sql`now()` })
      .where('id', '=', asUuid(id))
      .returning(USER_GROUP_COLUMNS)
      .executeTakeFirst() as Promise<UserGroup | undefined>;
  }

  deleteUserGroup(id: string): Promise<boolean> {
    return this.groupDb.transaction().execute(async (tx) => {
      const existing = await tx
        .selectFrom('user_group')
        .select('id')
        .where('id', '=', asUuid(id))
        .forUpdate()
        .executeTakeFirst();

      if (!existing) {
        return true;
      }

      const activeGrant = await tx
        .selectFrom('album_group_grant')
        .select('albumId')
        .where('groupId', '=', asUuid(id))
        .limit(1)
        .executeTakeFirst();

      if (activeGrant) {
        return false;
      }

      await tx.deleteFrom('user_group').where('id', '=', asUuid(id)).execute();
      return true;
    });
  }

  getUserGroupMembers(groupIds: string[]): Promise<{ groupId: string; userId: string; name: string }[]> {
    if (groupIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.groupDb
      .selectFrom('user_group_member')
      .innerJoin('user', 'user.id', 'user_group_member.userId')
      .select(['user_group_member.groupId', 'user_group_member.userId', 'user.name'])
      .where('user_group_member.groupId', 'in', groupIds)
      .where('user.deletedAt', 'is', null)
      .orderBy('user.name')
      .execute();
  }

  async isUserGroupMember(groupId: string, userId: string): Promise<boolean> {
    const match = await this.groupDb
      .selectFrom('user_group_member')
      .select('userId')
      .where('groupId', '=', asUuid(groupId))
      .where('userId', '=', asUuid(userId))
      .executeTakeFirst();
    return match !== undefined;
  }

  async addUserGroupMembers(groupId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.groupDb
      .insertInto('user_group_member')
      .values(userIds.map((userId) => ({ groupId, userId })))
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  async removeUserGroupMembers(groupId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.groupDb
      .deleteFrom('user_group_member')
      .where('groupId', '=', asUuid(groupId))
      .where('userId', 'in', userIds)
      .execute();
  }

  getGroupGrants(filter: { groupIds?: string[]; albumIds?: string[] }): Promise<UserGroupGrant[]> {
    if (filter.groupIds?.length === 0 || filter.albumIds?.length === 0) {
      return Promise.resolve([]);
    }
    return this.groupDb
      .selectFrom('album_group_grant')
      .innerJoin('user_group', 'user_group.id', 'album_group_grant.groupId')
      .innerJoin('album', 'album.id', 'album_group_grant.albumId')
      .leftJoin('user as sharedBy', 'sharedBy.id', 'album_group_grant.createdById')
      .select([
        'album_group_grant.albumId',
        'album_group_grant.groupId',
        'user_group.name as groupName',
        'user_group.color as groupColor',
        'album_group_grant.role',
        'album.albumName as albumName',
        'album.kind as albumKind',
        'album.albumThumbnailAssetId as albumThumbnailAssetId',
        'sharedBy.name as sharedByName',
      ])
      .where('album.deletedAt', 'is', null)
      .$if(Boolean(filter.groupIds), (qb) => qb.where('album_group_grant.groupId', 'in', filter.groupIds!))
      .$if(Boolean(filter.albumIds), (qb) => qb.where('album_group_grant.albumId', 'in', filter.albumIds!))
      .orderBy('user_group.name')
      .execute() as Promise<UserGroupGrant[]>;
  }

  async upsertGroupGrant(grant: Insertable<AlbumGroupGrantTable>): Promise<void> {
    await this.groupDb
      .insertInto('album_group_grant')
      .values(grant)
      .onConflict((conflict) => conflict.columns(['albumId', 'groupId']).doUpdateSet({ role: grant.role }))
      .execute();
  }

  async deleteGroupGrant(albumId: string, groupId: string): Promise<void> {
    await this.groupDb
      .deleteFrom('album_group_grant')
      .where('albumId', '=', asUuid(albumId))
      .where('groupId', '=', asUuid(groupId))
      .execute();
  }

  async getGroupSourcedUserIds(albumId: string): Promise<string[]> {
    const rows = await this.groupDb
      .selectFrom('album_user_source')
      .select('album_user_source.userId')
      .where('album_user_source.albumId', '=', asUuid(albumId))
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('album_user')
              .whereRef('album_user.albumId', '=', 'album_user_source.albumId')
              .whereRef('album_user.userId', '=', 'album_user_source.userId'),
          ),
          eb.exists(
            eb
              .selectFrom('shared_space_invite')
              .whereRef('shared_space_invite.albumId', '=', 'album_user_source.albumId')
              .whereRef('shared_space_invite.userId', '=', 'album_user_source.userId'),
          ),
        ]),
      )
      .execute();
    return rows.map(({ userId }) => userId);
  }

  /**
   * FL-2315: everyone but the owner who has the album or a pending invitation to the space, however they got
   * it: a group shared with people who already had the album lists them too.
   */
  private async getNonOwnerAccessUserIds(albumId: string): Promise<string[]> {
    const rows = await this.groupDb
      .selectFrom('album_user')
      .select('album_user.userId')
      .where('album_user.albumId', '=', asUuid(albumId))
      .where('album_user.role', '!=', AlbumUserRole.Owner)
      .union((eb) =>
        eb
          .selectFrom('shared_space_invite')
          .select('shared_space_invite.userId')
          .where('shared_space_invite.albumId', '=', asUuid(albumId)),
      )
      .execute();
    return rows.map(({ userId }) => userId);
  }

  async getAlbumGroups(albumId: string): Promise<AlbumGroupResponseDto[]> {
    const grants = await this.getGroupGrants({ albumIds: [albumId] });
    if (grants.length === 0) {
      return [];
    }

    const sourcedSet = new Set(await this.getGroupSourcedUserIds(albumId));
    const withAccess = new Set(await this.getNonOwnerAccessUserIds(albumId));
    const memberRows = await this.getUserGroupMembers(grants.map(({ groupId }) => groupId));
    const membersOf = (groupId: string, has: Set<string>) =>
      memberRows.filter((row) => row.groupId === groupId && has.has(row.userId)).map(({ userId }) => userId);

    return grants.map((grant) => ({
      id: grant.groupId,
      name: grant.groupName,
      color: grant.groupColor,
      role: grant.role,
      userIds: membersOf(grant.groupId, sourcedSet),
      memberUserIds: membersOf(grant.groupId, withAccess),
    }));
  }

  async shareDirectly({
    albumId,
    userId,
    role,
    invitedById,
    space,
    includeSubAlbums,
  }: AlbumPermissionId & {
    role: AlbumUserRole;
    invitedById: string;
    space: boolean;
    includeSubAlbums?: boolean;
  }): Promise<{ result: 'added' | 'changed' | 'unchanged'; subAlbums: SubAlbumAccessChange[] }> {
    return this.groupDb.transaction().execute(async (tx) => {
      const mainTx = tx as unknown as Kysely<DB>;
      await lockAlbumHierarchy(mainTx);
      const outcome = await this.applyDirectShare(tx, { albumId, userId, role, invitedById, space });
      await this.updateSubtreeFlag(mainTx, { albumId, userId }, space ? undefined : includeSubAlbums);
      const subAlbums = space ? [] : await reconcileSubAlbumAccess(mainTx, albumId);
      return { result: outcome, subAlbums };
    });
  }

  reconcileGroupAccess(
    albumId: string,
    invitedById: string | null,
    removeGroupId?: string,
  ): Promise<GroupAccessChange> {
    return this.groupDb.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx as unknown as Kysely<DB>);

      const albumRow = await tx
        .selectFrom('album')
        .select('kind')
        .where('id', '=', asUuid(albumId))
        .forUpdate()
        .executeTakeFirst();

      const diff: GroupAccessChange = { added: [], removed: [], changed: [] };
      if (!albumRow) {
        return diff;
      }

      const isSpace = albumRow.kind === AlbumKind.Space;
      if (removeGroupId) {
        await tx
          .deleteFrom('album_group_grant')
          .where('albumId', '=', asUuid(albumId))
          .where('groupId', '=', asUuid(removeGroupId))
          .execute();
      }

      const desiredRoles = await this.computeDesiredGroupRoles(tx, albumId);
      const [sourcedRows, memberRows, inviteRows] = await Promise.all([
        tx.selectFrom('album_user_source').select('userId').where('albumId', '=', asUuid(albumId)).execute(),
        tx.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', asUuid(albumId)).execute(),
        tx.selectFrom('shared_space_invite').select('userId').where('albumId', '=', asUuid(albumId)).execute(),
      ]);

      const sourcedUsers = new Set(sourcedRows.map(({ userId }) => userId));
      const existingMembers = new Map(memberRows.map(({ userId, role }) => [userId, role]));
      const pendingInvites = new Set(inviteRows.map(({ userId }) => userId));

      for (const [userId, role] of desiredRoles) {
        if (sourcedUsers.has(userId)) {
          const currentRole = existingMembers.get(userId);
          if (currentRole !== undefined && currentRole !== role && currentRole !== AlbumUserRole.Owner) {
            await tx
              .updateTable('album_user')
              .set({ role })
              .where('albumId', '=', asUuid(albumId))
              .where('userId', '=', asUuid(userId))
              .execute();
            diff.changed.push({ userId, role });
          }

          if (pendingInvites.has(userId)) {
            await tx
              .updateTable('shared_space_invite')
              .set({ role })
              .where('albumId', '=', asUuid(albumId))
              .where('userId', '=', asUuid(userId))
              .execute();
          }
          continue;
        }

        if (existingMembers.has(userId) || pendingInvites.has(userId)) {
          continue;
        }

        if (isSpace) {
          await tx.insertInto('shared_space_invite').values({ albumId, userId, role, invitedById }).execute();
        } else {
          await tx.insertInto('album_user').values({ albumId, userId, role }).execute();
        }
        await tx.insertInto('album_user_source').values({ albumId, userId }).execute();
        diff.added.push({ userId, role });
      }

      const staleSourcedUsers = [...sourcedUsers].filter((userId) => !desiredRoles.has(userId));
      if (staleSourcedUsers.length > 0) {
        const clearedSourceIds = (
          await tx
            .deleteFrom('album_user_source')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', staleSourcedUsers)
            .returning('userId')
            .execute()
        ).map(({ userId }) => userId);

        if (clearedSourceIds.length > 0) {
          await tx
            .deleteFrom('shared_space_invite')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', clearedSourceIds)
            .execute();

          const deletedMembers = await tx
            .deleteFrom('album_user')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', clearedSourceIds)
            .where('role', '!=', AlbumUserRole.Owner)
            .returning('userId')
            .execute();
          diff.removed = deletedMembers.map(({ userId }) => userId);
        }

        if (diff.removed.length > 0) {
          await tx
            .deleteFrom('shared_link')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', diff.removed)
            .execute();

          if (isSpace) {
            await tx
              .insertInto('shared_space_event')
              .values(
                diff.removed.map((targetUserId) => ({
                  albumId,
                  actorId: invitedById,
                  type: SharedSpaceEventType.MemberRemoved,
                  targetUserId,
                })),
              )
              .execute();
          }
        }
      }

      await reconcileSubAlbumAccess(tx as unknown as Kysely<DB>, albumId);
      return diff;
    });
  }

  private get groupDb(): Kysely<UserGroupDB> {
    return this.db as unknown as Kysely<UserGroupDB>;
  }

  private async clearInheritedFlag(tx: Kysely<DB>, { userId, albumId }: AlbumPermissionId): Promise<boolean> {
    const { numAffectedRows } = await sql`
      DELETE FROM album_user_inherited WHERE "albumId" = ${albumId}::uuid AND "userId" = ${userId}::uuid
    `.execute(tx);
    return (numAffectedRows ?? 0n) > 0n;
  }

  private async updateSubtreeFlag(
    tx: Kysely<DB>,
    { userId, albumId }: AlbumPermissionId,
    include?: boolean,
  ): Promise<void> {
    if (include === true) {
      await sql`
        INSERT INTO album_user_subtree ("albumId", "userId") VALUES (${albumId}::uuid, ${userId}::uuid)
        ON CONFLICT DO NOTHING
      `.execute(tx);
    } else if (include === false) {
      await sql`
        DELETE FROM album_user_subtree WHERE "albumId" = ${albumId}::uuid AND "userId" = ${userId}::uuid
      `.execute(tx);
    }
  }

  private selectSpaceNewAssets(
    spaceId: string,
    { since, viewerId }: { since?: Date; viewerId: string },
    options: HiddenContentQueryOptions = {},
  ) {
    return this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .where('album_asset.albumId', '=', spaceId)
      .where('asset.deletedAt', 'is', null)
      .where(contributedBySomeoneElse(viewerId))
      .$if(since !== undefined, (qb) => qb.where('album_asset.createdAt', '>', since!));
  }

  private async applyDirectShare(
    tx: Kysely<UserGroupDB>,
    {
      albumId,
      userId,
      role,
      invitedById,
      space,
    }: AlbumPermissionId & { role: AlbumUserRole; invitedById: string; space: boolean },
  ): Promise<'added' | 'changed' | 'unchanged'> {
    await tx.selectFrom('album').select('kind').where('id', '=', asUuid(albumId)).forUpdate().execute();

    const clearedGroupSource = await tx
      .deleteFrom('album_user_source')
      .where('albumId', '=', asUuid(albumId))
      .where('userId', '=', asUuid(userId))
      .returning('userId')
      .executeTakeFirst();

    const clearedInherited = await this.clearInheritedFlag(tx as unknown as Kysely<DB>, { albumId, userId });

    const existingMember = await tx
      .selectFrom('album_user')
      .select('role')
      .where('albumId', '=', asUuid(albumId))
      .where('userId', '=', asUuid(userId))
      .executeTakeFirst();

    if (existingMember) {
      const mayAdjustRole =
        (Boolean(clearedGroupSource) || clearedInherited) &&
        existingMember.role !== AlbumUserRole.Owner &&
        existingMember.role !== role;

      if (mayAdjustRole) {
        await tx
          .updateTable('album_user')
          .set({ role })
          .where('albumId', '=', asUuid(albumId))
          .where('userId', '=', asUuid(userId))
          .execute();
        return 'changed';
      }
      return 'unchanged';
    }

    if (space) {
      await tx
        .insertInto('shared_space_invite')
        .values({ albumId: asUuid(albumId), userId: asUuid(userId), role, invitedById: asUuid(invitedById) })
        .onConflict((conflict) =>
          conflict.columns(['albumId', 'userId']).doUpdateSet({ role, invitedById: asUuid(invitedById) }),
        )
        .execute();
    } else {
      await tx
        .insertInto('album_user')
        .values({ albumId: asUuid(albumId), userId: asUuid(userId), role })
        .execute();
    }

    return 'added';
  }

  private async computeDesiredGroupRoles(
    tx: Kysely<UserGroupDB>,
    albumId: string,
  ): Promise<Map<string, AlbumUserRole>> {
    const grantMembers = await tx
      .selectFrom('album_group_grant')
      .innerJoin('user_group_member', 'user_group_member.groupId', 'album_group_grant.groupId')
      .innerJoin('user', 'user.id', 'user_group_member.userId')
      .select(['user_group_member.userId', 'album_group_grant.role'])
      .where('album_group_grant.albumId', '=', asUuid(albumId))
      .where('user.deletedAt', 'is', null)
      .execute();

    const desired = new Map<string, AlbumUserRole>();
    for (const { userId, role } of grantMembers) {
      if (desired.get(userId) !== AlbumUserRole.Editor) {
        desired.set(userId, role);
      }
    }
    return desired;
  }
}
