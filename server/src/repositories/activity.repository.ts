import { Injectable } from '@nestjs/common';
import { type ExpressionBuilder, type Insertable, type Kysely, type NotNull, type Updateable, sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { Activity } from 'src/database.js';
import type { ActivityCommentLikeTables } from 'src/schema/tables/activity-comment-like.table.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { ActivityTable } from 'src/schema/tables/activity.table.js';
import { anyUuid, asUuid, dummy, withHiddenContentFilter } from 'src/utils/database.js';
import { isNotLocked, notLockedOrOwnedBy } from 'src/utils/locked.js';

export interface ActivitySearch extends HiddenContentQueryOptions, LockedVisibilityOptions {
  id?: string;
  albumId?: string;
  assetId?: string | null;
  userId?: string;
  isLiked?: boolean;
  includeLocked?: boolean;
}

interface ActivityStatsQuery extends HiddenContentQueryOptions, LockedVisibilityOptions {
  albumId: string;
  assetId?: string;
}

const remoteAuthorJson = sql<Activity['user']>`(
  select json_build_object(
    'id', author.id,
    'name', author."displayName",
    'email', '',
    'avatarColor', null,
    'profileImagePath', '',
    'profileChangedAt', activity."createdAt"
  )
  from household_remote_author author
  where author.id = activity."remoteAuthorId"
)`;

const selectLocalAuthor = (eb: ExpressionBuilder<DB, 'activity'>) =>
  jsonObjectFrom(eb.selectFrom('user').whereRef('user.id', '=', 'activity.userId').select(columns.user));

@Injectable()
export class ActivityRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [{ albumId: DummyValue.UUID, excludeNsfw: true }] })
  search(criteria: ActivitySearch) {
    const { id, userId, assetId, albumId, isLiked, includeLocked, lockedOwnerId } = criteria;

    return this.db
      .selectFrom('activity')
      .selectAll('activity')
      .leftJoin('user as user2', (join) =>
        join.onRef('user2.id', '=', 'activity.userId').on('user2.deletedAt', 'is', null),
      )
      .where((eb) => eb.or([eb('user2.id', 'is not', null), eb('activity.remoteAuthorId', 'is not', null)]))
      .innerJoinLateral(
        (eb) => eb.selectFrom(dummy).select(columns.userWithPrefix).as('user'),
        (join) => join.onTrue(),
      )
      .select(
        sql<
          Activity['user']
        >`case when activity."remoteAuthorId" is null then to_json("user") else ${remoteAuthorJson} end`.as('user'),
      )
      .leftJoin('asset', 'asset.id', 'activity.assetId')
      .$if(Boolean(id), (qb) => qb.where('activity.id', '=', id!))
      .$if(Boolean(userId), (qb) => qb.where('activity.userId', '=', userId!))
      .$if(assetId === null, (qb) => qb.where('assetId', 'is', null))
      .$if(Boolean(assetId), (qb) => qb.where('activity.assetId', '=', assetId!))
      .$if(Boolean(albumId), (qb) => qb.where('activity.albumId', '=', albumId!))
      .$if(isLiked !== undefined, (qb) => qb.where('activity.isLiked', '=', isLiked!))
      .where('asset.deletedAt', 'is', null)
      .$if(!includeLocked, (qb) =>
        qb.where((eb) => eb.or([eb('asset.id', 'is', null), notLockedOrOwnedBy(lockedOwnerId, 'asset')])),
      )
      .$call((qb) => withHiddenContentFilter(qb, criteria))
      .orderBy('activity.createdAt', 'asc')
      .execute();
  }

  @GenerateSql({ params: [{ albumId: DummyValue.UUID, userId: DummyValue.UUID }] })
  async create(entry: Insertable<ActivityTable>) {
    return this.db
      .insertInto('activity')
      .values(entry)
      .returningAll()
      .returning((eb) => selectLocalAuthor(eb).as('user'))
      .$narrowType<{ user: NotNull }>()
      .executeTakeFirstOrThrow();
  }

  /** Writes a reply with the comment it answers, or neither: null when that comment is gone. */
  async createReply(entry: Insertable<ActivityTable>, parentActivityId: string) {
    try {
      return await this.db.transaction().execute(async (tx) => {
        const reply = await new ActivityRepository(tx).create(entry);
        await tx
          .insertInto('shared_space_comment_thread')
          .values({ activityId: reply.id, parentActivityId, albumId: entry.albumId })
          .execute();
        return reply;
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23503') {
        return null;
      }
      throw error;
    }
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async likeComment(activityId: string, userId: string): Promise<void> {
    await this.db
      .withTables<ActivityCommentLikeTables>()
      .insertInto('activity_comment_like')
      .values({ activityId, userId })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async unlikeComment(activityId: string, userId: string): Promise<void> {
    await this.db
      .withTables<ActivityCommentLikeTables>()
      .deleteFrom('activity_comment_like')
      .where('activityId', '=', activityId)
      .where('userId', '=', userId)
      .execute();
  }

  /** Who likes each of these comments, the first to like it first. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getCommentLikes(activityIds: string[]) {
    return this.db
      .withTables<ActivityCommentLikeTables>()
      .selectFrom('activity_comment_like')
      .innerJoin('user', (join) =>
        join.onRef('user.id', '=', 'activity_comment_like.userId').on('user.deletedAt', 'is', null),
      )
      .select('activity_comment_like.activityId')
      .select(columns.user)
      .where('activity_comment_like.activityId', '=', anyUuid(activityIds))
      .orderBy('activity_comment_like.createdAt')
      .orderBy('user.id')
      .execute();
  }

  /** The people each of these comments names. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getMentionedUsers(activityIds: string[]) {
    return this.db
      .selectFrom('shared_space_mention')
      .innerJoin('user', (join) =>
        join.onRef('user.id', '=', 'shared_space_mention.userId').on('user.deletedAt', 'is', null),
      )
      .select('shared_space_mention.activityId')
      .select(columns.user)
      .where('shared_space_mention.activityId', '=', anyUuid(activityIds))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    await this.db.deleteFrom('activity').where('id', '=', asUuid(id)).execute();
  }

  getById(id: string) {
    return this.db
      .selectFrom('activity')
      .selectAll('activity')
      .select((eb) => sql<Activity['user']>`coalesce(${selectLocalAuthor(eb)}, ${remoteAuthorJson})`.as('user'))
      .where('activity.id', '=', asUuid(id))
      .executeTakeFirst();
  }

  update(id: string, patch: Updateable<ActivityTable>) {
    return this.db
      .updateTable('activity')
      .set(patch)
      .where('id', '=', asUuid(id))
      .returningAll()
      .returning((eb) => selectLocalAuthor(eb).as('user'))
      .$narrowType<{ user: NotNull }>()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [{ albumId: DummyValue.UUID, assetId: DummyValue.UUID, excludeNsfw: true }] })
  async getStatistics({
    albumId,
    assetId,
    lockedOwnerId,
    ...hiddenOptions
  }: ActivityStatsQuery): Promise<{ comments: number; likes: number }> {
    return this.db
      .selectFrom('activity')
      .select((eb) => [
        eb.fn.countAll<number>().filterWhere('activity.isLiked', '=', false).as('comments'),
        eb.fn.countAll<number>().filterWhere('activity.isLiked', '=', true).as('likes'),
      ])
      .leftJoin('user', (join) => join.onRef('user.id', '=', 'activity.userId').on('user.deletedAt', 'is', null))
      .where((eb) => eb.or([eb('user.id', 'is not', null), eb('activity.remoteAuthorId', 'is not', null)]))
      .leftJoin('asset', 'asset.id', 'activity.assetId')
      .$if(Boolean(assetId), (qb) => qb.where('activity.assetId', '=', assetId!))
      .$call((qb) => withHiddenContentFilter(qb, hiddenOptions))
      .where('activity.albumId', '=', albumId)
      .where(({ or, and, eb }) => {
        const lockPredicate = lockedOwnerId ? notLockedOrOwnedBy(lockedOwnerId, 'asset') : isNotLocked('asset');
        return or([and([eb('asset.deletedAt', 'is', null), lockPredicate]), eb('asset.id', 'is', null)]);
      })
      .executeTakeFirstOrThrow();
  }
}
