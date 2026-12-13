import { BadRequestException, Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, type Selectable, type Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { AlbumGroupResponseDto } from 'src/dtos/user-group.dto.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AlbumKind, AlbumUserRole, SharedSpaceEventType } from 'src/enum.js';
import { lockAlbumHierarchy } from 'src/repositories/album.repository.js';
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

/**
 * FL-777: the household group tables, typed on their own. ponytail: kept out of `DB`, because more tables there take
 * the server over TypeScript's union limit (TS2590); move them into `DB` once that ceiling is dealt with.
 */
type UserGroupDB = Pick<
  DB,
  'album' | 'album_user' | 'shared_link' | 'shared_space_event' | 'shared_space_invite' | 'user'
> & {
  user_group: UserGroupTable;
  user_group_member: UserGroupMemberTable;
  album_group_grant: AlbumGroupGrantTable;
  album_user_source: AlbumUserSourceTable;
};
export type UserGroup = { id: string; name: string; color: string | null; createdAt: Date; updatedAt: Date };
export type UserGroupGrant = {
  albumId: string;
  groupId: string;
  groupName: string;
  groupColor: string | null;
  role: AlbumUserRole;
  albumName?: string;
  albumKind?: string;
};
/** What reconciling an album with its group grants changed. */
export type GroupAccessChange = {
  /** People given membership (an album) or an invitation (a space). */
  added: { userId: string; role: AlbumUserRole }[];
  /** People whose group-given membership ended. */
  removed: string[];
  /** Members whose group-given role changed. */
  changed: { userId: string; role: AlbumUserRole }[];
};

export type AlbumPermissionId = {
  albumId: string;
  userId: string;
};
/** The most recipient groups one person may keep (FL-55). */
export const RECIPIENT_GROUP_LIMIT = 100;
/**
 * A named recipient shortcut (FL-55): the owner's own saved list of people to invite together.
 * It grants nothing and is never shown to anyone but its owner.
 */
export type RecipientGroup = {
  id: string;
  ownerId: string;
  name: string;
  userIds: string[];
  createdAt: Date;
  updatedAt: Date;
};
/** A pending invitation to a shared space. It grants nothing until accepted. */
export type SharedSpaceInvite = {
  albumId: string;
  userId: string;
  role: AlbumUserRole;
  invitedById: string | null;
  createdAt: Date;
};
/** One album in a shared space. `includeSubAlbums` null: a link from before FL-2070, which shares nothing. */
export type SharedSpaceAlbumLink = {
  albumId: string;
  linkedAlbumId: string;
  linkedAlbumName: string;
  linkedAlbumIcon: string | null;
  linkedById: string | null;
  includeSubAlbums: boolean | null;
  createdAt: Date;
};
/** How much of an album in the space its members can see. */
export type SharedSpaceLinkedAlbumCount = {
  albumId: string;
  assetCount: number;
  thumbnailAssetId: string | null;
};
/**
 * One person a member linked into a shared space. `personOwnerId` and
 * `personGroupId` say whose person it is and are never sent to a client;
 * `name` and `coverAssetId` are the space's own identity for them.
 */
export type SharedSpacePersonLink = {
  id: string;
  albumId: string;
  personOwnerId: string;
  personGroupId: string;
  name: string;
  coverAssetId: string | null;
  createdAt: Date;
};
/** A person of the viewer's own, seen on assets that are in the space. */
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
/** One member's last-seen marker for one shared space. */
export type SharedSpaceVisit = {
  albumId: string;
  userId: string;
  lastSeenAt: Date;
};
/**
 * One stored feed event, as read back. `activityAssetId` and `activityComment`
 * come from the joined `activity` row of a comment or like event and are null
 * otherwise. Ids only: the service decides per viewer what may leave.
 */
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
  /** FL-1012: who wrote it when that is a person on another household's server. */
  remoteAuthorId?: string | null;
  remoteAuthorName?: string | null;
};
/** A member named in a comment. */
export type SharedSpaceMention = {
  activityId: string;
  userId: string;
};
/** A reply, and the top-level comment it answers. */
export type SharedSpaceCommentThread = {
  activityId: string;
  parentActivityId: string;
};
/**
 * Not the viewer's own addition. A copy received from a linked household is owned by its recipient, but somebody
 * else brought it; an item the recipient already held (`isCopy` false) stays theirs.
 */
const broughtByOthers = (viewerId: string) =>
  sql<boolean>`(asset."ownerId" <> ${asUuid(viewerId)} or exists (
    select 1 from household_origin origin
    where origin."localId" = asset.id and origin.kind = 'asset' and origin."userId" = ${asUuid(viewerId)} and origin."isCopy"
  ))`;

type SpaceChangeRow = Selectable<SharedSpaceChangeTable>;
@Injectable()
export class AlbumUserRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  /** FL-55: one owner's named recipient shortcuts, by name. */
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
  /** FL-55: a shortcut, only when `ownerId` owns it — anyone else's reads as not found. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getRecipientGroup(ownerId: string, id: string): Promise<RecipientGroup | undefined> {
    const { rows } = await sql<RecipientGroup>`
      SELECT id::text AS id, "ownerId"::text AS "ownerId", name, "userIds"::text[] AS "userIds", "createdAt", "updatedAt"
      FROM public.recipient_group
      WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid
    `.execute(this.db);
    return rows[0];
  }
  /**
   * FL-55: saves a named shortcut. Writes only the shortcut itself — never an album user, an
   * invitation or any other grant — through the fork-writer guard like every fork-owned table.
   */
  async createRecipientGroup(ownerId: string, name: string, userIds: string[]): Promise<RecipientGroup> {
    return this.db.transaction().execute(async (tx) => {
      // One owner's groups are counted under a per-owner lock, so two saves cannot both pass the cap.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`recipient_group:${ownerId}`}, 0))`.execute(tx);
      const { rows: counted } = await sql<{
        count: number;
      }>`
        SELECT count(*)::int AS count FROM public.recipient_group WHERE "ownerId" = ${ownerId}::uuid
      `.execute(tx);
      if ((counted[0]?.count ?? 0) >= RECIPIENT_GROUP_LIMIT) {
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
  /** FL-55: renames or re-lists an owner's shortcut; undefined when it is not theirs. */
  async updateRecipientGroup(
    ownerId: string,
    id: string,
    {
      name,
      userIds,
    }: {
      name?: string;
      userIds?: string[];
    },
  ): Promise<RecipientGroup | undefined> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<RecipientGroup>`
        UPDATE public.recipient_group
        SET name = coalesce(${name ?? null}::text, name),
            "userIds" = coalesce(${userIds ?? null}::uuid[], "userIds"),
            "updatedAt" = clock_timestamp()
        WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid
        RETURNING id::text AS id, "ownerId"::text AS "ownerId", name, "userIds"::text[] AS "userIds", "createdAt", "updatedAt"
      `.execute(tx);
      return rows[0];
    });
  }
  /**
   * FL-55: a deleted account leaves no recipient data behind — its own groups go, and it is taken
   * out of everyone else's. Skipped (never blocking the delete) while the fork schema is not
   * writable; reading a group already leaves out people who no longer exist.
   */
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
  /** FL-55: deletes an owner's shortcut; false when it is not theirs. Nobody's access changes. */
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
  /**
   * Set a member's role by hand, which makes the access direct (FL-2068). `includeSubAlbums` turns the share of the
   * sub-albums on or off; left out, it stays. Says whose access to sub-albums followed.
   */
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
      await this.makeDirect(tx, { userId, albumId });
      await this.setSubtree(tx, { userId, albumId }, includeSubAlbums);
      return reconcileSubAlbumAccess(tx, albumId);
    });
  }

  /** FL-2068: the access no longer follows a share of an album above. */
  private async makeDirect(tx: Kysely<DB>, { userId, albumId }: AlbumPermissionId): Promise<boolean> {
    const { numAffectedRows } = await sql`
      DELETE FROM album_user_inherited WHERE "albumId" = ${albumId}::uuid AND "userId" = ${userId}::uuid
    `.execute(tx);
    return (numAffectedRows ?? 0n) > 0n;
  }

  private async setSubtree(tx: Kysely<DB>, { userId, albumId }: AlbumPermissionId, include?: boolean): Promise<void> {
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

  /** FL-2068: the members whose share of this album also covers its sub-albums. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getSubtreeUserIds(albumId: string): Promise<string[]> {
    const { rows } = await sql<{ userId: string }>`
      SELECT "userId" FROM album_user_subtree WHERE "albumId" = ${albumId}::uuid ORDER BY "userId"
    `.execute(this.db);
    return rows.map(({ userId }) => userId);
  }

  /** FL-829: turn the space's items in this member's memories on or off; their role and access stay as they are. */
  async setIncludeInMemories({ userId, albumId }: AlbumPermissionId, includeInMemories: boolean): Promise<void> {
    await this.db
      .updateTable('album_user')
      .set({ includeInMemories })
      .where('userId', '=', userId)
      .where('albumId', '=', albumId)
      .execute();
  }

  /** FL-829: this member's own switch for the space's items in their memories; undefined when not a member. */
  async getIncludeInMemories(albumId: string, userId: string): Promise<boolean | undefined> {
    const row = await this.db
      .selectFrom('album_user')
      .select('includeInMemories')
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
    return row?.includeInMemories;
  }
  /**
   * FL-846: hands an album from its owner to another person in one transaction. The old owner stays on as an
   * editor; the new owner's membership is created or raised to owner. The album row is fenced first, and nothing
   * changes (false) when the album is gone or `fromUserId` no longer owns it, so two transfers never both win.
   */
  async transferOwnership(albumId: string, fromUserId: string, toUserId: string): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const album = await tx
        .selectFrom('album')
        .select('id')
        .where('id', '=', albumId)
        .where('deletedAt', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!album) {
        return false;
      }
      // Demoted first: an album has exactly one owner row (album_user_unique_owner).
      const demoted = await tx
        .updateTable('album_user')
        .set({ role: AlbumUserRole.Editor })
        .where('albumId', '=', albumId)
        .where('userId', '=', fromUserId)
        .where('role', '=', AlbumUserRole.Owner)
        .returning('userId')
        .executeTakeFirst();
      if (!demoted) {
        return false;
      }
      await tx
        .insertInto('album_user')
        .values({ albumId, userId: toUserId, role: AlbumUserRole.Owner })
        .onConflict((oc) => oc.columns(['albumId', 'userId']).doUpdateSet({ role: AlbumUserRole.Owner }))
        .execute();
      // FL-2068: both now hold the album itself, and what was shared below it belonged to the old owner
      for (const userId of [fromUserId, toUserId]) {
        await this.makeDirect(tx, { userId, albumId });
      }
      await this.setSubtree(tx, { userId: toUserId, albumId }, false);
      await reconcileSubAlbumAccess(tx, albumId);
      return true;
    });
  }
  /** Take someone out of an album, and out of the sub-albums they had only through it (FL-2068). */
  async delete({ userId, albumId }: AlbumPermissionId): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx.deleteFrom('album_user').where('userId', '=', userId).where('albumId', '=', albumId).execute();
      await this.setSubtree(tx, { userId, albumId }, false);
      return reconcileSubAlbumAccess(tx, albumId);
    });
  }
  /* ------------------------------------------------------------------ */
  /* Shared space invitations (FL-55)                                    */
  /*                                                                     */
  /* A pending invitation is deliberately not an `album_user` row: until */
  /* the recipient accepts they hold no membership at all, so no access  */
  /* check, listing, sync feed or activity rule can reach the space      */
  /* through it. Accepting is the only thing that creates membership.    */
  /* ------------------------------------------------------------------ */
  /** Create or replace the pending invitation for one person. */
  async createInvite(invite: Insertable<SharedSpaceInviteTable>): Promise<SharedSpaceInvite> {
    return this.db
      .insertInto('shared_space_invite')
      .values(invite)
      .onConflict((oc) =>
        oc.columns(['albumId', 'userId']).doUpdateSet({
          role: invite.role ?? AlbumUserRole.Editor,
          invitedById: invite.invitedById ?? null,
        }),
      )
      .returning(['albumId', 'userId', 'role', 'invitedById', 'createdAt'])
      .executeTakeFirstOrThrow();
  }
  async getInvite({ albumId, userId }: AlbumPermissionId): Promise<SharedSpaceInvite | undefined> {
    return this.db
      .selectFrom('shared_space_invite')
      .select(['albumId', 'userId', 'role', 'invitedById', 'createdAt'])
      .where('albumId', '=', albumId)
      .where('userId', '=', userId)
      .executeTakeFirst();
  }
  /** Every space this person has been invited to and has not answered. */
  async getInvitesForUser(userId: string): Promise<SharedSpaceInvite[]> {
    return this.db
      .selectFrom('shared_space_invite')
      .select(['albumId', 'userId', 'role', 'invitedById', 'createdAt'])
      .where('userId', '=', userId)
      .orderBy('createdAt', 'desc')
      .execute();
  }
  /** Who has been invited to a space and has not answered, for the owner's member list. */
  async getInvitesForAlbum(albumId: string): Promise<SharedSpaceInvite[]> {
    return this.db
      .selectFrom('shared_space_invite')
      .select(['albumId', 'userId', 'role', 'invitedById', 'createdAt'])
      .where('albumId', '=', albumId)
      .orderBy('createdAt', 'asc')
      .execute();
  }
  /** Join the space. Says whose access to its albums followed (FL-2070), or undefined without an invitation. */
  async acceptInvite({ albumId, userId }: AlbumPermissionId): Promise<SubAlbumAccessChange[] | undefined> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      // FL-777: the album lock group reconciliation takes, so the two never wait on each other
      await tx.selectFrom('album').select('id').where('id', '=', albumId).forUpdate().execute();
      const invite = await tx
        .deleteFrom('shared_space_invite')
        .where('albumId', '=', albumId)
        .where('userId', '=', userId)
        .returning(['role'])
        .executeTakeFirst();
      if (!invite) {
        return;
      }
      const member = await tx
        .insertInto('album_user')
        .values({ albumId, userId, role: invite.role })
        .onConflict((oc) => oc.columns(['albumId', 'userId']).doNothing())
        .returning('userId')
        .executeTakeFirst();
      if (member) {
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
  /* ------------------------------------------------------------------ */
  /* Shared space panels (FL-55)                                         */
  /*                                                                     */
  /* Albums and people linked into a space, and each member's last-seen  */
  /* marker. All three hang off an album exactly as `album_user` does,   */
  /* which is why they live here rather than in a repository of their    */
  /* own. Only an album its owner added widens what anybody may read     */
  /* (FL-2070); every other read below is confined to assets that are    */
  /* already in the space. Locked media (`withDefaultVisibility`) and    */
  /* media marked sensitive (`excludeNsfw`) are excluded before anything */
  /* is counted, named or shown.                                         */
  /* ------------------------------------------------------------------ */
  /**
   * The albums in one space, with just enough of each album to name it. Never a Locked one, nor one that has changed
   * hands since its owner added it.
   */
  async getLinkedAlbums(spaceId: string, forSync = false): Promise<SharedSpaceAlbumLink[]> {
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
      .where('link.albumId', '=', spaceId)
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
      .select([
        'link.albumId as albumId',
        'link.linkedAlbumId as linkedAlbumId',
        'album.albumName as linkedAlbumName',
        'album.icon as linkedAlbumIcon',
        'link.linkedById as linkedById',
        'link.includeSubAlbums as includeSubAlbums',
        'link.createdAt as createdAt',
      ])
      .orderBy('album.albumName', 'asc')
      .execute();
  }
  async getLinkedAlbum(albumId: string, linkedAlbumId: string): Promise<SharedSpaceAlbumLink | undefined> {
    return this.db
      .selectFrom('shared_space_album as link')
      .innerJoin('album', 'album.id', 'link.linkedAlbumId')
      .where('link.albumId', '=', albumId)
      .where('link.linkedAlbumId', '=', linkedAlbumId)
      .select([
        'link.albumId as albumId',
        'link.linkedAlbumId as linkedAlbumId',
        'album.albumName as linkedAlbumName',
        'album.icon as linkedAlbumIcon',
        'link.linkedById as linkedById',
        'link.includeSubAlbums as includeSubAlbums',
        'link.createdAt as createdAt',
      ])
      .executeTakeFirst();
  }
  /**
   * Put an album in a space, or change whether its sub-albums come along. The people in the space can view it from
   * then on. `includeSubAlbums` null is an app from before FL-2070, which was promised that a link shares nothing: a new
   * link only lists the album, and an existing one stays as it is. Says whose access changed.
   */
  async createLinkedAlbum(
    link: AlbumPermissionId & { linkedAlbumId: string; includeSubAlbums: boolean | null },
  ): Promise<SubAlbumAccessChange[]> {
    const { albumId, linkedAlbumId, userId: linkedById, includeSubAlbums } = link;
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      await tx
        .insertInto('shared_space_album')
        .values({ albumId, linkedAlbumId, linkedById, includeSubAlbums })
        .onConflict((oc) => {
          const existing = oc.columns(['albumId', 'linkedAlbumId']);
          return includeSubAlbums === null
            ? existing.doNothing()
            : existing.doUpdateSet({ linkedById, includeSubAlbums });
        })
        .execute();
      return reconcileSubAlbumAccess(tx, linkedAlbumId);
    });
  }
  /** Take an album out of a space, and the access the space gave to it. No album, item or direct share changes. */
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
  /**
   * How many items each album in the space shows its members, and which of them to use as the tile's picture: the
   * album's own, with its sub-albums' where they come along. For a link from before FL-2070, which shares nothing, only
   * what is also in the space itself, so it never becomes a way to look at an album nobody was given.
   */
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
          // checked again here: the album may have changed hands since the links were read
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
        sql<string | null>`(array_agg("asset"."id" order by "asset"."fileCreatedAt" desc))[1]`.as('thumbnailAssetId'),
      )
      .groupBy('link.linkedAlbumId')
      .execute();
  }
  /**
   * The people linked into one space.
   *
   * `person` is inner-joined so a link whose person has been deleted stops
   * appearing, but nothing of the person row is selected: the space's identity
   * for somebody is the link's own `name` and `coverAssetId`, never the
   * owner's private naming of their own faces.
   *
   * Recheck the stored cover against the space's visible assets on every read,
   * so a removed, trashed, Hidden, Locked or sensitive photo is no longer named.
   */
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
          .$call((query) => withHiddenContentFilter(query, { excludeNsfw: true, ...everyOwnersRules }))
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
  /** Link a person into a space, or rename the link this member already has. */
  async createLinkedPerson(link: Insertable<SharedSpacePersonTable>): Promise<SharedSpacePersonLink> {
    return this.db
      .insertInto('shared_space_person')
      .values(link)
      .onConflict((oc) =>
        oc.columns(['albumId', 'personOwnerId', 'personGroupId']).doUpdateSet({
          name: link.name ?? '',
          coverAssetId: link.coverAssetId ?? null,
        }),
      )
      .returning(['id', 'albumId', 'personOwnerId', 'personGroupId', 'name', 'coverAssetId', 'createdAt'])
      .executeTakeFirstOrThrow();
  }
  /** Remove the link and only the link: the person, their faces and the space stay as they are. */
  async deleteLinkedPerson(id: string): Promise<void> {
    await this.db.deleteFrom('shared_space_person').where('id', '=', id).execute();
  }
  /** FL-794: the space's own name for a linked person. The member's own person is never touched. */
  async renameLinkedPerson(id: string, name: string): Promise<void> {
    await this.db.updateTable('shared_space_person').set({ name }).where('id', '=', id).execute();
  }
  /* ------------------------------------------------------------------ */
  /* Detail changes and their undo (FL-794)                              */
  /* ------------------------------------------------------------------ */
  // shared_space_change is left out of the DB type, whose table union is at TypeScript's limit (TS2590),
  // so it is read and written with raw SQL.
  async createSpaceChange(change: Insertable<SharedSpaceChangeTable>): Promise<SpaceChangeRow> {
    const { rows } = await sql<SpaceChangeRow>`
      insert into shared_space_change ("albumId", "actorId", "assetId", "personLinkId", before, after, "undoOfId")
      values (${change.albumId}, ${change.actorId ?? null}, ${change.assetId ?? null}, ${change.personLinkId ?? null},
        ${JSON.stringify(change.before)}::text::jsonb, ${JSON.stringify(change.after)}::text::jsonb, ${change.undoOfId ?? null})
      returning *`.execute(this.db);
    return rows[0];
  }
  async getSpaceChange(id: string): Promise<SpaceChangeRow | undefined> {
    const { rows } = await sql<SpaceChangeRow>`select * from shared_space_change where id = ${id}`.execute(this.db);
    return rows[0];
  }
  /** The space's changes, newest first, optionally to one item only. */
  async getSpaceChanges(spaceId: string, { assetId, take }: { assetId?: string; take: number }) {
    const { rows } = await sql<SpaceChangeRow>`
      select * from shared_space_change
      where "albumId" = ${spaceId} ${assetId === undefined ? sql`` : sql`and "assetId" = ${assetId}`}
      order by "createdAt" desc, id desc
      limit ${take}`.execute(this.db);
    return rows;
  }
  /** Of these changes, the ones a later change has undone. */
  async getUndoneChangeIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ undoOfId: string }>`
      select "undoOfId" from shared_space_change where "undoOfId" = any(${ids}::uuid[])`.execute(this.db);
    return new Set(rows.map(({ undoOfId }) => undoOfId));
  }
  /** How many of the space's visible assets show each linked person. */
  async getLinkedPersonCounts(
    spaceId: string,
    personGroupIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<
    {
      personGroupId: string;
      assetCount: number;
    }[]
  > {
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
  /**
   * The picture the space shows for a person it has just been given: the most
   * recent asset that is already in the space and shows them. Never the
   * person's own thumbnail, which belongs to their owner alone.
   */
  async getLinkedPersonCoverAssetId(
    spaceId: string,
    personGroupId: string,
    options: HiddenContentQueryOptions = {},
  ): Promise<string | null> {
    const row = await this.db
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
    return row?.id ?? null;
  }
  /**
   * The people the viewer could offer to link: their OWN people, seen on assets
   * that are in the space.
   *
   * `person.ownerId = ownerId` is the whole privacy argument for the people
   * panel. Every person row returned here belongs to the person asking, so
   * nothing is disclosed about how anybody else has named their own faces.
   * Publishing one into the space is the separate, deliberate act of making a
   * link, which carries a name of its own.
   */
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
  /** Move this member's marker forward. Nobody else's marker changes. */
  async setSpaceVisit({ albumId, userId }: AlbumPermissionId, lastSeenAt: Date): Promise<void> {
    await this.db
      .insertInto('shared_space_visit')
      .values({ albumId, userId, lastSeenAt })
      .onConflict((oc) =>
        oc.columns(['albumId', 'userId']).doUpdateSet({
          lastSeenAt: sql<Date>`greatest(shared_space_visit."lastSeenAt", excluded."lastSeenAt")`,
        }),
      )
      .execute();
  }
  /**
   * What has arrived in the space since a moment, for one member.
   *
   * `since` of `undefined` means this member has never marked the space seen,
   * so everything in it is new to them. Their own additions are left out —
   * "new since your last visit" is about what other people brought — and the
   * same exclusions as every other space read apply before anything is counted.
   */
  private spaceNewAssetsQuery(
    spaceId: string,
    {
      since,
      viewerId,
    }: {
      since?: Date;
      viewerId: string;
    },
    options: HiddenContentQueryOptions = {},
  ) {
    return this.db
      .selectFrom('asset')
      .$call(withDefaultVisibility)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .where('album_asset.albumId', '=', spaceId)
      .where('asset.deletedAt', 'is', null)
      .where(broughtByOthers(viewerId))
      .$if(since !== undefined, (qb) => qb.where('album_asset.createdAt', '>', since!));
  }
  async getSpaceNewAssetCount(
    spaceId: string,
    args: {
      since?: Date;
      viewerId: string;
    },
    options: HiddenContentQueryOptions = {},
  ): Promise<number> {
    const row = await this.spaceNewAssetsQuery(spaceId, args, options)
      .select((eb) => sql<number>`count(distinct ${eb.ref('asset.id')})::int`.as('assetCount'))
      .executeTakeFirst();
    return row?.assetCount ?? 0;
  }
  async getSpaceNewAssetIds(
    spaceId: string,
    args: {
      since?: Date;
      viewerId: string;
      take: number;
    },
    options: HiddenContentQueryOptions = {},
  ): Promise<string[]> {
    const rows = await this.spaceNewAssetsQuery(spaceId, args, options)
      .select('asset.id as id')
      .distinct()
      .orderBy('asset.id', 'asc')
      .limit(args.take)
      .execute();
    return rows.map(({ id }) => id);
  }
  /**
   * FL-1748: across every space this person belongs to, what `spaceNewAssetsQuery` counts plus the
   * comments and replies the feed would call new, in one statement. `album_user` holds accepted
   * members only (an invitation lives in `shared_space_invite`). A comment's time is its feed event's,
   * as the feed reads it: a comment pulled from another household is new when it arrives here. A null
   * `actorId` is a remote author or a deleted account, and is somebody else.
   */
  async getUnseenCount(viewerId: string, options: HiddenContentQueryOptions): Promise<number> {
    const assets = this.db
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
      .where(broughtByOthers(viewerId))
      .where(sql<boolean>`(visit."lastSeenAt" is null or album_asset."createdAt" > visit."lastSeenAt")`)
      .select(sql<number>`count(*)`.as('count'));

    const hidden = hiddenContentOrOthersRules(options, 'asset');
    const comments = this.db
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
          ${hidden ? sql`and not ${hidden}` : sql``}
        ))`,
      )
      .select(sql<number>`count(*)`.as('count'));

    const { rows } = await sql<{ count: number }>`select (${assets})::int + (${comments})::int as count`.execute(
      this.db,
    );
    return rows[0]?.count ?? 0;
  }
  /* ------------------------------------------------------------------ */
  /* Activity feed and mentions (FL-55)                                  */
  /* ------------------------------------------------------------------ */
  /**
   * Record that something happened in a space.
   *
   * This is a plain insert of ids. It never reads an asset, so it works for
   * every actor and every item — Locked, sensitive or hidden — without an
   * elevated session; what a member later sees of it is the reader's problem,
   * not the writer's.
   */
  async createSpaceEvent(event: Insertable<SharedSpaceEventTable>): Promise<void> {
    await this.db.insertInto('shared_space_event').values(event).execute();
  }
  /** The space's events, newest first, joined to the comment or like they announce. */
  async getSpaceEvents(
    spaceId: string,
    {
      before,
      since,
      from,
      take,
    }: {
      before?: Date;
      since?: Date;
      /** Inclusive lower bound, for reading one whole millisecond of events. */
      from?: Date;
      take: number;
    },
  ): Promise<SharedSpaceEvent[]> {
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
  /**
   * Of these asset ids, the ones a viewer may see.
   *
   * The same exclusions as every other read of a space: Locked and hidden media
   * through the default visibility filter, media marked sensitive and the
   * viewer's own suppression settings through the hidden-content filter, and
   * deleted media. With `inSpace` the item must also still be in the space, so
   * an addition is only ever shown as items that are actually there; a removal
   * checks without it, because those items are gone from the space by definition.
   */
  async filterVisibleSpaceAssetIds(
    spaceId: string,
    assetIds: string[],
    options: HiddenContentQueryOptions,
    {
      inSpace,
    }: {
      inSpace: boolean;
    },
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
      .onConflict((oc) => oc.doNothing())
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
  /* ------------------------------------------------------------------ */
  /* Threaded replies (FL-55)                                            */
  /* ------------------------------------------------------------------ */
  /** Record that a comment is a reply. The parent is always a top-level comment. */
  async createCommentThread(thread: Insertable<SharedSpaceCommentThreadTable>): Promise<void> {
    await this.db.insertInto('shared_space_comment_thread').values(thread).execute();
  }
  /** Of these comments, the ones that are replies, with the comment each answers. */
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
  /** The replies under these top-level comments. */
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
  /**
   * Delete a comment and every reply under it, in one statement.
   *
   * Removing a comment removes its thread: the reply `activity` rows go with
   * the parent, and with them — through the existing cascades — their
   * mentions, their feed events and their thread rows. One statement, so a
   * failure leaves the thread whole rather than half gone.
   */
  async deleteCommentWithReplies(activityId: string): Promise<string[]> {
    const rows = await this.db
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
    return rows.map(({ id }) => id);
  }

  /* ------------------------------------------------------------------ */
  /* Household groups (FL-777)                                           */
  /*                                                                     */
  /* A group grant is materialised as ordinary `album_user` rows (or     */
  /* space invitations), so every access check, listing and sync feed    */
  /* works unchanged. `album_user_source` remembers whom a group reached. */
  /* ------------------------------------------------------------------ */
  private get groups() {
    return this.db as unknown as Kysely<UserGroupDB>;
  }

  /** Every group, or only the groups this person is in. */
  getUserGroups(memberId?: string): Promise<UserGroup[]> {
    return this.groups
      .selectFrom('user_group')
      .select(['id', 'name', 'color', 'createdAt', 'updatedAt'])
      .$if(!!memberId, (qb) =>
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
    return this.groups
      .selectFrom('user_group')
      .select(['id', 'name', 'color', 'createdAt', 'updatedAt'])
      .where('id', '=', asUuid(id))
      .executeTakeFirst() as Promise<UserGroup | undefined>;
  }

  /** A group and its first members, together: a failed member insert never leaves an empty group behind. */
  createUserGroup(group: Insertable<UserGroupTable>, userIds: string[] = []): Promise<UserGroup> {
    return this.groups.transaction().execute(async (tx) => {
      const created = (await tx
        .insertInto('user_group')
        .values(group)
        .returning(['id', 'name', 'color', 'createdAt', 'updatedAt'])
        .executeTakeFirstOrThrow()) as UserGroup;
      if (userIds.length > 0) {
        await tx
          .insertInto('user_group_member')
          .values([...new Set(userIds)].map((userId) => ({ groupId: created.id, userId })))
          .execute();
      }
      return created;
    });
  }

  updateUserGroup(id: string, group: Updateable<UserGroupTable>): Promise<UserGroup | undefined> {
    return this.groups
      .updateTable('user_group')
      .set({ ...group, updatedAt: sql`now()` })
      .where('id', '=', asUuid(id))
      .returning(['id', 'name', 'color', 'createdAt', 'updatedAt'])
      .executeTakeFirst() as Promise<UserGroup | undefined>;
  }

  /**
   * Deletes a group only once it is shared with nothing, so no grant is ever dropped by the cascade without its
   * access being taken away. The group row is locked first: a grant being added concurrently (its foreign key check
   * holds a share lock on the row) commits before this looks, and one added after waits and then finds no group.
   * Returns false while grants remain; true once the group is gone.
   */
  deleteUserGroup(id: string): Promise<boolean> {
    return this.groups.transaction().execute(async (tx) => {
      const group = await tx
        .selectFrom('user_group')
        .select('id')
        .where('id', '=', asUuid(id))
        .forUpdate()
        .executeTakeFirst();
      if (!group) {
        return true;
      }
      const grant = await tx
        .selectFrom('album_group_grant')
        .select('albumId')
        .where('groupId', '=', asUuid(id))
        .limit(1)
        .executeTakeFirst();
      if (grant) {
        return false;
      }
      await tx.deleteFrom('user_group').where('id', '=', asUuid(id)).execute();
      return true;
    });
  }

  /** Each group's members, by name only: a group never shows anybody's email address. */
  getUserGroupMembers(groupIds: string[]): Promise<{ groupId: string; userId: string; name: string }[]> {
    if (groupIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.groups
      .selectFrom('user_group_member')
      .innerJoin('user', 'user.id', 'user_group_member.userId')
      .select(['user_group_member.groupId', 'user_group_member.userId', 'user.name'])
      .where('user_group_member.groupId', 'in', groupIds)
      .where('user.deletedAt', 'is', null)
      .orderBy('user.name')
      .execute();
  }

  async isUserGroupMember(groupId: string, userId: string): Promise<boolean> {
    const row = await this.groups
      .selectFrom('user_group_member')
      .select('userId')
      .where('groupId', '=', asUuid(groupId))
      .where('userId', '=', asUuid(userId))
      .executeTakeFirst();
    return !!row;
  }

  async addUserGroupMembers(groupId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.groups
      .insertInto('user_group_member')
      .values(userIds.map((userId) => ({ groupId, userId })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  async removeUserGroupMembers(groupId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.groups
      .deleteFrom('user_group_member')
      .where('groupId', '=', asUuid(groupId))
      .where('userId', 'in', userIds)
      .execute();
  }

  /** The albums and spaces shared with these groups, with each group's name and album metadata. */
  getGroupGrants(filter: { groupIds?: string[]; albumIds?: string[] }): Promise<UserGroupGrant[]> {
    if (filter.groupIds?.length === 0 || filter.albumIds?.length === 0) {
      return Promise.resolve([]);
    }
    return this.groups
      .selectFrom('album_group_grant')
      .innerJoin('user_group', 'user_group.id', 'album_group_grant.groupId')
      .innerJoin('album', 'album.id', 'album_group_grant.albumId')
      .select([
        'album_group_grant.albumId',
        'album_group_grant.groupId',
        'user_group.name as groupName',
        'user_group.color as groupColor',
        'album_group_grant.role',
        'album.albumName as albumName',
        'album.kind as albumKind',
      ])
      .where('album.deletedAt', 'is', null)
      .$if(!!filter.groupIds, (qb) => qb.where('album_group_grant.groupId', 'in', filter.groupIds!))
      .$if(!!filter.albumIds, (qb) => qb.where('album_group_grant.albumId', 'in', filter.albumIds!))
      .orderBy('user_group.name')
      .execute() as Promise<UserGroupGrant[]>;
  }

  async upsertGroupGrant(grant: Insertable<AlbumGroupGrantTable>): Promise<void> {
    await this.groups
      .insertInto('album_group_grant')
      .values(grant)
      .onConflict((oc) => oc.columns(['albumId', 'groupId']).doUpdateSet({ role: grant.role }))
      .execute();
  }

  async deleteGroupGrant(albumId: string, groupId: string): Promise<void> {
    await this.groups
      .deleteFrom('album_group_grant')
      .where('albumId', '=', asUuid(albumId))
      .where('groupId', '=', asUuid(groupId))
      .execute();
  }

  /**
   * The people in an album whose membership or invitation a group gave and who still hold it. Someone who declined or
   * was removed by hand keeps a source row (so the group does not reach them again) but is not listed.
   */
  async getGroupSourcedUserIds(albumId: string): Promise<string[]> {
    const rows = await this.groups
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

  /** The groups an album or space is shared with, and whom each one brought in (FL-805 "via Family"). */
  async getAlbumGroups(albumId: string): Promise<AlbumGroupResponseDto[]> {
    const grants = await this.getGroupGrants({ albumIds: [albumId] });
    if (grants.length === 0) {
      return [];
    }
    const sourced = new Set(await this.getGroupSourcedUserIds(albumId));
    const members = await this.getUserGroupMembers(grants.map(({ groupId }) => groupId));
    return grants.map((grant) => ({
      id: grant.groupId,
      name: grant.groupName,
      color: grant.groupColor,
      role: grant.role,
      userIds: members
        .filter(({ groupId, userId }) => groupId === grant.groupId && sourced.has(userId))
        .map(({ userId }) => userId),
    }));
  }

  /**
   * A direct share, written under the album lock group reconciliation takes, so the two never interleave. It makes
   * any group-given access direct (groups no longer manage it). Someone already in the album keeps their role unless
   * a group gave it, in which case they take the role asked for. Otherwise a space gets an invitation and a plain
   * album a membership. Says whether the person was added, had a group-given role changed, or was left as they were.
   */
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
    /** FL-2068: also share the sub-albums, now and later. Left out, an existing choice stays. */
    includeSubAlbums?: boolean;
  }): Promise<{ result: 'added' | 'changed' | 'unchanged'; subAlbums: SubAlbumAccessChange[] }> {
    return this.groups.transaction().execute(async (tx) => {
      const db = tx as unknown as Kysely<DB>;
      await lockAlbumHierarchy(db);
      const result = await this.shareDirectlyIn(tx, { albumId, userId, role, invitedById, space });
      await this.setSubtree(db, { albumId, userId }, space ? undefined : includeSubAlbums);
      return { result, subAlbums: space ? [] : await reconcileSubAlbumAccess(db, albumId) };
    });
  }

  private async shareDirectlyIn(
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
    const wasSourced = await tx
      .deleteFrom('album_user_source')
      .where('albumId', '=', asUuid(albumId))
      .where('userId', '=', asUuid(userId))
      .returning('userId')
      .executeTakeFirst();
    const wasInherited = await this.makeDirect(tx as unknown as Kysely<DB>, { albumId, userId });
    const member = await tx
      .selectFrom('album_user')
      .select('role')
      .where('albumId', '=', asUuid(albumId))
      .where('userId', '=', asUuid(userId))
      .executeTakeFirst();
    if (member) {
      if ((wasSourced || wasInherited) && member.role !== AlbumUserRole.Owner && member.role !== role) {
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
        .onConflict((oc) => oc.columns(['albumId', 'userId']).doUpdateSet({ role, invitedById: asUuid(invitedById) }))
        .execute();
    } else {
      await tx
        .insertInto('album_user')
        .values({ albumId: asUuid(albumId), userId: asUuid(userId), role })
        .execute();
    }
    return 'added';
  }

  /**
   * Bring an album's group-given access in line with its group grants and the groups' members.
   * - A member of a granted group who has no access yet gets it: an `album_user` row, or in a space an invitation.
   *   Their role is editor when any of their granted groups offers editor, else viewer.
   * - Someone a group reached whose groups no longer cover them loses that access (never the owner).
   * - A direct share is never touched, and its role always wins.
   * - Someone a group reached who declined or was removed by hand is not reached again while still covered.
   * `removeGroupId` takes that group's grant away in the same transaction, so a grant is never gone while the
   * access it gave remains.
   */
  reconcileGroupAccess(
    albumId: string,
    invitedById: string | null,
    removeGroupId?: string,
  ): Promise<GroupAccessChange> {
    return this.groups.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx as unknown as Kysely<DB>);
      const album = await tx
        .selectFrom('album')
        .select('kind')
        .where('id', '=', asUuid(albumId))
        .forUpdate()
        .executeTakeFirst();
      const change: GroupAccessChange = { added: [], removed: [], changed: [] };
      if (!album) {
        return change;
      }
      const space = album.kind === AlbumKind.Space;
      if (removeGroupId) {
        await tx
          .deleteFrom('album_group_grant')
          .where('albumId', '=', asUuid(albumId))
          .where('groupId', '=', asUuid(removeGroupId))
          .execute();
      }

      const desiredRows = await tx
        .selectFrom('album_group_grant')
        .innerJoin('user_group_member', 'user_group_member.groupId', 'album_group_grant.groupId')
        .innerJoin('user', 'user.id', 'user_group_member.userId')
        .select(['user_group_member.userId', 'album_group_grant.role'])
        .where('album_group_grant.albumId', '=', asUuid(albumId))
        .where('user.deletedAt', 'is', null)
        .execute();
      const desired = new Map<string, AlbumUserRole>();
      for (const { userId, role } of desiredRows) {
        if (desired.get(userId) !== AlbumUserRole.Editor) {
          desired.set(userId, role);
        }
      }

      const sourced = new Set(
        (
          await tx.selectFrom('album_user_source').select('userId').where('albumId', '=', asUuid(albumId)).execute()
        ).map(({ userId }) => userId),
      );
      const members = new Map(
        (
          await tx.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', asUuid(albumId)).execute()
        ).map(({ userId, role }) => [userId, role]),
      );
      const invited = new Set(
        (
          await tx.selectFrom('shared_space_invite').select('userId').where('albumId', '=', asUuid(albumId)).execute()
        ).map(({ userId }) => userId),
      );

      for (const [userId, role] of desired) {
        if (sourced.has(userId)) {
          // still covered: keep a group-given role in step with the grants
          if (members.has(userId) && members.get(userId) !== role && members.get(userId) !== AlbumUserRole.Owner) {
            await tx
              .updateTable('album_user')
              .set({ role })
              .where('albumId', '=', asUuid(albumId))
              .where('userId', '=', asUuid(userId))
              .execute();
            change.changed.push({ userId, role });
          }
          if (invited.has(userId)) {
            await tx
              .updateTable('shared_space_invite')
              .set({ role })
              .where('albumId', '=', asUuid(albumId))
              .where('userId', '=', asUuid(userId))
              .execute();
          }
          continue;
        }
        if (members.has(userId) || invited.has(userId)) {
          continue; // a direct share: groups never manage it
        }
        if (space) {
          await tx.insertInto('shared_space_invite').values({ albumId, userId, role, invitedById }).execute();
        } else {
          await tx.insertInto('album_user').values({ albumId, userId, role }).execute();
        }
        await tx.insertInto('album_user_source').values({ albumId, userId }).execute();
        change.added.push({ userId, role });
      }

      const uncovered = [...sourced].filter((userId) => !desired.has(userId));
      if (uncovered.length > 0) {
        // only people still group-sourced now: a direct share that cleared its source meanwhile is kept
        const stillSourced = (
          await tx
            .deleteFrom('album_user_source')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', uncovered)
            .returning('userId')
            .execute()
        ).map(({ userId }) => userId);
        if (stillSourced.length > 0) {
          await tx
            .deleteFrom('shared_space_invite')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', stillSourced)
            .execute();
          const removed = await tx
            .deleteFrom('album_user')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', stillSourced)
            .where('role', '!=', AlbumUserRole.Owner)
            .returning('userId')
            .execute();
          change.removed = removed.map(({ userId }) => userId);
        }
        if (change.removed.length > 0) {
          // FL-1767: a link a former member made stops working with their membership; written with the removal so a
          // failure part way never leaves a link or a missing feed entry behind
          await tx
            .deleteFrom('shared_link')
            .where('albumId', '=', asUuid(albumId))
            .where('userId', 'in', change.removed)
            .execute();
          if (space) {
            await tx
              .insertInto('shared_space_event')
              .values(
                change.removed.map((targetUserId) => ({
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
      // FL-2068: someone no group covers any more may still be covered by a share of an album above
      await reconcileSubAlbumAccess(tx as unknown as Kysely<DB>, albumId);
      return change;
    });
  }
}
